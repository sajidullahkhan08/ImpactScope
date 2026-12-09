"""Static coding-pattern extraction using the CPython AST.

Reads a JSON request from stdin and writes a JSON response to stdout.
No analyzed program is executed: files are only parsed with ast.parse().
"""

import ast
import json
import os
import re
import sys


def classify_naming(name):
    if name.startswith("__") and name.endswith("__"):
        return None
    clean = name.strip("_")
    if len(clean) < 2:
        return None
    if re.match(r"^[A-Z0-9_]+$", clean) and "_" in clean:
        return "SCREAMING_SNAKE_CASE"
    if re.match(r"^[a-z0-9]+(_[a-z0-9]+)+$", clean):
        return "snake_case"
    if re.match(r"^[a-z][a-z0-9]*(-[a-z0-9]+)+$", clean):
        return "kebab-case"
    if re.match(r"^[A-Z][A-Za-z0-9]*$", clean):
        return "PascalCase"
    if re.match(r"^[a-z][A-Za-z0-9]*$", clean):
        # A single lowercase token cannot distinguish snake_case from camelCase.
        return "camelCase" if re.search(r"[A-Z]", clean) else None
    return "mixed"


class Observations:
    def __init__(self):
        self.counters = {}

    def add(self, kind, subject, value, example=""):
        key = (kind, subject, value)
        entry = self.counters.get(key)
        if entry is None:
            entry = {"kind": kind, "subject": subject, "value": value, "count": 0, "examples": []}
            self.counters[key] = entry
        entry["count"] += 1
        if example and len(entry["examples"]) < 5 and example not in entry["examples"]:
            entry["examples"].append(example)

    def values(self):
        return list(self.counters.values())


def bucket_count(count):
    return "3+" if count >= 3 else str(count)


def bucket_length(lines):
    if lines <= 10:
        return "1-10 lines"
    if lines <= 30:
        return "11-30 lines"
    if lines <= 60:
        return "31-60 lines"
    return "61+ lines"


def not_nested(node, root):
    child = node
    while child is not None and child is not root:
        child = getattr(child, "parent", None)
        if child is not None and child is not root and isinstance(
            child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)
        ):
            return False
    return True


def return_count(node):
    total = 0
    for child in ast.walk(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) and child is not node:
            continue
        if isinstance(child, ast.Return) and not_nested(child, node):
            total += 1
    return total


class Visitor(ast.NodeVisitor):
    def __init__(self, file_path):
        self.file_path = file_path
        self.observations = Observations()
        self.symbols = []

    def record_name(self, name, kind, subject, node):
        if not name or len(name) < 2:
            return
        naming = classify_naming(name)
        if not naming:
            return
        self.observations.add("naming", subject, naming, name)
        self.symbols.append(
            {
                "name": name,
                "kind": kind,
                "filePath": self.file_path,
                "line": getattr(node, "lineno", 1),
                "language": "python",
            }
        )

    def visit_FunctionDef(self, node):
        self.handle_function(node)

    def visit_AsyncFunctionDef(self, node):
        self.handle_function(node)

    def handle_function(self, node):
        self.record_name(node.name, "function", "function-name", node)
        arguments = node.args
        positional = len(arguments.posonlyargs) + len(arguments.args)
        self.observations.add("structural", "function-parameters", bucket_count(positional), "")
        end = getattr(node, "end_lineno", node.lineno) or node.lineno
        self.observations.add("structural", "function-length", bucket_length(end - node.lineno + 1), "")
        returns = return_count(node)
        self.observations.add("structural", "function-returns", "0" if returns == 0 else "1" if returns == 1 else "2+", "")
        if ast.get_docstring(node) is not None:
            self.observations.add("implementation", "documentation", "docstring", node.name)
        if isinstance(node, ast.AsyncFunctionDef):
            self.observations.add("implementation", "async-style", "async-await", node.name)
        if node.returns is not None:
            self.observations.add("implementation", "type-annotations", "return-annotated", node.name)
        for argument in arguments.args:
            self.record_name(argument.arg, "parameter", "parameter-name", argument)
            if argument.annotation is not None:
                self.observations.add("implementation", "type-annotations", "annotated", argument.arg)
        self.generic_visit(node)

    def visit_ClassDef(self, node):
        self.record_name(node.name, "class", "class-name", node)
        self.generic_visit(node)

    def visit_Assign(self, node):
        for target in node.targets:
            if isinstance(target, ast.Name):
                self.record_name(target.id, "variable", "variable-name", node)
                if re.match(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$", target.id):
                    self.record_name(target.id, "constant", "constant-name", node)
        self.generic_visit(node)

    def visit_AnnAssign(self, node):
        if isinstance(node.target, ast.Name):
            self.record_name(node.target.id, "variable", "variable-name", node)
            self.observations.add("implementation", "type-annotations", "annotated", node.target.id)
        self.generic_visit(node)

    def visit_JoinedStr(self, node):
        self.observations.add("implementation", "string-formatting", "f-string", "")
        self.generic_visit(node)

    def visit_BinOp(self, node):
        if isinstance(node.op, ast.Mod) and isinstance(node.left, ast.Constant) and isinstance(node.left.value, str):
            self.observations.add("implementation", "string-formatting", "percent", "")
        self.generic_visit(node)

    def visit_Call(self, node):
        if isinstance(node.func, ast.Attribute) and node.func.attr == "format":
            self.observations.add("implementation", "string-formatting", "str-format", "")
        if isinstance(node.func, ast.Name) and node.func.id == "range":
            self.observations.add("language-specific", "iteration", "range-index", "")
        self.generic_visit(node)

    def visit_ListComp(self, node):
        self.observations.add("language-specific", "comprehensions", "list-comprehension", "")
        self.generic_visit(node)

    def visit_DictComp(self, node):
        self.observations.add("language-specific", "comprehensions", "dict-comprehension", "")
        self.generic_visit(node)

    def visit_With(self, node):
        self.observations.add("implementation", "resource-management", "with-statement", "")
        self.generic_visit(node)

    def visit_Try(self, node):
        self.observations.add("implementation", "error-handling", "try-except", "")
        self.generic_visit(node)


def analyze_file(project_root, file_path):
    full_path = file_path if os.path.isabs(file_path) else os.path.join(project_root, file_path)
    with open(full_path, "r", encoding="utf-8", errors="replace") as handle:
        source = handle.read()
    tree = ast.parse(source, filename=file_path)
    visitor = Visitor(file_path)
    for node in ast.walk(tree):
        if hasattr(node, "parent"):
            del node.parent
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            child.parent = node
    visitor.visit(tree)
    return {
        "filePath": file_path,
        "language": "python",
        "symbols": visitor.symbols,
        "observations": visitor.observations.values(),
    }


def main():
    request = json.load(sys.stdin)
    project_root = request.get("projectRoot") or "."
    files = request.get("files") or []
    response = {"files": [], "errors": []}
    for file_path in files:
        try:
            response["files"].append(analyze_file(project_root, file_path))
        except Exception as error:  # noqa: BLE001 - reported per file, not fatal
            response["errors"].append({"filePath": file_path, "message": str(error)})
    json.dump(response, sys.stdout)


if __name__ == "__main__":
    main()
