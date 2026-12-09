// ImpactGraph.hpp
// A header-only directed dependency-graph library for ImpactScope.
//
// Design goals:
//   * No third-party dependencies (C++ standard library only).
//   * Compact adjacency-list representation with O(1) node and edge lookup.
//   * Iterative traversals so deep graphs cannot overflow the call stack.
//   * Explicit relationship direction: edges point from dependent -> dependency
//     for program relationships, and definition -> use for data dependencies.
//   * Deterministic, copy-free query results wherever practical.
//
// Written against the C++14 subset of C++17 so it also builds with older
// toolchains; compile with -std=c++17 (or newer) for the project target.
//
// SPDX-License-Identifier: MIT
#pragma once

#include <algorithm>
#include <cstddef>
#include <deque>
#include <functional>
#include <limits>
#include <queue>
#include <set>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace impactgraph {

using NodeId = std::string;
using EdgeId = std::string;

enum class Direction { Outgoing, Incoming };

enum class Confidence { Resolved, Inferred, Unresolved };

inline const char* confidenceName(Confidence value) {
    switch (value) {
        case Confidence::Resolved: return "resolved";
        case Confidence::Inferred: return "inferred";
        case Confidence::Unresolved: return "unresolved";
    }
    return "unresolved";
}

inline Confidence confidenceFromName(const std::string& name) {
    if (name == "resolved") return Confidence::Resolved;
    if (name == "inferred") return Confidence::Inferred;
    return Confidence::Unresolved;
}

inline const char* directionName(Direction value) {
    return value == Direction::Outgoing ? "outgoing" : "incoming";
}

struct SourceLocation {
    std::string filePath;
    int startLine = 0;
    int startColumn = 0;
    int endLine = 0;
    int endColumn = 0;

    bool valid() const { return !filePath.empty() && startLine > 0; }

    bool operator==(const SourceLocation& other) const {
        return filePath == other.filePath && startLine == other.startLine &&
               startColumn == other.startColumn && endLine == other.endLine &&
               endColumn == other.endColumn;
    }
};

struct GraphNode {
    NodeId id;
    std::string name;
    std::string kind;
    std::string language;
    std::string filePath;
    std::string scope;
    SourceLocation location;
    bool external = false;
    std::unordered_map<std::string, std::string> metadata;
};

struct GraphEdge {
    EdgeId id;
    NodeId source;
    NodeId target;
    std::string type;
    Confidence confidence = Confidence::Resolved;
    SourceLocation location;
    std::unordered_map<std::string, std::string> metadata;
};

struct TraversalOptions {
    // -1 means unlimited.
    int maxDepth = -1;
    // 0 means unlimited. Counts discovered nodes excluding the start node.
    std::size_t maxVisited = 0;
    // Empty means all edge types are accepted.
    std::unordered_set<std::string> edgeTypes;
    // When false, external (unresolved) nodes are not expanded or reported.
    bool includeExternal = true;

    bool allowsEdgeType(const std::string& type) const {
        return edgeTypes.empty() || edgeTypes.count(type) != 0;
    }

    bool allowsNode(const GraphNode& node) const {
        return includeExternal || !node.external;
    }
};

struct TraversalStep {
    NodeId id;
    int depth = 0;
    NodeId parent;
    EdgeId edgeId;
    std::string edgeType;
    Confidence confidence = Confidence::Resolved;
};

struct TraversalResult {
    std::vector<TraversalStep> steps;
    std::unordered_map<NodeId, int> depths;
    bool truncated = false;
    std::size_t edgeVisits = 0;

    bool contains(const NodeId& id) const { return depths.find(id) != depths.end(); }

    int depthOf(const NodeId& id) const {
        std::unordered_map<NodeId, int>::const_iterator it = depths.find(id);
        return it == depths.end() ? -1 : it->second;
    }
};

// Thrown only for structurally invalid operations that indicate caller bugs.
class GraphError : public std::runtime_error {
public:
    explicit GraphError(const std::string& message) : std::runtime_error(message) {}
};

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------
// Directed multigraph keyed by string identifiers. Node and edge insertion
// order is preserved for deterministic serialization. Adjacency entries store
// edge ids so edge metadata (type, confidence) is always available during
// traversal without duplicating edge data.
class Graph {
public:
    bool addNode(const GraphNode& node) {
        if (node.id.empty()) return false;
        if (nodes_.find(node.id) != nodes_.end()) return false;
        nodes_.emplace(node.id, node);
        nodeOrder_.push_back(node.id);
        outgoing_[node.id];
        incoming_[node.id];
        return true;
    }

    bool removeNode(const NodeId& id) {
        std::unordered_map<NodeId, GraphNode>::iterator it = nodes_.find(id);
        if (it == nodes_.end()) return false;

        std::vector<EdgeId> incident;
        std::unordered_map<NodeId, std::vector<EdgeId> >::const_iterator outIt = outgoing_.find(id);
        if (outIt != outgoing_.end()) {
            incident.insert(incident.end(), outIt->second.begin(), outIt->second.end());
        }
        std::unordered_map<NodeId, std::vector<EdgeId> >::const_iterator inIt = incoming_.find(id);
        if (inIt != incoming_.end()) {
            incident.insert(incident.end(), inIt->second.begin(), inIt->second.end());
        }
        for (std::size_t i = 0; i < incident.size(); ++i) removeEdge(incident[i]);

        outgoing_.erase(id);
        incoming_.erase(id);
        nodes_.erase(it);
        nodeOrder_.erase(std::remove(nodeOrder_.begin(), nodeOrder_.end(), id), nodeOrder_.end());
        return true;
    }

    const GraphNode* findNode(const NodeId& id) const {
        std::unordered_map<NodeId, GraphNode>::const_iterator it = nodes_.find(id);
        return it == nodes_.end() ? 0 : &it->second;
    }

    bool hasNode(const NodeId& id) const { return nodes_.find(id) != nodes_.end(); }

