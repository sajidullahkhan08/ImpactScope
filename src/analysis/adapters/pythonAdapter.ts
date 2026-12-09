import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  EDGE_TYPES,
  EdgeType,
  LANGUAGE_LABELS,
  LanguageCapabilities,
  NodeKind,
  AnalysisDiagnostic,
  AnalysisEdge,
  AnalysisNode,
  Confidence,
  SourceLocation
} from '../model/types';
import { AdapterOptions, AdapterResult, LanguageAnalyzer } from './types';
import {
  PythonInterpreter,
  describeInterpreter,
  isWindowsStoreStub,
  pythonInterpreterCandidates,
  pythonSpawnCwd
} from '../pythonInterpreter';

const PYTHON_EXTENSIONS = ['.py', '.pyw'] as const;
const BRIDGE_TIMEOUT_MS = 180_000;

const DEFAULT_CAPABILITIES: LanguageCapabilities = {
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

const KNOWN_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  'project',
  'file',
  'module',
  'namespace',
  'class',
  'interface',
  'struct',
  'enum',
  'type',
  'function',
  'method',
  'constructor',
  'variable',
  'parameter',
  'field',
  'statement',
  'expression',
  'unknown'
]);

const KNOWN_EDGES: ReadonlySet<EdgeType> = new Set<EdgeType>(EDGE_TYPES);

function isConfidence(value: unknown): value is Confidence {
  return value === 'resolved' || value === 'inferred' || value === 'unresolved';
}

