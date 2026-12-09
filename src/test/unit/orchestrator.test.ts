import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { AdapterResult, LanguageAnalyzer } from '../../analysis/adapters/types';
import { LanguageCapabilities, AnalysisNode, LanguageId } from '../../analysis/model/types';
import { AnalysisOrchestrator } from '../../analysis/orchestrator';

const CAPABILITIES: LanguageCapabilities = {
  functions: true,
  methods: true,
  calls: true,
  crossFileCalls: true,
  variables: true,
  parameters: true,
  dataDependencies: true,
  controlDependencies: true,
  classes: true,
  inheritance: true,
  imports: true,
  slicing: 'component',
  notes: []
};

/** Both analyzers number their edges from 1, which used to collide on merge. */
function fakeAnalyzer(id: LanguageId, extension: string, fileName: string): LanguageAnalyzer {
  const node: AnalysisNode = {
    id: `${id}:fn`,
    name: `${id}Fn`,
    kind: 'function',
    language: id,
    filePath: fileName,
    location: { filePath: fileName, startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
    external: false,
    metadata: {}
  };
  return {
    id,
    label: id,
    extensions: [extension],
    supports(filePath: string): boolean {
      return filePath.endsWith(extension);
    },
    async analyzeProject(options): Promise<AdapterResult> {
      return {
        language: id,
        filesAnalyzed: options.files.length,
        nodes: [node],
        edges: [
          {
            id: 'e1:CALLS',
            source: node.id,
            target: node.id,
            type: 'CALLS',
            confidence: 'resolved'
          }
        ],
        capabilities: CAPABILITIES,
        diagnostics: [],
        unsupported: [],
        droppedNodes: 0,
        droppedEdges: 0
      };
    }
  };
}

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'impactscope-orchestrator-'));
  try {
    await fs.writeFile(path.join(root, 'a.ts'), 'export function tsFn(): void {}\n', 'utf8');
    await fs.writeFile(path.join(root, 'b.py'), 'def py_fn():\n    pass\n', 'utf8');
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function orchestrator(): AnalysisOrchestrator {
  return new AnalysisOrchestrator({
    analyzers: [
      fakeAnalyzer('typescript', '.ts', 'a.ts'),
      fakeAnalyzer('python', '.py', 'b.py')
    ]
  });
}

describe('orchestrator merging', () => {
  it('namespaces edge ids per analyzer so identical adapter ids survive', async () => {
    await withProject(async root => {
      const result = await orchestrator().analyze({ projectRoot: root });
      assert.equal(result.edges.length, 2);
      assert.equal(new Set(result.edges.map(edge => edge.id)).size, 2);
      assert.ok(result.edges.some(edge => edge.id.startsWith('typescript:')));
      assert.ok(result.edges.some(edge => edge.id.startsWith('python:')));
      assert.equal(result.partial?.partial, false);
    });
  });

  it('reports a truncated file discovery as a partial graph', async () => {
    await withProject(async root => {
      const result = await orchestrator().analyze({ projectRoot: root, maxFiles: 1 });
      assert.equal(result.filesAnalyzed, 1);
      assert.equal(result.partial?.partial, true);
      assert.ok(result.partial?.reasons.some(reason => reason.includes('maxFiles')));
      assert.ok(
        result.diagnostics.some(diagnostic => diagnostic.code === 'IMPACTSCOPE_FILE_LIMIT')
      );
    });
  });
});