    bool addEdge(const GraphEdge& edge) {
        if (edge.id.empty() || edge.source.empty() || edge.target.empty()) return false;
        if (edges_.find(edge.id) != edges_.end()) return false;
        if (nodes_.find(edge.source) == nodes_.end()) return false;
        if (nodes_.find(edge.target) == nodes_.end()) return false;
        edges_.emplace(edge.id, edge);
        edgeOrder_.push_back(edge.id);
        outgoing_[edge.source].push_back(edge.id);
        incoming_[edge.target].push_back(edge.id);
        return true;
    }

    bool removeEdge(const EdgeId& id) {
        std::unordered_map<EdgeId, GraphEdge>::iterator it = edges_.find(id);
        if (it == edges_.end()) return false;
        const GraphEdge edge = it->second;

        std::vector<EdgeId>& outVec = outgoing_[edge.source];
        outVec.erase(std::remove(outVec.begin(), outVec.end(), id), outVec.end());
        std::vector<EdgeId>& inVec = incoming_[edge.target];
        inVec.erase(std::remove(inVec.begin(), inVec.end(), id), inVec.end());

        edges_.erase(it);
        edgeOrder_.erase(std::remove(edgeOrder_.begin(), edgeOrder_.end(), id), edgeOrder_.end());
        return true;
    }

    const GraphEdge* findEdge(const EdgeId& id) const {
        std::unordered_map<EdgeId, GraphEdge>::const_iterator it = edges_.find(id);
        return it == edges_.end() ? 0 : &it->second;
    }

    bool hasEdge(const EdgeId& id) const { return edges_.find(id) != edges_.end(); }

    std::size_t nodeCount() const { return nodes_.size(); }
    std::size_t edgeCount() const { return edges_.size(); }
    bool empty() const { return nodes_.empty(); }

    void clear() {
        nodes_.clear();
        edges_.clear();
        outgoing_.clear();
        incoming_.clear();
        nodeOrder_.clear();
        edgeOrder_.clear();
    }

    const std::vector<NodeId>& nodeIds() const { return nodeOrder_; }
    const std::vector<EdgeId>& edgeIds() const { return edgeOrder_; }

    std::vector<const GraphNode*> nodes() const {
        std::vector<const GraphNode*> result;
        result.reserve(nodeOrder_.size());
        for (std::size_t i = 0; i < nodeOrder_.size(); ++i) {
            std::unordered_map<NodeId, GraphNode>::const_iterator it = nodes_.find(nodeOrder_[i]);
            if (it != nodes_.end()) result.push_back(&it->second);
        }
        return result;
    }

    std::vector<const GraphEdge*> edges() const {
        std::vector<const GraphEdge*> result;
        result.reserve(edgeOrder_.size());
        for (std::size_t i = 0; i < edgeOrder_.size(); ++i) {
            std::unordered_map<EdgeId, GraphEdge>::const_iterator it = edges_.find(edgeOrder_[i]);
            if (it != edges_.end()) result.push_back(&it->second);
        }
        return result;
    }

    std::vector<const GraphEdge*> outgoingEdges(const NodeId& id) const {
        std::vector<const GraphEdge*> result;
        std::unordered_map<NodeId, std::vector<EdgeId> >::const_iterator it = outgoing_.find(id);
        if (it == outgoing_.end()) return result;
        result.reserve(it->second.size());
        for (std::size_t i = 0; i < it->second.size(); ++i) {
            const GraphEdge* edge = findEdge(it->second[i]);
            if (edge) result.push_back(edge);
        }
        return result;
    }

    std::vector<const GraphEdge*> incomingEdges(const NodeId& id) const {
        std::vector<const GraphEdge*> result;
        std::unordered_map<NodeId, std::vector<EdgeId> >::const_iterator it = incoming_.find(id);
        if (it == incoming_.end()) return result;
        result.reserve(it->second.size());
        for (std::size_t i = 0; i < it->second.size(); ++i) {
            const GraphEdge* edge = findEdge(it->second[i]);
            if (edge) result.push_back(edge);
        }
        return result;
    }

    std::size_t outDegree(const NodeId& id) const { return outgoingEdges(id).size(); }
    std::size_t inDegree(const NodeId& id) const { return incomingEdges(id).size(); }

    // Structural self-check; empty means the graph is consistent.
    std::vector<std::string> validate() const {
        std::vector<std::string> problems;
        for (std::size_t i = 0; i < nodeOrder_.size(); ++i) {
            if (nodes_.find(nodeOrder_[i]) == nodes_.end()) {
                problems.push_back("node order references missing node: " + nodeOrder_[i]);
            }
        }
        for (std::size_t i = 0; i < edgeOrder_.size(); ++i) {
            std::unordered_map<EdgeId, GraphEdge>::const_iterator it = edges_.find(edgeOrder_[i]);
            if (it == edges_.end()) {
                problems.push_back("edge order references missing edge: " + edgeOrder_[i]);
                continue;
            }
            if (!hasNode(it->second.source)) problems.push_back("edge source missing: " + it->second.id);
            if (!hasNode(it->second.target)) problems.push_back("edge target missing: " + it->second.id);
        }
        for (std::unordered_map<NodeId, std::vector<EdgeId> >::const_iterator it = outgoing_.begin();
             it != outgoing_.end(); ++it) {
            for (std::size_t i = 0; i < it->second.size(); ++i) {
                const GraphEdge* edge = findEdge(it->second[i]);
                if (!edge) {
                    problems.push_back("outgoing adjacency references missing edge: " + it->second[i]);
                } else if (edge->source != it->first) {
                    problems.push_back("outgoing adjacency mis-linked: " + it->second[i]);
                }
            }
        }
        return problems;
    }

private:
    std::unordered_map<NodeId, GraphNode> nodes_;
    std::unordered_map<EdgeId, GraphEdge> edges_;
    std::unordered_map<NodeId, std::vector<EdgeId> > outgoing_;
    std::unordered_map<NodeId, std::vector<EdgeId> > incoming_;
    std::vector<NodeId> nodeOrder_;
    std::vector<EdgeId> edgeOrder_;
};

