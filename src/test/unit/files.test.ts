import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { DEFAULT_EXCLUDES, discoverSourceFiles, GlobMatcher } from '../../analysis/files';
import { createDefaultAnalyzers, extensionsFor } from '../../analysis/registry';

const root = process.cwd();
const fixture = (name: string): string => path.join(root, 'fixtures', name);

test('GlobMatcher handles recursive directory globs', () => {
  const matcher = new GlobMatcher(['**/node_modules/**', '**/dist/**', '**/*.min.js']);
  assert.equal(matcher.matches('node_modules/left-pad/index.js'), true);
  assert.equal(matcher.matches('packages/core/dist/bundle.js'), true);
  assert.equal(matcher.matches('vendor/lib.min.js'), true);
  assert.equal(matcher.matches('src/index.ts'), false);
});

test('default excludes cover dependency and build output directories', () => {
  assert.ok(DEFAULT_EXCLUDES.includes('**/node_modules/**'));
  assert.ok(DEFAULT_EXCLUDES.includes('**/.git/**'));
  assert.ok(DEFAULT_EXCLUDES.some((glob) => glob.includes('out')));
});

test('discoverSourceFiles reports files grouped by language', async () => {
  const extensions = extensionsFor(createDefaultAnalyzers());
  const discovery = await discoverSourceFiles(root, {
    extensions,
    excludeGlobs: [...DEFAULT_EXCLUDES, '**/fixtures/**']
  });
  assert.equal(discovery.truncated, false);
  assert.ok(discovery.files.length > 0);
  const relative = discovery.files.map((file) => path.relative(root, file).replace(/\\/g, '/'));
  assert.ok(relative.some((file) => file.startsWith('src/')));
  assert.equal(relative.some((file) => file.includes('node_modules')), false);
  assert.equal(discovery.errors.length, 0);
});

test('discoverSourceFiles honors maxFiles and excludes', async () => {
  const discovery = await discoverSourceFiles(fixture('typescript-basic'), {
    extensions: ['.ts'],
    excludeGlobs: [...DEFAULT_EXCLUDES, '**/pricing.ts'],
    maxFiles: 2
  });
  assert.ok(discovery.files.length <= 2);
  assert.equal(discovery.files.some((file) => file.endsWith('pricing.ts')), false);
});

test('discoverSourceFiles stops when cancelled', async () => {
  const discovery = await discoverSourceFiles(root, {
    extensions: ['.ts', '.js', '.py', '.c', '.cpp', '.java'],
    signal: { isCancellationRequested: true }
  });
  assert.equal(discovery.files.length, 0);
});
