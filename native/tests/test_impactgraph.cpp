// Standalone unit tests for ImpactGraph.hpp. No external test framework is
// required; the executable returns non-zero on the first failed assertion.
#include "ImpactGraph.hpp"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

using namespace impactgraph;

namespace {

int g_checks = 0;
int g_failures = 0;

#define CHECK(condition)                                                       \
    do {                                                                       \
        ++g_checks;                                                            \
        if (!(condition)) {                                                    \
            ++g_failures;                                                      \
            std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__,       \
                         #condition);                                          \
        }                                                                      \
    } while (0)

#define CHECK_EQ(actual, expected)                                             \
    do {                                                                       \
        ++g_checks;                                                            \
        if (!((actual) == (expected))) {                                       \
            ++g_failures;                                                      \
            std::fprintf(stderr, "FAIL %s:%d: expected %s\n", __FILE__,        \
                         __LINE__, #expected);                                 \
        }                                                                      \
    } while (0)

GraphNode makeNode(const std::string& id, const std::string& kind = "function",
                   const std::string& language = "test", bool external = false) {
    GraphNode node;
    node.id = id;
    node.name = id;
    node.kind = kind;
    node.language = language;
    node.filePath = "test." + language;
    node.location.filePath = node.filePath;
    node.location.startLine = 1;
    node.location.startColumn = 1;
    node.location.endLine = 1;
    node.location.endColumn = 10;
    node.external = external;
    return node;
}

bool addEdge(Graph& graph, const std::string& id, const std::string& source,
             const std::string& target, const std::string& type = "CALLS",
             Confidence confidence = Confidence::Resolved) {
    GraphEdge edge;
    edge.id = id;
    edge.source = source;
    edge.target = target;
    edge.type = type;
    edge.confidence = confidence;
    return graph.addEdge(edge);
}

void testEmptyGraph() {
    Graph graph;
    CHECK_EQ(graph.nodeCount(), 0u);
    CHECK_EQ(graph.edgeCount(), 0u);
    CHECK(graph.empty());
    CHECK(graph.findNode("missing") == nullptr);
    CHECK_EQ(GraphTraversal::bfs(graph, "missing", Direction::Outgoing).steps.size(), 0u);
    CHECK_EQ(ReachabilityAnalyzer::reachable(graph, "missing", Direction::Outgoing).size(), 0u);
    CHECK(CycleDetector::findCycles(graph).empty());
    CHECK(graph.validate().empty());
}

void testSingleNode() {
    Graph graph;
    CHECK(graph.addNode(makeNode("main")));
    CHECK_EQ(graph.nodeCount(), 1u);
    CHECK(graph.findNode("main") != nullptr);
    CHECK_EQ(graph.outDegree("main"), 0u);
    CHECK_EQ(graph.inDegree("main"), 0u);
    CHECK_EQ(GraphTraversal::bfs(graph, "main", Direction::Outgoing).steps.size(), 0u);
    CHECK(ReachabilityAnalyzer::canReach(graph, "main", "main", Direction::Outgoing));
    CHECK(graph.validate().empty());
}

void testDisconnectedGraph() {
    Graph graph;
    graph.addNode(makeNode("a"));
    graph.addNode(makeNode("b"));
    graph.addNode(makeNode("c"));
    addEdge(graph, "e1", "a", "b");
    CHECK_EQ(GraphTraversal::bfs(graph, "a", Direction::Outgoing).steps.size(), 1u);
    CHECK(!ReachabilityAnalyzer::canReach(graph, "a", "c", Direction::Outgoing));
    const GraphStats stats = analyzeGraph(graph);
    CHECK_EQ(stats.orphanNodes, 1u);
}

void testDuplicateInsertionAndMissingNodes() {
    Graph graph;
    CHECK(graph.addNode(makeNode("a")));
    CHECK(!graph.addNode(makeNode("a")));
    CHECK(!graph.addNode(GraphNode()));
    CHECK(!graph.addEdge(GraphEdge()));
    CHECK(addEdge(graph, "e1", "a", "a"));
    CHECK(!addEdge(graph, "e1", "a", "a"));
    graph.addNode(makeNode("b"));
    GraphEdge missing;
    missing.id = "e2";
    missing.source = "a";
    missing.target = "does-not-exist";
    missing.type = "CALLS";
    CHECK(!graph.addEdge(missing));
    CHECK_EQ(graph.edgeCount(), 1u);
}

void testForwardReverseTraversalAndDepths() {
    DependencyGraph graph;
    graph.addNode(makeNode("checkout"));
    graph.addNode(makeNode("total"));
    graph.addNode(makeNode("tax"));
    graph.addNode(makeNode("log"));
    addEdge(graph, "e1", "checkout", "total");
    addEdge(graph, "e2", "total", "tax", "DATA_DEPENDENCY");
    addEdge(graph, "e3", "log", "total");

    const TraversalResult forward =
        GraphTraversal::bfs(graph, "checkout", Direction::Outgoing);
    CHECK_EQ(forward.steps.size(), 2u);
    CHECK_EQ(forward.depthOf("total"), 1);
    CHECK_EQ(forward.depthOf("tax"), 2);

    const TraversalResult reverse = GraphTraversal::bfs(graph, "total", Direction::Incoming);
    CHECK_EQ(reverse.steps.size(), 2u);
    CHECK(reverse.contains("checkout"));
    CHECK(reverse.contains("log"));

    const std::vector<NodeId> deps = graph.dependenciesOf("checkout");
    CHECK_EQ(deps.size(), 1u);
    CHECK_EQ(deps[0], "total");
    const std::vector<NodeId> dependents = graph.dependentsOf("total");
    CHECK_EQ(dependents.size(), 2u);
    CHECK(graph.hasRelationship("total", "tax", "DATA_DEPENDENCY"));
}

void testDepthAndTypeFilters() {
    DependencyGraph graph;
    graph.addNode(makeNode("a"));
    graph.addNode(makeNode("b"));
    graph.addNode(makeNode("c"));
    graph.addNode(makeNode("d"));
    addEdge(graph, "e1", "a", "b");
    addEdge(graph, "e2", "b", "c", "DATA_DEPENDENCY");
    addEdge(graph, "e3", "c", "d", "CONTROL_DEPENDENCY");

    TraversalOptions depthOne;
    depthOne.maxDepth = 1;
    CHECK_EQ(GraphTraversal::bfs(graph, "a", Direction::Outgoing, depthOne).steps.size(), 1u);

    TraversalOptions callsOnly;
    callsOnly.edgeTypes.insert("CALLS");
    const TraversalResult calls = GraphTraversal::bfs(graph, "a", Direction::Outgoing, callsOnly);
    CHECK_EQ(calls.steps.size(), 1u);
    CHECK(calls.contains("b"));
    CHECK(!calls.contains("c"));

    TraversalOptions capped;
    capped.maxVisited = 1;
    const TraversalResult cappedResult =
        GraphTraversal::bfs(graph, "a", Direction::Outgoing, capped);
    CHECK(cappedResult.truncated);
    CHECK_EQ(cappedResult.steps.size(), 1u);
}

void testExternalNodes() {
    Graph graph;
    graph.addNode(makeNode("a"));
    graph.addNode(makeNode("printf", "function", "c", true));
    addEdge(graph, "e1", "a", "printf", "CALLS", Confidence::Unresolved);
    TraversalOptions exclude;
    exclude.includeExternal = false;
    CHECK_EQ(GraphTraversal::bfs(graph, "a", Direction::Outgoing, exclude).steps.size(), 0u);
    CHECK_EQ(GraphTraversal::bfs(graph, "a", Direction::Outgoing).steps.size(), 1u);
}

void testCycleDetection() {
    Graph acyclic;
    acyclic.addNode(makeNode("a"));
    acyclic.addNode(makeNode("b"));
    addEdge(acyclic, "e1", "a", "b");
    CHECK(!CycleDetector::hasCycle(acyclic));

    Graph cyclic;
    cyclic.addNode(makeNode("a"));
    cyclic.addNode(makeNode("b"));
    cyclic.addNode(makeNode("c"));
    addEdge(cyclic, "e1", "a", "b");
    addEdge(cyclic, "e2", "b", "c");
    addEdge(cyclic, "e3", "c", "a");
    const std::vector<std::vector<NodeId> > cycles = CycleDetector::findCycles(cyclic);
    CHECK_EQ(cycles.size(), 1u);
    CHECK_EQ(cycles[0].size(), 3u);
    CHECK(CycleDetector::hasCycle(cyclic));

    Graph selfLoop;
    selfLoop.addNode(makeNode("x"));
    addEdge(selfLoop, "e4", "x", "x");
    const std::vector<std::vector<NodeId> > selfCycles = CycleDetector::findCycles(selfLoop);
    CHECK_EQ(selfCycles.size(), 1u);
    CHECK_EQ(selfCycles[0].size(), 1u);
}

void testPathExtraction() {
    Graph graph;
    graph.addNode(makeNode("a"));
    graph.addNode(makeNode("b"));
    graph.addNode(makeNode("c"));
    graph.addNode(makeNode("d"));
    addEdge(graph, "e1", "a", "b");
    addEdge(graph, "e2", "a", "c");
    addEdge(graph, "e3", "b", "d");
    addEdge(graph, "e4", "c", "d");

    const std::vector<PathExtractor::Path> paths =
        PathExtractor::paths(graph, "a", "d", Direction::Outgoing, 10, 10);
    CHECK_EQ(paths.size(), 2u);
    for (std::size_t i = 0; i < paths.size(); ++i) {
        CHECK_EQ(paths[i].length(), 2);
        CHECK_EQ(paths[i].nodes.front(), "a");
        CHECK_EQ(paths[i].nodes.back(), "d");
    }

    const PathExtractor::Path shortest =
        PathExtractor::shortestPath(graph, "a", "d", Direction::Outgoing, 10);
    CHECK_EQ(shortest.nodes.size(), 3u);

    const std::vector<PathExtractor::Path> none =
        PathExtractor::paths(graph, "d", "a", Direction::Outgoing, 10, 10);
    CHECK_EQ(none.size(), 0u);
    const PathExtractor::Path backward =
        PathExtractor::shortestPath(graph, "d", "a", Direction::Incoming, 10);
    CHECK_EQ(backward.nodes.size(), 3u);

    const PathExtractor::SearchResult complete =
        PathExtractor::searchPaths(graph, "a", "d", Direction::Outgoing, 10, 10);
    CHECK_EQ(complete.truncated, false);
    CHECK_EQ(complete.paths.size(), 2u);

    const PathExtractor::SearchResult truncated =
        PathExtractor::searchPaths(graph, "a", "d", Direction::Outgoing, 10, 10, 0);
    CHECK_EQ(truncated.truncated, true);
    CHECK_EQ(truncated.paths.size(), 0u);
    CHECK_EQ(truncated.visitedEdges, 0u);
}

void testImpactAnalysis() {
    DependencyGraph graph;
    graph.addNode(makeNode("target"));
    graph.addNode(makeNode("direct1"));
    graph.addNode(makeNode("direct2"));
    graph.addNode(makeNode("indirect"));
    graph.addNode(makeNode("unrelated"));
    addEdge(graph, "e1", "direct1", "target");
    addEdge(graph, "e2", "direct2", "target", "REFERENCES");
    addEdge(graph, "e3", "indirect", "direct1");
    addEdge(graph, "e4", "unrelated", "target", "CALLS", Confidence::Unresolved);

    TraversalOptions options;
    options.maxDepth = 6;
    const ImpactAnalyzer::Result result = ImpactAnalyzer::compute(graph, "target", options, true);
    CHECK_EQ(result.direct.size(), 3u);
    CHECK_EQ(result.indirect.size(), 1u);
    CHECK_EQ(result.depths.at("indirect"), 2);
    CHECK_EQ(result.explanations.size(), 4u);
    const PathExtractor::Path& explanation = result.explanations.at("indirect");
    CHECK_EQ(explanation.nodes.front(), "indirect");
    CHECK_EQ(explanation.nodes.back(), "target");
    CHECK_EQ(explanation.nodes.size(), 3u);

    TraversalOptions callsOnly;
    callsOnly.edgeTypes.insert("CALLS");
    const ImpactAnalyzer::Result callsResult =
        ImpactAnalyzer::compute(graph, "target", callsOnly, false);
    CHECK_EQ(callsResult.direct.size(), 2u);
    CHECK_EQ(callsResult.indirect.size(), 1u);

    TraversalOptions depthOne;
    depthOne.maxDepth = 1;
    const ImpactAnalyzer::Result shallow = ImpactAnalyzer::compute(graph, "target", depthOne, false);
    CHECK_EQ(shallow.impactedCount(), 3u);
    CHECK_EQ(shallow.indirect.size(), 0u);
}

void testFilteringAndStats() {
    DependencyGraph graph;
    graph.addNode(makeNode("a", "function"));
    graph.addNode(makeNode("b", "function"));
    graph.addNode(makeNode("c", "class"));
    graph.addNode(makeNode("ext", "function", "c", true));
    addEdge(graph, "e1", "a", "b", "CALLS");
    addEdge(graph, "e2", "b", "c", "USES");
    addEdge(graph, "e3", "c", "ext", "CALLS", Confidence::Unresolved);

    const DependencyGraph callsOnly = GraphFilter::byEdgeTypes(graph, std::unordered_set<std::string>{"CALLS"});
    CHECK_EQ(callsOnly.nodeCount(), 4u);
    CHECK_EQ(callsOnly.edgeCount(), 2u);

    const DependencyGraph functions =
        GraphFilter::byNodeKinds(graph, std::unordered_set<std::string>{"function"});
    CHECK_EQ(functions.nodeCount(), 3u);  // a, b and ext are all functions
    CHECK_EQ(functions.edgeCount(), 1u);

    const DependencyGraph internal = GraphFilter::withoutExternal(graph);
    CHECK_EQ(internal.nodeCount(), 3u);
    CHECK_EQ(internal.edgeCount(), 2u);

    const DependencyGraph aroundB = GraphFilter::neighborhood(graph, "b", 1, Direction::Outgoing);
    CHECK_EQ(aroundB.nodeCount(), 2u);  // b and c
    const DependencyGraph aroundBIn =
        GraphFilter::neighborhood(graph, "b", 1, Direction::Incoming);
    CHECK_EQ(aroundBIn.nodeCount(), 2u);  // b and a

    const GraphStats stats = analyzeGraph(graph);
    CHECK_EQ(stats.nodeCount, 4u);
    CHECK_EQ(stats.edgeCount, 3u);
    CHECK_EQ(stats.externalNodes, 1u);
    CHECK_EQ(stats.nodeKinds.at("function"), 3u);
    CHECK_EQ(stats.edgeTypes.at("CALLS"), 2u);
    CHECK_EQ(stats.cycleCount, 0u);
}

void testRemovalAndLifetimes() {
    Graph graph;
    graph.addNode(makeNode("a"));
    graph.addNode(makeNode("b"));
    graph.addNode(makeNode("c"));
    addEdge(graph, "e1", "a", "b");
    addEdge(graph, "e2", "b", "c");
    CHECK(graph.removeEdge("e1"));
    CHECK(!graph.removeEdge("e1"));
    CHECK_EQ(graph.edgeCount(), 1u);
    CHECK_EQ(graph.outDegree("a"), 0u);
    CHECK(graph.removeNode("b"));
    CHECK_EQ(graph.nodeCount(), 2u);
    CHECK_EQ(graph.edgeCount(), 0u);
    CHECK(!graph.removeNode("b"));
    CHECK(graph.validate().empty());

    Graph copy = graph;
    CHECK_EQ(copy.nodeCount(), 2u);
    copy.clear();
    CHECK_EQ(copy.nodeCount(), 0u);
    CHECK_EQ(graph.nodeCount(), 2u);
}

void testDfsMatchesBfs() {
    Graph graph;
    for (int i = 0; i < 50; ++i) graph.addNode(makeNode("n" + std::to_string(i)));
    for (int i = 0; i < 49; ++i) {
        addEdge(graph, "e" + std::to_string(i), "n" + std::to_string(i),
                "n" + std::to_string(i + 1));
    }
    const TraversalResult bfs = GraphTraversal::bfs(graph, "n0", Direction::Outgoing);
    const TraversalResult dfs = GraphTraversal::dfs(graph, "n0", Direction::Outgoing);
    CHECK_EQ(bfs.steps.size(), 49u);
    CHECK_EQ(dfs.steps.size(), 49u);
    CHECK_EQ(bfs.depths.at("n49"), 49);
    CHECK_EQ(dfs.depths.at("n49"), 49);
}

void testLargeSyntheticGraph() {
    const int kSide = 100;
    DependencyGraph graph;
    for (int i = 0; i < kSide * kSide; ++i) {
        graph.addNode(makeNode("n" + std::to_string(i)));
    }
    std::size_t edgeCounter = 0;
    for (int r = 0; r < kSide; ++r) {
        for (int c = 0; c < kSide; ++c) {
            const int id = r * kSide + c;
            if (c + 1 < kSide) {
                addEdge(graph, "e" + std::to_string(edgeCounter++), "n" + std::to_string(id),
                        "n" + std::to_string(id + 1));
            }
            if (r + 1 < kSide) {
                addEdge(graph, "e" + std::to_string(edgeCounter++), "n" + std::to_string(id),
                        "n" + std::to_string(id + kSide), "USES");
            }
        }
    }
    CHECK_EQ(graph.nodeCount(), 10000u);
    CHECK_EQ(graph.edgeCount(), 19800u);

    TraversalOptions options;
    options.maxDepth = 20;
    const ImpactAnalyzer::Result impact = ImpactAnalyzer::compute(graph, "n9999", options, false);
    CHECK(!impact.direct.empty());
    CHECK(!impact.indirect.empty());
    CHECK_EQ(impact.depths.at("n9998"), 1);
    CHECK_EQ(impact.depths.at("n9899"), 1);

    const TraversalResult full = GraphTraversal::bfs(graph, "n0", Direction::Outgoing);
    CHECK_EQ(full.steps.size(), 9999u);
    CHECK(CycleDetector::findCycles(graph).empty());
}

void testDependencyMetrics() {
    Graph graph;
    graph.addNode(makeNode("e"));
    graph.addNode(makeNode("d"));
    graph.addNode(makeNode("a"));
    graph.addNode(makeNode("b"));
    graph.addNode(makeNode("c"));
    graph.addNode(makeNode("libc", "external", "c", true));
    addEdge(graph, "e1", "e", "d");
    addEdge(graph, "e2", "d", "a");
    addEdge(graph, "e3", "a", "b", "CALLS");
    addEdge(graph, "e4", "a", "b", "REFERENCES");
    addEdge(graph, "e5", "a", "libc");
    addEdge(graph, "e6", "a", "b", "CONTAINS");
    addEdge(graph, "e7", "b", "c");
    addEdge(graph, "e8", "c", "b");

    TraversalOptions options;
    options.edgeTypes = std::unordered_set<std::string>{"CALLS", "REFERENCES"};
    const DependencyMetrics::Result metrics = DependencyMetrics::compute(graph, options);

    std::unordered_map<NodeId, const DependencyMetrics::NodeMetric*> byId;
    for (std::size_t i = 0; i < metrics.metrics.size(); ++i) {
        byId[metrics.metrics[i].id] = &metrics.metrics[i];
    }

    CHECK_EQ(byId["a"]->fanOut, 2u);
    CHECK_EQ(byId["a"]->fanIn, 1u);
    CHECK_EQ(byId["a"]->efferent, 1u);
    CHECK_EQ(byId["a"]->externalOutgoing, 1u);
    CHECK_EQ(byId["a"]->instability, 0.5);
    CHECK(byId["a"]->instabilityDefined);
    CHECK_EQ(byId["b"]->fanIn, 2u);
    CHECK_EQ(byId["b"]->fanOut, 1u);
    CHECK_EQ(byId["e"]->instability, 1.0);
    CHECK_EQ(metrics.cycleCount, 1u);
    CHECK_EQ(metrics.cyclicNodes, 2u);
    CHECK_EQ(metrics.maxDepth, 3u);
    CHECK_EQ(metrics.deepestChain.size(), 4u);
    CHECK_EQ(metrics.externalNodes, 1u);
    CHECK_EQ(metrics.internalNodes, 5u);

    Graph lone;
    lone.addNode(makeNode("solo"));
    const DependencyMetrics::Result loneMetrics = DependencyMetrics::compute(lone);
    CHECK_EQ(loneMetrics.maxDepth, 0u);
    CHECK_EQ(loneMetrics.cycleCount, 0u);
    CHECK(!loneMetrics.metrics[0].instabilityDefined);
}

void testSourceLocation() {
    SourceLocation location;
    CHECK(!location.valid());
    location.filePath = "main.c";
    location.startLine = 3;
    CHECK(location.valid());
    GraphNode node = makeNode("x");
    CHECK(node.location.valid());
}

}  // namespace

int main() {
    testEmptyGraph();
    testSingleNode();
    testDisconnectedGraph();
    testDuplicateInsertionAndMissingNodes();
    testForwardReverseTraversalAndDepths();
    testDepthAndTypeFilters();
    testExternalNodes();
    testCycleDetection();
    testPathExtraction();
    testImpactAnalysis();
    testFilteringAndStats();
    testRemovalAndLifetimes();
    testDfsMatchesBfs();
    testLargeSyntheticGraph();
    testDependencyMetrics();
    testSourceLocation();

    std::printf("ImpactGraph tests: %d checks, %d failures\n", g_checks, g_failures);
    if (g_failures != 0) {
        std::fprintf(stderr, "%d test(s) FAILED\n", g_failures);
        return 1;
    }
    std::printf("All ImpactGraph tests passed.\n");
    return 0;
}
