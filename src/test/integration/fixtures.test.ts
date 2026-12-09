import * as assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { AnalysisResult, LanguageId } from '../../analysis/model/types';
import {
  analyzeFixture,
  assertConformantGraph,
  assertRelationship,
  findNode,
  Relationship,
  unresolvedCallsTo
} from './helpers';

interface FixtureSpec {
  name: string;
  language: LanguageId;
  files: number;
  calls: Relationship[];
  imports: Relationship[];
  inheritance?: Relationship[];
  dataDependencies: Relationship[];
  externals: string[];
  /** Every external name here must be reached by an unresolved CALLS edge. */
  unresolvedExternalCalls: string[];
}

const CALLS = 'CALLS' as const;
const IMPORTS = 'IMPORTS' as const;
const INHERITS = 'INHERITS' as const;
const DATA_DEPENDENCY = 'DATA_DEPENDENCY' as const;

const SPECS: FixtureSpec[] = [
  {
    name: 'typescript-basic',
    language: 'typescript',
    files: 4,
    calls: [
      { from: { name: 'tax', kind: 'function', file: 'pricing.ts' }, to: { name: 'subtotal' }, type: CALLS },
      { from: { name: 'total', kind: 'function', file: 'pricing.ts' }, to: { name: 'subtotal' }, type: CALLS },
      { from: { name: 'total', kind: 'function', file: 'pricing.ts' }, to: { name: 'tax' }, type: CALLS },
      { from: { name: 'calculate', kind: 'method' }, to: { name: 'total' }, type: CALLS },
      { from: { name: 'summarize', kind: 'method' }, to: { name: 'calculate' }, type: CALLS },
      { from: { name: 'main', kind: 'function', file: 'main.ts' }, to: { name: 'summarize', kind: 'method' }, type: CALLS }
    ],
    imports: [
      { from: { name: 'pricing.ts' }, to: { name: 'models.ts' }, type: IMPORTS },
      { from: { name: 'service.ts' }, to: { name: 'models.ts' }, type: IMPORTS },
      { from: { name: 'service.ts' }, to: { name: 'pricing.ts' }, type: IMPORTS },
      { from: { name: 'main.ts' }, to: { name: 'models.ts' }, type: IMPORTS },
      { from: { name: 'main.ts' }, to: { name: 'service.ts' }, type: IMPORTS }
    ],
    dataDependencies: [
      {
        from: { name: 'amount', kind: 'field', file: 'models.ts' },
        to: { name: 'subtotal', kind: 'function' },
        type: DATA_DEPENDENCY
      }
    ],
    externals: ['log'],
    unresolvedExternalCalls: ['log']
  },
  {
    name: 'javascript-basic',
    language: 'javascript',
    files: 3,
    calls: [
      {
        from: { name: 'buildQuote', kind: 'method', file: 'service.js' },
        to: { name: 'circleArea', kind: 'function', file: 'math.js' },
        type: CALLS
      },
      {
        from: { name: 'buildQuote', kind: 'method', file: 'service.js' },
        to: { name: 'squareArea', kind: 'function', file: 'math.js' },
        type: CALLS
      },
      {
        from: { name: 'main', kind: 'function', file: 'main.js' },
        to: { name: 'PricingService', kind: 'class', file: 'service.js' },
        type: CALLS
      },
      {
        from: { name: 'main', kind: 'function', file: 'main.js' },
        to: { name: 'buildQuote', kind: 'method' },
        type: CALLS
      },
      {
        from: { name: 'main', kind: 'function', file: 'main.js' },
        to: { name: 'summarize', kind: 'function', file: 'service.js' },
        type: CALLS
      }
    ],
    imports: [
      { from: { name: 'service.js' }, to: { name: 'math.js' }, type: IMPORTS },
      { from: { name: 'main.js' }, to: { name: 'service.js' }, type: IMPORTS }
    ],
    dataDependencies: [
      {
        from: { name: 'circleArea', kind: 'function', file: 'math.js' },
        to: { name: 'exact', kind: 'variable', file: 'service.js' },
        type: DATA_DEPENDENCY
      }
    ],
    externals: ['log'],
    unresolvedExternalCalls: ['log']
  },
  {
    name: 'python-basic',
    language: 'python',
    files: 4,
    calls: [
      {
        from: { name: 'scaled_area', kind: 'function', file: 'geometry.py' },
        to: { name: 'circle_area', kind: 'function', file: 'geometry.py' },
        type: CALLS
      },
      {
        from: { name: 'area', kind: 'method', file: 'shapes.py' },
        to: { name: 'circle_area', kind: 'function', file: 'geometry.py' },
        type: CALLS
      },
      {
        from: { name: 'build_report', kind: 'method', file: 'service.py' },
        to: { name: 'Circle', kind: 'class', file: 'shapes.py' },
        type: CALLS
      },
      {
        from: { name: 'build_report', kind: 'method', file: 'service.py' },
        to: { name: 'square_area', kind: 'function', file: 'geometry.py' },
        type: CALLS
      },
      {
        from: { name: 'build_report', kind: 'method', file: 'service.py' },
        to: { name: 'scaled_area', kind: 'function', file: 'geometry.py' },
        type: CALLS
      },
      {
        from: { name: 'run', kind: 'function', file: 'main.py' },
        to: { name: 'ReportService', kind: 'class', file: 'service.py' },
        type: CALLS
      },
      {
        from: { name: 'run', kind: 'function', file: 'main.py' },
        to: { name: 'build_report', kind: 'method', file: 'service.py' },
        type: CALLS,
        confidence: 'inferred'
      }
    ],
    imports: [
      { from: { name: 'main.py' }, to: { name: 'service.py' }, type: IMPORTS },
      { from: { name: 'service.py' }, to: { name: 'geometry.py' }, type: IMPORTS },
      { from: { name: 'service.py' }, to: { name: 'shapes.py' }, type: IMPORTS },
      { from: { name: 'shapes.py' }, to: { name: 'geometry.py' }, type: IMPORTS }
    ],
    inheritance: [
      {
        from: { name: 'Circle', kind: 'class', file: 'shapes.py' },
        to: { name: 'Shape', kind: 'class', file: 'shapes.py' },
        type: INHERITS
      }
    ],
    dataDependencies: [
      {
        from: { name: 'side', kind: 'parameter', file: 'geometry.py' },
        to: { name: 'square_area', kind: 'function', file: 'geometry.py' },
        type: DATA_DEPENDENCY
      }
    ],
    externals: ['print', 'str', 'super'],
    unresolvedExternalCalls: ['print', 'str', 'super']
  },
  {
    name: 'java-basic',
    language: 'java',
    files: 5,
    calls: [
      {
        from: { name: 'main', kind: 'method', file: 'Main.java' },
        to: { name: 'ReportService', kind: 'class', file: 'ReportService.java' },
        type: CALLS
      },
      {
        from: { name: 'main', kind: 'method', file: 'Main.java' },
        to: { name: 'buildReport', kind: 'method' },
        type: CALLS
      },
      {
        from: { name: 'buildReport', kind: 'method' },
        to: { name: 'Circle', kind: 'class', file: 'Circle.java' },
        type: CALLS
      },
      {
        from: { name: 'buildReport', kind: 'method' },
        to: { name: 'area', kind: 'method', file: 'Circle.java' },
        type: CALLS
      },
      {
        from: { name: 'buildReport', kind: 'method' },
        to: { name: 'scaledArea', kind: 'method', file: 'Shape.java' },
        type: CALLS
      },
      {
        from: { name: 'buildReport', kind: 'method' },
        to: { name: 'squareArea', kind: 'method', file: 'GeometryUtils.java' },
        type: CALLS
      },
      {
        from: { name: 'area', kind: 'method', file: 'Circle.java' },
        to: { name: 'circleArea', kind: 'method', file: 'GeometryUtils.java' },
        type: CALLS
      },
      {
        from: { name: 'scaledArea', kind: 'method', file: 'Shape.java' },
        to: { name: 'area', kind: 'method', file: 'Shape.java' },
        type: CALLS
      }
    ],
    imports: [
      { from: { name: 'Main.java' }, to: { name: 'ReportService.java' }, type: IMPORTS },
      { from: { name: 'ReportService.java' }, to: { name: 'Circle.java' }, type: IMPORTS },
      { from: { name: 'ReportService.java' }, to: { name: 'GeometryUtils.java' }, type: IMPORTS }
    ],
    inheritance: [
      {
        from: { name: 'Circle', kind: 'class', file: 'Circle.java' },
        to: { name: 'Shape', kind: 'class', file: 'Shape.java' },
        type: INHERITS
      }
    ],
    dataDependencies: [
      {
        from: { name: 'area', kind: 'method', file: 'Shape.java' },
        to: { name: 'scaledArea', kind: 'method', file: 'Shape.java' },
        type: DATA_DEPENDENCY
      }
    ],
    externals: ['System.out.println', 'String.format'],
    unresolvedExternalCalls: ['System.out.println', 'String.format']
  },
  {
    name: 'c-basic',
    language: 'c',
    files: 5,
    calls: [
      {
        from: { name: 'main', kind: 'function', file: 'main.c' },
        to: { name: 'report_area', kind: 'function', file: 'service.c' },
        type: CALLS
      },
      {
        from: { name: 'report_area', kind: 'function' },
        to: { name: 'circle_area', kind: 'function', file: 'geometry.c' },
        type: CALLS
      },
      {
        from: { name: 'report_area', kind: 'function' },
        to: { name: 'square_area', kind: 'function', file: 'geometry.c' },
        type: CALLS
      }
    ],
    imports: [
      { from: { name: 'geometry.c' }, to: { name: 'geometry.h' }, type: IMPORTS },
      { from: { name: 'main.c' }, to: { name: 'service.h' }, type: IMPORTS },
      { from: { name: 'service.c' }, to: { name: 'service.h' }, type: IMPORTS },
      { from: { name: 'service.c' }, to: { name: 'geometry.h' }, type: IMPORTS }
    ],
    dataDependencies: [
      {
        from: { name: 'circle_area', kind: 'function', file: 'geometry.c' },
        to: { name: 'exact', kind: 'variable', file: 'service.c' },
        type: DATA_DEPENDENCY
      }
    ],
    externals: ['printf'],
    unresolvedExternalCalls: ['printf']
  },
  {
    name: 'cpp-basic',
    language: 'cpp',
    files: 7,
    calls: [
      {
        from: { name: 'main', kind: 'function', file: 'main.cpp' },
        to: { name: 'ReportService', kind: 'class', file: 'service.hpp' },
        type: CALLS
      },
      {
        from: { name: 'main', kind: 'function', file: 'main.cpp' },
        to: { name: 'build_report', kind: 'method', file: 'service.cpp' },
        type: CALLS
      },
      {
        from: { name: 'build_report', kind: 'method' },
        to: { name: 'Circle', kind: 'class', file: 'shapes.hpp' },
        type: CALLS
      },
      {
        from: { name: 'build_report', kind: 'method' },
        to: { name: 'area', kind: 'method', file: 'shapes.cpp', line: 17 },
        type: CALLS
      },
      {
        from: { name: 'build_report', kind: 'method' },
        to: { name: 'square_area', kind: 'function', file: 'geometry.cpp' },
        type: CALLS
      },
      {
        from: { name: 'area', kind: 'method', file: 'shapes.cpp', line: 17 },
        to: { name: 'circle_area', kind: 'function', file: 'geometry.cpp' },
        type: CALLS
      },
      {
        from: { name: 'scaled_area', kind: 'method', file: 'shapes.cpp' },
        to: { name: 'area', kind: 'method', file: 'shapes.cpp', line: 7 },
        type: CALLS
      }
    ],
    imports: [
      { from: { name: 'geometry.cpp' }, to: { name: 'geometry.hpp' }, type: IMPORTS },
      { from: { name: 'main.cpp' }, to: { name: 'service.hpp' }, type: IMPORTS },
      { from: { name: 'service.cpp' }, to: { name: 'service.hpp' }, type: IMPORTS },
      { from: { name: 'service.cpp' }, to: { name: 'geometry.hpp' }, type: IMPORTS },
      { from: { name: 'service.hpp' }, to: { name: 'shapes.hpp' }, type: IMPORTS },
      { from: { name: 'shapes.cpp' }, to: { name: 'shapes.hpp' }, type: IMPORTS },
      { from: { name: 'shapes.hpp' }, to: { name: 'geometry.hpp' }, type: IMPORTS }
    ],
    inheritance: [
      {
        from: { name: 'Circle', kind: 'class', file: 'shapes.hpp' },
        to: { name: 'Shape', kind: 'class', file: 'shapes.hpp' },
        type: INHERITS,
        confidence: 'inferred'
      }
    ],
    dataDependencies: [
      {
        from: { name: 'square_area', kind: 'function', file: 'geometry.cpp' },
        to: { name: 'square', kind: 'variable', file: 'service.cpp' },
        type: DATA_DEPENDENCY
      }
    ],
    externals: ['std::printf'],
    unresolvedExternalCalls: ['std::printf']
  }
];

