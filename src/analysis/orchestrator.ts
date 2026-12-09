import * as fs from 'fs/promises';
import * as path from 'path';
import { AdapterResult, LanguageAnalyzer } from './adapters/types';
import { discoverSourceFiles, DEFAULT_EXCLUDES } from './files';
import { createDefaultAnalyzers, extensionsFor } from './registry';
import {
  AnalysisDiagnostic,
  AnalysisOptions,
  AnalysisResult,
  LanguageCapabilities,
  LanguageId,
  SCHEMA_VERSION,
  LANGUAGE_LABELS
} from './model/types';

export interface OrchestratorOptions {
  analyzers?: LanguageAnalyzer[];
  extensionRoot?: string;
  pythonCommand?: string;
}

export class AnalysisCancelledError extends Error {
  constructor() {
    super('Analysis cancelled.');
    this.name = 'AnalysisCancelledError';
  }
}

function dedupeDiagnostics(diagnostics: AnalysisDiagnostic[]): AnalysisDiagnostic[] {
  const seen = new Set<string>();
  const result: AnalysisDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.severity}|${diagnostic.code ?? ''}|${diagnostic.message}|${diagnostic.filePath ?? ''}|${diagnostic.line ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(diagnostic);
  }
  return result;
}

interface Snapshot {
  key: string;
  entries: Map<string, string>;
  result: AnalysisResult;
}

export class AnalysisOrchestrator {
  private readonly analyzers: LanguageAnalyzer[];
  private lastResult: AnalysisResult | undefined;
  private snapshot: Snapshot | undefined;

  constructor(private readonly options: OrchestratorOptions = {}) {
    this.analyzers = options.analyzers ?? createDefaultAnalyzers();
  }

  getLastResult(): AnalysisResult | undefined {
    return this.lastResult;
  }

  setLastResult(result: AnalysisResult | undefined): void {
    this.lastResult = result;
    if (!result) this.snapshot = undefined;
  }

  private async fileSignature(files: string[]): Promise<Map<string, string>> {
    const entries = new Map<string, string>();
    for (const file of files) {
      try {
        const stat = await fs.stat(file);
        entries.set(file, `${stat.mtimeMs}:${stat.size}`);
      } catch {
        entries.set(file, 'unreadable');
      }
    }
    return entries;
  }

  private changedFileCount(previous: Map<string, string>, current: Map<string, string>): number {
    let changed = 0;
    for (const [file, signature] of current) {
      if (previous.get(file) !== signature) changed += 1;
    }
    for (const file of previous.keys()) {
      if (!current.has(file)) changed += 1;
    }
    return changed;
  }

  get supportedLanguages(): LanguageId[] {
    const languages = new Set<LanguageId>();
    for (const analyzer of this.analyzers) {
      for (const language of analyzer.languages ?? [analyzer.id]) {
        languages.add(language);
      }
    }
    return Array.from(languages).sort();
  }

