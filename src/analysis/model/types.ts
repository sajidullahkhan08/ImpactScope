/**
 * Language-independent dependency model shared by every adapter and by the
 * native graph engine protocol.
 *
 * Direction conventions (also documented in ARCHITECTURE.md):
 *   CALLS              caller -> callee
 *   REFERENCES         referencing element -> referenced element
 *   USES               using function/method -> variable/parameter it reads
 *   DEFINES            defining element -> entity it defines
 *   DATA_DEPENDENCY    definition -> dependent use
 *   CONTROL_DEPENDENCY controlling variable -> dependent assignment/call
 *   IMPORTS            importing file -> imported file
 *   EXPORTS            exporting file -> exported symbol
 *   INHERITS           subclass -> superclass
 *   IMPLEMENTS         class -> interface
 *   COMPOSES           container -> composed member type
 *   CONTAINS           file/class/function -> nested element
 *   DEPENDS_ON         generic fallback, used sparingly
 */

export const SCHEMA_VERSION = 1 as const;

export type LanguageId =
  | 'c'
  | 'cpp'
  | 'python'
  | 'java'
  | 'javascript'
  | 'typescript';

export const LANGUAGE_LABELS: Record<LanguageId, string> = {
  c: 'C',
  cpp: 'C++',
  python: 'Python',
  java: 'Java',
  javascript: 'JavaScript',
  typescript: 'TypeScript'
};

export type NodeKind =
  | 'project'
  | 'file'
  | 'module'
  | 'namespace'
  | 'class'
  | 'interface'
  | 'struct'
  | 'enum'
  | 'type'
  | 'function'
  | 'method'
  | 'constructor'
  | 'variable'
  | 'parameter'
  | 'field'
  | 'statement'
  | 'expression'
  | 'unknown';

export type EdgeType =
  | 'CALLS'
  | 'REFERENCES'
  | 'DEFINES'
  | 'USES'
  | 'DATA_DEPENDENCY'
  | 'CONTROL_DEPENDENCY'
  | 'IMPORTS'
  | 'EXPORTS'
  | 'INHERITS'
  | 'IMPLEMENTS'
  | 'COMPOSES'
  | 'CONTAINS'
  | 'DEPENDS_ON';

export const EDGE_TYPES: readonly EdgeType[] = [
  'CALLS',
  'REFERENCES',
  'DEFINES',
  'USES',
  'DATA_DEPENDENCY',
  'CONTROL_DEPENDENCY',
  'IMPORTS',
  'EXPORTS',
  'INHERITS',
  'IMPLEMENTS',
  'COMPOSES',
  'CONTAINS',
  'DEPENDS_ON'
];

export const IMPACT_EDGE_TYPES: readonly EdgeType[] = [
  'CALLS',
  'REFERENCES',
  'USES',
  'DATA_DEPENDENCY',
  'CONTROL_DEPENDENCY',
  'INHERITS',
  'IMPLEMENTS',
  'COMPOSES',
  'IMPORTS',
  'DEPENDS_ON'
];

export const SLICE_EDGE_TYPES: readonly EdgeType[] = [
  'DATA_DEPENDENCY',
  'CONTROL_DEPENDENCY'
];

// Architectural coupling uses relationships between code components. Statement
// level data/control edges and USES edges (which target variables) are excluded
// so variable fan-in cannot masquerade as architectural coupling.
export const COUPLING_EDGE_TYPES: readonly EdgeType[] = [
  'CALLS',
  'REFERENCES',
  'INHERITS',
  'IMPLEMENTS',
  'COMPOSES',
  'IMPORTS',
  'DEPENDS_ON'
];

export const COMPONENT_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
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
  'constructor'
]);

export type Confidence = 'resolved' | 'inferred' | 'unresolved';

export interface SourceLocation {
  filePath: string;
  /** 1-based line, 1-based column. */
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface AnalysisNode {
  id: string;
  name: string;
  kind: NodeKind;
  language: LanguageId;
  filePath: string;
  scope?: string;
  location: SourceLocation;
  external?: boolean;
  metadata?: Record<string, string>;
}

export interface AnalysisEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType;
  confidence: Confidence;
  location?: SourceLocation;
  metadata?: Record<string, string>;
}

export type DiagnosticSeverity = 'info' | 'warning' | 'error';

export interface AnalysisDiagnostic {
  severity: DiagnosticSeverity;
  message: string;
  code?: string;
  filePath?: string;
  line?: number;
}

export interface LanguageCapabilities {
  functions: boolean;
  methods: boolean;
  calls: boolean;
  crossFileCalls: boolean;
  variables: boolean;
  parameters: boolean;
  dataDependencies: boolean;
  controlDependencies: boolean;
  classes: boolean;
  inheritance: boolean;
  imports: boolean;
  slicing: 'component';
  notes: string[];
}

