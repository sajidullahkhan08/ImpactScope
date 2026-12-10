import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AnalysisCancelledError, AnalysisOrchestrator, displayProjectName } from '../analysis/orchestrator';
import { EngineClient, EngineError } from '../analysis/engineClient';
import { DependencyMetricsService } from '../analysis/metrics/metricsService';
import { DependencyReport } from '../analysis/metrics/types';
import { toPosix, toSummary } from '../analysis/model/builder';
import {
  AffectedTest,
  AnalysisNode,
  AnalysisResult,
  IMPACT_EDGE_TYPES,
  ImpactResult,
  ImpactRiskAssessment,
  NodeSummary
} from '../analysis/model/types';
import { applyEditsToText } from '../analysis/optimization/applyPlan';
import { OptimizationService } from '../analysis/optimization/optimizationService';
import { OptimizationReport } from '../analysis/optimization/types';
import { ProfileService } from '../analysis/profile/profileService';
import { ProfileStore } from '../analysis/profile/profileStore';
import { CodingProfile, FeedbackVerdict } from '../analysis/profile/types';
import { AiService } from '../ai/aiService';
import { OpenAiCompatibleProvider } from '../ai/openaiProvider';
import { AiAnalysisResult, AiConsent, AiEvidence, AiProvider } from '../ai/types';
import { endpointHost, validateAiBaseUrl } from '../ai/validation';
import {
  DashboardPayload,
  HostMessage,
  ThemeKind,
  UiAiStatus,
  UiAnalysisSummary,
  UiHistoryEntry,
  UiProfileSummary,
  UiRelation
} from './protocol';

export const AI_SECRET_KEY = 'impactscope.ai.apiKey';
const HISTORY_KEY = 'impactscope.analysisHistory';

interface AnalysisSettings {
  enginePath: string;
  pythonCommand: string;
  maxFiles: number;
  maxNodes: number;
  impactDepth: number;
  excludeGlobs: string[];
}

function spanOf(node: AnalysisNode): number {
  return (
    (node.location.endLine - node.location.startLine) * 10000 +
    (node.location.endColumn - node.location.startColumn)
  );
}

function containsPosition(node: AnalysisNode, position: vscode.Position): boolean {
  const line = position.line + 1;
  const column = position.character + 1;
  const start = node.location;
  if (line < start.startLine || line > start.endLine) return false;
  if (line === start.startLine && column < start.startColumn) return false;
  if (line === start.endLine && column > start.endColumn) return false;
  return true;
}