  async analyze(options: AnalysisOptions): Promise<AnalysisResult> {
    const started = Date.now();
    const signal = options.signal;
    const onProgress = options.onProgress ?? (() => undefined);
    const maxFiles = options.maxFiles ?? 400;
    const maxNodes = options.maxNodes ?? 4000;
    const diagnostics: AnalysisDiagnostic[] = [];
    const partialReasons: string[] = [];

    onProgress('Discovering source files…');
    const discovery = await discoverSourceFiles(options.projectRoot, {
      extensions: extensionsFor(this.analyzers),
      excludeGlobs: [...DEFAULT_EXCLUDES, ...(options.excludeGlobs ?? [])],
      maxFiles,
      signal
    });
    if (signal?.isCancellationRequested) {
      throw new AnalysisCancelledError();
    }
    for (const error of discovery.errors) {
      diagnostics.push({
        severity: 'warning',
        message: `Could not read ${error.filePath}: ${error.message}`,
        code: 'IMPACTSCOPE_READ_ERROR',
        filePath: error.filePath
      });
    }
    if (discovery.truncated) {
      const message =
        `File discovery stopped at the maxFiles limit (${maxFiles}). ` +
        'Increase "impactscope.maxFiles" or narrow "impactscope.excludeGlobs" for a complete graph.';
      diagnostics.push({ severity: 'warning', message, code: 'IMPACTSCOPE_FILE_LIMIT' });
      partialReasons.push(
        `File discovery stopped at the maxFiles limit (${maxFiles}); additional source files were not analyzed.`
      );
    }

    const snapshotKey = JSON.stringify({
      projectRoot: options.projectRoot,
      maxFiles,
      maxNodes,
      excludeGlobs: options.excludeGlobs ?? []
    });
    const signature = await this.fileSignature(discovery.files);
    const changedFiles = this.snapshot
      ? this.changedFileCount(this.snapshot.entries, signature)
      : discovery.files.length;
    if (this.snapshot && this.snapshot.key === snapshotKey && changedFiles === 0) {
      const reused: AnalysisResult = {
        ...this.snapshot.result,
        incremental: {
          reused: true,
          changedFiles: 0,
          reason: 'No analyzed file changed (mtime/size) and settings are unchanged; the previous graph was reused.'
        }
      };
      this.lastResult = reused;
      onProgress('No source changes detected; reusing the previous analysis.');
      return reused;
    }

    const analyzers = this.analyzers
      .map(analyzer => ({
        analyzer,
        files: discovery.files.filter(file => analyzer.supports(file))
      }))
      .filter(entry => entry.files.length > 0);

    if (analyzers.length === 0) {
      const result: AnalysisResult = {
        schemaVersion: SCHEMA_VERSION,
        projectRoot: options.projectRoot,
        language: 'multi',
        languages: [],
        generatedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
        filesAnalyzed: 0,
        nodes: [],
        edges: [],
        capabilities: {},
        diagnostics: [
          ...diagnostics,
          {
            severity: 'warning',
            message: `No supported source files were found under ${options.projectRoot}. ` +
              `Supported extensions: ${extensionsFor(this.analyzers).join(', ')}.`,
            code: 'IMPACTSCOPE_NO_FILES'
          }
        ],
        unsupported: [],
        partial: { partial: false, reasons: [], droppedNodes: 0, droppedEdges: 0 },
        incremental: {
          reused: false,
          changedFiles: 0,
          reason: 'No supported source files were discovered.'
        }
      };
      this.lastResult = result;
      return result;
    }

    // Never let per-adapter floors push the combined budget above maxNodes.
    const perAdapterBudget = Math.max(50, Math.floor(maxNodes / analyzers.length));
    const results: Array<{ analyzerId: LanguageId; result: AdapterResult }> = [];
    for (const entry of analyzers) {
      if (signal?.isCancellationRequested) {
        throw new AnalysisCancelledError();
      }
      onProgress(
        `Analyzing ${entry.files.length} ${entry.analyzer.label} file${entry.files.length === 1 ? '' : 's'}…`
      );
      const result = await entry.analyzer.analyzeProject({
        projectRoot: options.projectRoot,
        files: entry.files,
        maxNodes: perAdapterBudget,
        signal,
        onProgress: (message) => onProgress(message),
        pythonCommand: options.pythonCommand ?? this.options.pythonCommand,
        extensionRoot: this.options.extensionRoot
      });
      results.push({ analyzerId: entry.analyzer.id, result });
    }
    if (signal?.isCancellationRequested) {
      throw new AnalysisCancelledError();
    }

    onProgress('Merging language graphs…');
    const nodesById = new Map<string, AdapterResult['nodes'][number]>();
    const edgesById = new Map<string, AdapterResult['edges'][number]>();
    const languages = new Set<LanguageId>();
    const capabilities: Partial<Record<LanguageId, LanguageCapabilities>> = {};
    const unsupported = new Set<string>();
    let filesAnalyzed = 0;
    let droppedNodes = 0;
    let droppedEdges = 0;

    for (const { analyzerId, result } of results) {
      filesAnalyzed += result.filesAnalyzed;
      diagnostics.push(...result.diagnostics);
      droppedNodes += result.droppedNodes;
      droppedEdges += result.droppedEdges;
      for (const message of result.unsupported) unsupported.add(message);
      const resultLanguages = result.languages ?? [result.language];
      for (const language of resultLanguages) {
        languages.add(language);
        capabilities[language] = result.capabilities;
      }
      for (const node of result.nodes) {
        if (!nodesById.has(node.id)) {
          nodesById.set(node.id, node);
        }
      }
      // Adapter builders number edges from 1, so the same id ("e1:CALLS") can
      // appear in several language graphs. Namespace before merging.
      for (const edge of result.edges) {
        const id = `${analyzerId}:${edge.id}`;
        if (!edgesById.has(id)) {
          edgesById.set(id, { ...edge, id });
        }
      }
    }

    const nodes = Array.from(nodesById.values());
    const nodeIds = new Set(nodes.map(node => node.id));
    const edges = Array.from(edgesById.values()).filter(
      edge => nodeIds.has(edge.source) && nodeIds.has(edge.target)
    );

    if (droppedNodes > 0) {
      const message = `${droppedNodes} nodes were omitted because the graph reached "impactscope.maxGraphNodes" (${maxNodes}).`;
      diagnostics.push({ severity: 'warning', message, code: 'IMPACTSCOPE_NODE_LIMIT' });
      partialReasons.push(message);
    }
    if (droppedEdges > 0) {
      const message = `${droppedEdges} edges were omitted because the graph reached its edge budget.`;
      diagnostics.push({ severity: 'warning', message, code: 'IMPACTSCOPE_EDGE_LIMIT' });
      partialReasons.push(message);
    }
    if (nodes.length === 0) {
      diagnostics.push({
        severity: 'warning',
        message: 'Analyzers produced no graph nodes for the discovered files.',
        code: 'IMPACTSCOPE_EMPTY_GRAPH'
      });
    }

    const languageList = Array.from(languages).sort();
    const summary = languageList.map(language => LANGUAGE_LABELS[language]).join(', ');
    diagnostics.push({
      severity: 'info',
      message:
        `ImpactScope analyzed ${filesAnalyzed} file(s) across ${languageList.length} language(s)` +
        `${summary ? ` (${summary})` : ''}: ${nodes.length} nodes, ${edges.length} edges.`,
      code: 'IMPACTSCOPE_ANALYSIS_SUMMARY'
    });

    const result: AnalysisResult = {
      schemaVersion: SCHEMA_VERSION,
      projectRoot: options.projectRoot,
      language: languageList.length === 1 ? languageList[0]! : 'multi',
      languages: languageList,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      filesAnalyzed,
      nodes,
      edges,
      capabilities,
      diagnostics: dedupeDiagnostics(diagnostics),
      unsupported: Array.from(unsupported),
      partial: {
        partial: partialReasons.length > 0,
        reasons: partialReasons,
        droppedNodes,
        droppedEdges
      },
      incremental: {
        reused: false,
        changedFiles,
        reason: this.snapshot
          ? 'Source files or analysis settings changed; a full analysis ran.'
          : 'Initial analysis; no reusable snapshot existed.'
      }
    };
    this.lastResult = result;
    this.snapshot = { key: snapshotKey, entries: signature, result };
    onProgress(
      `Analysis complete: ${nodes.length} nodes and ${edges.length} edges from ${filesAnalyzed} files.`
    );
    return result;
  }
}

export function displayProjectName(projectRoot: string): string {
  return path.basename(projectRoot) || projectRoot;
}
