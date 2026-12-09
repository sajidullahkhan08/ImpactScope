# Native Engine Protocol

`impactscope-engine` is a short-lived child process. One JSON request object is read from stdin,
one JSON response object is written to stdout, and human-readable logs go to stderr. Requests are
not multiplexed.

- Engine version: `0.2.0` (`--version` also prints it)
- Protocol version: `1`
- Limits: 100,000 nodes / 500,000 edges per request
- Request errors exit code 2; internal errors exit code 3; successful requests exit 0
- Path search inspects at most `maxEdgeVisits` edges (default 250,000)

## Request envelope

```json
{
  "id": "caller-defined string (optional, default \"unspecified\")",
  "operation": "ping | validate | analyze | metrics | traverse | paths | impact | slice | cycles | reachability",
  "graph": { "nodes": [], "edges": [] },
  "start": "node-id (traverse, reachability)",
  "source": "node-id (paths)",
  "target": "node-id (paths, impact, slice)",
  "options": {}
}
```

`graph` is required for validate/analyze and for every operation that touches nodes or edges.

### Node schema

```json
{
  "id": "node-id",
  "name": "display name",
  "kind": "function | method | class | file | variable | ...",
  "language": "typescript | c | cpp | java | python | javascript",
  "filePath": "relative/path.ts",
  "scope": "optional container",
  "startLine": 1, "startColumn": 1, "endLine": 3, "endColumn": 2,
  "external": false,
  "metadata": { "key": "string value" }
}
```

A nested `sourceLocation` object is also accepted. Missing `id` values are generated; duplicate or
missing ids are rejected and counted. Missing `name` defaults to `id`; missing `kind`/`language`
default to `unknown`; missing `confidence` on edges defaults to `resolved`.

### Edge schema

```json
{
  "id": "edge-id",
  "source": "dependent-node-id",
  "target": "dependency-node-id",
  "type": "CALLS | IMPORTS | INHERITS | DATA_DEPENDENCY | CONTROL_DEPENDENCY | ...",
  "confidence": "resolved | inferred | unresolved",
  "filePath": "relative/path.ts",
  "startLine": 10, "startColumn": 3,
  "metadata": {}
}
```

Edges whose endpoints are absent are rejected and reported as warnings. Unknown edge type strings
are preserved.

## Responses

Success:

```json
{
  "protocolVersion": 1,
  "id": "same id",
  "operation": "impact",
  "ok": true,
  "engineVersion": "0.2.0",
  "elapsedMs": 4,
  "result": {},
  "warnings": ["rejected edge ..."],
  "rejected": { "nodes": 0, "edges": 0 }
}
```

Error (stdout, plus stderr `error: CODE: message`):

```json
{
  "protocolVersion": 1,
  "id": "same id",
  "operation": "traverse",
  "ok": false,
  "error": { "code": "NODE_NOT_FOUND", "message": "node not found: x" }
}
```

Error codes: `INVALID_JSON`, `INVALID_REQUEST`, `INVALID_GRAPH`, `GRAPH_TOO_LARGE`,
`INVALID_ARGUMENT`, `NODE_NOT_FOUND`, `UNKNOWN_OPERATION`, `INTERNAL_ERROR`.

## Operations

### ping

No graph required. Result: engine name, version, protocolVersion, library name, and the exact
supported-operations list (`ping`, `analyze`, `metrics`, `traverse`, `paths`, `impact`, `slice`,
`cycles`, `reachability`, `validate`). Used by `EngineClient` for discovery and compatibility checks.

### validate

Result: `{ valid, problems: string[], stats }`. `stats` includes `nodes`, `edges`,
`externalNodes`, `orphanNodes`, `cycleCount`, `nodeKinds`, `edgeTypes`, `topDependents`.

### analyze

Result is the same `stats` object (no traversal).

### metrics

Inputs: `graph`; options `edgeTypes` (default CALLS, REFERENCES, INHERITS, IMPLEMENTS, COMPOSES,
IMPORTS, DEPENDS_ON), `cycleLimit` (default 256, minimum 1).

Result:

