import test from 'node:test';
import assert from 'node:assert/strict';
import { makeNodeId, ModelBuilder, nodeDepth, projectRelative, toPosix, toSummary } from '../../analysis/model/builder';

test('toPosix normalizes Windows separators', () => {
  assert.equal(toPosix('src\\analysis\\files.ts'), 'src/analysis/files.ts');
  assert.equal(toPosix('src/analysis/files.ts'), 'src/analysis/files.ts');
});

test('projectRelative produces forward-slash relative paths', () => {
  const relative = projectRelative('D:\\work\\demo', 'D:\\work\\demo\\src\\main.ts');
  assert.equal(relative, 'src/main.ts');
});

test('makeNodeId is deterministic and includes position', () => {
  const first = makeNodeId('java', 'method', 'src/A.java', 'run', 10, 5);
  const second = makeNodeId('java', 'method', 'src/A.java', 'run', 10, 5);
  assert.equal(first, second);
  assert.equal(first, 'java:method:src/A.java#run@10:5');
  assert.notEqual(first, makeNodeId('java', 'method', 'src/A.java', 'run', 11, 5));
});

test('ModelBuilder deduplicates nodes and merges duplicate edges', () => {
  const builder = new ModelBuilder();
  const file = builder.addFileNode('typescript', 'src/main.ts');
  assert.ok(file);

  const node = builder.addNode({
    name: 'run',
    kind: 'function',
    language: 'typescript',
    filePath: 'src/main.ts',
    location: { filePath: 'src/main.ts', startLine: 1, startColumn: 1, endLine: 2, endColumn: 2 }
  });
  assert.ok(node);
  const duplicate = builder.addNode({
    name: 'run',
    kind: 'function',
    language: 'typescript',
    filePath: 'src/main.ts',
    location: { filePath: 'src/main.ts', startLine: 1, startColumn: 1, endLine: 2, endColumn: 2 }
  });
  assert.equal(duplicate?.id, node?.id);
  assert.equal(builder.nodeCount(), 2);

  const edge = builder.addEdge({ source: node!.id, target: file!.id, type: 'CONTAINS', confidence: 'inferred' });
  assert.ok(edge);
  const merged = builder.addEdge({ source: node!.id, target: file!.id, type: 'CONTAINS', confidence: 'resolved' });
  assert.equal(merged?.id, edge?.id);
  assert.equal(merged?.confidence, 'resolved');
  assert.equal(merged?.metadata?.occurrences, '2');
  assert.equal(builder.edgeCount(), 1);
});

test('ModelBuilder refuses edges whose endpoints do not exist', () => {
  const builder = new ModelBuilder();
  const node = builder.addNode({
    name: 'run',
    kind: 'function',
    language: 'python',
    filePath: 'app.py',
    location: { filePath: 'app.py', startLine: 1, startColumn: 1, endLine: 1, endColumn: 5 }
  });
  assert.ok(node);
  assert.equal(builder.addEdge({ source: node!.id, target: 'missing', type: 'CALLS' }), undefined);
  assert.equal(builder.edgeCount(), 0);
});

test('external nodes are reused by language and name', () => {
  const builder = new ModelBuilder();
  const first = builder.externalNode('java', 'System.out.println');
  const second = builder.externalNode('java', 'System.out.println');
  const other = builder.externalNode('cpp', 'System.out.println');
  assert.equal(first?.id, second?.id);
  assert.notEqual(first?.id, other?.id);
  assert.equal(first?.external, true);
});

test('finalize enforces node and edge budgets', () => {
  const builder = new ModelBuilder();
  const nodes = [] as string[];
  for (let index = 0; index < 5; index += 1) {
    const node = builder.addNode({
      name: `fn${index}`,
      kind: 'function',
      language: 'typescript',
      filePath: 'src/a.ts',
      location: { filePath: 'src/a.ts', startLine: index + 1, startColumn: 1, endLine: index + 1, endColumn: 2 }
    });
    nodes.push(node!.id);
  }
  builder.addEdge({ source: nodes[0]!, target: nodes[1]!, type: 'CALLS' });
  builder.addEdge({ source: nodes[1]!, target: nodes[2]!, type: 'CALLS' });
  const limited = builder.finalize({ maxNodes: 3, maxEdges: 1 });
  assert.equal(limited.nodes.length, 3);
  assert.equal(limited.edges.length, 1);
  assert.equal(limited.droppedNodes, 2);
  assert.equal(limited.droppedEdges, 1);
});

test('toSummary copies positions and defaults metadata', () => {
  const node = {
    id: 'ts:function:a.ts#run@1:1',
    name: 'run',
    kind: 'function' as const,
    language: 'typescript' as const,
    filePath: 'a.ts',
    scope: 'module',
    location: { filePath: 'a.ts', startLine: 1, startColumn: 1, endLine: 3, endColumn: 2 }
  };
  const summary = toSummary(node as never);
  assert.equal(summary.startLine, 1);
  assert.equal(summary.endColumn, 2);
  assert.deepEqual(summary.metadata, {});
  assert.equal(summary.external, false);
  assert.ok(nodeDepth(node as never, { line: 1, character: 1 }) > 0);
});