// ---------------------------------------------------------------------------
// DependencyGraph
// ---------------------------------------------------------------------------
// Adds dependency-oriented helpers on top of Graph. Direction conventions:
//   CALLS:              caller -> callee
//   DATA_DEPENDENCY:    definition -> use
//   CONTROL_DEPENDENCY: controlling statement -> dependent statement
//   IMPORTS:            importing file -> imported file
class DependencyGraph : public Graph {
public:
    // Nodes this node points to (what it depends on / uses).
    std::vector<NodeId> dependenciesOf(const NodeId& id,
                                       const std::unordered_set<std::string>& edgeTypes =
                                           std::unordered_set<std::string>()) const {
        return adjacentOf(id, Direction::Outgoing, edgeTypes);
    }

    // Nodes pointing to this node (what depends on / uses it).
    std::vector<NodeId> dependentsOf(const NodeId& id,
                                     const std::unordered_set<std::string>& edgeTypes =
                                         std::unordered_set<std::string>()) const {
        return adjacentOf(id, Direction::Incoming, edgeTypes);
    }

    bool hasRelationship(const NodeId& source, const NodeId& target,
                         const std::string& type) const {
        const std::vector<const GraphEdge*> edges = outgoingEdges(source);
        for (std::size_t i = 0; i < edges.size(); ++i) {
            if (edges[i]->target == target && edges[i]->type == type) return true;
        }
        return false;
    }

private:
    std::vector<NodeId> adjacentOf(const NodeId& id, Direction direction,
                                   const std::unordered_set<std::string>& edgeTypes) const {
        std::vector<NodeId> result;
        std::unordered_set<NodeId> seen;
        const std::vector<const GraphEdge*> edges =
            direction == Direction::Outgoing ? outgoingEdges(id) : incomingEdges(id);
        for (std::size_t i = 0; i < edges.size(); ++i) {
            const GraphEdge& edge = *edges[i];
            if (!edgeTypes.empty() && edgeTypes.count(edge.type) == 0) continue;
            const NodeId neighbor = direction == Direction::Outgoing ? edge.target : edge.source;
            if (seen.insert(neighbor).second) result.push_back(neighbor);
        }
        return result;
    }
};

// ---------------------------------------------------------------------------
// GraphTraversal
// ---------------------------------------------------------------------------
class GraphTraversal {
public:
    static TraversalResult bfs(const Graph& graph, const NodeId& start, Direction direction,
                               const TraversalOptions& options = TraversalOptions()) {
        TraversalResult result;
        if (!graph.hasNode(start)) return result;

        result.depths[start] = 0;
        std::deque<TraversalStep> frontier;
        TraversalStep first;
        first.id = start;
        first.depth = 0;
        frontier.push_back(first);

        while (!frontier.empty()) {
            const TraversalStep current = frontier.front();
            frontier.pop_front();

            if (options.maxDepth >= 0 && current.depth >= options.maxDepth) continue;

            const std::vector<const GraphEdge*> edges =
                direction == Direction::Outgoing ? graph.outgoingEdges(current.id)
                                                 : graph.incomingEdges(current.id);
            for (std::size_t i = 0; i < edges.size(); ++i) {
                const GraphEdge& edge = *edges[i];
                ++result.edgeVisits;
                if (!options.allowsEdgeType(edge.type)) continue;

                const NodeId neighbor =
                    direction == Direction::Outgoing ? edge.target : edge.source;
                if (result.depths.find(neighbor) != result.depths.end()) continue;

                const GraphNode* node = graph.findNode(neighbor);
                if (!node || !options.allowsNode(*node)) continue;

                if (options.maxVisited > 0 && result.steps.size() >= options.maxVisited) {
                    result.truncated = true;
                    return result;
                }

                const int depth = current.depth + 1;
                result.depths[neighbor] = depth;
                TraversalStep step;
                step.id = neighbor;
                step.depth = depth;
                step.parent = current.id;
                step.edgeId = edge.id;
                step.edgeType = edge.type;
                step.confidence = edge.confidence;
                result.steps.push_back(step);

                frontier.push_back(step);
            }
        }
        return result;
    }

    static TraversalResult dfs(const Graph& graph, const NodeId& start, Direction direction,
                               const TraversalOptions& options = TraversalOptions()) {
        TraversalResult result;
        if (!graph.hasNode(start)) return result;

        result.depths[start] = 0;
        std::vector<TraversalStep> stack;
        TraversalStep first;
        first.id = start;
        first.depth = 0;
        stack.push_back(first);

        while (!stack.empty()) {
            const TraversalStep current = stack.back();
            stack.pop_back();

            if (options.maxDepth >= 0 && current.depth >= options.maxDepth) continue;

            const std::vector<const GraphEdge*> edges =
                direction == Direction::Outgoing ? graph.outgoingEdges(current.id)
                                                 : graph.incomingEdges(current.id);
            for (std::size_t i = 0; i < edges.size(); ++i) {
                const GraphEdge& edge = *edges[i];
                ++result.edgeVisits;
                if (!options.allowsEdgeType(edge.type)) continue;

                const NodeId neighbor =
                    direction == Direction::Outgoing ? edge.target : edge.source;
                if (result.depths.find(neighbor) != result.depths.end()) continue;

                const GraphNode* node = graph.findNode(neighbor);
                if (!node || !options.allowsNode(*node)) continue;

                if (options.maxVisited > 0 && result.steps.size() >= options.maxVisited) {
                    result.truncated = true;
                    return result;
                }

                const int depth = current.depth + 1;
                result.depths[neighbor] = depth;
                TraversalStep step;
                step.id = neighbor;
                step.depth = depth;
                step.parent = current.id;
                step.edgeId = edge.id;
                step.edgeType = edge.type;
                step.confidence = edge.confidence;
                result.steps.push_back(step);
                stack.push_back(step);
            }
        }
        return result;
    }