```json
{
  "nodes": [
    { "id": "...", "name": "...", "fanIn": 3, "fanOut": 2,
      "afferent": 3, "efferent": 2, "externalIncoming": 0, "externalOutgoing": 1,
      "component": 0, "instability": 0.4 }
  ],
  "cycles": [{ "component": 2, "size": 3, "nodes": [] }],
  "cycleCount": 1,
  "cyclicNodes": 3,
  "cyclesTruncated": false,
  "maxDependencyDepth": 7,
  "deepestChain": []
}
```

`instability` is `null` when `afferent + efferent` is zero. `cyclesTruncated` is true when the
`cycleLimit` cut the listing. `DependencyMetricsService` derives fan-in/out, Ca/Ce, health and risks
from this payload extensions-side.

### traverse

Inputs: `start`; options `direction` (`outgoing` default / `incoming`), `depth` (-1 = unlimited),
`maxVisited`, `includeExternal` (default true), `edgeTypes` (empty/absent = all), `algorithm`
(`bfs` default / `dfs`).

Result:

```json
{
  "visitedCount": 4, "discoveredCount": 3, "truncated": false, "edgeVisits": 5,
  "start": { "id": "..." }, "direction": "outgoing",
  "steps": [
    { "id": "n2", "name": "...", "depth": 1, "parent": "n1",
      "viaEdgeId": "e1", "viaEdgeType": "CALLS", "confidence": "resolved" }
  ]
}
```

### paths

Inputs: `source`, `target`; options `direction` (default outgoing), `maxPaths` (default 8, capped 64),
`maxDepth` (default 64), `maxEdgeVisits` (default 250,000, minimum 1,000).

Result: `{ source, target, direction, paths: [{ nodes, edges, length }], truncated, visitedEdges }`.
`truncated: true` means the exploration budget ended before `maxPaths`; no path may exist but absence
was not proven.

### impact

Inputs: `target`; options `depth` (default 6), `maxVisited`, `includeExternal` (default false),
`edgeTypes` (empty = all), `includeExplanations` (default true), `maxExplanations` (default 60).

Result: `{ target, direct: [entry], indirect: [entry], impactedCount, truncated, explanations,
analysisDepth }`, where an entry is a node plus `depth`, `direct`, `viaEdgeType`, `confidence`; and
`explanations` maps node id → `{ nodes, edges, length }` (a path from the impacted node to the
target).

### slice

Inputs: `target`; options `direction` (`backward` default / `forward`), `edgeTypes` (default
`["DATA_DEPENDENCY","CONTROL_DEPENDENCY"]`), `depth` (default -1). External nodes are excluded.

Result: `{ target, direction, edgeTypes, components: [node + depth/viaEdgeType/confidence], edges,
count, truncated }`. The engine walks incoming edges for `backward` and outgoing for `forward` on the
serialized graph; the extension sends its dependency-oriented view and inverts the requested
direction.

### cycles

Option `limit` (default 64, capped 512). Result: `{ cycles: [{ nodes: [...], size }], count }`.
Components are strongly connected components of size > 1 or self-loops.

### reachability

Inputs: `start`; options `direction` (default outgoing), `depth` (default -1), `includeExternal`
(default true), `edgeTypes` (empty = all).

Result: `{ start, direction, nodes: [node + depth], count }`.

## Example

```json
{"id":"1","operation":"ping"}
```

```json
{"protocolVersion":1,"id":"1","operation":"ping","ok":true,"engineVersion":"0.2.0","elapsedMs":0,"result":{"engine":"impactscope-engine","version":"0.2.0","protocolVersion":1,"library":"ImpactGraph.hpp","operations":["ping","analyze","metrics","traverse","paths","impact","slice","cycles","reachability","validate"]},"warnings":[],"rejected":{"nodes":0,"edges":0}}
```

## Client notes

`EngineClient` validates `protocolVersion` on ping, enforces a 120-second timeout per request,
kills the child on cancellation, captures stderr in `EngineError`, and converts the raw node/edge
summaries into extension model types. See `src/analysis/engineClient.ts`.
