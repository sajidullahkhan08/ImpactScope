import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { SCHEMA_VERSION } from '../../analysis/model/types';
import { AnalysisNode, AnalysisResult } from '../../analysis/model/types';
import { OptimizationService } from '../../analysis/optimization/optimizationService';
import { analyzeTypeScriptSource } from '../../analysis/optimization/typescriptRules';
import { OPTIMIZATION_RULES } from '../../analysis/optimization/types';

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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-optimization-'));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
    }
    const entries = Object.keys(files).map(relative => {
      const extension = path.extname(relative);
      const language: AnalysisNode['language'] =
        extension === '.py'
          ? 'python'
          : extension === '.java'
            ? 'java'
            : extension === '.c'
              ? 'c'
              : extension === '.cpp'
                ? 'cpp'
                : 'typescript';
      return { path: relative.replace(/\\/g, '/'), language };
    });
    await run(root, resultFor(root, entries));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('optimization rules registry', () => {
  it('registers each rule once with detection policy and documentation', () => {
    const ids = new Set<string>();
    for (const rule of OPTIMIZATION_RULES) {
      assert.ok(!ids.has(rule.id), `duplicate rule id ${rule.id}`);
      ids.add(rule.id);
      assert.ok(rule.name.length > 0);
      assert.ok(rule.description.length > 0);
      assert.ok(rule.languages.length > 0);
      assert.ok(rule.detection.length > 20);
      assert.ok(rule.confidencePolicy.length > 20);
      assert.ok(rule.documentation.length > 20);
    }
  });
});

describe('TypeScript optimization rules', () => {
  it('reports array membership inside a loop with stale-safe edits', () => {
    const source = [
      'function render(rows: string[], values: number[]) {',
      '  const allowed = ["a", "b"];',
      '  const out: string[] = [];',
      '  for (const row of rows) {',
      '    if (allowed.includes(row)) {',
      '      out.push(row);',
      '    }',
      '  }',
      '  return out;',
      '}'
    ].join('\n');
    const findings = analyzeTypeScriptSource('src/render.ts', source, 'typescript');
    const membership = findings.filter(finding => finding.ruleId === 'ts-array-membership-in-loop');
    assert.equal(membership.length, 1);
    const finding = membership[0]!;
    assert.equal(finding.confidence, 'high');
    assert.equal(finding.applyable, true);
    assert.equal(finding.edits.length, 2, 'one Set insertion plus one call replacement');
    assert.ok(finding.assumptions.length >= 2);
    assert.ok(finding.tradeoffs.length >= 1);
    assert.equal(finding.complexityChange.basis, 'structural');
    const insertion = finding.edits.find(edit => edit.replacement.includes('new Set('));
    assert.ok(insertion);
    assert.equal(insertion.expectedText, '');
    assert.ok(insertion.replacement.includes('new Set(allowed)'));
    const replacement = finding.edits.find(edit => edit.replacement.includes('.has('));
    assert.ok(replacement);
    assert.equal(replacement.expectedText, 'allowed.includes(row)');
    assert.equal(replacement.replacement, 'allowedSet.has(row)');
  });

  it('rewrites indexOf(-1) comparisons against a Set', () => {
    const source = [
      'const allowed = [1, 2, 3];',
      'for (const value of [4, 5]) {',
      '  if (allowed.indexOf(value) !== -1) {',
      '    console.log(value);',
      '  }',
      '}'
    ].join('\n');
    const findings = analyzeTypeScriptSource('src/check.ts', source, 'typescript');
    const [finding] = findings.filter(entry => entry.ruleId === 'ts-array-membership-in-loop');
    assert.ok(finding);
    const replacement = finding.edits.find(edit => edit.replacement === 'allowedSet.has(value)');
    assert.ok(replacement, 'indexOf !== -1 should become Set.has');
  });

  it('does not report membership when the array is mutated in the loop', () => {
    const source = [
      'const values: number[] = [1, 2];',
      'for (const candidate of [3, 4]) {',
      '  values.push(candidate);',
      '  if (values.includes(candidate)) {',
      '    continue;',
      '  }',
      '}'
    ].join('\n');
    const findings = analyzeTypeScriptSource('src/grow.ts', source, 'typescript');
    assert.equal(findings.filter(entry => entry.ruleId === 'ts-array-membership-in-loop').length, 0);
  });

  it('does not report membership on an untyped receiver', () => {
    const source = [
      'function scan(store: unknown, key: string) {',
      '  for (let i = 0; i < 3; i += 1) {',
      '    if ((store as string[]).includes(key)) return true;',
      '  }',
      '  return false;',
      '}'
    ].join('\n');
    const findings = analyzeTypeScriptSource('src/unknown.ts', source, 'typescript');
    assert.equal(findings.filter(entry => entry.ruleId === 'ts-array-membership-in-loop').length, 0);
  });

  it('reports string concatenation but never marks it applyable', () => {
    const source = [
      'let message = "";',
      'for (const name of ["a", "b"]) {',
      '  message += name + ",";',
      '}',
      'console.log(message);'
    ].join('\n');
    const findings = analyzeTypeScriptSource('src/concat.ts', source, 'typescript');
    const concat = findings.filter(entry => entry.ruleId === 'ts-string-concat-in-loop');
    assert.equal(concat.length, 1);
    assert.equal(concat[0]!.applyable, false);
    assert.equal(concat[0]!.edits.length, 0);
    assert.equal(concat[0]!.complexityChange.basis, 'assumed');
  });
});