    static TraversalResult traverse(const Graph& graph, const NodeId& start, Direction direction,
                                    bool depthFirst = false,
                                    const TraversalOptions& options = TraversalOptions()) {
        return depthFirst ? dfs(graph, start, direction, options)
                          : bfs(graph, start, direction, options);
    }
};

// ---------------------------------------------------------------------------
// ReachabilityAnalyzer
// ---------------------------------------------------------------------------
class ReachabilityAnalyzer {
public:
    static std::unordered_set<NodeId> reachable(
        const Graph& graph, const NodeId& start, Direction direction,
        const TraversalOptions& options = TraversalOptions()) {
        std::unordered_set<NodeId> nodes;
        if (!graph.hasNode(start)) return nodes;
        const TraversalResult result = GraphTraversal::bfs(graph, start, direction, options);
        nodes.insert(start);
        for (std::size_t i = 0; i < result.steps.size(); ++i) nodes.insert(result.steps[i].id);
        return nodes;
    }

    static bool canReach(const Graph& graph, const NodeId& from, const NodeId& to,
                         Direction direction,
                         const TraversalOptions& options = TraversalOptions()) {
        if (from == to) return graph.hasNode(from);
        const TraversalResult result = GraphTraversal::bfs(graph, from, direction, options);
        return result.contains(to);
    }

    static std::unordered_map<NodeId, int> depths(
        const Graph& graph, const NodeId& start, Direction direction,
        const TraversalOptions& options = TraversalOptions()) {
        return GraphTraversal::bfs(graph, start, direction, options).depths;
    }
};

// ---------------------------------------------------------------------------
// ReverseDependencyAnalyzer
// ---------------------------------------------------------------------------
class ReverseDependencyAnalyzer {
public:
    static std::vector<NodeId> directDependents(
        const DependencyGraph& graph, const NodeId& id,
        const std::unordered_set<std::string>& edgeTypes = std::unordered_set<std::string>()) {
        return graph.dependentsOf(id, edgeTypes);
    }

    static std::vector<NodeId> directDependencies(
        const DependencyGraph& graph, const NodeId& id,
        const std::unordered_set<std::string>& edgeTypes = std::unordered_set<std::string>()) {
        return graph.dependenciesOf(id, edgeTypes);
    }

    static TraversalResult transitiveDependents(
        const DependencyGraph& graph, const NodeId& id,
        const TraversalOptions& options = TraversalOptions()) {
        return GraphTraversal::bfs(graph, id, Direction::Incoming, options);
    }

    static TraversalResult transitiveDependencies(
        const DependencyGraph& graph, const NodeId& id,
        const TraversalOptions& options = TraversalOptions()) {
        return GraphTraversal::bfs(graph, id, Direction::Outgoing, options);
    }
};

// ---------------------------------------------------------------------------
// PathExtractor
// ---------------------------------------------------------------------------
class PathExtractor {
public:
    struct Path {
        std::vector<NodeId> nodes;
        std::vector<GraphEdge> edges;

        int length() const { return static_cast<int>(edges.size()); }
        bool empty() const { return nodes.empty(); }
    };

    struct SearchResult {
        std::vector<Path> paths;
        // True when the exploration budget ran out before maxPaths were found.
        // Absence of a path in a truncated search is not proof of absence.
        bool truncated = false;
        std::size_t visitedEdges = 0;
    };

    // Enumerates simple paths from source to target. Follows outgoing edges
    // when direction is Outgoing (source -> ... -> target) and incoming edges
    // when Incoming (target -> ... -> source in edge orientation).
    //
    // Simple-path enumeration is exponential on dense cyclic graphs, so the
    // search inspects at most maxEdgeVisits edges. Callers that need to
    // distinguish "no path" from "budget exhausted" must use searchPaths().
    static std::vector<Path> paths(const Graph& graph, const NodeId& source, const NodeId& target,
                                   Direction direction, std::size_t maxPaths = 8,
                                   int maxDepth = 64) {
        return searchPaths(graph, source, target, direction, maxPaths, maxDepth).paths;
    }

    static SearchResult searchPaths(const Graph& graph, const NodeId& source,
                                    const NodeId& target, Direction direction,
                                    std::size_t maxPaths = 8, int maxDepth = 64,
                                    std::size_t maxEdgeVisits = 250000) {
        SearchResult searchResult;
        if (maxPaths == 0 || maxDepth < 0 || !graph.hasNode(source) || !graph.hasNode(target)) {
            return searchResult;
        }
        if (source == target) {
            Path path;
            path.nodes.push_back(source);
            searchResult.paths.push_back(path);
            return searchResult;
        }

        Path current;
        current.nodes.push_back(source);
        std::unordered_set<NodeId> onPath;
        onPath.insert(source);
        std::size_t remaining = maxPaths;
        std::size_t budget = maxEdgeVisits;
        bool exhausted = false;

        dfsPaths(graph, source, target, direction, maxDepth, current, onPath,
                 searchResult.paths, remaining, budget, exhausted);
        searchResult.truncated = exhausted && searchResult.paths.size() < maxPaths;
        searchResult.visitedEdges = maxEdgeVisits - budget;
        return searchResult;
    }

