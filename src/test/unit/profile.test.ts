import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { SCHEMA_VERSION } from '../../analysis/model/types';
import { AnalysisNode, AnalysisResult } from '../../analysis/model/types';
import { ProfileService } from '../../analysis/profile/profileService';
import { ProfileStore } from '../../analysis/profile/profileStore';
import { extractTypeScriptProfile } from '../../analysis/profile/typescriptProfiler';
import {
  CodingProfile,
  ProfileFeedbackEntry,
  classifyNaming,
  confidenceFor,
  toIdentifier
} from '../../analysis/profile/types';

const EXTENSION_ROOT = path.resolve(__dirname, '..', '..', '..');

function fileNode(filePath: string, language: AnalysisNode['language']): AnalysisNode {
  return {
    id: `file:${filePath}`,
    name: path.basename(filePath),
    kind: 'file',
    language,
    filePath,
    location: { filePath, startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
    external: false,
    metadata: {}
  };
}

function resultFor(projectRoot: string, files: Array<{ path: string; language: AnalysisNode['language'] }>): AnalysisResult {
  return {
    schemaVersion: SCHEMA_VERSION,
    projectRoot,
    language: 'multi',
    languages: [...new Set(files.map(file => file.language))],
    generatedAt: new Date().toISOString(),
    durationMs: 0,
    filesAnalyzed: files.length,
    nodes: files.map(file => fileNode(file.path, file.language)),
    edges: [],
    capabilities: {},
    diagnostics: [],
    unsupported: []
  };
}

async function withTempProject(
  files: Record<string, string>,
  run: (root: string, result: AnalysisResult) => Promise<void>
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-profile-'));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
    }
    const entries = Object.keys(files).map(relative => {
      const extension = path.extname(relative);
      const language: AnalysisNode['language'] =
        extension === '.py' ? 'python' : extension === '.java' ? 'java' : extension === '.c' ? 'c' : 'typescript';
      return { path: relative.replace(/\\/g, '/'), language };
    });
    await run(root, resultFor(root, entries));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const TS_SOURCE = [
  'export class ReportBuilder {',
  '  buildReport(rows: number[]): string {',
  '    let text = "";',
  '    for (const row of rows) {',
  '      if (row === 0) continue;',
  '      text += row;',
  '    }',
  '    return text;',
  '  }',
  '}',
  'export function readConfig(pathValue: string): string {',
  '  return pathValue;',
  '}',
  'export function loadUsers(): void {}',
  'export function saveUsers(): void {}',
  'export const userCache = new Map<string, string>();',
  ''
].join('\n');

const JAVA_SOURCE = [
  'import java.util.*;',
  'public class UserService {',
  '  public void loadUser(String name) {}',
  '  public void saveUser(String name) {}',
  '  public boolean hasUser(String name) { return false; }',
  '}',
  'class UserRepository {',
  '  public int size() { return 0; }',
  '}',
  'class ReportBuilder {',
  '}',
  ''
].join('\n');

const C_SOURCE = [
  '#include <stdio.h>',
  'struct config { int value; };',
  'int read_config(const char *path) { return 0; }',
  'int write_report(int value) { return value; }',
  'int open_file(void) { return 1; }',
  ''
].join('\n');

const PY_SOURCE = [
  'class UserProfile:',
  '    def load_users(self, rows):',
  '        text = ""',
  '        for row in rows:',
  '            text += f"{row}"',
  '        return text',
  '',
  'def read_config(path):',
  '    return path',
  '',
  'def write_report(value):',
  '    return value',
  ''
].join('\n');

describe('profile naming helpers', () => {
  it('classifies the common naming styles consistently', () => {
    assert.equal(classifyNaming('readFile'), 'camelCase');
    assert.equal(classifyNaming('ReadFile'), 'PascalCase');
    assert.equal(classifyNaming('read_file'), 'snake_case');
    assert.equal(classifyNaming('MAX_SIZE'), 'SCREAMING_SNAKE_CASE');
    assert.equal(classifyNaming('x'), undefined);
    // A single lowercase token and a dunder carry no naming-style evidence.
    assert.equal(classifyNaming('rows'), undefined);
    assert.equal(classifyNaming('__init__'), undefined);
  });

  it('requires repeated evidence before claiming confidence', () => {
    assert.equal(confidenceFor(0.9, 20), 'strong');
    assert.equal(confidenceFor(0.9, 4), 'weak');
    assert.equal(confidenceFor(0.65, 10), 'moderate');
    assert.equal(confidenceFor(0.4, 30), 'weak');
  });

  it('formats identifiers using the requested convention', () => {
    assert.equal(toIdentifier('User profile 2', 'camelCase'), 'userProfile2');
    assert.equal(toIdentifier('user profile', 'PascalCase'), 'UserProfile');
    assert.equal(toIdentifier('user profile', 'snake_case'), 'user_profile');
    assert.equal(toIdentifier('user profile', 'SCREAMING_SNAKE_CASE'), 'USER_PROFILE');
  });
});

describe('TypeScript profile extraction', () => {
  it('extracts naming, function shape, and implementation observations', () => {
    const extracted = extractTypeScriptProfile('src/report.ts', TS_SOURCE, 'typescript');
    const naming = extracted.observations.filter(entry => entry.subject === 'function-name');
    const values = new Map(naming.map(entry => [entry.value, entry.count]));
    assert.ok((values.get('camelCase') ?? 0) >= 3);
    const methods = extracted.observations.filter(entry => entry.subject === 'method-name');
    assert.ok(methods.some(entry => entry.value === 'camelCase' && entry.examples.includes('buildReport')));
    assert.ok(extracted.symbols.some(symbol => symbol.name === 'ReportBuilder' && symbol.kind === 'class'));
    assert.ok(extracted.symbols.some(symbol => symbol.name === 'buildReport' && symbol.kind === 'method'));
    assert.ok(extracted.observations.some(entry => entry.subject === 'function-parameters'));
    assert.ok(extracted.observations.some(entry => entry.subject === 'function-length'));
    const equality = extracted.observations.find(entry => entry.subject === 'equality-operator');
    assert.ok(equality, 'strict equality usage should be observed');
  });
});

describe('ProfileService', () => {
  it('builds per-language patterns from a mixed repository', async () => {
    const files = {
      'src/ReportBuilder.ts': TS_SOURCE,
      'src/UserService.java': JAVA_SOURCE,
      'src/config.c': C_SOURCE,
      'src/users.py': PY_SOURCE
    };
    await withTempProject(files, async (root, result) => {
      const profile = await new ProfileService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      assert.equal(profile.projectRoot, root);
      assert.equal(profile.filesAnalyzed, 4);
      assert.ok(profile.symbolsAnalyzed >= 10);
      assert.deepEqual(profile.languages.sort(), ['c', 'java', 'python', 'typescript']);

      const tsFunction = profile.patterns.find(
        pattern => pattern.language === 'typescript' && pattern.subject === 'function-name'
      );
      assert.equal(tsFunction?.dominant, 'camelCase');
      const javaClass = profile.patterns.find(
        pattern => pattern.language === 'java' && pattern.subject === 'class-name'
      );
      assert.equal(javaClass?.dominant, 'PascalCase');
      const pythonFunction = profile.patterns.find(
        pattern => pattern.language === 'python' && pattern.subject === 'function-name'
      );
      assert.equal(pythonFunction?.dominant, 'snake_case');
      const cFunction = profile.patterns.find(
        pattern => pattern.language === 'c' && pattern.subject === 'function-name'
      );
      assert.equal(cFunction?.dominant, 'snake_case');
      const pythonFormatting = profile.patterns.find(
        pattern => pattern.language === 'python' && pattern.subject === 'string-formatting'
      );
      assert.equal(pythonFormatting?.dominant, 'f-string');

      for (const pattern of profile.patterns) {
        assert.ok(pattern.sampleCount >= pattern.distribution[0]!.count);
        assert.ok(pattern.distribution[0]!.ratio >= 0 && pattern.distribution[0]!.ratio <= 1);
        assert.ok(pattern.explanation.includes(pattern.dominant));
      }
      assert.ok(profile.methodology.length >= 4);
      assert.ok(profile.limitations.length >= 4);
    });
  });

  it('suggests conventions and formats names from evidence', async () => {
    const files = { 'src/ReportBuilder.ts': TS_SOURCE };
    await withTempProject(files, async (_root, result) => {
      const service = new ProfileService({ extensionRoot: EXTENSION_ROOT });
      const profile = await service.analyze(result);
      const suggestion = service.suggest(profile, 'function-name', 'typescript');
      assert.equal(suggestion?.recommended, 'camelCase');
      assert.ok((suggestion?.ratio ?? 0) > 0.5);
      const formatted = service.formatIdentifier(profile, 'function-name', 'Load user profile', 'typescript');
      assert.equal(formatted?.suggestion, 'loadUserProfile');
      assert.equal(service.suggest(profile, 'unknown-subject', 'typescript'), undefined);
    });
  });

  it('demotes a pattern only after repeated consistent feedback', async () => {
    const base: CodingProfile = {
      schemaVersion: 1,
      scope: 'repository',
      generatedAt: new Date().toISOString(),
      projectRoot: '/repo',
      filesAnalyzed: 10,
      symbolsAnalyzed: 20,
      languages: ['typescript'],
      patterns: [
        {
          id: 'repository:typescript:naming:function-name',
          kind: 'naming',
          subject: 'function-name',
          language: 'typescript',
          dominant: 'camelCase',
          distribution: [{ value: 'camelCase', count: 18, ratio: 0.9, examples: [] }],
          sampleCount: 20,
          confidence: 'strong',
          explanation: 'Function names are predominantly camelCase.'
        }
      ],
      attribution: [],
      developers: [],
      methodology: [],
      limitations: []
    };
    const service = new ProfileService();
    const feedback = (count: number): ProfileFeedbackEntry[] =>
      Array.from({ length: count }, () => ({
        patternId: base.patterns[0]!.id,
        value: 'camelCase',
        verdict: 'reject' as const,
        at: new Date().toISOString()
      }));
    assert.equal(service.applyFeedback(base, feedback(2)).patterns[0]!.confidence, 'strong');
    const demoted = service.applyFeedback(base, feedback(3)).patterns[0]!;
    assert.equal(demoted.confidence, 'moderate');
    assert.ok(demoted.explanation.includes('rejected'));
    assert.equal(demoted.distribution[0]!.count, 18, 'feedback must not rewrite the measured distribution');
  });

  it('round-trips profiles and feedback through the store', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-profile-store-'));
    try {
      const store = new ProfileStore(directory);
      assert.equal(await store.load(), undefined);
      const profile = await new ProfileService().analyze(
        resultFor(directory, [])
      );
      profile.attribution = [
        { filePath: 'src/app.ts', author: 'Test Author', email: 'test@example.com', lastCommit: 'seed' }
      ];
      profile.developers = [{ name: 'Test Author', email: 'test@example.com', files: 1 }];
      profile.developer = { name: 'Test Author', email: 'test@example.com', files: 1, symbols: 2 };
      await store.save(profile);
      const onDisk = await fs.readFile(path.join(directory, 'coding-profile.json'), 'utf8');
      assert.ok(!onDisk.includes('test@example.com'), 'author e-mail addresses must not be persisted');
      const loaded = await store.load();
      assert.equal(loaded?.filesAnalyzed, 0);
      assert.equal(loaded?.attribution[0]?.email, undefined);
      assert.equal(loaded?.developers[0]?.email, '');
      assert.equal(loaded?.developer?.email, '');
      const entries = await store.appendFeedback({
        patternId: 'p',
        value: 'camelCase',
        verdict: 'accept',
        at: new Date().toISOString()
      });
      assert.equal(entries.length, 1);
      assert.equal((await store.loadFeedback()).length, 1);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('attributes files through Git metadata and filters developer profiles', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-profile-git-'));
    try {
      await fs.mkdir(path.join(root, 'src'), { recursive: true });
      await fs.writeFile(path.join(root, 'src', 'owned.ts'), TS_SOURCE, 'utf8');
      await fs.writeFile(path.join(root, 'src', 'other.ts'), 'export function otherThing(): void {}\n', 'utf8');
      const git = (args: string[]): void => {
        execFileSync('git', args, { cwd: root, stdio: 'pipe' });
      };
      git(['init']);
      git(['add', 'src/owned.ts']);
      git(['-c', 'user.name=Test Author', '-c', 'user.email=test@example.com', 'commit', '-m', 'seed']);
      git(['add', 'src/other.ts']);
      git(['-c', 'user.name=Other Author', '-c', 'user.email=other@example.com', 'commit', '-m', 'second']);

      const service = new ProfileService();
      const attribution = await service.attributeAuthors(root);
      assert.ok(attribution.some(entry => entry.filePath === 'src/owned.ts' && entry.author === 'Test Author'));
      assert.ok(attribution.some(entry => entry.filePath === 'src/other.ts' && entry.author === 'Other Author'));
      assert.ok(service.developerSummary(attribution).length >= 2);

      const result = resultFor(root, [
        { path: 'src/owned.ts', language: 'typescript' },
        { path: 'src/other.ts', language: 'typescript' }
      ]);
      const developer = await service.analyze(result, {
        developer: { name: 'Test Author', email: 'test@example.com' }
      });
      assert.equal(developer.scope, 'developer');
      assert.equal(developer.filesAnalyzed, 1);
      assert.equal(developer.developer?.email, 'test@example.com');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
