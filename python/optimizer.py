"""Static optimization rules for Python, using only the CPython AST.

This bridge is intentionally conservative: a finding is emitted only when the
receiver's type is visible in the same scope, and membership is only suggested
when the list is not mutated inside the loop. It never executes analyzed code.
"""
import ast
import json
import os
import sys

MUTATING_METHODS = {
    "append", "extend", "insert", "remove", "pop", "clear", "sort", "reverse"
}


def location(node, file_path):
    return {
        "filePath": file_path,
        "startLine": getattr(node, "lineno", 1),
        "startColumn": getattr(node, "col_offset", 0) + 1,
        "endLine": getattr(node, "end_lineno", getattr(node, "lineno", 1)),
        "endColumn": getattr(node, "end_col_offset", getattr(node, "col_offset", 0)) + 1,
    }


def segment(source, node):
    try:
        value = ast.get_source_segment(source, node)
        return value if value else ""
    except Exception:
        return ""


def collect_scope(body):
    lists = {}
    strings = {}
    for statement in body:
        for node in ast.walk(statement):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node is not statement:
                continue
            if not isinstance(node, ast.Assign):
                continue
            for target in node.targets:
                if not isinstance(target, ast.Name):
                    continue
                value = node.value
                if isinstance(value, ast.List):
                    lists[target.id] = "literal"
                elif isinstance(value, ast.ListComp):
                    lists[target.id] = "comprehension"
                elif (
                    isinstance(value, ast.Call)
                    and isinstance(value.func, ast.Name)
                    and value.func.id == "list"
                ):
                    lists[target.id] = "list()"
                elif isinstance(value, ast.Constant) and isinstance(value.value, str):
                    strings[target.id] = "literal"
    return lists, strings


def loop_mutates(loop_node, name):
    for node in ast.walk(loop_node):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if isinstance(node.func.value, ast.Name) and node.func.value.id == name:
                if node.func.attr in MUTATING_METHODS:
                    return True
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and target.id == name:
                    return True
        if isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            if node.target.id == name:
                return True
    return False


class Visitor(ast.NodeVisitor):
    def __init__(self, source, file_path, module):
        self.source = source
        self.file_path = file_path
        self.findings = []
        self.scopes = [collect_scope(body=list(module.body))]
        self.loops = []
        self.grouped = set()

    def visit_FunctionDef(self, node):
        self.scopes.append(collect_scope(node.body))
        previous_loops = self.loops
        self.loops = []
        try:
            for statement in node.body:
                self.visit(statement)
        finally:
            self.loops = previous_loops
            self.scopes.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_For(self, node):
        self.loops.append(node)
        try:
            self.generic_visit(node)
        finally:
            self.loops.pop()

    visit_AsyncFor = visit_For

    def visit_While(self, node):
        self.loops.append(node)
        try:
            self.generic_visit(node)
        finally:
            self.loops.pop()

    def visit_Compare(self, node):
        if self.loops:
            loop = self.loops[-1]
            lists, _ = self.scopes[-1]
            for operator, comparator in zip(node.ops, node.comparators):
                if not isinstance(operator, (ast.In, ast.NotIn)):
                    continue
                if not isinstance(comparator, ast.Name):
                    continue
                name = comparator.id
                if name not in lists:
                    continue
                if loop_mutates(loop, name):
                    continue
                key = (id(loop), name)
                if key in self.grouped:
                    continue
                self.grouped.add(key)
                original = segment(self.source, node)
                suggested = (
                    "%s_set = set(%s)\n"
                    "# replace `%s` with `%s_set` membership"
                    % (name, name, original, name)
                )
                self.findings.append({
                    "ruleId": "python-list-membership-in-loop",
                    "language": "python",
                    "location": location(node, self.file_path),
                    "evidence": [
                        "Membership test on '%s' inside a loop" % name,
                        "Receiver is a locally constructed list (%s)" % lists[name],
                        "No mutation of '%s' was found in this loop" % name,
                    ],
                    "originalCode": original,
                    "suggestedCode": suggested,
                    "complexityChange": {
                        "before": "O(n) list membership scan per loop iteration",
                        "after": "O(n) set construction once, then O(1) average membership",
                        "basis": "structural",
                    },
                    "assumptions": [
                        "Elements are hashable.",
                        "The list is not mutated while the loop runs.",
                        "Order and duplicate semantics are not required for this lookup.",
                    ],
                    "tradeoffs": [
                        "Uses O(unique elements) additional memory.",
                        "Building the set has a one-time cost.",
                    ],
                    "applyable": False,
                    "edits": [],
                })
        self.generic_visit(node)

    def visit_AugAssign(self, node):
        if self.loops and isinstance(node.target, ast.Name) and isinstance(node.op, ast.Add):
            _, strings = self.scopes[-1]
            name = node.target.id
            if name in strings:
                key = ("concat", id(self.loops[-1]), name)
                if key not in self.grouped:
                    self.grouped.add(key)
                    original = segment(self.source, node)
                    self.findings.append({
                        "ruleId": "python-string-concat-in-loop",
                        "language": "python",
                        "location": location(node, self.file_path),
                        "evidence": [
                            "String += accumulation inside a loop",
                            "Variable '%s' is initialized from a string literal" % name,
                        ],
                        "originalCode": original,
                        "suggestedCode": (
                            "parts = []\n"
                            "parts.append(value)  # inside the loop\n"
                            "%s = ''.join(parts)" % name
                        ),
                        "complexityChange": {
                            "before": "Potentially repeated string allocation while accumulating",
                            "after": "Collect parts, then one join",
                            "basis": "assumed",
                        },
                        "assumptions": [
                            "Intermediate values are not observed inside the loop.",
                            "The final string is consumed after the loop.",
                        ],
                        "tradeoffs": [
                            "Stores all parts before joining.",
                            "The CPython runtime may already optimize some concatenation patterns.",
                        ],
                        "applyable": False,
                        "edits": [],
                    })
        self.generic_visit(node)


def analyze_file(project_root, relative_path):
    full_path = relative_path
    if not os.path.isabs(full_path):
        full_path = os.path.join(project_root, relative_path)
    with open(full_path, "r", encoding="utf-8") as handle:
        source = handle.read()
    tree = ast.parse(source, filename=relative_path)
    visitor = Visitor(source, relative_path, tree)
    for statement in tree.body:
        visitor.visit(statement)
    return visitor.findings


def main():
    request = json.load(sys.stdin)
    project_root = request.get("projectRoot", ".")
    files = request.get("files", [])
    findings = []
    errors = []
    for relative_path in files:
        try:
            findings.extend(analyze_file(project_root, relative_path))
        except Exception as error:
            errors.append({"filePath": relative_path, "message": "%s: %s" % (type(error).__name__, error)})
    json.dump({"findings": findings, "errors": errors}, sys.stdout)


if __name__ == "__main__":
    main()