    static Path shortestPath(const Graph& graph, const NodeId& source, const NodeId& target,
                             Direction direction, int maxDepth = 64) {
        Path path;
        if (!graph.hasNode(source) || !graph.hasNode(target) || maxDepth < 0) return path;
        if (source == target) {
            path.nodes.push_back(source);
            return path;
        }

        struct Parent {
            NodeId parent;
            GraphEdge edge;
            bool hasParent = false;
        };

        std::unordered_map<NodeId, Parent> parents;
        std::unordered_set<NodeId> visited;
        std::queue<NodeId> queue;
        visited.insert(source);
        queue.push(source);
        std::unordered_map<NodeId, int> depth;
        depth[source] = 0;

        while (!queue.empty()) {
            const NodeId current = queue.front();
            queue.pop();
            if (depth[current] >= maxDepth) continue;

            const std::vector<const GraphEdge*> edges =
                direction == Direction::Outgoing ? graph.outgoingEdges(current)
                                                 : graph.incomingEdges(current);
            for (std::size_t i = 0; i < edges.size(); ++i) {
                const GraphEdge& edge = *edges[i];
                const NodeId neighbor =
                    direction == Direction::Outgoing ? edge.target : edge.source;
                if (visited.find(neighbor) != visited.end()) continue;
                visited.insert(neighbor);
                Parent p;
                p.parent = current;
                p.edge = edge;
                p.hasParent = true;
                parents[neighbor] = p;
                depth[neighbor] = depth[current] + 1;
                if (neighbor == target) {
                    std::vector<NodeId> reversedNodes;
                    NodeId cursor = target;
                    while (true) {
                        reversedNodes.push_back(cursor);
                        std::unordered_map<NodeId, Parent>::const_iterator it = parents.find(cursor);
                        if (it == parents.end() || !it->second.hasParent) break;
                        cursor = it->second.parent;
                    }
                    path.nodes.assign(reversedNodes.rbegin(), reversedNodes.rend());
                    for (std::size_t n = 1; n < path.nodes.size(); ++n) {
                        std::unordered_map<NodeId, Parent>::const_iterator it =
                            parents.find(path.nodes[n]);
                        if (it == parents.end()) continue;
                        path.edges.push_back(it->second.edge);
                    }
                    return path;
                }
                queue.push(neighbor);
            }
        }
        return path;
    }

    // Computes one shortest explanatory path for each requested target.
    static std::unordered_map<NodeId, Path> shortestPathsToTargets(
        const Graph& graph, const NodeId& source,
        const std::vector<NodeId>& targets, Direction direction, int maxDepth = 64) {
        std::unordered_map<NodeId, Path> result;
        for (std::size_t i = 0; i < targets.size(); ++i) {
            Path path = shortestPath(graph, source, targets[i], direction, maxDepth);
            if (!path.empty()) result[targets[i]] = path;
        }
        return result;
    }

private:
    static void dfsPaths(const Graph& graph, const NodeId& current, const NodeId& target,
                         Direction direction, int maxDepth, Path& path,
                         std::unordered_set<NodeId>& onPath, std::vector<Path>& results,
                         std::size_t& remaining, std::size_t& budget, bool& exhausted) {
        if (remaining == 0 || exhausted) return;
        if (path.length() >= maxDepth) return;

        const std::vector<const GraphEdge*> edges =
            direction == Direction::Outgoing ? graph.outgoingEdges(current)
                                             : graph.incomingEdges(current);
        for (std::size_t i = 0; i < edges.size(); ++i) {
            if (budget == 0) {
                exhausted = true;
                return;
            }
            --budget;
            const GraphEdge& edge = *edges[i];
            const NodeId neighbor = direction == Direction::Outgoing ? edge.target : edge.source;
            if (neighbor == target) {
                Path complete = path;
                complete.nodes.push_back(target);
                complete.edges.push_back(edge);
                results.push_back(complete);
                --remaining;
                if (remaining == 0) return;
                continue;
            }
            if (onPath.find(neighbor) != onPath.end()) continue;
            onPath.insert(neighbor);
            path.nodes.push_back(neighbor);
            path.edges.push_back(edge);
            dfsPaths(graph, neighbor, target, direction, maxDepth, path, onPath, results,
                     remaining, budget, exhausted);
            path.nodes.pop_back();
            path.edges.pop_back();
            onPath.erase(neighbor);
            if (remaining == 0 || exhausted) return;
        }
    }
};

// ---------------------------------------------------------------------------
// CycleDetector
// ---------------------------------------------------------------------------
// Kosaraju's algorithm implemented iteratively. Returns strongly connected
// components that represent cycles (size > 1, or a self-loop).
class CycleDetector {
public:
    static std::vector<std::vector<NodeId> > stronglyConnectedComponents(const Graph& graph) {
        std::vector<NodeId> order;
        std::unordered_set<NodeId> visited;

        const std::vector<NodeId>& ids = graph.nodeIds();
        for (std::size_t i = 0; i < ids.size(); ++i) {
            if (visited.count(ids[i])) continue;
            finishOrder(graph, ids[i], visited, order);
        }

        std::unordered_set<NodeId> assigned;
        std::vector<std::vector<NodeId> > components;
        for (std::vector<NodeId>::reverse_iterator it = order.rbegin(); it != order.rend(); ++it) {
            if (assigned.count(*it)) continue;
            std::vector<NodeId> component;
            std::vector<NodeId> stack;
            stack.push_back(*it);
            assigned.insert(*it);
            while (!stack.empty()) {
                const NodeId current = stack.back();
                stack.pop_back();
                component.push_back(current);
                const std::vector<const GraphEdge*> incoming = graph.incomingEdges(current);
                for (std::size_t e = 0; e < incoming.size(); ++e) {
                    const NodeId neighbor = incoming[e]->source;
                    if (assigned.insert(neighbor).second) stack.push_back(neighbor);
                }
            }
            components.push_back(component);
        }
        return components;
    }

    static std::vector<std::vector<NodeId> > findCycles(const Graph& graph,
                                                        std::size_t maxCycles = 64) {
        std::vector<std::vector<NodeId> > cycles;
        const std::vector<std::vector<NodeId> > components = stronglyConnectedComponents(graph);
        for (std::size_t i = 0; i < components.size(); ++i) {
            if (cycles.size() >= maxCycles) break;
            const std::vector<NodeId>& component = components[i];
            if (component.size() > 1) {
                std::vector<NodeId> cycle = component;
                std::sort(cycle.begin(), cycle.end());
                cycles.push_back(cycle);
                continue;
            }
            if (component.size() == 1) {
                const NodeId& id = component[0];
                const std::vector<const GraphEdge*> out = graph.outgoingEdges(id);
                for (std::size_t e = 0; e < out.size(); ++e) {
                    if (out[e]->target == id) {
                        cycles.push_back(std::vector<NodeId>(1, id));
                        break;
                    }
                }
            }
        }
        return cycles;
    }