describe('OptimizationService dispatch', () => {
  it('assembles findings from TypeScript, Java, C, and Python sources', async () => {
    const java = [
      'import java.util.*;',
      'class Collector {',
      '  String collect(List<String> names) {',
      '    String result = "";',
      '    for (String name : names) {',
      '      result += name;',
      '    }',
      '    return result;',
      '  }',
      '}'
    ].join('\n');
    const c = [
      '#include <string.h>',
      'void copy(const char *text) {',
      '  for (int i = 0; i < strlen(text); ++i) {',
      '    (void)i;',
      '  }',
      '}'
    ].join('\n');
    const python = [
      'def filter_rows(rows):',
      '    denied = ["x", "y"]',
      '    out = []',
      '    for row in rows:',
      '        if row in denied:',
      '            continue',
      '        out.append(row)',
      '    return out',
      ''
    ].join('\n');
    const typescript = [
      'export function format(names: string[]): string {',
      '  const blocked: string[] = ["spam"];',
      '  let text = "";',
      '  for (const name of names) {',
      '    if (blocked.includes(name)) continue;',
      '    text += name;',
      '  }',
      '  return text;',
      '}'
    ].join('\n');

    const files = {
      'src/Collector.java': java,
      'src/copy.c': c,
      'src/filter.py': python,
      'src/format.ts': typescript
    };
    await withTempProject(files, async (root, result) => {
      const report = await new OptimizationService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      assert.equal(report.scannedFiles, 4);
      assert.equal(report.truncated, false);
      assert.ok(report.limitations.length >= 3);
      const ruleIds = new Set(report.findings.map(finding => finding.ruleId));
      for (const expected of [
        'java-string-concat-in-loop',
        'c-strlen-in-loop-condition',
        'python-list-membership-in-loop',
        'ts-array-membership-in-loop',
        'ts-string-concat-in-loop'
      ]) {
        assert.ok(ruleIds.has(expected), `expected ${expected} in ${[...ruleIds].join(', ')}`);
      }
      for (const finding of report.findings) {
        assert.ok(finding.location.startLine >= 1);
        assert.ok(finding.evidence.length > 0);
        assert.ok(finding.explanation.length > 0);
        assert.ok(finding.assumptions.length > 0);
        assert.ok(finding.tradeoffs.length > 0);
        assert.ok(finding.documentation.length > 0);
      }
      const ts = report.findings.find(finding => finding.ruleId === 'ts-array-membership-in-loop');
      assert.equal(ts?.applyable, true, `service should keep the TS Set rewrite applyable under ${root}`);
      assert.ok(ts!.edits.some(edit => edit.replacement.includes('new Set(blocked)')));
    });
  });

  it('reports no findings for code that only resembles the patterns', async () => {
    const typescript = [
      'export function joinWords(words: string[]): string {',
      '  let text = "";',
      '  for (const word of words) {',
      '    text = text + word;',
      '  }',
      '  return text;',
      '}',
      'export function lookup(values: Set<string>): boolean {',
      '  for (const value of ["x"]) {',
      '    if (values.has(value)) return true;',
      '  }',
      '  return false;',
      '}'
    ].join('\n');
    const java = [
      'import java.util.*;',
      'class Reader {',
      '  boolean has(List<String> names, String key) {',
      '    return names.contains(key);',
      '  }',
      '}'
    ].join('\n');
    const c = [
      '#include <string.h>',
      'void copy(const char *text) {',
      '  size_t length = strlen(text);',
      '  for (size_t i = 0; i < length; ++i) {',
      '    (void)i;',
      '  }',
      '}'
    ].join('\n');
    const files = {
      'src/Join.ts': typescript,
      'src/Reader.java': java,
      'src/copy.c': c
    };
    await withTempProject(files, async (_root, result) => {
      const report = await new OptimizationService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      assert.deepEqual(
        report.findings.map(finding => finding.ruleId),
        [],
        `unexpected findings: ${report.findings.map(finding => `${finding.ruleId}@${finding.location.filePath}:${finding.location.startLine}`).join(', ')}`
      );
    });
  });

  it('skips unsupported files without inventing findings', async () => {
    await withTempProject({ 'README.md': '# nothing to analyze\n' }, async (_root, result) => {
      const report = await new OptimizationService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      assert.equal(report.findings.length, 0);
      assert.equal(report.scannedFiles, 0);
    });
  });

  it('does not treat a Java string type from another class as this class field', async () => {
    const java = [
      'import java.util.*;',
      'class Label {',
      '  String total = "";',
      '}',
      'class Counter {',
      '  int sum(List<Integer> values) {',
      '    int total = 0;',
      '    for (int value : values) {',
      '      total += value;',
      '    }',
      '    return total;',
      '  }',
      '}'
    ].join('\n');
    await withTempProject({ 'src/Counter.java': java }, async (_root, result) => {
      const report = await new OptimizationService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      assert.equal(
        report.findings.filter(finding => finding.ruleId === 'java-string-concat-in-loop').length,
        0,
        'an int local named like a String field in another class must not be flagged'
      );
    });
  });

  it('never marks the C++ pass-by-value finding applyable', async () => {
    const cpp = [
      '#include <string>',
      'std::string greet(std::string name) {',
      '  return name;',
      '}'
    ].join('\n');
    await withTempProject({ 'src/greet.cpp': cpp }, async (_root, result) => {
      const report = await new OptimizationService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      const finding = report.findings.find(entry => entry.ruleId === 'cpp-pass-large-by-value');
      assert.ok(finding, 'expected a pass-by-value suggestion');
      assert.equal(finding!.applyable, false);
      assert.equal(finding!.edits.length, 0);
      assert.ok(finding!.assumptions.some(assumption => /non-const reference|reference/.test(assumption)));
    });
  });

  it('resolves C++ string declarations in scope instead of file-wide names', async () => {
    const positive = [
      '#include <string>',
      '#include <vector>',
      'std::string join(const std::vector<std::string>& names) {',
      '  std::string result;',
      '  for (const auto& name : names) {',
      '    result += name;',
      '  }',
      '  return result;',
      '}'
    ].join('\n');
    const negative = [
      '#include <string>',
      '#include <vector>',
      'long count(std::vector<int> values) {',
      '  long total = 0;',
      '  for (int value : values) {',
      '    total += value;',
      '  }',
      '  return total;',
      '}',
      'std::string total = "declared later";'
    ].join('\n');
    await withTempProject({ 'src/join.cpp': positive, 'src/count.cpp': negative }, async (_root, result) => {
      const report = await new OptimizationService({ extensionRoot: EXTENSION_ROOT }).analyze(result);
      const concat = report.findings.filter(entry => entry.ruleId === 'cpp-string-concat-in-loop');
      assert.equal(concat.length, 1, 'only the in-scope std::string should be reported');
      assert.equal(concat[0]!.location.filePath, 'src/join.cpp');
    });
  });
});
