# ImpactGraph.hpp — Library Guide

Header-only C++ graph library used by the native engine. Requires C++14 or newer; the project builds
it as C++17. Dependencies: standard library only. A standalone `json.hpp` is bundled for the engine,
not required by the library itself.

```cpp
#include "ImpactGraph.hpp"
using namespace impactgraph;
```

## Core types

| Type | Fields / meaning |
| --- | --- |
| `NodeId`, `EdgeId` | `std::string` aliases |
| `Confidence` | `Resolved`, `Inferred`, `Unresolved` (+ `confidenceName`, `confidenceFromName`) |
| `Direction` | `Outgoing`, `Incoming` (+ `directionName`) |
| `SourceLocation` | `filePath`, 1-based start/end line and column, `valid()` |
| `GraphNode` | `id`, `name`, `kind`, `language`, `filePath`, `scope`, `location`, `external`, `metadata` |
| `GraphEdge` | `id`, `source`, `target`, `type` (string), `confidence`, `location`, `metadata` |
| `TraversalOptions` | `maxDepth` (-1 unlimited), `maxVisited` (0 unlimited), `edgeTypes` (empty = all), `includeExternal` |
| `TraversalStep` | `id`, `depth`, `parent`, `edgeId`, `edgeType`, `confidence` |
| `TraversalResult` | `steps`, `depths`, `truncated`, `edgeVisits`, `contains()`, `depthOf()` |

`GraphError` is thrown for structurally invalid caller operations.

## Graph storage

`DependencyGraph` derives from `Graph`, a directed multigraph with insertion-order iteration.

```cpp
DependencyGraph graph;
graph.addNode(Node{...});        // false on empty/duplicate id
graph.addEdge(Edge{...});        // false on missing endpoints or duplicate edge id
graph.removeNode("id");
graph.removeEdge("id");
graph.findNode("id");            // const GraphNode*
graph.findEdge("id");            // const GraphEdge*
graph.hasNode("id");
graph.nodes(); graph.edges();    // vectors of const pointers in insertion order
graph.outgoingEdges("id"); graph.incomingEdges("id");
graph.inDegree("id"); graph.outDegree("id");
graph.validate();                // vector<string>; empty = consistent
graph.nodeIds();
```

`DependencyGraph` adds `dependenciesOf(id, edgeTypes)` (outgoing neighbors),
`dependentsOf(id, edgeTypes)` (incoming neighbors), and `hasRelationship(source, target, type)`.

## Traversal

```cpp
TraversalOptions options;
options.maxDepth = 6;
options.edgeTypes = {"CALLS", "REFERENCES"};
options.includeExternal = false;

TraversalResult out = GraphTraversal::bfs(graph, "checkout", Direction::Outgoing, options);
TraversalResult in  = GraphTraversal::dfs(graph, "tax", Direction::Incoming, options);
TraversalResult any = GraphTraversal::traverse(graph, "tax", Direction::Incoming, /*depthFirst=*/false, options);
```

BFS gives shortest-depth order; DFS records discovery order. `truncated` is set when `maxVisited`
stops expansion. The start node is at depth 0 and is not part of `steps`.

## Reverse dependencies

```cpp
auto direct = ReverseDependencyAnalyzer::directDependents(graph, "tax");
auto deps   = ReverseDependencyAnalyzer::directDependencies(graph, "tax");
auto all    = ReverseDependencyAnalyzer::transitiveDependents(graph, "tax", options);
auto allDep = ReverseDependencyAnalyzer::transitiveDependencies(graph, "tax", options);
```

## Reachability

```cpp
auto nodes  = ReachabilityAnalyzer::reachable(graph, "main", Direction::Outgoing, options);
bool yes    = ReachabilityAnalyzer::canReach(graph, "main", "tax", Direction::Outgoing, options);
auto depths = ReachabilityAnalyzer::depths(graph, "main", Direction::Outgoing, options);
```

## Paths

```cpp
// One shortest path (BFS).
PathExtractor::Path shortest =
    PathExtractor::shortestPath(graph, "main", "tax", Direction::Outgoing, /*maxDepth=*/24);

// All requested simple paths, with an exploration budget.
PathExtractor::SearchResult search =
    PathExtractor::searchPaths(graph, "main", "tax", Direction::Outgoing,
                               /*maxPaths=*/5, /*maxDepth=*/24, /*maxEdgeVisits=*/250000);
if (search.truncated) { /* absence was not proven */ }
for (const auto& path : search.paths) {
    // path.nodes, path.edges, path.length(), path.empty()
}

// Convenience wrapper without budget reporting.
std::vector<PathExtractor::Path> paths =
    PathExtractor::paths(graph, "main", "tax", Direction::Outgoing, 5, 24);

// One shortest explanation per target.
auto explanations = PathExtractor::shortestPathsToTargets(graph, "change", targets,
                                                          Direction::Incoming);
```

