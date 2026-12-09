#!/usr/bin/env python3
"""ImpactScope Python analysis bridge.

Reads a JSON request from stdin:
  {"projectRoot": "...", "files": ["abs/path.py", ...], "maxNodes": 4000}

Writes a normalized language-independent graph to stdout. Diagnostics go to
stderr. Uses only the CPython standard library (ast) so analysis stays local
and dependency-free.

Resolution model (documented limitations apply):
  * Lexical scope resolution for local variables, parameters, module globals.
  * Import resolution across analyzed files; unresolved imports are external.
  * Calls resolved by name/import/class-type inference; dynamic dispatch and
    monkey-patching are reported as unresolved rather than guessed.
  * Data dependencies are variable-level def-use edges.
  * Control dependencies are coarse (controlling variables -> assignments and
    calls inside the controlled region).
"""

from __future__ import annotations

import ast
import json
import os
import sys
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set, Tuple

CONFIDENCE_RANK = {"unresolved": 0, "inferred": 1, "resolved": 2}

CAPABILITIES = {
    "functions": True,
    "methods": True,
    "calls": True,
    "crossFileCalls": True,
    "variables": True,
    "parameters": True,
    "dataDependencies": True,
    "controlDependencies": True,
    "classes": True,
    "inheritance": True,
    "imports": True,
    "slicing": "component",
    "notes": [
        "Calls are resolved through lexical scopes, imports, and simple class-type inference.",
        "Dynamic dispatch, getattr(), eval(), and monkey-patching remain unresolved.",
        "Data dependencies are variable-level def-use edges, not statement-level SSA.",
        "Control dependencies are coarse: conditions to assignments/calls in controlled regions.",
    ],
}

UNSUPPORTED = [
    "Dynamic attribute calls and runtime monkey-patching cannot be resolved statically.",
    "Conditional imports and highly dynamic scopes are reported as unresolved.",
    "Comprehension scopes are approximated by the enclosing function scope.",
]


@dataclass
class FunctionInfo:
    nodeid: str
    name: str
    qualname: str
    relpath: str
    module: "ModuleInfo"
    ast_node: ast.AST
    class_info: Optional["ClassInfo"] = None
    params: List[Tuple[str, str]] = field(default_factory=list)
    nested: Dict[str, "FunctionInfo"] = field(default_factory=dict)
    locals: Dict[str, str] = field(default_factory=dict)
    local_types: Dict[str, str] = field(default_factory=dict)


@dataclass
class ClassInfo:
    nodeid: str
    name: str
    qualname: str
    relpath: str
    module: "ModuleInfo"
    ast_node: ast.ClassDef
    methods: Dict[str, FunctionInfo] = field(default_factory=dict)
    fields: Dict[str, str] = field(default_factory=dict)
    field_types: Dict[str, str] = field(default_factory=dict)
    bases: List[Tuple[str, Optional[str]]] = field(default_factory=list)
    methods_all: Dict[str, FunctionInfo] = field(default_factory=dict)


@dataclass
class ModuleInfo:
    relpath: str
    abspath: str
    tree: ast.Module
    file_id: str = ""
    functions: Dict[str, FunctionInfo] = field(default_factory=dict)
    classes: Dict[str, ClassInfo] = field(default_factory=dict)
    nested_by_qual: Dict[str, FunctionInfo] = field(default_factory=dict)
    variables: Dict[str, str] = field(default_factory=dict)
    variable_types: Dict[str, str] = field(default_factory=dict)
    module_imports: Dict[str, Optional[str]] = field(default_factory=dict)
    from_imports: Dict[str, Tuple[Optional[str], Optional[str], Optional[str]]] = field(
        default_factory=dict
    )