    static bool hasCycle(const Graph& graph) {
        const std::vector<std::vector<NodeId> > cycles = findCycles(graph, 1);
        return !cycles.empty();
    }

private:
    static void finishOrder(const Graph& graph, const NodeId& start,
                            std::unordered_set<NodeId>& visited, std::vector<NodeId>& order) {
        struct Frame {
            NodeId id;
            std::size_t nextEdge;
        };

        std::vector<Frame> stack;
        Frame root;
        root.id = start;
        root.nextEdge = 0;
        stack.push_back(root);
        visited.insert(start);

        while (!stack.empty()) {
            Frame& frame = stack.back();
            const std::vector<const GraphEdge*> edges = graph.outgoingEdges(frame.id);
            if (frame.nextEdge < edges.size()) {
                const NodeId neighbor = edges[frame.nextEdge]->target;
                ++frame.nextEdge;
                if (visited.insert(neighbor).second) {
                    Frame child;
                    child.id = neighbor;
                    child.nextEdge = 0;
                    stack.push_back(child);
                }
            } else {
                order.push_back(frame.id);
                stack.pop_back();
            }
        }
    }
};

// ---------------------------------------------------------------------------
// DependencyMetrics
// ---------------------------------------------------------------------------
// Coupling and layering metrics over dependency-oriented edge types. Counts are
// over distinct neighbours, not edge instances: two call sites between the same
// two nodes count once. Ca/Ce intentionally exclude external nodes so internal
// coupling is never mixed with third-party dependencies.
class DependencyMetrics {
public:
    struct NodeMetric {
        NodeId id;
        std::size_t fanIn = 0;
        std::size_t fanOut = 0;
        std::size_t afferent = 0;  // Ca: internal dependents
        std::size_t efferent = 0;  // Ce: internal dependencies
        std::size_t externalIncoming = 0;
        std::size_t externalOutgoing = 0;
        int component = -1;
        double instability = 0.0;
        bool instabilityDefined = false;
    };

    struct ComponentMetric {
        std::vector<NodeId> nodes;
        bool cyclic = false;
    };

    struct Result {
        std::vector<NodeMetric> metrics;
        std::vector<ComponentMetric> components;
        std::vector<NodeId> deepestChain;
        std::size_t internalNodes = 0;
        std::size_t externalNodes = 0;
        std::size_t dependencyEdges = 0;
        std::size_t cycleCount = 0;
        std::size_t cyclicNodes = 0;
        std::size_t maxDepth = 0;
        double averageFanIn = 0.0;
        double averageFanOut = 0.0;
    };

