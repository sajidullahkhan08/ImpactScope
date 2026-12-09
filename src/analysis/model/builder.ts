import * as path from 'node:path';
import {
  AnalysisEdge,
  AnalysisNode,
  Confidence,
  EdgeType,
  LanguageId,
  NodeKind,
  NodeSummary,
  SourceLocation
} from './types';

export interface AddNodeInput {
  id?: string;
  name: string;
  kind: NodeKind;
  language: LanguageId;
  filePath: string;
  scope?: string;
  location: SourceLocation;
  external?: boolean;
  metadata?: Record<string, string>;
}

export interface AddEdgeInput {
  source: string;
  target: string;
  type: EdgeType;
  confidence?: Confidence;
  location?: SourceLocation;
  metadata?: Record<string, string>;
}

export interface FinalizeOptions {
  maxNodes?: number;
  maxEdges?: number;
}

export interface FinalizeResult {
  nodes: AnalysisNode[];
  edges: AnalysisEdge[];
  droppedNodes: number;
  droppedEdges: number;
}

const CONFIDENCE_RANK: Record<Confidence, number> = {
  unresolved: 0,
  inferred: 1,
  resolved: 2
};

export function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

export function projectRelative(root: string, filePath: string): string {
  const relative = path.relative(root, filePath);
  const normalized = toPosix(relative);
  return normalized === '' ? '.' : normalized;
}

export function makeNodeId(
  language: LanguageId,
  kind: NodeKind,
  filePath: string,
  qualifiedName: string,
  line: number,
  column = 1
): string {
  const scope = toPosix(filePath);
  return `${language}:${kind}:${scope}#${qualifiedName || '<anonymous>'}@${line}:${column}`;
}

export class ModelBuilder {
  private readonly nodes = new Map<string, AnalysisNode>();
  private readonly edges = new Map<string, AnalysisEdge>();
  private readonly edgeKeys = new Set<string>();
  private readonly externals = new Map<string, string>();
  private edgeCounter = 0;

  nodeCount(): number {
    return this.nodes.size;
  }

  edgeCount(): number {
    return this.edges.size;
  }

  hasNode(id: string): boolean {
    return this.nodes.has(id);
  }

  getNode(id: string): AnalysisNode | undefined {
    return this.nodes.get(id);
  }

  addNode(input: AddNodeInput): AnalysisNode | undefined {
    if (!input.name || !input.kind || !input.language) return undefined;
    const id =
      input.id ??
      makeNodeId(
        input.language,
        input.kind,
        input.filePath,
        input.name,
        input.location.startLine,
        input.location.startColumn
      );
    // Ids embed the declaration position, so an existing id identifies the same
    // declaration and must be returned instead of creating a duplicate node.
    const existing = this.nodes.get(id);
    if (existing) return existing;

    const node: AnalysisNode = {
      id,
      name: input.name,
      kind: input.kind,
      language: input.language,
      filePath: toPosix(input.filePath),
      scope: input.scope,
      location: {
        ...input.location,
        filePath: toPosix(input.location.filePath || input.filePath)
      },
      external: input.external ?? false,
      metadata: input.metadata
    };
    this.nodes.set(id, node);
    return node;
  }

  addFileNode(language: LanguageId, filePath: string): AnalysisNode | undefined {
    return this.addNode({
      id: `file:${toPosix(filePath)}`,
      name: path.posix.basename(toPosix(filePath)),
      kind: 'file',
      language,
      filePath,
      location: {
        filePath,
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 1
      },
      metadata: { role: 'source-file' }
    });
  }