for (const spec of SPECS) {
  describe(`${spec.name} adapter conformance`, () => {
    let result: AnalysisResult;

    before(async () => {
      result = await analyzeFixture(spec.name);
    });

    it('analyzes every source file exactly once', () => {
      assert.equal(result.filesAnalyzed, spec.files);
      assert.deepEqual(result.languages, [spec.language]);
      assert.equal(result.language, spec.language);
      const fileNodes = result.nodes.filter(node => node.kind === 'file');
      assert.equal(fileNodes.length, spec.files);
      assert.equal(new Set(fileNodes.map(node => node.filePath)).size, spec.files);
    });

    it('emits a self-consistent graph', () => {
      assertConformantGraph(result);
    });

    it('resolves the expected CALLS edges caller -> callee', () => {
      for (const relationship of spec.calls) {
        assertRelationship(result, relationship);
      }
    });

    it('records IMPORTS between files', () => {
      const importEdges = spec.imports.map(relationship => assertRelationship(result, relationship));
      for (const edge of importEdges) {
        const source = result.nodes.find(node => node.id === edge.source);
        const target = result.nodes.find(node => node.id === edge.target);
        assert.equal(source?.kind, 'file', `${edge.id} source should be a file node`);
        assert.equal(target?.kind, 'file', `${edge.id} target should be a file node`);
      }
    });

    if (spec.inheritance) {
      it('records INHERITS from subclass to superclass', () => {
        for (const relationship of spec.inheritance!) {
          assertRelationship(result, relationship);
        }
      });
    }

    it('records DATA_DEPENDENCY definition -> use', () => {
      for (const relationship of spec.dataDependencies) {
        assertRelationship(result, relationship);
      }
    });

    it('marks out-of-project calls as unresolved external relationships', () => {
      for (const name of spec.externals) {
        const node = result.nodes.find(candidate => candidate.external && candidate.name === name);
        assert.ok(node, `expected external node ${name}`);
        assert.equal(node!.external, true);
      }
      for (const name of spec.unresolvedExternalCalls) {
        unresolvedCallsTo(result, name);
      }
    });

    it('does not silently drop files it discovered', () => {
      const trackedFiles = new Set(
        result.nodes.filter(node => node.kind === 'file').map(node => node.filePath)
      );
      const discovered = new Set(
        result.nodes
          .filter(node => !node.external && node.kind !== 'file')
          .map(node => node.filePath)
      );
      for (const filePath of discovered) {
        assert.ok(trackedFiles.has(filePath), `no file node for analyzed source ${filePath}`);
      }
    });
  });
}

describe('fixture ground truth is reachable from the entry point', () => {
  it('finds a caller chain from the TypeScript entry point to pricing helpers', async () => {
    const result = await analyzeFixture('typescript-basic');
    const entry = findNode(result, { name: 'main', kind: 'function', file: 'main.ts' });
    const reachable = new Set<string>([entry.id]);
    let frontier = [entry.id];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const edge of result.edges) {
        if (edge.type !== 'CALLS' || !frontier.includes(edge.source)) continue;
        if (reachable.has(edge.target)) continue;
        reachable.add(edge.target);
        next.push(edge.target);
      }
      frontier = next;
    }
    const names = result.nodes.filter(node => reachable.has(node.id)).map(node => node.name);
    assert.ok(names.includes('subtotal'), `expected subtotal reachable, saw ${names.join(', ')}`);
    assert.ok(names.includes('tax'), 'expected tax reachable');
  });
});