class Analyzer:
    def __init__(self, project_root: str, files: List[str], max_nodes: int = 4000):
        self.root = os.path.abspath(project_root)
        self.files = files
        self.max_nodes = max(100, max_nodes)
        self.nodes: Dict[str, Dict[str, Any]] = {}
        self.node_order: List[str] = []
        self.edges: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self.edge_counter = 0
        self.modules: Dict[str, ModuleInfo] = {}
        self.modules_by_name: Dict[str, ModuleInfo] = {}
        self.functions_by_name: Dict[str, List[FunctionInfo]] = {}
        self.methods_by_name: Dict[str, List[FunctionInfo]] = {}
        self.classes_by_name: Dict[str, List[ClassInfo]] = {}
        self.ast_to_node: Dict[int, str] = {}
        self.external_cache: Dict[str, str] = {}
        self.external_count = 0
        self.function_params_by_id: Dict[str, List[Tuple[str, str]]] = {}
        self.diagnostics: List[Dict[str, Any]] = []
        self.dropped_nodes = 0
        self.dropped_edges = 0

    # ------------------------------------------------------------------
    # Model helpers
    # ------------------------------------------------------------------
    def relpath(self, abspath: str) -> str:
        return os.path.relpath(abspath, self.root).replace("\\", "/")

    def location(self, node: ast.AST, relpath: str) -> Dict[str, Any]:
        start_line = getattr(node, "lineno", 1)
        start_col = getattr(node, "col_offset", 0) + 1
        end_line = getattr(node, "end_lineno", start_line) or start_line
        end_col = (getattr(node, "end_col_offset", start_col) or start_col) + 1
        return {
            "filePath": relpath,
            "startLine": start_line,
            "startColumn": start_col,
            "endLine": end_line,
            "endColumn": end_col,
        }

    def add_node(
        self,
        nodeid: str,
        name: str,
        kind: str,
        relpath: str,
        location: Dict[str, Any],
        scope: Optional[str] = None,
        external: bool = False,
        metadata: Optional[Dict[str, str]] = None,
    ) -> str:
        if nodeid in self.nodes:
            return nodeid
        if len(self.nodes) >= self.max_nodes:
            self.dropped_nodes += 1
            return nodeid
        self.nodes[nodeid] = {
            "id": nodeid,
            "name": name,
            "kind": kind,
            "language": "python",
            "filePath": relpath,
            "scope": scope or "",
            "location": location,
            "external": external,
            "metadata": metadata or {},
        }
        self.node_order.append(nodeid)
        return nodeid

    def add_file_node(self, relpath: str) -> str:
        return self.add_node(
            f"file:{relpath}",
            os.path.basename(relpath),
            "file",
            relpath,
            {"filePath": relpath, "startLine": 1, "startColumn": 1, "endLine": 1, "endColumn": 1},
            metadata={"role": "source-file"},
        )

    def add_edge(
        self,
        source: str,
        target: str,
        edge_type: str,
        confidence: str = "inferred",
        location: Optional[Dict[str, Any]] = None,
        metadata: Optional[Dict[str, str]] = None,
    ) -> None:
        if source not in self.nodes or target not in self.nodes:
            return
        key = (source, target, edge_type)
        existing = self.edges.get(key)
        if existing:
            if CONFIDENCE_RANK.get(confidence, 1) > CONFIDENCE_RANK.get(existing["confidence"], 1):
                existing["confidence"] = confidence
            count = int(existing.get("metadata", {}).get("occurrences", "1")) + 1
            existing.setdefault("metadata", {})["occurrences"] = str(count)
            return
        self.edge_counter += 1
        edge = {
            "id": f"pye{self.edge_counter}:{edge_type}",
            "source": source,
            "target": target,
            "type": edge_type,
            "confidence": confidence,
            "metadata": metadata or {},
        }
        if location:
            edge["location"] = location
        self.edges[key] = edge

    def external_node(self, name: str, kind: str = "function", relpath: str = "", line: int = 0) -> Optional[str]:
        clean = (name or "").strip()
        if not clean or self.external_count >= 500:
            return None
        key = clean
        if key in self.external_cache:
            return self.external_cache[key]
        nodeid = self.add_node(
            f"external:python:{clean}",
            clean,
            kind,
            relpath,
            {"filePath": relpath, "startLine": line or 0, "startColumn": 1, "endLine": line or 0, "endColumn": 1},
            scope="external",
            external=True,
            metadata={"external": "true"},
        )
        self.external_cache[key] = nodeid
        self.external_count += 1
        return nodeid

    # ------------------------------------------------------------------
    # Pass 1: module structure
    # ------------------------------------------------------------------
    def build(self) -> None:
        for abspath in self.files:
            try:
                with open(abspath, "r", encoding="utf-8", errors="replace") as handle:
                    source = handle.read()
                tree = ast.parse(source, filename=abspath)
            except (SyntaxError, OSError, ValueError) as error:
                self.diagnostics.append(
                    {
                        "severity": "error",
                        "message": f"Could not parse {self.relpath(abspath)}: {error}",
                        "code": "PYTHON_PARSE_ERROR",
                        "filePath": self.relpath(abspath),
                    }
                )
                continue
            relpath = self.relpath(abspath)
            module = ModuleInfo(relpath=relpath, abspath=abspath, tree=tree)
            module.file_id = self.add_file_node(relpath)
            self.modules[relpath] = module
            module_name = self.module_name_for(relpath)
            if module_name:
                self.modules_by_name[module_name] = module

        for module in self.modules.values():
            self.collect_module(module)

        for module in self.modules.values():
            self.resolve_imports(module)

        for module in self.modules.values():
            self.resolve_inheritance(module)

    def module_name_for(self, relpath: str) -> str:
        normalized = relpath[:-3] if relpath.endswith(".py") else relpath
        if normalized.endswith("/__init__"):
            normalized = normalized[: -len("/__init__")]
        return normalized.replace("/", ".")

    def collect_module(self, module: ModuleInfo) -> None:
        for statement in module.tree.body:
            self.collect_statement(statement, module, None, "", None)

    def collect_statement(
        self,
        node: ast.AST,
        module: ModuleInfo,
        class_info: Optional[ClassInfo],
        prefix: str,
        parent_function: Optional[FunctionInfo],
    ) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            qualname = f"{prefix}{node.name}"
            kind = "method" if class_info else "function"
            nodeid = self.add_node(
                f"py:{kind}:{module.relpath}#{qualname}@{node.lineno}:{node.col_offset + 1}",
                node.name,
                kind,
                module.relpath,
                self.location(node, module.relpath),
                scope=class_info.name if class_info else (prefix[:-1] if prefix else "module"),
            )
            self.ast_to_node[id(node)] = nodeid
            info = FunctionInfo(
                nodeid=nodeid,
                name=node.name,
                qualname=qualname,
                relpath=module.relpath,
                module=module,
                ast_node=node,
                class_info=class_info,
            )
            self.collect_parameters(node, info)
            if class_info:
                class_info.methods[node.name] = info
                self.add_edge(class_info.nodeid, nodeid, "CONTAINS", "resolved", self.location(node, module.relpath))
            else:
                module.functions[node.name] = info
                self.add_edge(module.file_id, nodeid, "CONTAINS", "resolved", self.location(node, module.relpath))
            module.nested_by_qual[qualname] = info
            self.functions_by_name.setdefault(node.name, []).append(info)
            if parent_function:
                parent_function.nested[node.name] = info
            for child in node.body:
                self.collect_statement(child, module, class_info, f"{qualname}.", info)
            return

        if isinstance(node, ast.ClassDef):
            qualname = f"{prefix}{node.name}"
            nodeid = self.add_node(
                f"py:class:{module.relpath}#{qualname}@{node.lineno}:{node.col_offset + 1}",
                node.name,
                "class",
                module.relpath,
                self.location(node, module.relpath),
                scope=class_info.name if class_info else "module",
            )
            self.ast_to_node[id(node)] = nodeid
            info = ClassInfo(
                nodeid=nodeid,
                name=node.name,
                qualname=qualname,
                relpath=module.relpath,
                module=module,
                ast_node=node,
            )
            self.add_edge(
                class_info.nodeid if class_info else module.file_id,
                nodeid,
                "CONTAINS",
                "resolved",
                self.location(node, module.relpath),
            )
            if class_info:
                pass
            else:
                module.classes[node.name] = info
            self.classes_by_name.setdefault(node.name, []).append(info)
            for base in node.bases:
                ref = self.expression_reference(base, module, class_info)
                info.bases.append((ref[0], ref[1]))
            for child in node.body:
                self.collect_statement(child, module, info, f"{qualname}.", None)
            return

        if isinstance(node, (ast.Assign, ast.AnnAssign)) and not parent_function:
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    if class_info:
                        self.ensure_field(class_info, target.id, module, node)
                    elif target.id not in module.variables:
                        nodeid = self.add_node(
                            f"py:variable:{module.relpath}#module.{target.id}@{node.lineno}:{node.col_offset + 1}",
                            target.id,
                            "variable",
                            module.relpath,
                            self.location(node, module.relpath),
                            scope="module",
                        )
                        module.variables[target.id] = nodeid
                        self.add_edge(module.file_id, nodeid, "CONTAINS", "resolved", self.location(node, module.relpath))
                elif isinstance(target, ast.Attribute) and class_info and isinstance(target.value, ast.Name) and target.value.id in ("self", "cls"):
                    self.ensure_field(class_info, target.attr, module, node)
            if node.value:
                self.collect_statement(node.value, module, class_info, prefix, parent_function)
            return

        if isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return

        for child in ast.iter_child_nodes(node):
            self.collect_statement(child, module, class_info, prefix, parent_function)

    def collect_parameters(self, node: ast.AST, info: FunctionInfo) -> None:
        arguments = node.args  # type: ignore[attr-defined]
        ordered = list(arguments.posonlyargs) + list(arguments.args)
        if arguments.vararg:
            ordered.append(arguments.vararg)
        ordered += list(arguments.kwonlyargs)
        if arguments.kwarg:
            ordered.append(arguments.kwarg)
        for parameter in ordered:
            nodeid = self.add_node(
                f"py:parameter:{info.relpath}#{info.qualname}.{parameter.arg}@{parameter.lineno}:{parameter.col_offset + 1}",
                parameter.arg,
                "parameter",
                info.relpath,
                self.location(parameter, info.relpath),
                scope=info.qualname,
            )
            info.params.append((parameter.arg, nodeid))
            self.ast_to_node[id(parameter)] = nodeid
            self.add_edge(info.nodeid, nodeid, "CONTAINS", "resolved", self.location(parameter, info.relpath))
            annotation = getattr(parameter, "annotation", None)
            if annotation is not None:
                inferred = self.type_name(annotation)
                if inferred:
                    info.local_types[parameter.arg] = inferred

    def ensure_field(self, class_info: ClassInfo, name: str, module: ModuleInfo, node: ast.AST) -> str:
        if name in class_info.fields:
            return class_info.fields[name]
        nodeid = self.add_node(
            f"py:field:{module.relpath}#{class_info.qualname}.{name}@{getattr(node, 'lineno', 1)}:{getattr(node, 'col_offset', 0) + 1}",
            name,
            "field",
            module.relpath,
            self.location(node, module.relpath),
            scope=class_info.qualname,
        )
        class_info.fields[name] = nodeid
        self.add_edge(class_info.nodeid, nodeid, "CONTAINS", "resolved", self.location(node, module.relpath))
        return nodeid

    def type_name(self, annotation: ast.AST) -> Optional[str]:
        if isinstance(annotation, ast.Name):
            return annotation.id
        if isinstance(annotation, ast.Constant) and isinstance(annotation.value, str):
            return annotation.value
        if isinstance(annotation, ast.Attribute):
            return annotation.attr
        if isinstance(annotation, ast.Subscript):
            return self.type_name(annotation.value)
        return None

    def expression_reference(
        self, node: ast.AST, module: ModuleInfo, class_info: Optional[ClassInfo]
    ) -> Tuple[str, Optional[str]]:
        if isinstance(node, ast.Name):
            name = node.id
            if name in module.classes:
                return name, module.classes[name].nodeid
            if name in module.from_imports:
                target_module, target_name, target_id = module.from_imports[name]
                return target_name or name, target_id
            if name in module.module_imports and module.module_imports[name]:
                return name, self.module_file_node(module.module_imports[name])
            return name, None
        if isinstance(node, ast.Attribute):
            base, base_id = self.expression_reference(node.value, module, class_info)
            parts = [node.attr]
            current = node.value
            while isinstance(current, ast.Attribute):
                parts.insert(0, current.attr)
                current = current.value
            return ".".join(parts), None
        return ast.dump(node)[:40], None

    # ------------------------------------------------------------------
    # Import resolution
    # ------------------------------------------------------------------
    def resolve_module_reference(self, module_name: str, module: ModuleInfo) -> Optional[ModuleInfo]:
        if not module_name:
            return None
        candidate = self.modules_by_name.get(module_name)
        if candidate:
            return candidate
        # Fall back to a path suffix match (handles src layouts).
        suffix = module_name.replace(".", "/")
        matches = [
            m
            for name, m in self.modules_by_name.items()
            if name == module_name or name.endswith("." + module_name) or m.relpath.endswith(suffix + ".py")
        ]
        if len(matches) == 1:
            return matches[0]
        return candidate

    def module_file_node(self, relpath: Optional[str]) -> Optional[str]:
        if not relpath:
            return None
        module = self.modules.get(relpath)
        return module.file_id if module else None

    def resolve_imports(self, module: ModuleInfo) -> None:
        for node in module.tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    target = self.resolve_module_reference(alias.name, module)
                    if alias.asname:
                        module.module_imports[alias.asname] = target.relpath if target else None
                    elif "." in alias.name:
                        root = alias.name.split(".")[0]
                        root_target = self.resolve_module_reference(root, module)
                        module.module_imports[root] = root_target.relpath if root_target else None
                    else:
                        module.module_imports[alias.name] = target.relpath if target else None
                    if target:
                        self.add_edge(
                            module.file_id,
                            target.file_id,
                            "IMPORTS",
                            "resolved",
                            self.location(node, module.relpath),
                            {"module": alias.name},
                        )
                    else:
                        self.diagnostics.append(
                            {
                                "severity": "info",
                                "message": f"Unresolved import '{alias.name}' in {module.relpath}.",
                                "code": "PYTHON_UNRESOLVED_IMPORT",
                                "filePath": module.relpath,
                                "line": node.lineno,
                            }
                        )
            elif isinstance(node, ast.ImportFrom):
                base_module = node.module or ""
                if node.level:
                    base_module = self.relative_module(module, node.level, base_module)
                target_module = self.resolve_module_reference(base_module, module) if base_module else None
                if target_module:
                    self.add_edge(
                        module.file_id,
                        target_module.file_id,
                        "IMPORTS",
                        "resolved",
                        self.location(node, module.relpath),
                        {"module": base_module, "level": str(node.level)},
                    )
                for alias in node.names:
                    local = alias.asname or alias.name
                    target_id = None
                    target_name = None
                    if alias.name == "*":
                        continue
                    if target_module:
                        if alias.name in target_module.classes:
                            target_id = target_module.classes[alias.name].nodeid
                            target_name = alias.name
                        elif alias.name in target_module.functions:
                            target_id = target_module.functions[alias.name].nodeid
                            target_name = alias.name
                        elif alias.name in target_module.variables:
                            target_id = target_module.variables[alias.name]
                            target_name = alias.name
                        else:
                            submodule = self.resolve_module_reference(
                                f"{base_module}.{alias.name}" if base_module else alias.name, module
                            )
                            if submodule:
                                target_id = submodule.file_id
                                target_name = alias.name
                    module.from_imports[local] = (
                        target_module.relpath if target_module else None,
                        target_name,
                        target_id,
                    )
                    if target_id:
                        self.add_edge(
                            module.file_id,
                            target_id,
                            "REFERENCES",
                            "resolved",
                            self.location(node, module.relpath),
                            {"symbol": alias.name, "module": base_module},
                        )

    def relative_module(self, module: ModuleInfo, level: int, name: str) -> str:
        parts = module.relpath[:-3].split("/")
        if parts and parts[-1] == "__init__":
            parts = parts[:-1]
        if level > 1:
            parts = parts[: -(level - 1)]
        else:
            parts = parts[:-1]
        prefix = ".".join(part for part in parts if part)
        if name:
            return f"{prefix}.{name}" if prefix else name
        return prefix

    def resolve_inheritance(self, module: ModuleInfo) -> None:
        for class_info in module.classes.values():
            self.resolve_class_bases(class_info)
        for function in module.functions.values():
            for nested in function.nested.values():
                pass

    def resolve_class_bases(self, class_info: ClassInfo) -> None:
        for index, (name, target_id) in enumerate(list(class_info.bases)):
            resolved = target_id
            if not resolved:
                module = class_info.module
                if name in module.classes:
                    resolved = module.classes[name].nodeid
                elif name in module.from_imports:
                    resolved = module.from_imports[name][2]
                else:
                    candidates = self.classes_by_name.get(name.split(".")[-1], [])
                    if len(candidates) == 1:
                        resolved = candidates[0].nodeid
            class_info.bases[index] = (name, resolved)
            if resolved:
                self.add_edge(
                    class_info.nodeid,
                    resolved,
                    "INHERITS",
                    "resolved" if target_id else "inferred",
                    self.location(class_info.ast_node, class_info.relpath),
                )

    def resolve_class_bases_late(self) -> None:
        for module in self.modules.values():
            for class_info in module.classes.values():
                for base_name, target in class_info.bases:
                    if target:
                        base = self.class_by_nodeid(target)
                        if base:
                            class_info.methods_all.update(base.methods_all or base.methods)

    def class_by_nodeid(self, nodeid: str) -> Optional[ClassInfo]:
        for module in self.modules.values():
            for class_info in module.classes.values():
                if class_info.nodeid == nodeid:
                    return class_info
        return None

    # ------------------------------------------------------------------
    # Pass 2: calls, variables, data/control dependencies
    # ------------------------------------------------------------------
    def analyze_flows(self) -> None:
        for module in self.modules.values():
            self.analyze_container(module.tree.body, module, None, None)
        for module in self.modules.values():
            for class_info in module.classes.values():
                self.collect_all_methods(class_info)

    def collect_all_methods(self, class_info: ClassInfo, seen: Optional[Set[str]] = None) -> None:
        if seen is None:
            seen = set()
        if class_info.nodeid in seen:
            return
        seen.add(class_info.nodeid)
        merged = dict(class_info.methods)
        for _, target in class_info.bases:
            if not target:
                continue
            base = self.class_by_nodeid(target)
            if base:
                self.collect_all_methods(base, seen)
                for name, method in base.methods_all.items():
                    merged.setdefault(name, method)
        class_info.methods_all = merged

    def analyze_container(
        self,
        body: List[ast.AST],
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> None:
        for statement in body:
            self.analyze_node(statement, module, function, class_info)

    def analyze_node(
        self,
        node: ast.AST,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            info = module.nested_by_qual.get(
                (function.qualname + "." + node.name) if function else node.name
            ) or module.functions.get(node.name)
            if info is None:
                for candidate in self.functions_by_name.get(node.name, []):
                    if id(candidate.ast_node) == id(node):
                        info = candidate
                        break
            if info:
                self.analyze_container(node.body, module, info, info.class_info)
            return

        if isinstance(node, ast.ClassDef):
            info = module.classes.get(node.name)
            if info is None:
                for candidate in self.classes_by_name.get(node.name, []):
                    if id(candidate.ast_node) == id(node):
                        info = candidate
                        break
            if info:
                self.analyze_container(node.body, module, None, info)
            return

        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            self.handle_assignment(node, module, function, class_info)
            for child in ast.iter_child_nodes(node):
                if isinstance(child, ast.expr):
                    self.analyze_node(child, module, function, class_info)
            return

        if isinstance(node, ast.Call):
            self.handle_call(node, module, function, class_info)
            for child in ast.iter_child_nodes(node):
                self.analyze_node(child, module, function, class_info)
            return

        if isinstance(node, ast.Return) and node.value and function:
            for read in self.collect_reads(node.value, module, function, class_info):
                self.add_edge(
                    read,
                    function.nodeid,
                    "DATA_DEPENDENCY",
                    "inferred",
                    self.location(node, module.relpath),
                    {"relationship": "return-value-source"},
                )

        if isinstance(node, ast.If):
            self.add_control(node.test, node.body + node.orelse, module, function, class_info, node)
        elif isinstance(node, (ast.While, ast.For, ast.AsyncFor)):
            self.add_control(node.test if isinstance(node, ast.While) else node.iter, node.body, module, function, class_info, node)
        elif isinstance(node, ast.Try):
            for handler in node.handlers:
                if handler.type:
                    self.add_control(handler.type, handler.body, module, function, class_info, handler)
        elif isinstance(node, ast.Match):
            self.add_control(node.subject, [s for case in node.cases for s in case.body], module, function, class_info, node)

        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            variable = self.resolve_variable(node.id, module, function)
            container = function.nodeid if function else module.file_id
            if variable and variable != container:
                self.add_edge(
                    container,
                    variable,
                    "USES",
                    "resolved",
                    self.location(node, module.relpath),
                )

        for child in ast.iter_child_nodes(node):
            self.analyze_node(child, module, function, class_info)

    def ensure_local_variable(
        self, name: str, module: ModuleInfo, function: Optional[FunctionInfo], node: ast.AST, class_info: Optional[ClassInfo]
    ) -> Optional[str]:
        if function is not None:
            if name in function.locals:
                return function.locals[name]
            # Parameters take precedence.
            for param_name, param_id in function.params:
                if param_name == name:
                    function.locals[name] = param_id
                    return param_id
            nodeid = self.add_node(
                f"py:variable:{module.relpath}#{function.qualname}.{name}@{getattr(node, 'lineno', 1)}:{getattr(node, 'col_offset', 0) + 1}",
                name,
                "variable",
                module.relpath,
                self.location(node, module.relpath),
                scope=function.qualname,
            )
            function.locals[name] = nodeid
            self.add_edge(function.nodeid, nodeid, "CONTAINS", "resolved", self.location(node, module.relpath))
            return nodeid
        if class_info is not None:
            return self.ensure_field(class_info, name, module, node)
        if name in module.variables:
            return module.variables[name]
        nodeid = self.add_node(
            f"py:variable:{module.relpath}#module.{name}@{getattr(node, 'lineno', 1)}:{getattr(node, 'col_offset', 0) + 1}",
            name,
            "variable",
            module.relpath,
            self.location(node, module.relpath),
            scope="module",
        )
        module.variables[name] = nodeid
        self.add_edge(module.file_id, nodeid, "CONTAINS", "resolved", self.location(node, module.relpath))
        return nodeid

    def resolve_variable(
        self,
        name: str,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo] = None,
    ) -> Optional[str]:
        if function is not None:
            if name in function.locals:
                return function.locals[name]
            for param_name, param_id in function.params:
                if param_name == name:
                    return param_id
        if name in module.variables:
            return module.variables[name]
        if name in module.from_imports:
            target_id = module.from_imports[name][2]
            if target_id and self.nodes.get(target_id, {}).get("kind") in ("variable", "parameter", "field"):
                return target_id
        return None

    def assignment_targets(
        self, node: ast.AST, module: ModuleInfo, function: Optional[FunctionInfo], class_info: Optional[ClassInfo]
    ) -> List[str]:
        targets: List[str] = []
        raw_targets: List[ast.AST]
        if isinstance(node, ast.Assign):
            raw_targets = list(node.targets)
        elif isinstance(node, ast.AnnAssign):
            raw_targets = [node.target]
        else:
            raw_targets = [node.target]

        def visit(target: ast.AST) -> None:
            if isinstance(target, ast.Name):
                nodeid = self.ensure_local_variable(target.id, module, function, target, class_info)
                if nodeid:
                    targets.append(nodeid)
            elif isinstance(target, ast.Attribute):
                if isinstance(target.value, ast.Name) and target.value.id in ("self", "cls") and class_info:
                    targets.append(self.ensure_field(class_info, target.attr, module, target))
                elif isinstance(target.value, ast.Name) and class_info:
                    field = class_info.fields.get(target.attr)
                    if field:
                        targets.append(field)
            elif isinstance(target, (ast.Tuple, ast.List)):
                for element in target.elts:
                    visit(element)

        for raw in raw_targets:
            visit(raw)
        return targets

    def handle_assignment(
        self,
        node: ast.AST,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> None:
        targets = self.assignment_targets(node, module, function, class_info)
        value = getattr(node, "value", None)
        if not targets or value is None:
            return
        reads = self.collect_reads(value, module, function, class_info)
        if isinstance(node, ast.AugAssign):
            target = self.resolve_variable(node.target.id, module, function, class_info) if isinstance(node.target, ast.Name) else None
            if target:
                reads.add(target)
        for read in reads:
            for target in targets:
                if read == target:
                    continue
                self.add_edge(
                    read,
                    target,
                    "DATA_DEPENDENCY",
                    "inferred",
                    self.location(node, module.relpath),
                    {"relationship": "assignment"},
                )
        for call in self.collect_calls(value):
            resolved = self.resolve_call(call, module, function, class_info)
            if not resolved:
                continue
            target_id, confidence, _, _ = resolved
            if not target_id:
                continue
            for target in targets:
                self.add_edge(
                    target_id,
                    target,
                    "DATA_DEPENDENCY",
                    "inferred" if confidence == "resolved" else "unresolved",
                    self.location(node, module.relpath),
                    {"relationship": "return-value"},
                )
        if function is not None:
            inferred = self.infer_expression_type(value, module, function, class_info)
        else:
            inferred = self.infer_expression_type(value, module, None, class_info)
        annotation = getattr(node, "annotation", None)
        if annotation is not None:
            annotated = self.type_name(annotation)
            if annotated:
                inferred = annotated
        if inferred:
            if function is not None:
                for raw in (node.targets if isinstance(node, ast.Assign) else [getattr(node, "target", None)]):
                    if isinstance(raw, ast.Name):
                        function.local_types[raw.id] = inferred
                    elif isinstance(raw, ast.Attribute) and isinstance(raw.value, ast.Name) and raw.value.id == "self" and class_info:
                        class_info.field_types[raw.attr] = inferred
            else:
                for raw in (node.targets if isinstance(node, ast.Assign) else [getattr(node, "target", None)]):
                    if isinstance(raw, ast.Name):
                        module.variable_types[raw.id] = inferred
                    elif isinstance(raw, ast.Attribute) and class_info and isinstance(raw.value, ast.Name) and raw.value.id == "self":
                        class_info.field_types[raw.attr] = inferred

    def infer_expression_type(
        self,
        value: ast.AST,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> Optional[str]:
        if isinstance(value, ast.Call) and isinstance(value.func, ast.Name):
            name = value.func.id
            if name in module.classes:
                return name
            if name in module.from_imports:
                return module.from_imports[name][1]
            candidates = self.classes_by_name.get(name, [])
            if len(candidates) == 1:
                return name
        if isinstance(value, ast.Name) and function is not None:
            return function.local_types.get(value.id)
        if isinstance(value, ast.Attribute) and isinstance(value.value, ast.Name) and value.value.id in ("self", "cls") and class_info:
            return class_info.field_types.get(value.attr)
        return None

    def collect_reads(
        self,
        node: ast.AST,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> Set[str]:
        reads: Set[str] = set()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return reads
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            variable = self.resolve_variable(node.id, module, function, class_info)
            if variable:
                reads.add(variable)
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in ("self", "cls") and class_info:
            field = class_info.fields.get(node.attr)
            if field:
                reads.add(field)
        for child in ast.iter_child_nodes(node):
            reads.update(self.collect_reads(child, module, function, class_info))
        return reads

    def collect_calls(self, node: ast.AST) -> List[ast.Call]:
        calls: List[ast.Call] = []
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return calls
        if isinstance(node, ast.Call):
            calls.append(node)
        for child in ast.iter_child_nodes(node):
            calls.extend(self.collect_calls(child))
        return calls

    def collect_control_targets(
        self,
        nodes: List[ast.AST],
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> Set[str]:
        targets: Set[str] = set()
        for node in nodes:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                targets.update(self.assignment_targets(node, module, function, class_info))
            if isinstance(node, ast.Call):
                resolved = self.resolve_call(node, module, function, class_info)
                if resolved and resolved[0]:
                    targets.add(resolved[0])
            for child in ast.iter_child_nodes(node):
                targets.update(self.collect_control_targets([child], module, function, class_info))
        return targets

    def add_control(
        self,
        condition: ast.AST,
        controlled: List[ast.AST],
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
        owner: ast.AST,
    ) -> None:
        reads = self.collect_reads(condition, module, function, class_info)
        if not reads:
            return
        targets = self.collect_control_targets(controlled, module, function, class_info)
        count = 0
        for source in reads:
            for target in targets:
                if source == target:
                    continue
                self.add_edge(
                    source,
                    target,
                    "CONTROL_DEPENDENCY",
                    "inferred",
                    self.location(owner, module.relpath),
                    {"relationship": "coarse-control-dependence"},
                )
                count += 1
                if count >= 40:
                    return

    def handle_call(
        self,
        call: ast.Call,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> None:
        resolved = self.resolve_call(call, module, function, class_info)
        if not resolved:
            return
        target_id, confidence, params, target_name = resolved
        if not target_id:
            return
        container = function.nodeid if function else module.file_id
        self.add_edge(
            container,
            target_id,
            "CALLS",
            confidence,
            self.location(call, module.relpath),
            {
                "callee": target_name or "",
                "site": f"{module.relpath}:{call.lineno}",
            },
        )
        if not params:
            return
        for index, arg in enumerate(call.args):
            if index >= len(params):
                break
            param_id = params[index]
            for read in self.collect_reads(arg, module, function, class_info):
                self.add_edge(
                    read,
                    param_id,
                    "DATA_DEPENDENCY",
                    "inferred",
                    self.location(arg, module.relpath),
                    {"relationship": "argument", "index": str(index)},
                )
        for keyword in call.keywords:
            if keyword.arg is None:
                continue
            param_id = None
            for param_name, candidate in self.function_params_by_id.get(target_id, []):
                if param_name == keyword.arg:
                    param_id = candidate
                    break
            if not param_id:
                continue
            for read in self.collect_reads(keyword.value, module, function, class_info):
                self.add_edge(
                    read,
                    param_id,
                    "DATA_DEPENDENCY",
                    "inferred",
                    self.location(keyword.value, module.relpath),
                    {"relationship": "keyword-argument", "name": keyword.arg},
                )

    # Parameter lookup helper table populated after pass 1.
    function_params_by_id: Dict[str, List[Tuple[str, str]]] = {}

    def resolve_call(
        self,
        call: ast.Call,
        module: ModuleInfo,
        function: Optional[FunctionInfo],
        class_info: Optional[ClassInfo],
    ) -> Optional[Tuple[str, str, List[str], str]]:
        func = call.func
        if isinstance(func, ast.Name):
            name = func.id
            if function and name in function.nested:
                target = function.nested[name]
                return target.nodeid, "resolved", [pid for _, pid in target.params], target.name
            if name in module.functions:
                target = module.functions[name]
                return target.nodeid, "resolved", [pid for _, pid in target.params], target.name
            if class_info and name in class_info.methods_all:
                target = class_info.methods_all[name]
                return target.nodeid, "resolved", [pid for _, pid in target.params], target.name
            if name in module.classes:
                target = module.classes[name]
                init = target.methods.get("__init__")
                params = [pid for _, pid in init.params][1:] if init else []
                return target.nodeid, "resolved", params, target.name
            if name in module.from_imports:
                _, target_name, target_id = module.from_imports[name]
                if target_id:
                    kind = self.nodes.get(target_id, {}).get("kind")
                    params = self.params_for(target_id)
                    return target_id, "resolved", params, target_name or name
            for candidate in self.classes_by_name.get(name, []):
                if len(self.classes_by_name[name]) == 1:
                    init = candidate.methods.get("__init__")
                    params = [pid for _, pid in init.params][1:] if init else []
                    return candidate.nodeid, "inferred", params, candidate.name
            external = self.external_node(name, "function", module.relpath, call.lineno)
            return (external, "unresolved", [], name) if external else None

        if isinstance(func, ast.Attribute):
            attr = func.attr
            value = func.value
            # self.method() / cls.method()
            if isinstance(value, ast.Name) and value.id in ("self", "cls") and class_info:
                target = class_info.methods_all.get(attr)
                if target:
                    params = [pid for _, pid in target.params]
                    if value.id == "self":
                        params = params[1:]
                    return target.nodeid, "resolved", params, target.name
            # module.function()
            if isinstance(value, ast.Name) and value.id in module.module_imports:
                target_rel = module.module_imports[value.id]
                if target_rel and target_rel in self.modules:
                    target_module = self.modules[target_rel]
                    if attr in target_module.functions:
                        target = target_module.functions[attr]
                        return target.nodeid, "resolved", [pid for _, pid in target.params], target.name
                    if attr in target_module.classes:
                        target = target_module.classes[attr]
                        init = target.methods.get("__init__")
                        params = [pid for _, pid in init.params][1:] if init else []
                        return target.nodeid, "resolved", params, target.name
            # super().method() resolves through the declared base classes.
            if (
                isinstance(value, ast.Call)
                and isinstance(value.func, ast.Name)
                and value.func.id == "super"
                and class_info
            ):
                for _, base_id in class_info.bases:
                    base = self.class_by_nodeid(base_id) if base_id else None
                    if not base:
                        continue
                    target = base.methods.get(attr) or base.methods_all.get(attr)
                    if target:
                        params = [pid for _, pid in target.params][1:]
                        return target.nodeid, "resolved", params, target.name
                external = self.external_node(attr, "function", module.relpath, call.lineno)
                return (external, "unresolved", [], attr) if external else None
            # instance.method() inferred from constructor/annotation
            inferred_class = None
            if isinstance(value, ast.Name):
                if function and value.id in function.local_types:
                    inferred_class = function.local_types[value.id]
                elif function and value.id in module.variable_types:
                    inferred_class = module.variable_types[value.id]
                elif value.id in module.variable_types:
                    inferred_class = module.variable_types[value.id]
            elif isinstance(value, ast.Attribute) and isinstance(value.value, ast.Name) and value.value.id in ("self", "cls") and class_info:
                inferred_class = class_info.field_types.get(value.attr)
            if inferred_class:
                target_class = None
                candidates = self.classes_by_name.get(inferred_class, [])
                if candidates:
                    target_class = candidates[0]
                if target_class:
                    target = target_class.methods_all.get(attr)
                    if target:
                        params = [pid for _, pid in target.params][1:]
                        return target.nodeid, "inferred", params, target.name
            # Unique method name fallback.
            candidates = self.methods_by_name.get(attr, [])
            if len(candidates) == 1:
                target = candidates[0]
                params = [pid for _, pid in target.params]
                if params:
                    params = params[1:]
                return target.nodeid, "inferred", params, target.name
            external = self.external_node(attr, "function", module.relpath, call.lineno)
            return (external, "unresolved", [], attr) if external else None

        if isinstance(func, ast.Call):
            inner = self.resolve_call(func, module, function, class_info)
            if inner and inner[0]:
                return inner[0], "inferred", [], inner[3]
            return None
        return None

    def params_for(self, nodeid: str) -> List[str]:
        if nodeid in self.function_params_by_id:
            return [pid for _, pid in self.function_params_by_id[nodeid]]
        for module in self.modules.values():
            for function in module.functions.values():
                if function.nodeid == nodeid:
                    return [pid for _, pid in function.params]
                for nested in function.nested.values():
                    if nested.nodeid == nodeid:
                        return [pid for _, pid in nested.params]
            for class_info in module.classes.values():
                if class_info.nodeid == nodeid:
                    init = class_info.methods.get("__init__")
                    return [pid for _, pid in init.params][1:] if init else []
                for method in class_info.methods.values():
                    if method.nodeid == nodeid:
                        return [pid for _, pid in method.params]
        return []

    def register_parameter_tables(self) -> None:
        for module in self.modules.values():
            for function in module.functions.values():
                self.function_params_by_id[function.nodeid] = function.params
                for nested in function.nested.values():
                    self.function_params_by_id[nested.nodeid] = nested.params
            for class_info in module.classes.values():
                for method in class_info.methods.values():
                    self.function_params_by_id[method.nodeid] = method.params
                init = class_info.methods.get("__init__")
                if init:
                    self.function_params_by_id[class_info.nodeid] = init.params[1:]
                for method_name, method in class_info.methods.items():
                    self.methods_by_name.setdefault(method_name, []).append(method)

    # ------------------------------------------------------------------
    # Output
    # ------------------------------------------------------------------
    def run(self) -> Dict[str, Any]:
        self.build()
        self.register_parameter_tables()
        for module in self.modules.values():
            for class_info in module.classes.values():
                self.collect_all_methods(class_info)
        self.analyze_flows()
        return {
            "language": "python",
            "filesAnalyzed": len(self.modules),
            "nodes": [self.nodes[nodeid] for nodeid in self.node_order],
            "edges": list(self.edges.values()),
            "capabilities": CAPABILITIES,
            "diagnostics": self.diagnostics,
            "unsupported": UNSUPPORTED,
            "droppedNodes": self.dropped_nodes,
            "droppedEdges": self.dropped_edges,
        }


def main() -> int:
    try:
        request = json.load(sys.stdin)
    except Exception as error:  # noqa: BLE001
        json.dump({"error": {"code": "INVALID_JSON", "message": str(error)}}, sys.stdout)
        return 2

    project_root = request.get("projectRoot") or "."
    files = [os.path.abspath(path) for path in request.get("files", [])]
    max_nodes = int(request.get("maxNodes", 4000))
    analyzer = Analyzer(project_root, files, max_nodes)
    try:
        result = analyzer.run()
    except Exception as error:  # noqa: BLE001
        print(f"python analyzer error: {error}", file=sys.stderr)
        json.dump({"error": {"code": "ANALYZER_ERROR", "message": str(error)}}, sys.stdout)
        return 3
    json.dump(result, sys.stdout, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
