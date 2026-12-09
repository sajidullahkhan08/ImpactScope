import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { LanguageId, languageForFile } from './model/types';

export const DEFAULT_EXCLUDES = [
  '**/node_modules/**',
  '**/out/**',
  '**/dist/**',
  '**/build/**',
  '**/.git/**',
  '**/venv/**',
  '**/.venv/**',
  '**/__pycache__/**',
  '**/target/**',
  '**/.next/**',
  '**/coverage/**',
  '**/.vscode-test/**'
];

const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'out',
  'dist',
  'build',
  'target',
  'venv',
  '.venv',
  '__pycache__',
  '.next',
  'coverage',
  '.vscode-test',
  '.idea',
  '.vs'
]);

export interface DiscoveryOptions {
  extensions: readonly string[];
  excludeGlobs?: readonly string[];
  maxFiles?: number;
  signal?: { readonly isCancellationRequested: boolean };
}

export interface DiscoveryResult {
  files: string[];
  truncated: boolean;
  errors: Array<{ filePath: string; message: string }>;
  byLanguage: Map<LanguageId, string[]>;
  skippedDirectories: number;
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let source = '^';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index += 1;
        if (normalized[index + 1] === '/') {
          index += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  source += '$';
  return new RegExp(source);
}

export class GlobMatcher {
  private readonly patterns: RegExp[];

  constructor(globs: readonly string[]) {
    this.patterns = globs.map(globToRegExp);
  }

  matches(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, '/');
    return this.patterns.some((pattern) => pattern.test(normalized));
  }
}

export async function discoverSourceFiles(
  root: string,
  options: DiscoveryOptions
): Promise<DiscoveryResult> {
  const extensions = new Set(options.extensions.map((extension) => extension.toLowerCase()));
  const maxFiles = options.maxFiles ?? 400;
  const matcher = new GlobMatcher(options.excludeGlobs ?? DEFAULT_EXCLUDES);
  const files: string[] = [];
  const errors: Array<{ filePath: string; message: string }> = [];
  const byLanguage = new Map<LanguageId, string[]>();
  let skippedDirectories = 0;
  let truncated = false;

  const walk = async (directory: string): Promise<void> => {
    if (truncated) return;
    if (options.signal?.isCancellationRequested) return;

    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      errors.push({ filePath: directory, message: (error as Error).message });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (options.signal?.isCancellationRequested) return;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).replace(/\\/g, '/');

      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name) || matcher.matches(relative) || matcher.matches(`${relative}/x`)) {
          skippedDirectories += 1;
          continue;
        }
        await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      if (matcher.matches(relative)) continue;

      const extension = path.extname(entry.name).toLowerCase();
      if (!extensions.has(extension)) continue;

      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }

      const language = languageForFile(absolute);
      if (!language) continue;
      files.push(absolute);
      const bucket = byLanguage.get(language) ?? [];
      bucket.push(absolute);
      byLanguage.set(language, bucket);
    }
  };

  await walk(root);
  return { files, truncated, errors, byLanguage, skippedDirectories };
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile<T>(target: string): Promise<T | undefined> {
  try {
    const content = await fs.readFile(target, 'utf8');
    return JSON.parse(content) as T;
  } catch {
    return undefined;
  }
}