function resolveBridgePath(options: AdapterOptions): string {
  const candidates = [
    options.extensionRoot ? path.join(options.extensionRoot, 'python', 'analyzer.py') : undefined,
    path.resolve(__dirname, '..', '..', '..', 'python', 'analyzer.py'),
    path.resolve(__dirname, '..', '..', '..', '..', 'python', 'analyzer.py')
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Python analysis bridge not found. Looked for: ${candidates.join(', ')}`
  );
}

interface BridgeNode {
  id: string;
  name: string;
  kind: string;
  language?: string;
  filePath?: string;
  scope?: string;
  location?: Partial<SourceLocation>;
  external?: boolean;
  metadata?: Record<string, string>;
}

interface BridgeEdge {
  id: string;
  source: string;
  target: string;
  type: string;
  confidence?: string;
  location?: Partial<SourceLocation>;
  metadata?: Record<string, string>;
}

interface BridgeResponse {
  language?: string;
  filesAnalyzed?: number;
  nodes?: BridgeNode[];
  edges?: BridgeEdge[];
  capabilities?: Partial<LanguageCapabilities>;
  diagnostics?: AnalysisDiagnostic[];
  unsupported?: string[];
  droppedNodes?: number;
  droppedEdges?: number;
  error?: { code?: string; message?: string };
}

function normalizeLocation(
  location: Partial<SourceLocation> | undefined,
  filePath: string
): SourceLocation {
  const startLine = Number(location?.startLine ?? 1);
  const startColumn = Number(location?.startColumn ?? 1);
  return {
    filePath: location?.filePath || filePath,
    startLine: Number.isFinite(startLine) ? startLine : 1,
    startColumn: Number.isFinite(startColumn) ? startColumn : 1,
    endLine: Number(location?.endLine ?? startLine) || startLine,
    endColumn: Number(location?.endColumn ?? startColumn) || startColumn
  };
}

interface SpawnOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
}

function runBridge(
  interpreter: PythonInterpreter,
  bridgePath: string,
  request: unknown,
  options: AdapterOptions
): Promise<SpawnOutput> {
  return new Promise<SpawnOutput>((resolve, reject) => {
    const child = spawn(interpreter.command, [...interpreter.args, bridgePath], {
      cwd: pythonSpawnCwd(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let cancelled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, BRIDGE_TIMEOUT_MS);

    const cancelPoll = options.signal
      ? setInterval(() => {
          if (options.signal?.isCancellationRequested) {
            cancelled = true;
            child.kill();
          }
        }, 250)
      : undefined;

    const finish = (result: SpawnOutput): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (cancelPoll) {
        clearInterval(cancelPoll);
      }
      resolve(result);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (cancelPoll) {
        clearInterval(cancelPoll);
      }
      reject(error);
    });
    child.on('close', (code: number | null) => {
      finish({ stdout, stderr, exitCode: code, timedOut, cancelled });
    });
    child.stdin.on('error', () => {
      // The child may exit before consuming stdin; the close handler reports it.
    });
    child.stdin.end(JSON.stringify(request));
  });
}

export class PythonAdapter implements LanguageAnalyzer {
  readonly id = 'python' as const;
  readonly languages = ['python'] as const;
  readonly label = LANGUAGE_LABELS.python;
  readonly extensions = PYTHON_EXTENSIONS;

  supports(filePath: string): boolean {
    return PYTHON_EXTENSIONS.some(extension => filePath.toLowerCase().endsWith(extension));
  }

  async analyzeProject(options: AdapterOptions): Promise<AdapterResult> {
    const diagnostics: AnalysisDiagnostic[] = [];
    const pythonFiles = options.files.filter(file => this.supports(file));
    if (pythonFiles.length === 0) {
      return {
        language: 'python',
        filesAnalyzed: 0,
        nodes: [],
        edges: [],
        capabilities: DEFAULT_CAPABILITIES,
        diagnostics,
        unsupported: [],
        droppedNodes: 0,
        droppedEdges: 0
      };
    }

    options.onProgress?.(`Analyzing ${pythonFiles.length} Python files with CPython AST…`);
    const bridgePath = resolveBridgePath(options);
    const interpreters = pythonInterpreterCandidates(options.pythonCommand);

    let output: SpawnOutput | undefined;
    let lastError: Error | undefined;
    for (const interpreter of interpreters) {
      if (options.signal?.isCancellationRequested) {
        throw new Error('Analysis cancelled.');
      }
      try {
        const candidate = await runBridge(
          interpreter,
          bridgePath,
          {
            projectRoot: options.projectRoot,
            files: pythonFiles,
            maxNodes: options.maxNodes
          },
          options
        );
        if (!candidate.timedOut && !candidate.cancelled && isWindowsStoreStub(candidate)) {
          lastError = new Error(
            `'${describeInterpreter(interpreter)}' is the Microsoft Store alias, not an installed interpreter.`
          );
          continue;
        }
        if (
          !candidate.timedOut &&
          !candidate.cancelled &&
          candidate.exitCode !== 0 &&
          candidate.stdout.trim() === '' &&
          !/Traceback \(most recent call last\)/.test(candidate.stderr)
        ) {
          lastError = new Error(
            `'${describeInterpreter(interpreter)}' exited with code ${candidate.exitCode}: ${candidate.stderr.trim().split(/\r?\n/)[0] ?? 'no output'}`
          );
          continue;
        }
        output = candidate;
        break;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw lastError;
        }
      }
    }
    if (!output) {
      throw new Error(
        `No Python interpreter could be started (${interpreters.map(describeInterpreter).join(', ')}). ` +
          `Set IMPACTSCOPE_PYTHON to a Python 3.8+ interpreter or install Python on PATH. ${lastError?.message ?? ''}`.trim()
      );
    }
    if (output.cancelled) {
      throw new Error('Analysis cancelled.');
    }
    if (output.timedOut) {
      throw new Error(`Python analysis timed out after ${BRIDGE_TIMEOUT_MS / 1000}s.`);
    }

    for (const line of output.stderr.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      diagnostics.push({
        severity: 'info',
        message: trimmed,
        code: 'PYTHON_BRIDGE_LOG'
      });
    }

    let parsed: BridgeResponse;
    try {
      parsed = JSON.parse(output.stdout) as BridgeResponse;
    } catch {
      throw new Error(
        `Python analysis bridge returned invalid JSON (exit ${output.exitCode}). ` +
          `${output.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' ')}`.trim()
      );
    }
    if (parsed.error) {
      throw new Error(
        `Python analysis failed: ${parsed.error.code ?? 'ERROR'} — ${parsed.error.message ?? 'unknown error'}`
      );
    }

    const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
    const nodes: AnalysisNode[] = [];
    const nodeIds = new Set<string>();
    for (const node of rawNodes) {
      if (!node || typeof node.id !== 'string' || !node.id) {
        continue;
      }
      const kind: NodeKind = KNOWN_KINDS.has(node.kind as NodeKind)
        ? (node.kind as NodeKind)
        : 'unknown';
      const filePath = node.filePath ?? '';
      nodes.push({
        id: node.id,
        name: typeof node.name === 'string' && node.name ? node.name : node.id,
        kind,
        language: 'python',
        filePath,
        scope: node.scope || undefined,
        location: normalizeLocation(node.location, filePath),
        external: node.external === true,
        metadata: node.metadata ?? undefined
      });
      nodeIds.add(node.id);
    }

    const edges: AnalysisEdge[] = [];
    for (const edge of rawEdges) {
      if (
        !edge ||
        typeof edge.id !== 'string' ||
        !nodeIds.has(edge.source) ||
        !nodeIds.has(edge.target)
      ) {
        continue;
      }
      const type = KNOWN_EDGES.has(edge.type as EdgeType)
        ? (edge.type as EdgeType)
        : 'DEPENDS_ON';
      edges.push({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type,
        confidence: isConfidence(edge.confidence) ? edge.confidence : 'inferred',
        location: edge.location ? normalizeLocation(edge.location, '') : undefined,
        metadata: edge.metadata ?? undefined
      });
    }

    const capabilities: LanguageCapabilities = {
      ...DEFAULT_CAPABILITIES,
      ...(parsed.capabilities ?? {}),
      slicing: 'component',
      notes: Array.isArray(parsed.capabilities?.notes)
        ? parsed.capabilities.notes
        : DEFAULT_CAPABILITIES.notes
    };
    if (Array.isArray(parsed.diagnostics)) {
      diagnostics.push(...parsed.diagnostics);
    }
    diagnostics.push({
      severity: 'info',
      message:
        `Python analysis used the local CPython AST bridge (${pythonFiles.length} file(s)); ` +
        'no source was transmitted externally.',
      code: 'PYTHON_BRIDGE_SUMMARY'
    });

    return {
      language: 'python',
      filesAnalyzed: parsed.filesAnalyzed ?? pythonFiles.length,
      nodes,
      edges,
      capabilities,
      diagnostics,
      unsupported: Array.isArray(parsed.unsupported) ? parsed.unsupported : [],
      droppedNodes: parsed.droppedNodes ?? 0,
      droppedEdges: parsed.droppedEdges ?? 0
    };
  }
}