  addEdge(input: AddEdgeInput): AnalysisEdge | undefined {
    if (!this.nodes.has(input.source) || !this.nodes.has(input.target)) return undefined;
    if (
      input.source === input.target &&
      (input.type === 'DATA_DEPENDENCY' || input.type === 'CONTROL_DEPENDENCY')
    ) {
      // A definition and use of the same node is not a dependency, and a
      // self-loop would pollute cycle detection and slicing.
      return undefined;
    }
    const key = `${input.source}\u0000${input.target}\u0000${input.type}`;
    const existingKey = this.edgeKeys.has(key);
    if (existingKey) {
      const existing = this.edges.get(key);
      if (existing) {
        const confidence = input.confidence ?? 'inferred';
        if (CONFIDENCE_RANK[confidence] > CONFIDENCE_RANK[existing.confidence]) {
          existing.confidence = confidence;
        }
        const count = Number(existing.metadata?.occurrences ?? '1') + 1;
        existing.metadata = { ...(existing.metadata ?? {}), occurrences: String(count) };
      }
      return existing;
    }

    this.edgeCounter += 1;
    const id = `e${this.edgeCounter}:${input.type}`;
    const edge: AnalysisEdge = {
      id,
      source: input.source,
      target: input.target,
      type: input.type,
      confidence: input.confidence ?? 'inferred',
      location: input.location
        ? { ...input.location, filePath: toPosix(input.location.filePath) }
        : undefined,
      metadata: input.metadata
    };
    this.edges.set(key, edge);
    this.edgeKeys.add(key);
    return edge;
  }

  /**
   * Creates (or reuses) a node for a symbol outside the analyzed project.
   * External nodes are marked and hidden by default in the visualization.
   */
  externalNode(
    language: LanguageId,
    name: string,
    kind: NodeKind = 'function',
    filePath = '',
    line = 0,
    scope = 'external'
  ): AnalysisNode | undefined {
    const cleanName = name.trim();
    if (!cleanName) return undefined;
    const key = `${language}\u0000${cleanName}`;
    const cached = this.externals.get(key);
    if (cached) return this.nodes.get(cached);
    const node = this.addNode({
      id: `external:${language}:${cleanName}`,
      name: cleanName,
      kind,
      language,
      filePath,
      scope,
      location: {
        filePath,
        startLine: line,
        startColumn: 1,
        endLine: line,
        endColumn: 1
      },
      external: true,
      metadata: { external: 'true' }
    });
    if (node) this.externals.set(key, node.id);
    return node;
  }

  finalize(options: FinalizeOptions = {}): FinalizeResult {
    const maxNodes = options.maxNodes ?? 20000;
    const maxEdges = options.maxEdges ?? 120000;
    let nodes = Array.from(this.nodes.values());
    let droppedNodes = 0;

    if (nodes.length > maxNodes) {
      const internal = nodes.filter((node) => !node.external);
      const external = nodes.filter((node) => node.external);
      const kept = internal.slice(0, maxNodes);
      const remaining = Math.max(0, maxNodes - kept.length);
      nodes = kept.concat(external.slice(0, remaining));
      droppedNodes = this.nodes.size - nodes.length;
    }

    const included = new Set(nodes.map((node) => node.id));
    let edges = Array.from(this.edges.values()).filter(
      (edge) => included.has(edge.source) && included.has(edge.target)
    );
    let droppedEdges = this.edges.size - edges.length;
    if (edges.length > maxEdges) {
      droppedEdges += edges.length - maxEdges;
      edges = edges.slice(0, maxEdges);
    }

    return { nodes, edges, droppedNodes, droppedEdges };
  }
}

export function toSummary(node: AnalysisNode): NodeSummary {
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    language: node.language,
    filePath: node.filePath,
    scope: node.scope,
    startLine: node.location.startLine,
    startColumn: node.location.startColumn,
    endLine: node.location.endLine,
    endColumn: node.location.endColumn,
    external: node.external ?? false,
    metadata: node.metadata ?? {}
  };
}

export function nodeDepth(
  node: AnalysisNode,
  position: { line: number; character: number }
): number {
  if (node.kind === 'file') return Number.MAX_SAFE_INTEGER;
  return (
    (node.location.endLine - node.location.startLine) * 10000 +
    (node.location.endColumn - node.location.startColumn)
  );
}
