import {
  AnalysisDiagnostic,
  AnalysisEdge,
  AnalysisNode,
  LanguageCapabilities,
  LanguageId
} from '../model/types';

export interface AdapterOptions {
  projectRoot: string;
  files: string[];
  maxNodes: number;
  signal?: { readonly isCancellationRequested: boolean };
  onProgress?: (message: string, increment?: number) => void;
  pythonCommand?: string;
  extensionRoot?: string;
}

export interface AdapterResult {
  language: LanguageId;
  /** Languages actually present in this result (TypeScript adapter also handles JavaScript). */
  languages?: LanguageId[];
  filesAnalyzed: number;
  nodes: AnalysisNode[];
  edges: AnalysisEdge[];
  capabilities: LanguageCapabilities;
  diagnostics: AnalysisDiagnostic[];
  unsupported: string[];
  droppedNodes: number;
  droppedEdges: number;
}

export interface LanguageAnalyzer {
  readonly id: LanguageId;
  /** All languages covered by one analysis pass. Defaults to [id]. */
  readonly languages?: readonly LanguageId[];
  readonly label: string;
  readonly extensions: readonly string[];
  supports(filePath: string): boolean;
  analyzeProject(options: AdapterOptions): Promise<AdapterResult>;
}
