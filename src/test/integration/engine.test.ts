import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { before, describe, it } from 'node:test';
import { EngineClient, EngineError } from '../../analysis/engineClient';
import { AnalysisResult, IMPACT_EDGE_TYPES } from '../../analysis/model/types';
import { DependencyMetricsService } from '../../analysis/metrics/metricsService';
import { ENGINE_PATH, REPO_ROOT, analyzeFixture, findNode } from './helpers';

const engineAvailable = fs.existsSync(ENGINE_PATH);
const skipReason = engineAvailable
  ? false
  : `engine binary missing at ${ENGINE_PATH}; run npm run build:native`;

describe('native engine protocol', { skip: skipReason }, () => {
  let result: AnalysisResult;
  let client: EngineClient;
  let graph: { nodes: AnalysisResult['nodes']; edges: AnalysisResult['edges'] };
  const edgeTypes = [...IMPACT_EDGE_TYPES];

  before(async () => {
    result = await analyzeFixture('java-basic');
    graph = { nodes: result.nodes, edges: result.edges };
    client = new EngineClient({ enginePath: ENGINE_PATH, extensionRoot: REPO_ROOT, timeoutMs: 30_000 });
  });

  it('answers ping with a compatible protocol version', async () => {
    const info = await client.ping();
    assert.equal(info.protocolVersion, 1);
    assert.ok(info.engineVersion.length > 0);
    assert.equal(info.enginePath, ENGINE_PATH);
    for (const operation of [
      'ping',
      'analyze',
      'metrics',
      'traverse',
      'paths',
      'impact',
      'slice',
      'cycles',
      'reachability',
      'validate'
    ]) {
      assert.ok(info.operations.includes(operation), `engine should expose ${operation}`);
    }
  });

  it('validates the analyzed graph without problems', async () => {
    const validation = await client.validate(graph);
    assert.equal(validation.valid, true);
    assert.deepEqual(validation.problems, []);
    assert.equal(validation.stats.nodes, graph.nodes.length);
    assert.equal(validation.stats.edges, graph.edges.length);
  });

  it('reports graph statistics from analyze', async () => {
    const stats = (await client.analyze(graph)) as {
      nodes: number;
      edges: number;
      externalNodes: number;
      nodeKinds: Record<string, number>;
      topDependents: unknown[];
    };
    assert.equal(stats.nodes, graph.nodes.length);
    assert.equal(stats.edges, graph.edges.length);
    assert.equal(stats.externalNodes, 2);
    assert.ok((stats.nodeKinds.method ?? 0) >= 8);
    assert.ok(Array.isArray(stats.topDependents));
  });

  it('computes coupling, cycles, and file-level health from real graph data', async () => {
    const metrics = await client.metrics(graph);
    assert.ok(metrics.internalNodes >= 5);
    assert.ok(metrics.dependencyEdges > 0);
    assert.ok(metrics.nodes.some(node => node.fanIn > 0));
    for (const node of metrics.nodes) {
      if (node.instability !== null) {
        assert.ok(node.instability >= 0 && node.instability <= 1);
      }
    }
    assert.ok(Array.isArray(metrics.deepestChain));

    const report = await new DependencyMetricsService(client).analyze(result);
    assert.equal(report.fileCount, 5);
    assert.equal(report.files.length, 5);
    assert.ok(report.dependencyEdges > 0);
    assert.equal(report.health.components.length, 4);
    assert.equal(report.health.sufficientData, true);
    assert.ok(report.health.score >= 0 && report.health.score <= 100);
    assert.ok(report.files.every(file => file.instability === null || (file.instability >= 0 && file.instability <= 1)));
    assert.ok(report.files.some(file => file.filePath.endsWith('ReportService.java')));
    assert.ok(report.risks.length > 0);
  });

  it('separates direct and indirect impact with explanations', async () => {
    const squareArea = findNode(result, { name: 'squareArea', kind: 'method' });
    const impact = await client.impact(graph, squareArea.id, {
      edgeTypes,
      depth: 6,
      includeExplanations: true,
      maxExplanations: 20
    });
    assert.equal(impact.target.id, squareArea.id);
    assert.ok(impact.direct.every(entry => entry.direct === true));
    assert.ok(impact.indirect.every(entry => entry.direct === false));
    assert.ok(impact.direct.every(entry => entry.depth === 1));
    assert.ok(impact.indirect.every(entry => entry.depth > 1));
    const directNames = impact.direct.map(entry => entry.name);
    const indirectNames = impact.indirect.map(entry => entry.name);
    assert.ok(directNames.includes('buildReport'), `direct impact: ${directNames.join(', ')}`);
    assert.ok(indirectNames.includes('main'), `indirect impact: ${indirectNames.join(', ')}`);
    assert.equal(impact.impactedCount, impact.direct.length + impact.indirect.length);
    assert.equal(Object.keys(impact.explanations).length, impact.impactedCount);
    for (const explanation of Object.values(impact.explanations)) {
      assert.ok(explanation.nodes.length >= 2);
      assert.ok(explanation.edges.length >= 1);
      assert.ok(explanation.length >= 1);
    }
  });

  it('treats the changed element itself as the only root of impact', async () => {
    const buildReport = findNode(result, { name: 'buildReport', kind: 'method' });
    const impact = await client.impact(graph, buildReport.id, { edgeTypes });
    const all = [...impact.direct, ...impact.indirect].map(entry => entry.id);
    assert.ok(!all.includes(buildReport.id), 'the target must not appear in its own impact set');
    assert.ok(impact.direct.some(entry => entry.name === 'main'));
  });

  it('includes dependencies in a backward slice and dependents in a forward slice', async () => {
    const buildReport = findNode(result, { name: 'buildReport', kind: 'method' });
    const backward = await client.slice(graph, buildReport.id, 'backward', { edgeTypes });
    assert.equal(backward.direction, 'backward');
    assert.ok(backward.count > 0);
    const backwardNames = backward.components.map(component => component.name);
    assert.ok(backwardNames.includes('squareArea'), `backward: ${backwardNames.join(', ')}`);
    assert.ok(backwardNames.includes('circleArea'), `backward: ${backwardNames.join(', ')}`);
    assert.ok(backwardNames.includes('radius'), 'backward slice should reach the radius parameter');
    assert.ok(!backwardNames.includes('main'), 'a backward slice must not contain callers');

    const circleArea = findNode(result, { name: 'circleArea', kind: 'method' });
    const forward = await client.slice(graph, circleArea.id, 'forward', { edgeTypes });
    assert.equal(forward.direction, 'forward');
    const forwardNames = forward.components.map(component => component.name);
    assert.ok(forwardNames.includes('area'), `forward: ${forwardNames.join(', ')}`);
    assert.ok(forwardNames.includes('buildReport'), `forward: ${forwardNames.join(', ')}`);

    const main = findNode(result, { name: 'main', kind: 'method' });
    const entryForward = await client.slice(graph, main.id, 'forward', { edgeTypes });
    assert.equal(entryForward.count, 0, 'nothing in the fixture depends on the program entry point');
  });

  it('traverses incoming dependents and outgoing dependencies', async () => {
    const squareArea = findNode(result, { name: 'squareArea', kind: 'method' });
    const incoming = await client.traverse(graph, squareArea.id, {
      direction: 'incoming',
      edgeTypes,
      includeExternal: false
    });
    assert.equal(incoming.start?.id, squareArea.id);
    assert.equal(incoming.direction, 'incoming');
    const names = incoming.steps.map(step => step.name);
    assert.ok(names.includes('buildReport'), `incoming: ${names.join(', ')}`);
    assert.ok(names.includes('main'), `incoming: ${names.join(', ')}`);
    assert.ok(incoming.steps.every(step => step.depth >= 1));

    const main = findNode(result, { name: 'main', kind: 'method' });
    const outgoing = await client.traverse(graph, main.id, {
      direction: 'outgoing',
      edgeTypes,
      includeExternal: false
    });
    const outNames = outgoing.steps.map(step => step.name);
    assert.ok(outNames.includes('buildReport'));
    assert.ok(outNames.includes('ReportService'));
    assert.ok(outgoing.steps.every(step => !step.external));
  });

  it('finds dependency paths between two elements', async () => {
    const main = findNode(result, { name: 'main', kind: 'method' });
    const squareArea = findNode(result, { name: 'squareArea', kind: 'method' });
    const found = await client.paths(graph, main.id, squareArea.id, {
      edgeTypes,
      maxPaths: 5,
      maxDepth: 24
    });
    assert.ok(found.paths.length >= 1);
    assert.equal(found.truncated, false);
    const rendered = found.paths.map(path => path.nodes.map(node => node.name).join(' > '));
    assert.ok(rendered.includes('main > buildReport > squareArea'), `paths: ${rendered.join(' | ')}`);
    for (const path of found.paths) {
      assert.equal(path.nodes[0]?.id, main.id);
      assert.equal(path.nodes[path.nodes.length - 1]?.id, squareArea.id);
      assert.equal(path.length, path.edges.length);
      assert.ok(path.edges.some(edge => edge.type === 'CALLS'));
    }
  });

  it('reports no circular dependency for the acyclic fixture', async () => {
    const cycles = await client.cycles(graph);
    assert.deepEqual(cycles, []);
  });

  it('computes outgoing reachability depths', async () => {
    const main = findNode(result, { name: 'main', kind: 'method' });
    const reachable = await client.reachability(graph, main.id, {
      direction: 'outgoing',
      edgeTypes
    });
    assert.ok(reachable.length > 0, 'outgoing reachability should not be empty');
    const ids = reachable.map(entry => entry.id);
    const buildReport = findNode(result, { name: 'buildReport', kind: 'method' });
    assert.ok(ids.includes(buildReport.id));
    assert.ok(
      reachable
        .filter(entry => entry.id !== main.id)
        .every(entry => entry.depth >= 1),
      'reachable nodes other than the start must have depth >= 1'
    );
  });

  it('rejects unknown nodes with a structured error', async () => {
    await assert.rejects(
      client.impact(graph, 'missing:node', { edgeTypes }),
      (error: unknown) =>
        error instanceof EngineError &&
        error.code === 'NODE_NOT_FOUND' &&
        error.operation === 'impact'
    );
  });
});