    static Result compute(const Graph& graph, const TraversalOptions& options = TraversalOptions()) {
        Result result;
        const std::vector<NodeId>& ids = graph.nodeIds();
        result.metrics.reserve(ids.size());

        for (std::size_t i = 0; i < ids.size(); ++i) {
            const GraphNode* node = graph.findNode(ids[i]);
            if (!node) continue;
            NodeMetric metric;
            metric.id = node->id;
            std::unordered_set<NodeId> in;
            std::unordered_set<NodeId> out;
            const std::vector<const GraphEdge*> outgoing = graph.outgoingEdges(node->id);
            for (std::size_t e = 0; e < outgoing.size(); ++e) {
                const GraphEdge& edge = *outgoing[e];
                if (!options.allowsEdgeType(edge.type) || edge.target == node->id) continue;
                if (out.insert(edge.target).second) {
                    const GraphNode* target = graph.findNode(edge.target);
                    if (target && target->external) {
                        ++metric.externalOutgoing;
                    } else {
                        ++metric.efferent;
                    }
                }
            }
            const std::vector<const GraphEdge*> incoming = graph.incomingEdges(node->id);
            for (std::size_t e = 0; e < incoming.size(); ++e) {
                const GraphEdge& edge = *incoming[e];
                if (!options.allowsEdgeType(edge.type) || edge.source == node->id) continue;
                if (in.insert(edge.source).second) {
                    const GraphNode* source = graph.findNode(edge.source);
                    if (source && source->external) {
                        ++metric.externalIncoming;
                    } else {
                        ++metric.afferent;
                    }
                }
            }
            metric.fanIn = metric.afferent + metric.externalIncoming;
            metric.fanOut = metric.efferent + metric.externalOutgoing;
            const std::size_t denominator = metric.afferent + metric.efferent;
            if (denominator > 0) {
                metric.instability =
                    static_cast<double>(metric.efferent) / static_cast<double>(denominator);
                metric.instabilityDefined = true;
            }
            if (node->external) {
                ++result.externalNodes;
            } else {
                ++result.internalNodes;
            }
            result.metrics.push_back(metric);
        }

        // SCCs are computed on the filtered graph. Edges not in options are
        // excluded, so cycle counts match the metric view shown to the user.
        DependencyGraph filtered;
        const std::vector<const GraphNode*> allNodes = graph.nodes();
        for (std::size_t n = 0; n < allNodes.size(); ++n) filtered.addNode(*allNodes[n]);
        const std::vector<const GraphEdge*> allEdges = graph.edges();
        for (std::size_t e = 0; e < allEdges.size(); ++e) {
            if (options.allowsEdgeType(allEdges[e]->type)) filtered.addEdge(*allEdges[e]);
        }
        const std::vector<std::vector<NodeId> > components =
            CycleDetector::stronglyConnectedComponents(filtered);

        std::unordered_map<NodeId, int> componentOf;
        result.components.reserve(components.size());
        for (std::size_t c = 0; c < components.size(); ++c) {
            ComponentMetric entry;
            entry.nodes = components[c];
            std::sort(entry.nodes.begin(), entry.nodes.end());
            if (entry.nodes.size() > 1) {
                entry.cyclic = true;
            } else if (entry.nodes.size() == 1) {
                const std::vector<const GraphEdge*> self = filtered.outgoingEdges(entry.nodes[0]);
                for (std::size_t e = 0; e < self.size(); ++e) {
                    if (self[e]->target == entry.nodes[0]) {
                        entry.cyclic = true;
                        break;
                    }
                }
            }
            for (std::size_t n = 0; n < entry.nodes.size(); ++n) {
                componentOf[entry.nodes[n]] = static_cast<int>(c);
            }
            if (entry.cyclic) {
                ++result.cycleCount;
                result.cyclicNodes += entry.nodes.size();
            }
            result.components.push_back(entry);
        }

        for (std::size_t i = 0; i < result.metrics.size(); ++i) {
            std::unordered_map<NodeId, int>::const_iterator it =
                componentOf.find(result.metrics[i].id);
            if (it != componentOf.end()) result.metrics[i].component = it->second;
        }

        // Longest chain in the condensation. Collapsing SCCs prevents a cycle
        // from producing an unbounded or artificially deep score.
        const std::size_t componentCount = result.components.size();
        std::vector<std::set<int> > condensation(componentCount);
        std::size_t edgeInstances = 0;
        const std::vector<const GraphEdge*> edges = graph.edges();
        for (std::size_t e = 0; e < edges.size(); ++e) {
            const GraphEdge& edge = *edges[e];
            if (!options.allowsEdgeType(edge.type) || edge.source == edge.target) continue;
            ++edgeInstances;
            std::unordered_map<NodeId, int>::const_iterator from = componentOf.find(edge.source);
            std::unordered_map<NodeId, int>::const_iterator to = componentOf.find(edge.target);
            if (from == componentOf.end() || to == componentOf.end() || from->second == to->second) {
                continue;
            }
            condensation[static_cast<std::size_t>(from->second)].insert(to->second);
        }
        result.dependencyEdges = edgeInstances;

        std::vector<std::size_t> indegree(componentCount, 0);
        for (std::size_t c = 0; c < componentCount; ++c) {
            for (std::set<int>::const_iterator it = condensation[c].begin();
                 it != condensation[c].end(); ++it) {
                ++indegree[static_cast<std::size_t>(*it)];
            }
        }
        std::deque<std::size_t> ready;
        for (std::size_t c = 0; c < componentCount; ++c) {
            if (indegree[c] == 0) ready.push_back(c);
        }
        std::vector<std::size_t> distance(componentCount, 0);
        std::vector<int> predecessor(componentCount, -1);
        std::size_t bestComponent = 0;
        while (!ready.empty()) {
            const std::size_t current = ready.front();
            ready.pop_front();
            for (std::set<int>::const_iterator it = condensation[current].begin();
                 it != condensation[current].end(); ++it) {
                const std::size_t next = static_cast<std::size_t>(*it);
                if (distance[next] < distance[current] + 1) {
                    distance[next] = distance[current] + 1;
                    predecessor[next] = static_cast<int>(current);
                }
                if (indegree[next] > 0) --indegree[next];
                if (indegree[next] == 0) ready.push_back(next);
            }
            if (distance[current] > result.maxDepth) {
                result.maxDepth = distance[current];
                bestComponent = current;
            }
        }

        int cursor = static_cast<int>(bestComponent);
        std::vector<std::size_t> chain;
        while (cursor >= 0) {
            chain.push_back(static_cast<std::size_t>(cursor));
            cursor = predecessor[static_cast<std::size_t>(cursor)];
        }
        std::reverse(chain.begin(), chain.end());
        for (std::size_t c = 0; c < chain.size(); ++c) {
            const ComponentMetric& component = result.components[chain[c]];
            if (!component.nodes.empty()) result.deepestChain.push_back(component.nodes[0]);
        }

        if (result.internalNodes > 0) {
            double inSum = 0.0;
            double outSum = 0.0;
            std::size_t counted = 0;
            for (std::size_t i = 0; i < result.metrics.size(); ++i) {
                const GraphNode* node = graph.findNode(result.metrics[i].id);
                if (!node || node->external) continue;
                inSum += static_cast<double>(result.metrics[i].fanIn);
                outSum += static_cast<double>(result.metrics[i].fanOut);
                ++counted;
            }
            if (counted > 0) {
                result.averageFanIn = inSum / static_cast<double>(counted);
                result.averageFanOut = outSum / static_cast<double>(counted);
            }
        }
        return result;
    }
};

// ---------------------------------------------------------------------------
// ImpactAnalyzer
// ---------------------------------------------------------------------------
// Computes the reverse-reachable set of a target ("what could be affected if
// this changes"). Depth 1 dependents are direct; deeper nodes are indirect.
// Explanations are shortest outgoing paths from each impacted node back to the
// target, so they read as "impacted depends on ... target".
class ImpactAnalyzer {
public:
    struct Entry {
        NodeId id;
        int depth = 0;
        bool direct = false;
        std::string viaEdgeType;
        Confidence confidence = Confidence::Resolved;
    };

    struct Result {
        NodeId target;
        std::vector<Entry> direct;
        std::vector<Entry> indirect;
        std::unordered_map<NodeId, int> depths;
        std::unordered_map<NodeId, PathExtractor::Path> explanations;
        std::unordered_set<std::string> edgeTypes;
        bool truncated = false;

        std::size_t impactedCount() const { return direct.size() + indirect.size(); }
    };

