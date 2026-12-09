// impactscope-engine: JSON request/response front-end for ImpactGraph.hpp.
//
// Protocol: one JSON request object on stdin, one JSON response object on
// stdout, diagnostics on stderr. See docs/PROTOCOL.md for the schema.
//
// All traversal, path, cycle, filtering and impact logic is delegated to the
// header-only ImpactGraph library. This file is intentionally an adapter, not
// a second graph implementation.
#include "ImpactGraph.hpp"
#include "json.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <sstream>
#include <string>
#include <unordered_set>
#include <vector>

namespace {

using impactgraph::Confidence;
using impactgraph::DependencyGraph;
using impactgraph::Direction;
using impactgraph::Graph;
using impactgraph::GraphEdge;
using impactgraph::GraphNode;
using impactgraph::NodeId;
using impactgraph::SourceLocation;
using impactgraph::TraversalOptions;
using impactgraph::TraversalResult;
using json = nlohmann::json;

const char* kEngineVersion = "0.2.0";
const int kProtocolVersion = 1;
const std::size_t kMaxNodes = 100000;
const std::size_t kMaxEdges = 500000;

struct RequestError {
    std::string code;
    std::string message;
};

json errorResponse(const std::string& id, const std::string& operation,
                   const RequestError& error) {
    json response;
    response["protocolVersion"] = kProtocolVersion;
    response["id"] = id;
    response["operation"] = operation;
    response["ok"] = false;
    response["error"] = {{"code", error.code}, {"message", error.message}};
    return response;
}

std::string stringField(const json& object, const char* key,
                        const std::string& fallback = std::string()) {
    if (!object.is_object()) return fallback;
    json::const_iterator it = object.find(key);
    if (it == object.end() || it->is_null()) return fallback;
    if (it->is_string()) return it->get<std::string>();
    return fallback;
}

int intField(const json& object, const char* key, int fallback = 0) {
    if (!object.is_object()) return fallback;
    json::const_iterator it = object.find(key);
    if (it == object.end() || !it->is_number_integer()) return fallback;
    return it->get<int>();
}

bool boolField(const json& object, const char* key, bool fallback = false) {
    if (!object.is_object()) return fallback;
    json::const_iterator it = object.find(key);
    if (it == object.end() || !it->is_boolean()) return fallback;
    return it->get<bool>();
}

std::string valueToString(const json& value) {
    if (value.is_string()) return value.get<std::string>();
    if (value.is_null()) return std::string();
    return value.dump();
}

SourceLocation parseLocation(const json& object, const std::string& fallbackPath) {
    SourceLocation location;
    location.filePath = stringField(object, "filePath", fallbackPath);
    location.startLine = intField(object, "startLine", 0);
    location.startColumn = intField(object, "startColumn", 0);
    location.endLine = intField(object, "endLine", 0);
    location.endColumn = intField(object, "endColumn", 0);
    if (object.is_object()) {
        json::const_iterator nested = object.find("sourceLocation");
        if (nested != object.end() && nested->is_object()) {
            SourceLocation inner = parseLocation(*nested, fallbackPath);
            if (inner.valid() || !inner.filePath.empty()) return inner;
        }
    }
    return location;
}

Confidence parseConfidence(const std::string& name, bool& recognized) {
    recognized = true;
    if (name == "resolved") return Confidence::Resolved;
    if (name == "inferred") return Confidence::Inferred;
    if (name == "unresolved") return Confidence::Unresolved;
    recognized = false;
    return Confidence::Unresolved;
}

GraphNode parseNode(const json& source, std::size_t index) {
    GraphNode node;
    node.id = stringField(source, "id");
    node.name = stringField(source, "name", node.id);
    node.kind = stringField(source, "kind", "unknown");
    node.language = stringField(source, "language", "unknown");
    node.filePath = stringField(source, "filePath");
    node.scope = stringField(source, "scope");
    node.location = parseLocation(source, node.filePath);
    if (node.filePath.empty()) node.filePath = node.location.filePath;
    node.external = boolField(source, "external", false);
    if (source.is_object()) {
        json::const_iterator metadata = source.find("metadata");
        if (metadata != source.end() && metadata->is_object()) {
            for (json::const_iterator it = metadata->begin(); it != metadata->end(); ++it) {
                node.metadata[it.key()] = valueToString(it.value());
            }
        }
    }
    if (node.id.empty()) node.id = "node:" + std::to_string(index);
    return node;
}

GraphEdge parseEdge(const json& source, std::size_t index, const std::string& fallbackPath) {
    GraphEdge edge;
    edge.id = stringField(source, "id");
    edge.source = stringField(source, "source");
    edge.target = stringField(source, "target");
    edge.type = stringField(source, "type", "DEPENDS_ON");
    bool recognized = true;
    edge.confidence = parseConfidence(stringField(source, "confidence", "resolved"), recognized);
    edge.location = parseLocation(source, fallbackPath);
    if (source.is_object()) {
        json::const_iterator metadata = source.find("metadata");
        if (metadata != source.end() && metadata->is_object()) {
            for (json::const_iterator it = metadata->begin(); it != metadata->end(); ++it) {
                edge.metadata[it.key()] = valueToString(it.value());
            }
        }
    }
    if (edge.id.empty()) {
        edge.id = "edge:" + std::to_string(index) + ":" + edge.source + "->" + edge.target;
    }
    return edge;
}

struct LoadedGraph {
    DependencyGraph graph;
    std::vector<std::string> warnings;
    std::size_t rejectedNodes = 0;
    std::size_t rejectedEdges = 0;
};

LoadedGraph loadGraph(const json& graphJson) {
    LoadedGraph loaded;
    if (!graphJson.is_object()) {
        throw RequestError{"INVALID_GRAPH", "graph must be an object with nodes and edges"};
    }
    json::const_iterator nodesIt = graphJson.find("nodes");
    if (nodesIt == graphJson.end() || !nodesIt->is_array()) {
        throw RequestError{"INVALID_GRAPH", "graph.nodes must be an array"};
    }
    if (nodesIt->size() > kMaxNodes) {
        throw RequestError{"GRAPH_TOO_LARGE", "graph exceeds the maximum node count"};
    }
    if (graphJson.find("edges") != graphJson.end() && !graphJson["edges"].is_array()) {
        throw RequestError{"INVALID_GRAPH", "graph.edges must be an array"};
    }

    std::size_t nodeIndex = 0;
    for (json::const_iterator it = nodesIt->begin(); it != nodesIt->end(); ++it, ++nodeIndex) {
        if (!it->is_object()) {
            ++loaded.rejectedNodes;
            continue;
        }
        GraphNode node = parseNode(*it, nodeIndex);
        if (node.id.empty() || !loaded.graph.addNode(node)) {
            ++loaded.rejectedNodes;
            loaded.warnings.push_back("rejected node at index " + std::to_string(nodeIndex) +
                                      " (missing or duplicate id '" + node.id + "')");
        }
    }

    std::size_t edgeIndex = 0;
    if (graphJson.find("edges") != graphJson.end()) {
        const json& edges = graphJson["edges"];
        if (edges.size() > kMaxEdges) {
            throw RequestError{"GRAPH_TOO_LARGE", "graph exceeds the maximum edge count"};
        }
        for (json::const_iterator it = edges.begin(); it != edges.end(); ++it, ++edgeIndex) {
            if (!it->is_object()) {
                ++loaded.rejectedEdges;
                continue;
            }
            GraphEdge edge = parseEdge(*it, edgeIndex, std::string());
            if (edge.source.empty() || edge.target.empty() || !loaded.graph.addEdge(edge)) {
                ++loaded.rejectedEdges;
                loaded.warnings.push_back("rejected edge at index " + std::to_string(edgeIndex) +
                                          " ('" + edge.source + "' -> '" + edge.target + "')");
            }
        }
    }
    return loaded;
}

json metadataJson(const std::unordered_map<std::string, std::string>& metadata) {
    json object = json::object();
    for (std::unordered_map<std::string, std::string>::const_iterator it = metadata.begin();
         it != metadata.end(); ++it) {
        object[it->first] = it->second;
    }
    return object;
}

json nodeJson(const Graph& graph, const NodeId& id) {
    const GraphNode* node = graph.findNode(id);
    if (!node) return json::object({{"id", id}, {"missing", true}});
    return json::object({{"id", node->id},
                         {"name", node->name},
                         {"kind", node->kind},
                         {"language", node->language},
                         {"filePath", node->filePath},
                         {"scope", node->scope},
                         {"startLine", node->location.startLine},
                         {"startColumn", node->location.startColumn},
                         {"endLine", node->location.endLine},
                         {"endColumn", node->location.endColumn},
                         {"external", node->external},
                         {"metadata", metadataJson(node->metadata)}});
}

json edgeJson(const Graph& graph, const GraphEdge& edge) {
    json result = {{"id", edge.id},
                   {"source", edge.source},
                   {"target", edge.target},
                   {"type", edge.type},
                   {"confidence", impactgraph::confidenceName(edge.confidence)},
                   {"filePath", edge.location.filePath},
                   {"startLine", edge.location.startLine},
                   {"startColumn", edge.location.startColumn}};
    const GraphNode* sourceNode = graph.findNode(edge.source);
    const GraphNode* targetNode = graph.findNode(edge.target);
    result["sourceName"] = sourceNode ? sourceNode->name : edge.source;
    result["targetName"] = targetNode ? targetNode->name : edge.target;
    return result;
}

json pathJson(const Graph& graph, const impactgraph::PathExtractor::Path& path) {
    json nodes = json::array();
    for (std::size_t i = 0; i < path.nodes.size(); ++i) {
        nodes.push_back(nodeJson(graph, path.nodes[i]));
    }
    json edges = json::array();
    for (std::size_t i = 0; i < path.edges.size(); ++i) {
        edges.push_back(edgeJson(graph, path.edges[i]));
    }
    return json::object({{"nodes", nodes}, {"edges", edges}, {"length", path.length()}});
}

std::unordered_set<std::string> edgeTypeFilter(const json& options,
                                               const std::vector<std::string>& defaults = {}) {
    std::unordered_set<std::string> types;
    if (!options.is_object()) {
        for (std::size_t i = 0; i < defaults.size(); ++i) types.insert(defaults[i]);
        return types;
    }
    json::const_iterator it = options.find("edgeTypes");
    if (it == options.end() || !it->is_array()) {
        for (std::size_t i = 0; i < defaults.size(); ++i) types.insert(defaults[i]);
        return types;
    }
    for (json::const_iterator e = it->begin(); e != it->end(); ++e) {
        if (e->is_string()) types.insert(e->get<std::string>());
    }
    return types;
}

Direction parseDirection(const json& options, Direction fallback = Direction::Outgoing) {
    const std::string direction = stringField(options, "direction");
    if (direction == "incoming" || direction == "reverse") return Direction::Incoming;
    if (direction == "outgoing" || direction == "forward") return Direction::Outgoing;
    return fallback;
}

json traversalJson(const Graph& graph, const TraversalResult& traversal,
                   bool includeSteps) {
    json result;
    result["visitedCount"] = traversal.depths.size();
    result["discoveredCount"] = traversal.steps.size();
    result["truncated"] = traversal.truncated;
    result["edgeVisits"] = traversal.edgeVisits;
    if (includeSteps) {
        json steps = json::array();
        for (std::size_t i = 0; i < traversal.steps.size(); ++i) {
            const impactgraph::TraversalStep& step = traversal.steps[i];
            json entry = nodeJson(graph, step.id);
            entry["depth"] = step.depth;
            entry["parent"] = step.parent;
            entry["viaEdgeId"] = step.edgeId;
            entry["viaEdgeType"] = step.edgeType;
            entry["confidence"] = impactgraph::confidenceName(step.confidence);
            steps.push_back(entry);
        }
        result["steps"] = steps;
    }
    return result;
}

json statsJson(const Graph& graph) {
    const impactgraph::GraphStats stats = impactgraph::analyzeGraph(graph);
    json nodeKinds = json::object();
    for (std::unordered_map<std::string, std::size_t>::const_iterator it =
             stats.nodeKinds.begin();
         it != stats.nodeKinds.end(); ++it) {
        nodeKinds[it->first] = it->second;
    }
    json edgeTypes = json::object();
    for (std::unordered_map<std::string, std::size_t>::const_iterator it =
             stats.edgeTypes.begin();
         it != stats.edgeTypes.end(); ++it) {
        edgeTypes[it->first] = it->second;
    }

    std::vector<std::pair<std::size_t, NodeId> > hubs;
    const std::vector<NodeId>& ids = graph.nodeIds();
    for (std::size_t i = 0; i < ids.size(); ++i) {
        hubs.push_back(std::make_pair(graph.inDegree(ids[i]), ids[i]));
    }
    std::sort(hubs.begin(), hubs.end(),
              [](const std::pair<std::size_t, NodeId>& a,
                 const std::pair<std::size_t, NodeId>& b) {
                  if (a.first != b.first) return a.first > b.first;
                  return a.second < b.second;
              });
    json topHubs = json::array();
    for (std::size_t i = 0; i < hubs.size() && i < 5; ++i) {
        if (hubs[i].first == 0) break;
        json hub = nodeJson(graph, hubs[i].second);
        hub["dependents"] = hubs[i].first;
        topHubs.push_back(hub);
    }

    return json::object({{"nodes", stats.nodeCount},
                         {"edges", stats.edgeCount},
                         {"externalNodes", stats.externalNodes},
                         {"orphanNodes", stats.orphanNodes},
                         {"cycleCount", stats.cycleCount},
                         {"nodeKinds", nodeKinds},
                         {"edgeTypes", edgeTypes},
                         {"topDependents", topHubs}});
}

}  // namespace

