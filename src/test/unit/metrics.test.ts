import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  assembleDependencyReport,
  buildComponentGraph,
  buildFileGraph,
  computeHealth,
  groupExternalDependencies,
  readPackageDeclarations
} from '../../analysis/metrics/dependencyReport';
import { DependencyMetricNode, DependencyMetrics } from '../../analysis/metrics/types';
import { AnalysisNode, AnalysisResult, EdgeType, LanguageId, NodeSummary } from '../../analysis/model/types';

function node(
  id: string,
  kind: AnalysisNode['kind'],
  filePath: string,
  language: LanguageId = 'typescript',
  external = false
): AnalysisNode {
  return {
    id,
    name: id,
    kind,
    language,
    filePath,
    location: { filePath, startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
    external,
    metadata: {}
  };
}

function summaryOf(entry: AnalysisNode): NodeSummary {
  return {
    id: entry.id,
    name: entry.name,
    kind: entry.kind,
    language: entry.language,
    filePath: entry.filePath,
    startLine: entry.location.startLine,
    startColumn: entry.location.startColumn,
    endLine: entry.location.endLine,
    endColumn: entry.location.endColumn,
    external: entry.external === true,
    metadata: entry.metadata ?? {}
  };
}

function metricOf(
  entry: AnalysisNode,
  values: Partial<DependencyMetricNode> = {}
): DependencyMetricNode {
  return {
    ...summaryOf(entry),
    fanIn: 0,
    fanOut: 0,
    afferent: 0,
    efferent: 0,
    externalIncoming: 0,
    externalOutgoing: 0,
    component: -1,
    instability: null,
    ...values
  };
}

function resultWith(nodes: AnalysisNode[], edges: Array<[string, string, EdgeType]>): AnalysisResult {  return {
    schemaVersion: 1,
    projectRoot: '/project',
    language: 'typescript',
    languages: ['typescript'],
    generatedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 1,
    filesAnalyzed: 3,
    nodes,
    edges: edges.map(([source, target, type], index) => ({
      id: `e${index}`,
      source,
      target,
      type,
      confidence: 'resolved'
    })),
    capabilities: {},
    diagnostics: [],
    unsupported: []
  };
}

function metrics(overrides: Partial<DependencyMetrics> = {}): DependencyMetrics {
  return {
    nodes: [],
    cycles: [],
    cycleCount: 0,
    cyclicNodes: 0,
    cyclesTruncated: false,
    maxDependencyDepth: 0,
    deepestChain: [],
    internalNodes: 0,
    externalNodes: 0,
    dependencyEdges: 0,
    averageFanIn: 0,
    averageFanOut: 0,
    edgeTypes: [],
    ...overrides
  };
}

describe('dependency report', () => {
  it('collapses symbol edges into a deduplicated file graph', () => {
    const nodes = [
      node('file:a.ts', 'file', 'a.ts'),
      node('file:b.ts', 'file', 'b.ts'),
      node('f1', 'function', 'a.ts'),
      node('f2', 'function', 'b.ts'),
      node('ext', 'function', '', 'typescript', true)
    ];
    const result = resultWith(nodes, [
      ['f1', 'f2', 'CALLS'],
      ['f1', 'f2', 'REFERENCES'],
      ['f1', 'f1', 'CALLS'],
      ['f1', 'ext', 'CALLS'],
      ['f1', 'f2', 'DATA_DEPENDENCY']
    ]);
    const graph = buildFileGraph(result);
    assert.equal(graph.nodes.length, 2);
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0]?.source, 'file:a.ts');
    assert.equal(graph.edges[0]?.target, 'file:b.ts');
  });

  it('keeps architectural components and drops variables from symbol coupling', () => {
    const nodes = [
      node('file:a.ts', 'file', 'a.ts'),
      node('f1', 'function', 'a.ts'),
      node('v1', 'variable', 'a.ts'),
      node('c1', 'class', 'a.ts')
    ];
    const result = resultWith(nodes, [
      ['f1', 'v1', 'REFERENCES'],
      ['f1', 'c1', 'CALLS']
    ]);
    const graph = buildComponentGraph(result);
    assert.deepEqual(graph.nodes.map(entry => entry.id).sort(), ['c1', 'f1']);
    assert.equal(graph.edges.length, 1);
    assert.equal(graph.edges[0]?.target, 'c1');
  });

  it('computes a transparent weighted health score', () => {
    const health = computeHealth(
      metrics({
        internalNodes: 5,
        dependencyEdges: 8,
        averageFanOut: 2,
        maxDependencyDepth: 5,
        nodes: [
          metricOf(node('a', 'file', 'a'), { fanIn: 2, fanOut: 2, afferent: 2, efferent: 2, component: 0, instability: 0.5 }),
          metricOf(node('b', 'file', 'b'), { component: 1 })
        ]
      }),
      5,
      8
    );
    assert.equal(health.score, 69);
    assert.equal(health.grade, 'fair');
    assert.equal(health.sufficientData, true);
    assert.equal(health.components.length, 4);
    const concentration = health.components.find(component => component.key === 'concentration');
    assert.equal(concentration?.score, 0, 'one file holds all observed fan-in');
    assert.ok(health.components.every(component => component.score >= 0 && component.score <= 100));
    assert.ok(health.methodology.includes('35%'));
  });

  it('normalizes fan-in concentration so graph scale does not move the score', () => {
    const concentrationScore = (health: ReturnType<typeof computeHealth>): number =>
      health.components.find(component => component.key === 'concentration')!.score;
    const small = computeHealth(
      metrics({
        internalNodes: 3,
        dependencyEdges: 4,
        averageFanIn: 1.33,
        averageFanOut: 1.33,
        maxDependencyDepth: 1,
        nodes: [
          metricOf(node('hub', 'file', 'hub'), { fanIn: 2 }),
          metricOf(node('a', 'file', 'a'), { fanIn: 1 }),
          metricOf(node('b', 'file', 'b'), { fanIn: 1 })
        ]
      }),
      3,
      4
    );
    const large = computeHealth(
      metrics({
        internalNodes: 5,
        dependencyEdges: 8,
        averageFanIn: 1.6,
        averageFanOut: 1.6,
        maxDependencyDepth: 1,
        nodes: [
          metricOf(node('hub', 'file', 'hub'), { fanIn: 4 }),
          metricOf(node('a', 'file', 'a'), { fanIn: 1 }),
          metricOf(node('b', 'file', 'b'), { fanIn: 1 }),
          metricOf(node('c', 'file', 'c'), { fanIn: 1 }),
          metricOf(node('d', 'file', 'd'), { fanIn: 1 })
        ]
      }),
      5,
      8
    );
    assert.equal(concentrationScore(small), 50);
    assert.equal(concentrationScore(large), 50, 'the same fan-in share must score the same at any size');
  });

  it('flags circular dependencies with evidence', () => {
    const cycleNodes = [node('a', 'file', 'a.ts'), node('b', 'file', 'b.ts')];
    const cycleSummaries = cycleNodes.map(summaryOf);
    const cycleMetrics = metrics({
      internalNodes: 2,
      dependencyEdges: 2,
      cycleCount: 1,
      cycles: [{ component: 0, size: 2, nodes: cycleSummaries }],
      nodes: [
        metricOf(cycleNodes[0]!, { fanIn: 1, fanOut: 1, afferent: 1, efferent: 1, component: 0, instability: 0.5 }),
        metricOf(cycleNodes[1]!, { fanIn: 1, fanOut: 1, afferent: 1, efferent: 1, component: 0, instability: 0.5 })
      ]
    });
    const health = computeHealth(cycleMetrics, 2, 2);
    const report = assembleDependencyReport(
      resultWith(cycleNodes, [['a', 'b', 'CALLS'], ['b', 'a', 'CALLS']]),
      cycleMetrics,
      metrics(),
      { present: false, runtime: [], build: [], observedSpecifiers: new Set(), observedPackages: new Set() },
      []
    );
    assert.equal(report.cycleCount, 1);
    assert.ok(report.risks.some(risk => risk.id === 'circular-dependencies' && risk.evidence.length > 0));
    assert.ok(health.components.find(component => component.key === 'cycles')!.score < 100);
  });

  it('groups external symbols by distinct dependent count', () => {
    const nodes = [
      node('f1', 'function', 'a.ts'),
      node('f2', 'function', 'b.ts'),
      node('ext', 'function', '', 'typescript', true)
    ];
    const result = resultWith(nodes, [
      ['f1', 'ext', 'CALLS'],
      ['f2', 'ext', 'CALLS']
    ]);
    const groups = groupExternalDependencies(result, {
      present: false,
      runtime: [],
      build: [],
      observedSpecifiers: new Set(),
      observedPackages: new Set()
    });
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.occurrences, 2);
    assert.equal(groups[0]?.classification, 'unclassified');
  });

  it('detects declared packages that have no static import', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-metrics-'));
    try {
      await fs.writeFile(
        path.join(directory, 'package.json'),
        JSON.stringify({ dependencies: { react: '^19.0.0', 'left-pad': '^1.0.0' }, devDependencies: { typescript: '^5.0.0' } })
      );
      await fs.mkdir(path.join(directory, 'src'));
      await fs.writeFile(
        path.join(directory, 'src', 'app.ts'),
        "import React from 'react';\nimport path from 'node:path';\n"
      );
      const result = resultWith([node('file:src/app.ts', 'file', 'src/app.ts')], []);
      result.projectRoot = directory;
      const declarations = await readPackageDeclarations(directory, result);
      assert.equal(declarations.present, true);
      assert.equal(declarations.runtime.find(entry => entry.name === 'react')?.observed, true);
      assert.equal(declarations.runtime.find(entry => entry.name === 'left-pad')?.observed, false);
      assert.equal(declarations.build.find(entry => entry.name === 'typescript')?.observed, false);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