    static Result compute(const Graph& graph, const NodeId& target,
                          const TraversalOptions& options = TraversalOptions(),
                          bool includeExplanations = true,
                          std::size_t maxExplanations = 100) {
        Result result;
        result.target = target;
        result.edgeTypes = options.edgeTypes;
        if (!graph.hasNode(target)) return result;

        const TraversalResult traversal = GraphTraversal::bfs(graph, target, Direction::Incoming, options);
        result.truncated = traversal.truncated;
        result.depths = traversal.depths;

        std::vector<NodeId> impacted;
        for (std::size_t i = 0; i < traversal.steps.size(); ++i) {
            const TraversalStep& step = traversal.steps[i];
            const GraphNode* node = graph.findNode(step.id);
            if (!node || node->external) continue;
            Entry entry;
            entry.id = step.id;
            entry.depth = step.depth;
            entry.direct = step.depth == 1;
            entry.viaEdgeType = step.edgeType;
            entry.confidence = step.confidence;
            if (entry.direct) {
                result.direct.push_back(entry);
            } else {
                result.indirect.push_back(entry);
            }
            impacted.push_back(step.id);
        }

        if (includeExplanations) {
            // Explanations read "impacted -> ... -> target" and therefore use
            // an outgoing shortest path from each impacted node back to the
            // target. The path edges are correctly oriented for display.
            const std::size_t limit =
                maxExplanations == 0 ? impacted.size() : std::min(maxExplanations, impacted.size());
            for (std::size_t i = 0; i < limit; ++i) {
                PathExtractor::Path path =
                    PathExtractor::shortestPath(graph, impacted[i], target, Direction::Outgoing,
                                                options.maxDepth);
                if (!path.empty()) result.explanations[impacted[i]] = path;
            }
        }
        return result;
    }
};

// ---------------------------------------------------------------------------
// GraphFilter
// ---------------------------------------------------------------------------
class GraphFilter {
public:
    static DependencyGraph inducedSubgraph(const Graph& graph,
                                           const std::unordered_set<NodeId>& keep) {
        DependencyGraph filtered;
        const std::vector<NodeId>& ids = graph.nodeIds();
        for (std::size_t i = 0; i < ids.size(); ++i) {
            if (!keep.count(ids[i])) continue;
            const GraphNode* node = graph.findNode(ids[i]);
            if (node) filtered.addNode(*node);
        }
        const std::vector<const GraphEdge*> edges = graph.edges();
        for (std::size_t i = 0; i < edges.size(); ++i) {
            const GraphEdge& edge = *edges[i];
            if (!filtered.hasNode(edge.source) || !filtered.hasNode(edge.target)) continue;
            filtered.addEdge(edge);
        }
        return filtered;
    }

    static DependencyGraph byEdgeTypes(const Graph& graph,
                                       const std::unordered_set<std::string>& types) {
        DependencyGraph filtered;
        const std::vector<const GraphNode*> nodes = graph.nodes();
        for (std::size_t i = 0; i < nodes.size(); ++i) filtered.addNode(*nodes[i]);
        const std::vector<const GraphEdge*> edges = graph.edges();
        for (std::size_t i = 0; i < edges.size(); ++i) {
            if (types.empty() || types.count(edges[i]->type)) filtered.addEdge(*edges[i]);
        }
        return filtered;
    }

    static DependencyGraph byNodeKinds(const Graph& graph,
                                       const std::unordered_set<std::string>& kinds) {
        DependencyGraph filtered;
        std::unordered_set<NodeId> keep;
        const std::vector<const GraphNode*> nodes = graph.nodes();
        for (std::size_t i = 0; i < nodes.size(); ++i) {
            if (kinds.count(nodes[i]->kind)) keep.insert(nodes[i]->id);
        }
        return inducedSubgraph(graph, keep);
    }

    static DependencyGraph withoutExternal(const Graph& graph) {
        std::unordered_set<NodeId> keep;
        const std::vector<const GraphNode*> nodes = graph.nodes();
        for (std::size_t i = 0; i < nodes.size(); ++i) {
            if (!nodes[i]->external) keep.insert(nodes[i]->id);
        }
        return inducedSubgraph(graph, keep);
    }

    static DependencyGraph neighborhood(const Graph& graph, const NodeId& focus, int depth,
                                        Direction direction,
                                        const TraversalOptions& options = TraversalOptions()) {
        TraversalOptions effective = options;
        effective.maxDepth = depth;
        const TraversalResult traversal = GraphTraversal::bfs(graph, focus, direction, effective);
        std::unordered_set<NodeId> keep;
        keep.insert(focus);
        for (std::size_t i = 0; i < traversal.steps.size(); ++i) keep.insert(traversal.steps[i].id);
        return inducedSubgraph(graph, keep);
    }
};

// ---------------------------------------------------------------------------
// Graph statistics
// ---------------------------------------------------------------------------
struct GraphStats {
    std::size_t nodeCount = 0;
    std::size_t edgeCount = 0;
    std::size_t externalNodes = 0;
    std::size_t orphanNodes = 0;
    std::unordered_map<std::string, std::size_t> nodeKinds;
    std::unordered_map<std::string, std::size_t> edgeTypes;
    std::size_t cycleCount = 0;
};

inline GraphStats analyzeGraph(const Graph& graph) {
    GraphStats stats;
    stats.nodeCount = graph.nodeCount();
    stats.edgeCount = graph.edgeCount();

    const std::vector<const GraphNode*> nodes = graph.nodes();
    for (std::size_t i = 0; i < nodes.size(); ++i) {
        ++stats.nodeKinds[nodes[i]->kind];
        if (nodes[i]->external) ++stats.externalNodes;
        if (graph.inDegree(nodes[i]->id) == 0 && graph.outDegree(nodes[i]->id) == 0) {
            ++stats.orphanNodes;
        }
    }
    const std::vector<const GraphEdge*> edges = graph.edges();
    for (std::size_t i = 0; i < edges.size(); ++i) ++stats.edgeTypes[edges[i]->type];
    stats.cycleCount = CycleDetector::findCycles(graph, 1024).size();
    return stats;
}

}  // namespace impactgraph