Simple-path enumeration is exponential on dense cyclic graphs; the default budget is 250,000 edge
inspections. `maxPaths` is capped at 64 by the engine.

## Cycles

```cpp
std::vector<std::vector<NodeId>> sccs = CycleDetector::stronglyConnectedComponents(graph);
std::vector<std::vector<NodeId>> cycles = CycleDetector::findCycles(graph, /*limit=*/64);
bool cyclic = CycleDetector::hasCycle(graph);
```

Kosaraju's algorithm, iterative. `findCycles` returns SCCs of size > 1 plus self-loops.

## Impact

```cpp
TraversalOptions options;
options.maxDepth = 6;
options.includeExternal = false;
options.edgeTypes = {"CALLS", "REFERENCES", "USES", "INHERITS",
                     "DATA_DEPENDENCY", "CONTROL_DEPENDENCY"};

ImpactAnalyzer::Result impact =
    ImpactAnalyzer::compute(graph, "calculateTax", options,
                            /*includeExplanations=*/true, /*maxExplanations=*/60);
// impact.direct / impact.indirect: vectors of ImpactEntry {id, depth, viaEdgeType, confidence}
// impact.depths: node -> depth
// impact.explanations: impacted node -> Path to target
// impact.impactedCount(), impact.truncated
```

The target is excluded from its own impact. Explanations are shortest paths from each impacted node
to the target using the same direction/options.

## Dependency metrics

```cpp
TraversalOptions options;   // edgeTypes default: CALLS, REFERENCES, INHERITS,
                            // IMPLEMENTS, COMPOSES, IMPORTS, DEPENDS_ON
DependencyMetrics::Result metrics = DependencyMetrics::compute(graph, options);

// metrics.metrics[i] is DependencyMetrics::NodeMetric:
//   id, fanIn, fanOut,
//   afferent (Ca, internal dependents), efferent (Ce, internal dependencies),
//   externalIncoming, externalOutgoing, component,
//   instability, instabilityDefined
// metrics.components[j] is ComponentMetric { nodes, cyclic }  (SCCs)
// metrics.deepestChain, internalNodes, externalNodes, dependencyEdges,
// metrics.cycleCount, cyclicNodes, maxDepth, averageFanIn, averageFanOut
```

Counts are over **distinct neighbours**, not edge instances: two call sites between the same two
nodes count once. Ca/Ce exclude external nodes so internal coupling is never mixed with third-party
dependencies. `instability` is defined only when `Ca + Ce > 0`.

## Filtering and statistics

```cpp
DependencyGraph sub   = GraphFilter::inducedSubgraph(graph, nodeIds);
DependencyGraph calls = GraphFilter::byEdgeTypes(graph, {"CALLS"});
DependencyGraph fns   = GraphFilter::byNodeKinds(graph, {"function", "method"});
DependencyGraph noExt = GraphFilter::withoutExternal(graph);
DependencyGraph near  = GraphFilter::neighborhood(graph, "tax", /*depth=*/2);

GraphStats stats = analyzeGraph(graph);
// nodeCount, edgeCount, externalNodes, orphanNodes, cycleCount,
// nodeKinds, edgeTypes (maps)
```

## Build and test independently

```sh
cmake -S native -B native/build -G Ninja
cmake --build native/build
ctest --test-dir native/build --output-on-failure
./native/build/impactgraph-example
```

`native/tests/test_impactgraph.cpp` covers construction, traversal limits/directions, reverse
dependencies, shortest/simple paths, path budget truncation, SCC/self-loop cycles, reachability,
impact, dependency metrics (distinct-neighbour fan-in/out, Ca/Ce, instability, SCC membership,
depth), filters, and stats.

## Design notes

- Adjacency stores edge **ids**, so traversal always sees current edge type/confidence metadata.
- Insertion order is preserved for deterministic serialization and tests.
- The library has no notion of language semantics; adapters decide edge orientation. Convention:
  CALLS dependent→dependency, DATA/CONTROL definition→use. The extension flips DATA/CONTROL into an
  impact view before calling traversal/impact/slice/cycle operations.
- The header stays C++14-compatible (no `std::optional`, structured bindings, etc.).