function resolveInsideProject(root: string, filePath: string, action: string): string {
  const target = path.resolve(root, filePath);
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing to ${action} a file outside the analyzed project.`);
  }
  return target;
}

const WATCH_IGNORES = new Set([
  '.git', 'node_modules', 'out', 'dist', 'build', 'target', 'venv', '.venv', '__pycache__', '.vscode-test'
]);

function isIgnoredWatchPath(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return true;
  return relative
    .split(/[\\/]/)
    .some(segment => WATCH_IGNORES.has(segment.toLowerCase()));
}

const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'testing', 'testdata']);

function testReason(node: NodeSummary): string | undefined {
  const posix = node.filePath.replace(/\\/g, '/');
  const segments = posix.split('/');
  for (const directory of segments.slice(0, -1)) {
    if (TEST_DIRECTORIES.has(directory.toLowerCase())) return `directory '${directory}' holds tests`;
  }
  const base = segments[segments.length - 1] ?? '';
  if (
    /^test_/.test(base) ||
    /_test\.(py|go|rb|ts|js|c|cc|cpp|java)$/i.test(base) ||
    /\.(test|spec)\.[a-z]+$/i.test(base) ||
    /(Test|Tests|Spec)\.(java|kt|cs|cpp|ts|js)$/.test(base)
  ) {
    return `file name '${base}' looks like a test file`;
  }
  if (node.kind === 'class' && /(Test|Tests|Spec)$/.test(node.name)) {
    return `class name '${node.name}' looks like a test suite`;
  }
  if (/^(test|it|describe|should)[A-Z_]/.test(node.name) || /^test_/.test(node.name)) {
    return `identifier '${node.name}' looks like a test case`;
  }
  return undefined;
}

function riskLevel(score: number): ImpactRiskAssessment['level'] {
  if (score >= 3) return 'high';
  if (score >= 1) return 'medium';
  return 'low';
}

function currentTheme(): ThemeKind {
  const kind = vscode.window.activeColorTheme.kind;
  if (kind === vscode.ColorThemeKind.Light) return 'light';
  if (kind === vscode.ColorThemeKind.HighContrast || kind === vscode.ColorThemeKind.HighContrastLight) {
    return 'hc';
  }
  return 'dark';
}

export class AnalysisController implements vscode.Disposable {
  private readonly orchestrator: AnalysisOrchestrator;
  private readonly extensionRoot: string;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly emitter = new vscode.EventEmitter<HostMessage>();
  readonly onDidUpdate = this.emitter.event;
  private readonly profileStores = new Map<string, ProfileStore>();
  private readonly previewContents = new Map<string, string>();
  private readonly watcher: vscode.FileSystemWatcher;
  private engine: EngineClient;
  private projectRoot: string | undefined;
  private running: Promise<AnalysisResult> | undefined;
  private cancelSource: vscode.CancellationTokenSource | undefined;
  private metricsCache: { key: string; value: DependencyReport } | undefined;
  private optimizationCache: { key: string; value: OptimizationReport } | undefined;
  private profileCache: { key: string; value: CodingProfile } | undefined;
  private relationIndex:
    | { key: string; incoming: Map<string, UiRelation[]>; outgoing: Map<string, UiRelation[]> }
    | undefined;
  private stale = false;
  private history: UiHistoryEntry[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel
  ) {
    this.extensionRoot = context.extensionUri.fsPath;
    this.orchestrator = new AnalysisOrchestrator({ extensionRoot: this.extensionRoot });
    this.engine = this.createEngine();
    this.history = this.readHistory();
    this.disposables.push(this.emitter);
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider('impactscope-preview', {
        provideTextDocumentContent: uri => this.previewContents.get(uri.toString()) ?? ''
      })
    );
    this.watcher = vscode.workspace.createFileSystemWatcher('**/*');
    for (const event of [this.watcher.onDidChange, this.watcher.onDidCreate, this.watcher.onDidDelete]) {
      this.disposables.push(event(uri => this.markStale(uri)));
    }
    this.disposables.push(this.watcher);
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('impactscope.enginePath') || event.affectsConfiguration('impactscope.impactDepth')) {
          this.engine = this.createEngine();
        }
      })
    );
  }

  private profileStoreFor(projectRoot: string): ProfileStore {
    const cached = this.profileStores.get(projectRoot);
    if (cached) return cached;
    const storage = (this.context as { globalStorageUri?: vscode.Uri }).globalStorageUri;
    const base = storage?.fsPath ?? path.join(os.tmpdir(), 'impactscope-profile');
    // Feedback and saved profiles are per repository; a pattern id from one
    // project must never affect another.
    const projectKey = crypto.createHash('sha256').update(projectRoot).digest('hex').slice(0, 16);
    const store = new ProfileStore(path.join(base, 'projects', projectKey));
    this.profileStores.set(projectRoot, store);
    return store;
  }

  private markStale(uri: vscode.Uri): void {
    if (!this.projectRoot || !this.orchestrator.getLastResult()) return;
    if (uri.scheme !== 'file') return;
    if (isIgnoredWatchPath(this.projectRoot, uri.fsPath)) return;
    this.stale = true;
  }

  private readHistory(): UiHistoryEntry[] {
    try {
      const store = this.context.globalState as
        | { get?: <T>(key: string, fallback: T) => T }
        | undefined;
      const stored = store?.get?.(HISTORY_KEY, [] as UiHistoryEntry[]);
      return Array.isArray(stored) ? stored.slice(-20) : [];
    } catch {
      return [];
    }
  }

  private writeHistory(): void {
    try {
      const store = this.context.globalState as
        | { update?: (key: string, value: unknown) => PromiseLike<void> | void }
        | undefined;
      void store?.update?.(HISTORY_KEY, this.history.slice(-20));
    } catch {
      // History is informational; failing to persist must not break analysis.
    }
  }

  getHistory(): UiHistoryEntry[] {
    return [...this.history].reverse();
  }

  private recordHistory(result: AnalysisResult): void {
    if (!this.projectRoot) return;
    const entry: UiHistoryEntry = {
      generatedAt: result.generatedAt,
      projectName: displayProjectName(result.projectRoot),
      filesAnalyzed: result.filesAnalyzed,
      nodeCount: result.nodes.length,
      edgeCount: result.edges.length,
      durationMs: result.durationMs,
      languages: result.languages
    };
    this.history.push(entry);
    this.history = this.history.slice(-20);
    this.writeHistory();
  }

  private createEngine(): EngineClient {
    const settings = this.settings();
    return new EngineClient({
      extensionRoot: this.extensionRoot,
      enginePath: settings.enginePath || undefined,
      cwd: this.projectRoot ?? this.extensionRoot,
      timeoutMs: 120_000
    });
  }

  private settings(): AnalysisSettings {
    const config = vscode.workspace.getConfiguration('impactscope');
    return {
      enginePath: String(config.get('enginePath', '')).trim(),
      pythonCommand: String(config.get('pythonCommand', '')).trim(),
      maxFiles: Math.max(1, Number(config.get('maxFiles', 400)) || 400),
      maxNodes: Math.max(50, Number(config.get('maxGraphNodes', 4000)) || 4000),
      impactDepth: Math.max(1, Number(config.get('impactDepth', 6)) || 6),
      excludeGlobs: config.get<string[]>('excludeGlobs', [])
    };
  }

  setProjectRoot(root: string): void {
    if (this.projectRoot === root) return;
    this.projectRoot = root;
    this.orchestrator.setLastResult(undefined);
    this.engine = this.createEngine();
  }

  getProjectRoot(): string | undefined {
    return this.projectRoot;
  }

  getResult(): AnalysisResult | undefined {
    return this.orchestrator.getLastResult();
  }

  requireResult(): AnalysisResult {
    const result = this.orchestrator.getLastResult();
    if (!result) {
      throw new Error('No analysis is available yet. Run "ImpactScope: Analyze Project" first.');
    }
    return result;
  }

  get theme(): ThemeKind {
    return currentTheme();
  }

  findNode(id: string): AnalysisNode | undefined {
    return this.getResult()?.nodes.find(node => node.id === id);
  }

  async analyze(force = false, autoShowOutput = false): Promise<AnalysisResult> {
    if (!this.projectRoot) {
      throw new Error('Open a folder or workspace before running ImpactScope.');
    }
    if (!force) {
      const cached = this.orchestrator.getLastResult();
      if (cached && !this.stale) return cached;
    }
    if (this.running) return this.running;

    const root = this.projectRoot;
    const settings = this.settings();
    this.emitter.fire({ type: 'state', state: 'loading', message: 'Preparing analysis…' });
    this.output.appendLine(`[analysis] ${new Date().toISOString()} project=${root}`);
    if (autoShowOutput) this.output.show(true);

    this.cancelSource?.dispose();
    this.cancelSource = new vscode.CancellationTokenSource();
    const localCancel = this.cancelSource;

    const running = Promise.resolve(
      vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'ImpactScope: analyzing project',
          cancellable: true
        },
        async (progress, token) => {
          const cancellation = token.onCancellationRequested(() => localCancel.cancel());
          try {
            const result = await this.orchestrator.analyze({
              projectRoot: root,
              maxFiles: settings.maxFiles,
              maxNodes: settings.maxNodes,
              excludeGlobs: settings.excludeGlobs,
              pythonCommand: settings.pythonCommand || undefined,
              signal: {
                get isCancellationRequested() {
                  return token.isCancellationRequested || localCancel.token.isCancellationRequested;
                }
              },
              onProgress: message => {
                progress.report({ message });
                this.emitter.fire({ type: 'state', state: 'loading', message, progress: message });
              }
            });
            this.logDiagnostics(result);
            this.stale = false;
            if (!result.incremental?.reused) {
              this.recordHistory(result);
              this.metricsCache = undefined;
              this.optimizationCache = undefined;
              this.profileCache = undefined;
              this.relationIndex = undefined;
            }
            this.emitter.fire(this.analysisMessage(result));
            return result;
          } finally {
            cancellation.dispose();
          }
        }
      )
    )
      .catch((error: unknown) => {
        if (error instanceof AnalysisCancelledError) {
          this.output.appendLine('[analysis] cancelled');
          this.emitter.fire({ type: 'state', state: 'idle', message: 'Analysis cancelled.' });
        } else {
          const message = error instanceof Error ? error.message : String(error);
          this.output.appendLine(`[analysis] failed: ${message}`);
          this.emitter.fire({ type: 'state', state: 'error', message });
        }
        throw error;
      })
      .finally(() => {
        this.running = undefined;
      });

    this.running = running;
    return running;
  }

  refresh(): Promise<AnalysisResult> {
    return this.analyze(true);
  }

  cancel(): void {
    this.cancelSource?.cancel();
  }

  resolveSelection(editor: vscode.TextEditor): NodeSummary {
    const result = this.requireResult();
    const document = editor.document;
    const relpath = toPosix(path.relative(result.projectRoot, document.uri.fsPath));
    const fileNodes = result.nodes.filter(node => node.filePath === relpath && !node.external);
    const nodes = fileNodes.filter(node => node.kind !== 'file');
    const candidates = nodes.length > 0 ? nodes : fileNodes;
    if (candidates.length === 0) {
      throw new Error(
        `No analyzed elements were found in ${relpath}. Run "ImpactScope: Analyze Project" and make sure this file type is supported.`
      );
    }

    const selection = editor.selection;
    let chosen: AnalysisNode | undefined;
    if (!selection.isEmpty) {
      const contained = candidates.filter(
        node => containsPosition(node, selection.start) && containsPosition(node, selection.end)
      );
      if (contained.length > 0) {
        chosen = contained.sort((a, b) => spanOf(b) - spanOf(a))[0];
      }
    }
    if (!chosen) {
      const containing = candidates.filter(node => containsPosition(node, selection.active));
      if (containing.length > 0) {
        chosen = containing.sort((a, b) => spanOf(a) - spanOf(b))[0];
      }
    }
    if (!chosen) {
      const wordRange = document.getWordRangeAtPosition(selection.active);
      const word = wordRange ? document.getText(wordRange).trim() : '';
      if (word) {
        const matches = candidates.filter(node => node.name === word);
        if (matches.length > 0) {
          chosen = matches.sort((a, b) => spanOf(a) - spanOf(b))[0];
        }
      }
    }
    if (!chosen) {
      throw new Error(
        'No analyzable element was found at the cursor. Place the cursor inside a function, method, class, or variable declaration.'
      );
    }
    return toSummary(chosen);
  }

  private relationsFor(result: AnalysisResult): NonNullable<AnalysisController['relationIndex']> {
    const key = `${result.projectRoot}:${result.generatedAt}`;
    if (this.relationIndex?.key === key) return this.relationIndex;
    const byId = new Map(result.nodes.map(candidate => [candidate.id, candidate]));
    const incoming = new Map<string, UiRelation[]>();
    const outgoing = new Map<string, UiRelation[]>();
    for (const edge of result.edges) {
      const source = byId.get(edge.source);
      const target = byId.get(edge.target);
      if (source && target) {
        const relation: UiRelation = {
          edgeId: edge.id,
          type: edge.type,
          confidence: edge.confidence,
          node: toSummary(source)
        };
        const list = incoming.get(edge.target);
        if (list) list.push(relation);
        else incoming.set(edge.target, [relation]);
        const reverse: UiRelation = { ...relation, node: toSummary(target) };
        const out = outgoing.get(edge.source);
        if (out) out.push(reverse);
        else outgoing.set(edge.source, [reverse]);
      }
    }
    this.relationIndex = { key, incoming, outgoing };
    return this.relationIndex;
  }

  nodeDetails(id: string): { node: NodeSummary | null; incoming: UiRelation[]; outgoing: UiRelation[] } {
    const result = this.requireResult();
    const node = result.nodes.find(candidate => candidate.id === id);
    if (!node) return { node: null, incoming: [], outgoing: [] };
    const index = this.relationsFor(result);
    const order = (relation: UiRelation): string => `${relation.type}:${relation.node.name}`;
    const incoming = [...(index.incoming.get(id) ?? [])].sort((a, b) => order(a).localeCompare(order(b)));
    const outgoing = [...(index.outgoing.get(id) ?? [])].sort((a, b) => order(a).localeCompare(order(b)));
    return { node: toSummary(node), incoming: incoming.slice(0, 400), outgoing: outgoing.slice(0, 400) };
  }

  async impact(id: string): Promise<ImpactResult> {
    const result = this.requireResult();
    if (!result.nodes.some(node => node.id === id)) {
      throw new Error('The selected element is not part of the current analysis.');
    }
    const impact = await this.engine.impact(result, id, {
      depth: this.settings().impactDepth,
      includeExternal: false,
      includeExplanations: true,
      maxExplanations: 120
    });
    return this.assessImpact(impact, result);
  }

  private assessImpact(impact: ImpactResult, analysis: AnalysisResult): ImpactResult {
    const all = [...impact.direct, ...impact.indirect];
    const confidence = { resolved: 0, inferred: 0, unresolved: 0 };
    for (const entry of all) confidence[entry.confidence] += 1;

    const affectedTests: AffectedTest[] = [];
    for (const entry of all) {
      const reason = testReason(entry);
      if (!reason) continue;
      affectedTests.push({
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        filePath: entry.filePath,
        startLine: entry.startLine,
        depth: entry.depth,
        confidence: entry.confidence,
        reason
      });
    }

    const reasons: string[] = [];
    let score = 0;
    if (impact.impactedCount >= 25) {
      score += 2;
      reasons.push(`${impact.impactedCount} impacted elements (threshold ≥ 25).`);
    } else if (impact.impactedCount >= 8) {
      score += 1;
      reasons.push(`${impact.impactedCount} impacted elements (threshold ≥ 8).`);
    }
    const maxDepth = all.reduce((max, entry) => Math.max(max, entry.depth), 0);
    if (maxDepth >= 4) {
      score += 1;
      reasons.push(`Impact reaches ${maxDepth} dependency hops (threshold ≥ 4).`);
    }
    const unreliable = confidence.inferred + confidence.unresolved;
    if (all.length > 0 && unreliable / all.length > 0.25) {
      score += 1;
      reasons.push(`${unreliable} of ${all.length} impacted links are inferred or unresolved (> 25%).`);
    }
    const files = new Set(all.filter(entry => !entry.external).map(entry => entry.filePath));
    if (files.size >= 5) {
      score += 1;
      reasons.push(`Impact spans ${files.size} files (threshold ≥ 5).`);
    }
    if (affectedTests.length > 0) {
      score += 1;
      reasons.push(`${affectedTests.length} test-related element(s) appear among the affected nodes.`);
    }
    if (impact.truncated) {
      score += 1;
      reasons.push('The traversal was truncated, so impact may extend farther.');
    }
    if (analysis.partial?.partial) {
      score += 1;
      reasons.push(
        'The underlying analysis is partial, so this impact result can under-report reachable dependents.'
      );
    }
    if (reasons.length === 0) reasons.push('No risk threshold was crossed for impact size, depth, confidence, or file spread.');

    return {
      ...impact,
      confidence,
      affectedTests,
      risk: {
        level: riskLevel(score),
        score,
        reasons,
        methodology:
          'Additive heuristic over static impact size, depth, link confidence, file spread, test overlap, and truncation. ' +
          'It is not a runtime risk score.'
      }
    };
  }

  async slice(id: string, direction: 'forward' | 'backward') {
    const result = this.requireResult();
    return this.engine.slice(result, id, direction);
  }

  async traverse(id: string, direction: 'outgoing' | 'incoming') {
    const result = this.requireResult();
    return this.engine.traverse(result, id, {
      direction,
      depth: this.settings().impactDepth,
      includeExternal: false,
      edgeTypes: [...IMPACT_EDGE_TYPES]
    });
  }

  async findPaths(sourceId: string, targetId: string) {
    const result = this.requireResult();
    return this.engine.paths(result, sourceId, targetId, {
      maxPaths: 5,
      maxDepth: 24,
      edgeTypes: [...IMPACT_EDGE_TYPES]
    });
  }

  async openSource(id: string): Promise<void> {
    const result = this.requireResult();
    const node = result.nodes.find(candidate => candidate.id === id);
    if (!node) {
      throw new Error('The selected element is not part of the current analysis.');
    }
    const target = resolveInsideProject(result.projectRoot, node.filePath, 'open');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    const anchor = new vscode.Position(
      Math.max(0, node.location.startLine - 1),
      Math.max(0, node.location.startColumn - 1)
    );
    const end = new vscode.Position(
      Math.max(0, node.location.endLine - 1),
      Math.max(0, node.location.endColumn - 1)
    );
    const editor = await vscode.window.showTextDocument(document, {
      preview: true,
      selection: new vscode.Range(anchor, end)
    });
    editor.revealRange(new vscode.Range(anchor, end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    this.emitter.fire({ type: 'focus', nodeId: id });
  }

  async getMetrics(force = false): Promise<DependencyReport> {
    const result = this.requireResult();
    const key = `${result.projectRoot}:${result.generatedAt}`;
    if (!force && this.metricsCache?.key === key) return this.metricsCache.value;
    const report = await new DependencyMetricsService(this.engine).analyze(result);
    this.metricsCache = { key, value: report };
    return report;
  }

  async getOptimizations(force = false): Promise<OptimizationReport> {
    const result = this.requireResult();
    const key = `${result.projectRoot}:${result.generatedAt}`;
    if (!force && this.optimizationCache?.key === key) return this.optimizationCache.value;
    const report = await new OptimizationService({
      extensionRoot: this.extensionRoot,
      pythonCommand: this.settings().pythonCommand || undefined,
      maxFindings: 300
    }).analyze(result);
    this.optimizationCache = { key, value: report };
    return report;
  }

  async getCodingProfile(force = false): Promise<CodingProfile> {
    const result = this.requireResult();
    const key = `${result.projectRoot}:${result.generatedAt}`;
    if (!force && this.profileCache?.key === key) return this.profileCache.value;
    const profile = await new ProfileService({
      extensionRoot: this.extensionRoot,
      pythonCommand: this.settings().pythonCommand || undefined
    }).analyze(result);
    const store = this.profileStoreFor(result.projectRoot);
    const feedback = await store.loadFeedback();
    const adjusted = new ProfileService().applyFeedback(profile, feedback);
    await store.save(adjusted);
    this.profileCache = { key, value: adjusted };
    return adjusted;
  }

  cachedProfile(): CodingProfile | undefined {
    return this.profileCache?.value;
  }

  private profileSummary(profile: CodingProfile): UiProfileSummary {
    return {
      generatedAt: profile.generatedAt,
      scope: profile.scope,
      filesAnalyzed: profile.filesAnalyzed,
      symbolsAnalyzed: profile.symbolsAnalyzed,
      languages: profile.languages,
      patterns: profile.patterns,
      developers: profile.developers,
      methodology: profile.methodology,
      limitations: profile.limitations
    };
  }

  async recordProfileFeedback(patternId: string, value: string, verdict: FeedbackVerdict): Promise<void> {
    const result = this.requireResult();
    const store = this.profileStoreFor(result.projectRoot);
    const entries = await store.appendFeedback({
      patternId,
      value,
      verdict,
      at: new Date().toISOString()
    });
    if (this.profileCache) {
      const adjusted = new ProfileService().applyFeedback(this.profileCache.value, entries);
      await store.save(adjusted);
      this.profileCache = { ...this.profileCache, value: adjusted };
    }
  }

  suggestConvention(subject: string, language?: AnalysisNode['language']) {
    const profile = this.profileCache?.value;
    if (!profile) return undefined;
    return new ProfileService().suggest(profile, subject, language);
  }

  formatConvention(subject: string, intent: string, language?: AnalysisNode['language']) {
    const profile = this.profileCache?.value;
    if (!profile) return undefined;
    return new ProfileService().formatIdentifier(profile, subject, intent, language);
  }

  findSimilarSymbols(name: string, limit = 10): NodeSummary[] {
    const result = this.getResult();
    if (!result || !name) return [];
    const target = name.toLowerCase();
    const distance = (value: string): number => {
      const source = value.toLowerCase();
      let previous = Array.from({ length: source.length + 1 }, (_, index) => index);
      for (let i = 1; i <= target.length; i += 1) {
        const current = [i];
        for (let j = 1; j <= source.length; j += 1) {
          current[j] = Math.min(
            previous[j]! + 1,
            current[j - 1]! + 1,
            previous[j - 1]! + (target[i - 1] === source[j - 1] ? 0 : 1)
          );
        }
        previous = current;
      }
      return previous[source.length] ?? Number.MAX_SAFE_INTEGER;
    };
    return result.nodes
      .filter(node => !node.external && node.kind !== 'file' && node.name !== name)
      .map(node => ({ node, score: distance(node.name) }))
      .filter(entry => entry.score <= Math.max(2, Math.floor(name.length / 3)))
      .sort((a, b) => a.score - b.score || a.node.name.localeCompare(b.node.name))
      .slice(0, limit)
      .map(entry => toSummary(entry.node));
  }

  async aiStatus(): Promise<UiAiStatus> {
    const config = vscode.workspace.getConfiguration('impactscope.ai');
    const provider = String(config.get('provider', 'disabled'));
    const model = String(config.get('model', '')).trim();
    if (provider !== 'openai-compatible') {
      return { configured: false, provider: 'disabled', reason: 'No AI provider is configured. Analysis remains fully local.' };
    }
    const key = await this.readAiKey();
    const baseUrl = String(config.get('baseUrl', '')).trim();
    if (!baseUrl || !model) {
      return { configured: false, provider: 'openai-compatible', model, reason: 'Base URL or model is missing.' };
    }
    const urlProblem = validateAiBaseUrl(baseUrl);
    if (urlProblem) {
      return { configured: false, provider: 'openai-compatible', model, reason: urlProblem };
    }
    if (!key) {
      return { configured: false, provider: 'openai-compatible', model, reason: 'No API key is stored in SecretStorage.' };
    }
    return { configured: true, provider: 'openai-compatible', model, endpointHost: endpointHost(baseUrl) };
  }

  private async readAiKey(): Promise<string | undefined> {
    const secrets = (this.context as { secrets?: { get?: (key: string) => PromiseLike<string | undefined> } }).secrets;
    try {
      const stored = await secrets?.get?.(AI_SECRET_KEY);
      if (stored?.trim()) return stored.trim();
    } catch {
      return undefined;
    }
    const fromEnvironment = process.env.IMPACTSCOPE_AI_KEY?.trim();
    return fromEnvironment || undefined;
  }

  private async createAiProvider(): Promise<AiProvider | undefined> {
    const status = await this.aiStatus();
    if (!status.configured) return undefined;
    const config = vscode.workspace.getConfiguration('impactscope.ai');
    const key = await this.readAiKey();
    if (!key) return undefined;
    return new OpenAiCompatibleProvider(
      {
        id: 'openai-compatible',
        baseUrl: String(config.get('baseUrl', '')).trim(),
        model: String(config.get('model', '')).trim()
      },
      key
    );
  }

  async askAi(question: string, nodeId: string | undefined, consent: AiConsent): Promise<AiAnalysisResult> {
    const provider = await this.createAiProvider();
    if (!provider) {
      throw new Error('No AI provider is configured. Run "ImpactScope: Configure AI Provider" first.');
    }
    const result = this.requireResult();
    const node = nodeId ? result.nodes.find(candidate => candidate.id === nodeId) : undefined;
    const evidence: AiEvidence[] = [];
    if (node) {
      evidence.push({
        id: 'e-element',
        kind: 'verified',
        statement: `${node.kind} '${node.name}' is defined in ${consent.sendFilePaths ? node.filePath : 'the analyzed project'} ` +
          `at lines ${node.location.startLine}-${node.location.endLine} (${node.language}).`,
        source: 'analysis result'
      });
      const dependents = result.edges.filter(edge => edge.target === node.id && edge.source !== node.id).length;
      const dependencies = result.edges.filter(edge => edge.source === node.id && edge.target !== node.id).length;
      evidence.push({
        id: 'e-dependents',
        kind: 'verified',
        statement: `${dependents} static graph edge(s) point to this element and ${dependencies} leave it.`,
        source: 'dependency graph'
      });
      evidence.push({
        id: 'e-confidence',
        kind: 'verified',
        statement: 'The graph contains static, name-based relationships with resolved, inferred, or unresolved confidence.',
        source: 'analysis capabilities'
      });
    }
    evidence.push({
      id: 'e-static',
      kind: 'inference',
      statement: 'Impact in ImpactScope is potential static impact; runtime behaviour is not observed.',
      source: 'methodology'
    });
    const snippet = node && consent.sendSourceCode ? await this.readNodeSnippet(node) : undefined;
    const service = new AiService(provider);
    return service.analyze({
      question,
      element: node
        ? {
            name: node.name,
            kind: node.kind,
            language: node.language,
            filePath: node.filePath,
            startLine: node.location.startLine,
            endLine: node.location.endLine
          }
        : undefined,
      codeSnippet: snippet,
      evidence,
      consent
    });
  }

  private async readNodeSnippet(node: AnalysisNode): Promise<string | undefined> {
    const result = this.requireResult();
    let target: string;
    try {
      target = resolveInsideProject(result.projectRoot, node.filePath, 'open');
    } catch {
      return undefined;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(target));
      const text = Buffer.from(bytes).toString('utf8');
      const lines = text.split(/\r?\n/);
      const start = Math.max(0, node.location.startLine - 1);
      const end = Math.min(lines.length, Math.max(node.location.endLine, start + 1));
      return lines.slice(start, Math.min(end, start + 200)).join('\n');
    } catch {
      return undefined;
    }
  }

  async applyOptimization(findingId: string): Promise<boolean> {
    const report = this.optimizationCache?.value ?? (await this.getOptimizations());
    const finding = report.findings.find(candidate => candidate.id === findingId);
    if (!finding) {
      throw new Error('The optimization finding is no longer available. Re-run the optimization scan.');
    }
    if (!finding.applyable || finding.edits.length === 0) {
      throw new Error('This recommendation must be applied manually; it has no automatic edit.');
    }
    const result = this.requireResult();
    const target = resolveInsideProject(result.projectRoot, finding.location.filePath, 'edit');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    if (document.isDirty) {
      throw new Error(
        `Save or discard unsaved changes in ${finding.location.filePath} before applying an optimization.`
      );
    }
    const original = document.getText();
    const updated = applyEditsToText(original, finding.edits);
    // A virtual document is used for the diff so VS Code never offers to save
    // an untitled preview that has no file behind it.
    const previewUri = vscode.Uri.parse(
      `impactscope-preview:${encodeURIComponent(path.basename(target))}?finding=${encodeURIComponent(finding.id)}`
    );
    this.previewContents.set(previewUri.toString(), updated);
    try {
      await vscode.commands.executeCommand(
        'vscode.diff',
        document.uri,
        previewUri,
        `ImpactScope: ${finding.title}`
      );
      const choice = await vscode.window.showWarningMessage(
        `Apply "${finding.title}" to ${finding.location.filePath}? The file is re-checked before writing.`,
        { modal: true },
        'Apply changes'
      );
      if (choice !== 'Apply changes') return false;
      const fresh = document.getText();
      const updatedFresh = applyEditsToText(fresh, finding.edits);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        document.uri,
        new vscode.Range(document.positionAt(0), document.positionAt(fresh.length)),
        updatedFresh
      );
      const applied = await vscode.workspace.applyEdit(edit);
      if (!applied) throw new Error('VS Code rejected the workspace edit.');
      await document.save();
      this.optimizationCache = undefined;
      this.stale = true;
      return true;
    } finally {
      this.previewContents.delete(previewUri.toString());
    }
  }

  async openSourceAt(filePath: string, line: number): Promise<void> {
    const result = this.requireResult();
    const target = resolveInsideProject(result.projectRoot, filePath, 'open');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    const position = new vscode.Position(Math.max(0, line - 1), 0);
    const editor = await vscode.window.showTextDocument(document, { preview: true, selection: new vscode.Range(position, position) });
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  async buildDashboardPayload(force = false): Promise<DashboardPayload> {
    const result = this.requireResult();
    const [metrics, optimizations, profile, ai] = await Promise.all([
      this.getMetrics(force),
      this.getOptimizations(force),
      this.getCodingProfile(force),
      this.aiStatus()
    ]);
    const fanIn = new Map<string, number>();
    for (const edge of result.edges) {
      if (edge.source === edge.target) continue;
      fanIn.set(edge.target, (fanIn.get(edge.target) ?? 0) + 1);
    }
    const hotspots = result.nodes
      .filter(node => !node.external && node.kind !== 'file')
      .map(node => ({ ...toSummary(node), fanIn: fanIn.get(node.id) ?? 0 }))
      .filter(entry => entry.fanIn > 0)
      .sort((a, b) => b.fanIn - a.fanIn || a.name.localeCompare(b.name))
      .slice(0, 10);
    return {
      analysis: this.summary(result),
      metrics,
      optimizations,
      profile: this.profileSummary(profile),
      ai,
      history: this.getHistory(),
      sampleNodes: result.nodes
        .filter(node => !node.external && node.kind !== 'file')
        .slice(0, 200)
        .map(node => toSummary(node)),
      hotspots
    };
  }

  analysisMessage(result: AnalysisResult): HostMessage {
    return { type: 'analysis', graph: { nodes: result.nodes, edges: result.edges }, summary: this.summary(result) };
  }

  summary(result: AnalysisResult): UiAnalysisSummary {
    const byLanguage: Record<string, number> = {};
    for (const node of result.nodes) {
      byLanguage[node.language] = (byLanguage[node.language] ?? 0) + 1;
    }
    return {
      projectName: displayProjectName(result.projectRoot),
      projectRoot: result.projectRoot,
      filesAnalyzed: result.filesAnalyzed,
      nodeCount: result.nodes.length,
      edgeCount: result.edges.length,
      languages: result.languages,
      byLanguage,
      externalNodes: result.nodes.filter(node => node.external).length,
      unresolvedEdges: result.edges.filter(edge => edge.confidence === 'unresolved').length,
      durationMs: result.durationMs,
      generatedAt: result.generatedAt,
      capabilities: result.capabilities,
      unsupported: result.unsupported,
      diagnostics: result.diagnostics,
      partial: result.partial,
      incremental: result.incremental
    };
  }

  async describeError(error: unknown): Promise<string> {
    if (error instanceof EngineError) {
      if (error.code === 'ENGINE_NOT_FOUND') {
        return (
          'The native ImpactScope engine was not found. Run "npm run build:native" in the extension repository, ' +
          'or set "impactscope.enginePath" to the engine executable.'
        );
      }
      return `Engine error (${error.code}): ${error.message}`;
    }
    return error instanceof Error ? error.message : String(error);
  }

  private logDiagnostics(result: AnalysisResult): void {
    for (const diagnostic of result.diagnostics) {
      this.output.appendLine(`[${diagnostic.severity}] ${diagnostic.message}`);
    }
    this.output.appendLine(
      `[analysis] done in ${result.durationMs}ms: ${result.filesAnalyzed} files, ${result.nodes.length} nodes, ${result.edges.length} edges`
    );
  }

  dispose(): void {
    this.cancelSource?.cancel();
    this.cancelSource?.dispose();
    for (const disposable of this.disposables) disposable.dispose();
  }
}
