"""校验固定 LFX Python 源码及登记依赖，校验过程不执行业务代码。"""

import ast
import json
import sys


IMPORT_ROOTS = sys.stdlib_module_names | {"lfx", "hep_lfx"}
DYNAMIC_NAMES = {"__builtins__", "__import__", "compile", "eval", "exec"}
EXTERNAL_RUNNERS = {"__main__", "builtins", "code", "codeop", "ctypes", "importlib", "os", "posix", "nt",
                    "pty", "runpy", "subprocess"}
RUNTIME_EXPORTS = {"HepBatch", "HepChild", "HepComponent", "HepInput", "business", "current_run",
                   "McpInvocationError", "checkpoint", "describe_operation", "diagnostic_proposal", "fixed_composition", "input_artifact",
                   "invoke", "once", "payload", "progress", "resource", "source_catalog", "stage_artifact"}
ASSET_HELPERS = {"business": "业务模块", "resource": "资源"}


def import_root(module, line):
    root = module.split(".")[0]
    if root not in IMPORT_ROOTS or root in EXTERNAL_RUNNERS or (root == "hep_lfx" and module != root):
        raise ValueError(f"未登记的 Python 导入 {module or '.'}（第 {line} 行）")
    return root


def check_runtime_export(name, line):
    if name == "component":
        raise ValueError(f"Python 流程不能调用 TypeScript 组件（第 {line} 行）")
    if name not in RUNTIME_EXPORTS:
        raise ValueError(f"Python 流程不能导入 LFX 宿主内部接口 {name}（第 {line} 行）")


def import_bindings(nodes):
    helpers = {}
    runtimes = set()
    for node in nodes:
        if isinstance(node, ast.Import):
            for item in node.names:
                if import_root(item.name, node.lineno) == "hep_lfx":
                    runtimes.add(item.asname or item.name)
        if isinstance(node, ast.ImportFrom) and import_root("" if node.level else node.module, node.lineno) == "hep_lfx":
            helpers.update(runtime_imports(node))
    return helpers, runtimes


def runtime_imports(node):
    for item in node.names:
        check_runtime_export(item.name, node.lineno)
        if item.name in ASSET_HELPERS:
            yield item.asname or item.name, item.name


def runtime_reference(node, parent, helpers, runtimes):
    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
        if node.id in DYNAMIC_NAMES:
            raise ValueError(f"Python 业务依赖必须静态声明（第 {node.lineno} 行）")
        if node.id in runtimes and not (isinstance(parent, ast.Attribute) and parent.value is node):
            raise ValueError(f"Python 需要直接引用 LFX 运行时接口（第 {node.lineno} 行）")
        return helpers.get(node.id)
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in runtimes:
        check_runtime_export(node.attr, node.lineno)
        return node.attr if node.attr in ASSET_HELPERS else None
    return None


def check_asset_name(node, declared, label):
    values = [*node.args, *(keyword.value for keyword in node.keywords if keyword.arg == "name")]
    if len(values) != 1 or len(node.args) + len(node.keywords) != 1:
        raise ValueError(f"Python {label}引用须为明确的登记名称（第 {node.lineno} 行）")
    value = values[0]
    if not isinstance(value, ast.Constant) or not isinstance(value.value, str):
        raise ValueError(f"Python {label}引用须为明确的登记名称（第 {node.lineno} 行）")
    if value.value not in declared:
        raise ValueError(f"未登记的 Python {label} {value.value}（第 {node.lineno} 行）")


def check_references(nodes, assets, helpers, runtimes):
    parents = {child: node for node in nodes for child in ast.iter_child_nodes(node)}
    for node in nodes:
        parent = parents.get(node)
        helper = runtime_reference(node, parent, helpers, runtimes)
        if helper:
            if not isinstance(parent, ast.Call) or parent.func is not node:
                raise ValueError(f"Python 需要直接调用 LFX {ASSET_HELPERS[helper]}接口（第 {node.lineno} 行）")
            check_asset_name(parent, assets[helper], ASSET_HELPERS[helper])


def validate_source(source, assets, address):
    try:
        tree = ast.parse(source, filename=address)
        compile(tree, address, "exec")
        nodes = list(ast.walk(tree))
        helpers, runtimes = import_bindings(nodes)
        check_references(nodes, assets, helpers, runtimes)
    except SyntaxError as error:
        raise ValueError(f"{address} 第 {error.lineno} 行：{error.msg}") from None
    except ValueError as error:
        raise ValueError(f"{address}：{error}") from None
    return {item.name for item in tree.body if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef))}


def main():
    graph = json.load(sys.stdin)
    assets = {"business": graph["modules"].keys(), "resource": set(graph["resources"])}
    functions = {name: validate_source(source, assets, f"模块 {name}")
                 for name, source in graph["modules"].items()}
    for name, source in graph["nodes"].items():
        validate_source(source, assets, f"节点 {name}")
    for phase, reference in graph["hooks"].items():
        module, name = reference.split(".")
        if name not in functions[module]:
            raise ValueError(f"LFX Python 钩子 {phase} 缺少模块级函数 {reference}")


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