int main(int argc, char** argv) {
    const std::chrono::steady_clock::time_point started = std::chrono::steady_clock::now();

    if (argc > 1) {
        const std::string argument = argv[1];
        if (argument == "--version") {
            std::printf("impactscope-engine %s (ImpactGraph.hpp, protocol %d)\n",
                        kEngineVersion, kProtocolVersion);
            return 0;
        }
        if (argument == "--help") {
            std::printf(
                "impactscope-engine %s\n"
                "Reads one JSON request from stdin and writes one JSON response to stdout.\n"
                "Operations: ping, analyze, metrics, traverse, paths, impact, slice, cycles, reachability, validate\n",
                kEngineVersion);
            return 0;
        }
    }

    json request;
    std::string operation = "unknown";
    std::string id = "unspecified";
    try {
        std::cin >> request;
        if (std::cin.fail()) {
            throw RequestError{"INVALID_JSON", "stdin did not contain a JSON object"};
        }
        if (!request.is_object()) {
            throw RequestError{"INVALID_JSON", "request must be a JSON object"};
        }
        id = stringField(request, "id", "unspecified");
        operation = stringField(request, "operation");
        if (operation.empty()) {
            throw RequestError{"INVALID_REQUEST", "missing required field 'operation'"};
        }

        json::const_iterator graphIt = request.find("graph");
        LoadedGraph loaded;
        if (graphIt != request.end()) {
            loaded = loadGraph(*graphIt);
        }

        json options = request.value("options", json::object());
        json result = json::object();

        if (operation == "ping") {
            result = json::object({{"engine", "impactscope-engine"},
                                   {"version", kEngineVersion},
                                   {"protocolVersion", kProtocolVersion},
                                   {"library", "ImpactGraph.hpp"},
                                   {"operations",
                                    json::array({"ping", "analyze", "metrics", "traverse", "paths", "impact",
                                                 "slice", "cycles", "reachability",
                                                 "validate"})}});
        } else if (operation == "validate") {
            const std::vector<std::string> problems = loaded.graph.validate();
            result = json::object({{"valid", problems.empty()},
                                   {"problems", problems},
                                   {"stats", statsJson(loaded.graph)}});
        } else if (operation == "analyze") {
            result = statsJson(loaded.graph);
        } else if (operation == "metrics") {
            std::vector<std::string> defaultTypes;
            defaultTypes.push_back("CALLS");
            defaultTypes.push_back("REFERENCES");
            defaultTypes.push_back("INHERITS");
            defaultTypes.push_back("IMPLEMENTS");
            defaultTypes.push_back("COMPOSES");
            defaultTypes.push_back("IMPORTS");
            defaultTypes.push_back("DEPENDS_ON");
            TraversalOptions metricOptions;
            metricOptions.edgeTypes = edgeTypeFilter(options, defaultTypes);
            const impactgraph::DependencyMetrics::Result metrics =
                impactgraph::DependencyMetrics::compute(loaded.graph, metricOptions);

            json metricNodes = json::array();
            for (std::size_t i = 0; i < metrics.metrics.size(); ++i) {
                const impactgraph::DependencyMetrics::NodeMetric& metric = metrics.metrics[i];
                json entry = nodeJson(loaded.graph, metric.id);
                entry["fanIn"] = metric.fanIn;
                entry["fanOut"] = metric.fanOut;
                entry["afferent"] = metric.afferent;
                entry["efferent"] = metric.efferent;
                entry["externalIncoming"] = metric.externalIncoming;
                entry["externalOutgoing"] = metric.externalOutgoing;
                entry["component"] = metric.component;
                if (metric.instabilityDefined) {
                    entry["instability"] = metric.instability;
                } else {
                    entry["instability"] = nullptr;
                }
                metricNodes.push_back(entry);
            }

            const std::size_t cycleLimit = static_cast<std::size_t>(
                std::max(1, intField(options, "cycleLimit", 256)));
            json cycles = json::array();
            for (std::size_t c = 0; c < metrics.components.size(); ++c) {
                if (!metrics.components[c].cyclic) continue;
                if (cycles.size() >= cycleLimit) break;
                json nodes = json::array();
                for (std::size_t n = 0; n < metrics.components[c].nodes.size(); ++n) {
                    nodes.push_back(nodeJson(loaded.graph, metrics.components[c].nodes[n]));
                }
                cycles.push_back(json::object({{"component", c},
                                               {"size", metrics.components[c].nodes.size()},
                                               {"nodes", nodes}}));
            }

            json chain = json::array();
            for (std::size_t i = 0; i < metrics.deepestChain.size(); ++i) {
                chain.push_back(nodeJson(loaded.graph, metrics.deepestChain[i]));
            }

            result = json::object({{"nodes", metricNodes},
                                   {"cycles", cycles},
                                   {"cycleCount", metrics.cycleCount},
                                   {"cyclicNodes", metrics.cyclicNodes},
                                   {"cyclesTruncated", metrics.cycleCount > cycles.size()},
                                   {"maxDependencyDepth", metrics.maxDepth},
                                   {"deepestChain", chain},
                                   {"internalNodes", metrics.internalNodes},
                                   {"externalNodes", metrics.externalNodes},
                                   {"dependencyEdges", metrics.dependencyEdges},
                                   {"averageFanIn", metrics.averageFanIn},
                                   {"averageFanOut", metrics.averageFanOut},
                                   {"edgeTypes", metricOptions.edgeTypes}});
        } else if (operation == "traverse") {
            const std::string start = stringField(request, "start");
            if (start.empty()) {
                throw RequestError{"INVALID_ARGUMENT", "traverse requires 'start'"};
            }
            if (!loaded.graph.hasNode(start)) {
                throw RequestError{"NODE_NOT_FOUND", "node not found: " + start};
            }
            TraversalOptions traversal;
            traversal.maxDepth = intField(options, "depth", -1);
            traversal.maxVisited = static_cast<std::size_t>(std::max(0, intField(options, "maxVisited", 0)));
            traversal.includeExternal = boolField(options, "includeExternal", true);
            traversal.edgeTypes = edgeTypeFilter(options);
            const Direction direction = parseDirection(options, Direction::Outgoing);
            const bool depthFirst = stringField(options, "algorithm", "bfs") == "dfs";
            const TraversalResult traversalResult =
                impactgraph::GraphTraversal::traverse(loaded.graph, start, direction, depthFirst,
                                                      traversal);
            result = traversalJson(loaded.graph, traversalResult, true);
            result["start"] = nodeJson(loaded.graph, start);
            result["direction"] = impactgraph::directionName(direction);
        } else if (operation == "paths") {
            const std::string source = stringField(request, "source");
            const std::string target = stringField(request, "target");
            if (source.empty() || target.empty()) {
                throw RequestError{"INVALID_ARGUMENT", "paths requires 'source' and 'target'"};
            }
            if (!loaded.graph.hasNode(source) || !loaded.graph.hasNode(target)) {
                throw RequestError{"NODE_NOT_FOUND", "source or target not found"};
            }
            const Direction direction = parseDirection(options, Direction::Outgoing);
            const std::size_t maxPaths = static_cast<std::size_t>(
                std::max(1, intField(options, "maxPaths", 8)));
            const int maxDepth = std::max(1, intField(options, "maxDepth", 64));
            const std::size_t maxEdgeVisits = static_cast<std::size_t>(
                std::max(1000, intField(options, "maxEdgeVisits", 250000)));
            const impactgraph::PathExtractor::SearchResult search =
                impactgraph::PathExtractor::searchPaths(
                    loaded.graph, source, target, direction,
                    std::min<std::size_t>(maxPaths, 64), maxDepth, maxEdgeVisits);
            json items = json::array();
            for (std::size_t i = 0; i < search.paths.size(); ++i) {
                items.push_back(pathJson(loaded.graph, search.paths[i]));
            }
            result = json::object({{"source", nodeJson(loaded.graph, source)},
                                   {"target", nodeJson(loaded.graph, target)},
                                   {"direction", impactgraph::directionName(direction)},
                                   {"paths", items},
                                   {"truncated", search.truncated},
                                   {"visitedEdges", search.visitedEdges}});
        } else if (operation == "impact") {
            const std::string target = stringField(request, "target");
            if (target.empty()) {
                throw RequestError{"INVALID_ARGUMENT", "impact requires 'target'"};
            }
            if (!loaded.graph.hasNode(target)) {
                throw RequestError{"NODE_NOT_FOUND", "node not found: " + target};
            }
            TraversalOptions traversal;
            traversal.maxDepth = intField(options, "depth", 6);
            traversal.maxVisited = static_cast<std::size_t>(std::max(0, intField(options, "maxVisited", 0)));
            traversal.includeExternal = boolField(options, "includeExternal", false);
            traversal.edgeTypes = edgeTypeFilter(options);
            const bool explanations = boolField(options, "includeExplanations", true);
            const std::size_t maxExplanations = static_cast<std::size_t>(
                std::max(0, intField(options, "maxExplanations", 60)));
            const impactgraph::ImpactAnalyzer::Result impact =
                impactgraph::ImpactAnalyzer::compute(loaded.graph, target, traversal, explanations,
                                                     maxExplanations);

            json direct = json::array();
            for (std::size_t i = 0; i < impact.direct.size(); ++i) {
                json entry = nodeJson(loaded.graph, impact.direct[i].id);
                entry["depth"] = impact.direct[i].depth;
                entry["direct"] = true;
                entry["viaEdgeType"] = impact.direct[i].viaEdgeType;
                entry["confidence"] = impactgraph::confidenceName(impact.direct[i].confidence);
                direct.push_back(entry);
            }
            json indirect = json::array();
            for (std::size_t i = 0; i < impact.indirect.size(); ++i) {
                json entry = nodeJson(loaded.graph, impact.indirect[i].id);
                entry["depth"] = impact.indirect[i].depth;
                entry["direct"] = false;
                entry["viaEdgeType"] = impact.indirect[i].viaEdgeType;
                entry["confidence"] = impactgraph::confidenceName(impact.indirect[i].confidence);
                indirect.push_back(entry);
            }
            json explanationsJson = json::object();
            for (std::unordered_map<NodeId, impactgraph::PathExtractor::Path>::const_iterator it =
                     impact.explanations.begin();
                 it != impact.explanations.end(); ++it) {
                explanationsJson[it->first] = pathJson(loaded.graph, it->second);
            }
            result = json::object({{"target", nodeJson(loaded.graph, target)},
                                   {"direct", direct},
                                   {"indirect", indirect},
                                   {"impactedCount", impact.impactedCount()},
                                   {"truncated", impact.truncated},
                                   {"explanations", explanationsJson},
                                   {"analysisDepth", traversal.maxDepth}});
        } else if (operation == "slice") {
            const std::string target = stringField(request, "target");
            if (target.empty()) {
                throw RequestError{"INVALID_ARGUMENT", "slice requires 'target'"};
            }
            if (!loaded.graph.hasNode(target)) {
                throw RequestError{"NODE_NOT_FOUND", "node not found: " + target};
            }
            const std::string sliceDirection = stringField(options, "direction", "backward");
            if (sliceDirection != "backward" && sliceDirection != "forward") {
                throw RequestError{"INVALID_ARGUMENT",
                                   "slice direction must be 'backward' or 'forward'"};
            }
            std::vector<std::string> defaultTypes;
            defaultTypes.push_back("DATA_DEPENDENCY");
            defaultTypes.push_back("CONTROL_DEPENDENCY");
            const std::unordered_set<std::string> types = edgeTypeFilter(options, defaultTypes);
            if (types.empty()) {
                throw RequestError{"INVALID_ARGUMENT", "slice requires at least one edge type"};
            }
            TraversalOptions traversal;
            traversal.maxDepth = intField(options, "depth", -1);
            traversal.includeExternal = false;
            traversal.edgeTypes = types;
            const Direction direction =
                sliceDirection == "backward" ? Direction::Incoming : Direction::Outgoing;
            const TraversalResult traversalResult =
                impactgraph::GraphTraversal::bfs(loaded.graph, target, direction, traversal);

            json components = json::array();
            for (std::size_t i = 0; i < traversalResult.steps.size(); ++i) {
                const impactgraph::TraversalStep& step = traversalResult.steps[i];
                json entry = nodeJson(loaded.graph, step.id);
                entry["depth"] = step.depth;
                entry["viaEdgeType"] = step.edgeType;
                entry["confidence"] = impactgraph::confidenceName(step.confidence);
                components.push_back(entry);
            }
            json includedEdges = json::array();
            std::unordered_set<NodeId> included;
            included.insert(target);
            for (std::size_t i = 0; i < traversalResult.steps.size(); ++i) {
                included.insert(traversalResult.steps[i].id);
            }
            const std::vector<const GraphEdge*> edges = loaded.graph.edges();
            for (std::size_t i = 0; i < edges.size(); ++i) {
                if (included.count(edges[i]->source) && included.count(edges[i]->target) &&
                    types.count(edges[i]->type)) {
                    includedEdges.push_back(edgeJson(loaded.graph, *edges[i]));
                }
            }
            json edgeTypeList = json::array();
            for (std::unordered_set<std::string>::const_iterator it = types.begin();
                 it != types.end(); ++it) {
                edgeTypeList.push_back(*it);
            }
            result = json::object({{"target", nodeJson(loaded.graph, target)},
                                   {"direction", sliceDirection},
                                   {"edgeTypes", edgeTypeList},
                                   {"components", components},
                                   {"edges", includedEdges},
                                   {"count", components.size()},
                                   {"truncated", traversalResult.truncated}});
        } else if (operation == "cycles") {
            const std::size_t limit = static_cast<std::size_t>(
                std::max(1, intField(options, "limit", 64)));
            const std::vector<std::vector<NodeId> > cycles =
                impactgraph::CycleDetector::findCycles(loaded.graph, std::min<std::size_t>(limit, 512));
            json items = json::array();
            for (std::size_t i = 0; i < cycles.size(); ++i) {
                json cycleNodes = json::array();
                for (std::size_t n = 0; n < cycles[i].size(); ++n) {
                    cycleNodes.push_back(nodeJson(loaded.graph, cycles[i][n]));
                }
                items.push_back(json::object({{"nodes", cycleNodes}, {"size", cycles[i].size()}}));
            }
            result = json::object({{"cycles", items}, {"count", items.size()}});
        } else if (operation == "reachability") {
            const std::string start = stringField(request, "start");
            if (start.empty()) {
                throw RequestError{"INVALID_ARGUMENT", "reachability requires 'start'"};
            }
            if (!loaded.graph.hasNode(start)) {
                throw RequestError{"NODE_NOT_FOUND", "node not found: " + start};
            }
            TraversalOptions traversal;
            traversal.maxDepth = intField(options, "depth", -1);
            traversal.includeExternal = boolField(options, "includeExternal", true);
            traversal.edgeTypes = edgeTypeFilter(options);
            const Direction direction = parseDirection(options, Direction::Outgoing);
            const std::unordered_map<NodeId, int> depths =
                impactgraph::ReachabilityAnalyzer::depths(loaded.graph, start, direction, traversal);
            json reachable = json::array();
            for (std::unordered_map<NodeId, int>::const_iterator it = depths.begin();
                 it != depths.end(); ++it) {
                json entry = nodeJson(loaded.graph, it->first);
                entry["depth"] = it->second;
                reachable.push_back(entry);
            }
            result = json::object({{"start", nodeJson(loaded.graph, start)},
                                   {"direction", impactgraph::directionName(direction)},
                                   {"nodes", reachable},
                                   {"count", reachable.size()}});
        } else {
            throw RequestError{"UNKNOWN_OPERATION", "unsupported operation: " + operation};
        }

        const std::chrono::steady_clock::time_point finished =
            std::chrono::steady_clock::now();
        const long long elapsedMs = static_cast<long long>(
            std::chrono::duration_cast<std::chrono::milliseconds>(finished - started).count());

        json response;
        response["protocolVersion"] = kProtocolVersion;
        response["id"] = id;
        response["operation"] = operation;
        response["ok"] = true;
        response["engineVersion"] = kEngineVersion;
        response["elapsedMs"] = elapsedMs;
        response["result"] = result;
        response["warnings"] = loaded.warnings;
        response["rejected"] = {{"nodes", loaded.rejectedNodes}, {"edges", loaded.rejectedEdges}};
        std::cout << response.dump() << std::endl;
        if (!loaded.warnings.empty()) {
            for (std::size_t i = 0; i < loaded.warnings.size(); ++i) {
                std::cerr << "warning: " << loaded.warnings[i] << "\n";
            }
        }
        return 0;
    } catch (const RequestError& error) {
        std::cout << errorResponse(id, operation, error).dump() << std::endl;
        std::cerr << "error: " << error.code << ": " << error.message << "\n";
        return 2;
    } catch (const std::exception& error) {
        RequestError internal{"INTERNAL_ERROR", error.what()};
        std::cout << errorResponse(id, operation, internal).dump() << std::endl;
        std::cerr << "error: INTERNAL_ERROR: " << error.what() << "\n";
        return 3;
    }
}
