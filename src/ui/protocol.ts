import {
  AnalysisDiagnostic,
  AnalysisEdge,
  AnalysisNode,
  AnalysisPartiality,
  EdgeType,
  ExplanationPath,
  ImpactResult,
  LanguageCapabilities,
  LanguageId,
  NodeSummary,
  SliceResult,
  TraversalStep
} from '../analysis/model/types';
import { DependencyReport } from '../analysis/metrics/types';
import { OptimizationReport } from '../analysis/optimization/types';
import { AiAnalysisResult, AiConsent } from '../ai/types';
import { CodingProfile } from '../analysis/profile/types';


export interface UiAnalysisSummary {
  projectName: string;
  projectRoot: string;
  filesAnalyzed: number;
  nodeCount: number;
  edgeCount: number;
  languages: LanguageId[];
  byLanguage: Record<string, number>;
  externalNodes: number;
  unresolvedEdges: number;
  durationMs: number;
  generatedAt: string;
  capabilities: Partial<Record<LanguageId, LanguageCapabilities>>;
  unsupported: string[];
  diagnostics: AnalysisDiagnostic[];
  partial?: AnalysisPartiality;
  incremental?: {
    reused: boolean;
    changedFiles: number;
    reason: string;
  };
}

export interface UiRelation {
  edgeId: string;
  type: EdgeType;
  confidence: string;
  node: NodeSummary;
}

export type ThemeKind = 'light' | 'dark' | 'hc';

export interface UiHistoryEntry {
  generatedAt: string;
  projectName: string;
  filesAnalyzed: number;
  nodeCount: number;
  edgeCount: number;
  durationMs: number;
  languages: LanguageId[];
}

export interface UiAiStatus {
  configured: boolean;
  provider: 'disabled' | 'openai-compatible' | 'mock';
  model?: string;
  endpointHost?: string;
  reason?: string;
}

export interface UiProfileSummary {
  generatedAt: string;
  scope: CodingProfile['scope'];
  filesAnalyzed: number;
  symbolsAnalyzed: number;
  languages: LanguageId[];
  patterns: CodingProfile['patterns'];
  developers: CodingProfile['developers'];
  methodology: string[];
  limitations: string[];
}

export interface DashboardPayload {
  analysis: UiAnalysisSummary;
  metrics?: DependencyReport;
  optimizations?: OptimizationReport;
  profile?: UiProfileSummary;
  ai: UiAiStatus;
  history: UiHistoryEntry[];
  sampleNodes: NodeSummary[];
  hotspots: Array<NodeSummary & { fanIn: number }>;
}

export type DashboardHostMessage =
  | { type: 'theme'; theme: ThemeKind }
  | { type: 'state'; state: 'loading' | 'idle' | 'error'; message?: string }
  | { type: 'dashboard'; data: DashboardPayload }
  | { type: 'tab'; tab: string }
  | { type: 'aiResult'; result: AiAnalysisResult }
  | { type: 'notice'; level: 'info' | 'warning' | 'error'; message: string };

export type DashboardWebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh'; force?: boolean }
  | { type: 'openGraph' }
  | { type: 'showOutput' }
  | { type: 'configureAi' }
  | { type: 'openSource'; filePath: string; line: number }
  | { type: 'openSettings' }
  | { type: 'feedback'; patternId: string; value: string; verdict: 'accept' | 'reject' }
  | { type: 'applyOptimization'; findingId: string }
  | { type: 'askAi'; question: string; nodeId?: string; consent: AiConsent };

export type HostMessage =
  | { type: 'state'; state: 'loading' | 'idle' | 'error'; message?: string; progress?: string }
  | {
      type: 'analysis';
      graph: { nodes: AnalysisNode[]; edges: AnalysisEdge[] };
      summary: UiAnalysisSummary;
    }
  | { type: 'focus'; nodeId: string }
  | { type: 'details'; node: NodeSummary | null; incoming: UiRelation[]; outgoing: UiRelation[] }
  | { type: 'impact'; result: ImpactResult }
  | { type: 'slice'; result: SliceResult }
  | {
      type: 'traversal';
      start: NodeSummary;
      direction: 'outgoing' | 'incoming';
      label: string;
      steps: TraversalStep[];
      truncated: boolean;
    }
  | { type: 'path'; source: NodeSummary; target: NodeSummary; paths: ExplanationPath[]; truncated?: boolean }
  | { type: 'theme'; theme: ThemeKind }
  | { type: 'clearOverlay' }
  | { type: 'notice'; level: 'info' | 'warning' | 'error'; message: string };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'select'; id: string }
  | { type: 'openSource'; id: string }
  | { type: 'impact'; id: string }
  | { type: 'slice'; id: string; direction: 'forward' | 'backward' }
  | { type: 'traverse'; id: string; direction: 'outgoing' | 'incoming' }
  | { type: 'findPath'; sourceId: string; targetId: string }
  | { type: 'showOutput' }
  | { type: 'cancelAnalysis' };