export interface AnalysisPartiality {
  /** True when the graph is known to omit source files, nodes, or edges. */
  partial: boolean;
  reasons: string[];
  droppedNodes: number;
  droppedEdges: number;
}

export interface AnalysisResult {
  schemaVersion: typeof SCHEMA_VERSION;
  projectRoot: string;
  language: LanguageId | 'multi';
  languages: LanguageId[];
  generatedAt: string;
  durationMs: number;
  filesAnalyzed: number;
  nodes: AnalysisNode[];
  edges: AnalysisEdge[];
  capabilities: Partial<Record<LanguageId, LanguageCapabilities>>;
  diagnostics: AnalysisDiagnostic[];
  unsupported: string[];
  partial?: AnalysisPartiality;
  incremental?: {
    reused: boolean;
    changedFiles: number;
    reason: string;
  };
}

export interface AnalysisOptions {
  projectRoot: string;
  maxFiles?: number;
  maxNodes?: number;
  excludeGlobs?: string[];
  include?: string[];
  pythonCommand?: string;
  signal?: { readonly isCancellationRequested: boolean };
  onProgress?: (message: string, increment?: number) => void;
}

export interface NodeSummary {
  id: string;
  name: string;
  kind: NodeKind;
  language: LanguageId;
  filePath: string;
  scope?: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  external: boolean;
  metadata: Record<string, string>;
}

export interface ImpactEntry extends NodeSummary {
  depth: number;
  direct: boolean;
  viaEdgeType: EdgeType;
  confidence: Confidence;
}

export interface PathNode extends NodeSummary {}

export interface PathEdge {
  id: string;
  source: string;
  target: string;
  type: EdgeType;
  confidence: Confidence;
  sourceName?: string;
  targetName?: string;
}

export interface ExplanationPath {
  nodes: PathNode[];
  edges: PathEdge[];
  length: number;
}

export interface ImpactConfidenceSummary {
  resolved: number;
  inferred: number;
  unresolved: number;
}

export interface AffectedTest {
  id: string;
  name: string;
  kind: NodeKind;
  filePath: string;
  startLine: number;
  depth: number;
  confidence: Confidence;
  reason: string;
}

export interface ImpactRiskAssessment {
  level: 'low' | 'medium' | 'high';
  score: number;
  reasons: string[];
  methodology: string;
}

export interface ImpactResult {
  target: NodeSummary;
  direct: ImpactEntry[];
  indirect: ImpactEntry[];
  impactedCount: number;
  truncated: boolean;
  explanations: Record<string, ExplanationPath>;
  analysisDepth: number;
  confidence?: ImpactConfidenceSummary;
  risk?: ImpactRiskAssessment;
  affectedTests?: AffectedTest[];
}

export interface TraversalStep extends NodeSummary {
  depth: number;
  parent: string;
  viaEdgeId: string;
  viaEdgeType: EdgeType;
  confidence: Confidence;
}

export interface TraversalResult {
  start: NodeSummary;
  direction: 'outgoing' | 'incoming';
  visitedCount: number;
  discoveredCount: number;
  truncated: boolean;
  edgeVisits: number;
  steps: TraversalStep[];
}

export interface SliceResult {
  target: NodeSummary;
  direction: 'backward' | 'forward';
  edgeTypes: EdgeType[];
  components: Array<NodeSummary & { depth: number; viaEdgeType: EdgeType; confidence: Confidence }>;
  edges: PathEdge[];
  count: number;
  truncated: boolean;
}

export interface GatewayOptions {
  direction?: 'outgoing' | 'incoming';
  depth?: number;
  edgeTypes?: EdgeType[];
  includeExternal?: boolean;
  includeExplanations?: boolean;
  maxExplanations?: number;
  algorithm?: 'bfs' | 'dfs';
  maxPaths?: number;
  maxDepth?: number;
}

export type EngineOperation =
  | 'ping'
  | 'analyze'
  | 'metrics'
  | 'traverse'
  | 'paths'
  | 'impact'
  | 'slice'
  | 'cycles'
  | 'reachability'
  | 'validate';

export interface EngineGraph {
  nodes: AnalysisNode[];
  edges: AnalysisEdge[];
}

export function isLanguageId(value: string): value is LanguageId {
  return (
    value === 'c' ||
    value === 'cpp' ||
    value === 'python' ||
    value === 'java' ||
    value === 'javascript' ||
    value === 'typescript'
  );
}

export function languageForFile(filePath: string): LanguageId | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
    return 'javascript';
  }
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.cpp') || lower.endsWith('.cc') || lower.endsWith('.cxx') || lower.endsWith('.hpp') || lower.endsWith('.hh') || lower.endsWith('.hxx')) {
    return 'cpp';
  }
  if (lower.endsWith('.c') || lower.endsWith('.h')) return 'c';
  return undefined;
}
