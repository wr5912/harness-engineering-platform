#!/usr/bin/env python3
"""准备和前台启动使用全局 DSH 的研究资产平台。"""

import argparse
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
from urllib.parse import parse_qsl, quote, unquote, urlparse, urlsplit

REPO = Path(__file__).resolve().parent.parent
PLUGIN = REPO / "platform" / "plugin"
PROFILE_NAME = "harness-platform"
PROFILE_FILES = ("package.json", "cordis.patch.yml", "pnpm-workspace.yaml")
PLATFORM_PATCH = "harness-platform.patch.yml"
WEB = REPO / "runtime" / "adapters" / "dsh-web"


def node_executable():
    value = os.environ.get("HEP_NODE") or os.environ.get("HARNESS_NODE")
    if value:
        resolved = shutil.which(value) if "/" not in value else value
        if not resolved or not os.access(resolved, os.X_OK):
            raise PlatformError(f"环境变量指定的 Node.js 不可执行：{value}")
        return resolved
    value = shutil.which("node")
    if not value:
        raise PlatformError("无法找到已生效的 Node.js；请先加载 platform/tool-env.sh。")
    return value


def base_path():
    value = json.loads((asset_root() / "config" / "sites.json").read_text(encoding="utf-8"))["platform"]
    if not re.fullmatch(r"/[a-z][a-z0-9-]*/", value):
        raise PlatformError("工作区 config/sites.json 的 platform 基址无效。")
    return value


class PlatformError(Exception):
    pass


def asset_root():
    sys.path.insert(0, str(REPO / "runtime/adapters/dsh-container"))
    from workspace_paths import asset_root as selected_asset_root
    try:
        return selected_asset_root()
    except (OSError, ValueError):
        raise PlatformError("无法读取部署定位文件 ~/.config/harness-engineering-platform/workspace.json。") from None


def business_agents_root():
    explicit = os.environ.get("HARNESS_BUSINESS_AGENTS_ROOT")
    if explicit:
        return Path(explicit).expanduser().resolve()
    config = asset_root() / "config" / "repositories.json"
    try:
        value = json.loads(config.read_text(encoding="utf-8"))
        entry = next((item for item in value.get("repositories", []) if item.get("id") == "business-agents"), None)
        if isinstance(entry, dict) and isinstance(entry.get("path"), str) and entry["path"].strip():
            return (asset_root() / entry["path"]).resolve()
    except (OSError, ValueError, TypeError):
        pass
    sibling = (asset_root().parent / "business-agents").resolve()
    return sibling if sibling.is_dir() else asset_root().resolve()


def manager_workspace_root():
    explicit = os.environ.get("HARNESS_MANAGER_WORKSPACE_ROOT")
    if explicit:
        return Path(explicit).expanduser().resolve()
    config = asset_root() / "config" / "assistant-workspace.json"
    try:
        value = json.loads(config.read_text(encoding="utf-8"))
        relative = value.get("workspaceRoot") if isinstance(value, dict) else None
        if isinstance(relative, str) and relative and not Path(relative).is_absolute():
            return (asset_root() / relative).resolve()
    except (OSError, ValueError, TypeError):
        pass
    # 数据仓在真实业务工作区内；独立安装及旧 fixture 继续以数据根工作。
    return asset_root().parent if asset_root().parent.name == "manager-workspace" else asset_root()


def platform_home():
    selected = os.environ.get("HARNESS_MANAGER_DSH_HOME")
    if not selected:
        locator = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "harness-engineering-platform/workspace.json"
        if locator.is_file():
            try:
                workspace = json.loads(locator.read_text())
                if workspace.get("assetRoot") and Path(workspace["assetRoot"]).resolve() == asset_root().resolve():
                    selected = workspace.get("managerDshHome")
            except (OSError, ValueError):
                raise PlatformError("无法读取平台管理助手 HOME 定位。") from None
    if not selected:
        parent = asset_root().parent
        candidates = [parent / "platform-manager-dsh-home"]
        if parent.name == "manager-workspace":
            candidates.append(parent.parent / "platform-manager-dsh-home")
        selected = next((str(path) for path in candidates if (path / "profiles" / PROFILE_NAME / "package.json").is_file()), None)
    if selected:
        path = Path(selected).expanduser()
        if not path.is_absolute() or not path.is_dir():
            raise PlatformError("平台管理助手 HOME 必须是已存在的绝对目录。")
        return path.resolve()
    return (asset_root() / ".local" / "platform-home").resolve()


def repository_home(home):
    """原生 HOME 仓库直接装载；不将程序模板覆盖到版本化 Profile。"""
    return (home / ".git").exists()


def check_workspace():
    descriptor = asset_root() / "workspace.json"
    try:
        value = json.loads(descriptor.read_text(encoding="utf-8"))
        if value.get("schemaVersion") != 1 or not re.fullmatch(r"workspace-[a-zA-Z0-9-]+", value.get("id", "")):
            raise ValueError()
    except (OSError, ValueError, TypeError, AttributeError):
        raise PlatformError(f"无法读取工作区身份：{descriptor}；请先准备独立数据工作区。") from None
    return value


def runtime_environment(home):
    environment = dict(os.environ)
    credentials = asset_root() / ".local" / "credentials" / "models.llm-api-key"
    if credentials.exists():
        try:
            values = json.loads(credentials.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise PlatformError("无法读取本地模型凭据 JSON 文件。") from None
        if not isinstance(values, dict):
            raise PlatformError("本地模型凭据必须是 JSON 字段映射。")
        for name in ("DEEPSEEK_API_KEY", "LOCAL_LLM_BASE_URL", "LOCAL_LLM_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY"):
            if name not in values or name in environment:
                continue
            if not isinstance(values[name], str) or not values[name].strip():
                raise PlatformError(f"本地模型凭据字段 {name} 必须是非空字符串。")
            environment[name] = values[name]
    return {**environment, "DSH_HOME": str(home), "HARNESS_ASSET_ROOT": str(asset_root()),
            "HARNESS_PROGRAM_ROOT": str(REPO),
            "HARNESS_BUSINESS_AGENTS_ROOT": str(business_agents_root()),
            "HARNESS_MANAGER_WORKSPACE_ROOT": str(manager_workspace_root()),
            "HARNESS_PYTHON": sys.executable,
            "HARNESS_SITES_CONFIG": str(asset_root() / "config" / "sites.json")}


def native_home_environment(home):
    environment = runtime_environment(home)
    skill_dirs = [platform_home() / ".agents/skills"]
    extensions = [{"id": item["id"], "name": str(extension_output(item, path_only=True) / "plugin.js"),
                   "disabled": False} for item in workspace_extensions()]
    environment["HARNESS_MANAGER_SKILL_DIRS"] = json.dumps([str(path) for path in skill_dirs])
    environment["HARNESS_MANAGER_EXTENSIONS"] = json.dumps(extensions)
    return environment


def check_repository_profile(profile):
    try:
        manifest = json.loads((profile / "package.json").read_text())
        bundles = manifest["dsh"]["profile"]["bundles"]
        required = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@harness-engineering-platform/harness-platform"]
        if not all(item in bundles for item in required):
            raise ValueError()
        for name in ("cordis.patch.yml", "pnpm-workspace.yaml", "pnpm-lock.yaml"):
            if not (profile / name).is_file():
                raise ValueError()
    except (OSError, KeyError, ValueError, TypeError):
        raise PlatformError("DSH HOME 仓库缺少完整的原生 harness-platform Profile。") from None


def check_profile_dependencies(profile):
    """核对版本化 Profile 的离线依赖闭包，不以平台 bundle 链接代替插件依赖。"""
    try:
        manifest = json.loads((profile / "package.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise PlatformError("离线模式无法读取 Profile package.json；请先完成在线 prepare。") from None
    if not isinstance(manifest, dict) or not isinstance(manifest.get("dependencies", {}), dict):
        raise PlatformError("离线模式 Profile dependencies 无效；请先完成在线 prepare。")
    modules = profile / "node_modules"
    if not modules.is_dir():
        raise PlatformError(f"离线模式缺少 Profile 依赖目录：{modules}；请先完成在线 prepare。")
    lock = profile / "pnpm-lock.yaml"
    installed_lock = modules / ".pnpm" / "lock.yaml"
    try:
        if lock.read_bytes() != installed_lock.read_bytes():
            raise PlatformError("离线模式 Profile 依赖锁与 pnpm-lock.yaml 不一致；请先完成在线 prepare。")
    except OSError:
        raise PlatformError("离线模式缺少 Profile 依赖锁；请先完成在线 prepare。") from None
    for name in manifest["dependencies"]:
        if not isinstance(name, str) or not name:
            raise PlatformError("离线模式 Profile 依赖名称无效；请先修复 package.json。")
        package = modules.joinpath(*name.split("/"))
        if not package.is_dir() or not (package / "package.json").is_file():
            raise PlatformError(f"离线模式缺少 Profile 依赖：{name}；请先完成在线 prepare。")


def runtime_dsh(home):
    executable = os.environ.get("HEP_DSH") or shutil.which("dsh")
    if not executable:
        raise PlatformError("统一环境未找到 DSH；请先准备平台运行资源。")
    try:
        result = subprocess.run(
            [executable, "--version"], capture_output=True, text=True,
            env=runtime_environment(home), check=True, timeout=10,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise PlatformError("无法读取已选择的 DSH 版本。") from exc
    version = result.stdout.strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?", version):
        raise PlatformError("已选择的 DSH --version 未返回有效版本。")
    manifest_path = PLUGIN / "package.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        peers = manifest["peerDependencies"]
        requirements = {name: value for name, value in peers.items()
                        if name.startswith("@deepseek-ai/dsh-")}
    except (OSError, ValueError, KeyError, AttributeError) as exc:
        raise PlatformError(f"无法读取插件兼容声明：{manifest_path}") from exc
    if not requirements:
        raise PlatformError("插件没有声明 DSH API peerDependencies。")
    incompatible = [f"{name}={required}" for name, required in requirements.items()
                    if required != version]
    if incompatible:
        raise PlatformError(
            f"已选择的 DSH {version} 与插件精确 peerDependencies 不兼容："
            + ", ".join(incompatible)
        )
    return str(Path(executable).absolute()), version


def rendered_profile(extension_outputs=None, include_extensions=True):
    skill_dirs = [platform_home() / ".agents/skills"]
    result = {}
    for name in PROFILE_FILES:
        path = REPO / "platform" / "profile" / name
        try:
            source = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise PlatformError(f"缺少平台 Profile 模板：{path}") from exc
        # JSON 字符串同样是合法 YAML 标量，可保留空格、引号等路径字符。
        runtime_name = PLATFORM_PATCH if name == "cordis.patch.yml" else name
        result[runtime_name] = source.replace(
            "{{HARNESS_PLATFORM_PLUGIN}}", json.dumps(str(PLUGIN / "lib" / "index.js"))
        ).replace(
            "{{HARNESS_PLATFORM_SKILL_DIRS}}", json.dumps([str(path) for path in skill_dirs])
        ).replace(
            "{{HARNESS_PLATFORM_WEBSERVER}}", json.dumps(str(WEB / "lib" / "platform-webserver.mjs"))
        ).replace(
            "{{HARNESS_WORKSPACE_FILES}}", json.dumps(str(REPO / "runtime" / "adapters" / "dsh-container" / "workspace-files" / "lib" / "index.js"))
        )
    for extension in workspace_extensions():
        if not include_extensions:
            continue
        target = extension_output(extension, path_only=True, outputs=extension_outputs)
        result[PLATFORM_PATCH] += ("\n- insert:\n    - id: " + json.dumps(extension["id"])
                                  + "\n      name: " + json.dumps(str(target / "plugin.js"))
                                  + "\n      disabled: false\n")
    knowledge_index = asset_root() / "knowledge/offline/index.json"
    if knowledge_index.is_file():
        result[PLATFORM_PATCH] += (
            "\n- insert:\n    - id: harness-offline-knowledge\n      name: "
            + json.dumps(str(PLUGIN / "lib/standalone-knowledge.js"))
            + "\n      config:\n        indexPath: " + json.dumps(str(knowledge_index))
            + "\n- id: web\n  config:\n    fetchProvider: harness-offline-knowledge\n"
        )
    return result


def workspace_extensions():
    declared = check_workspace().get("extensions", [])
    if not isinstance(declared, list):
        raise PlatformError("workspace.json extensions 必须是列表。")
    found = set()
    for item in declared:
        if not isinstance(item, dict) or not re.fullmatch(r"[a-z][a-z0-9-]*", item.get("id", "")) or item["id"] in found:
            raise PlatformError("工作区扩展 ID 无效或重复。")
        found.add(item["id"])
        relative = item.get("path")
        if not isinstance(relative, str) or not (relative == "mcp" or relative.startswith("extensions/")) or ".." in Path(relative).parts:
            raise PlatformError("工作区扩展必须位于数据根 mcp/ 或 extensions/。")
        directory = (asset_root() / relative).resolve()
        if not directory.is_relative_to(asset_root()) or not extension_entry(item).is_file():
            raise PlatformError("工作区扩展缺少平台构建入口或数据路径超出数据根。")
    return declared


def extension_entry(extension):
    entries = json.loads((REPO / "platform/extensions/entries.json").read_text())
    return REPO / entries.get(extension["id"], f"platform/extensions/{extension['id']}/build.mjs")


def extension_output(extension, path_only=False, outputs=None):
    if path_only:
        if outputs is None:
            sources = platform_home() / "profiles" / PROFILE_NAME / "harness-platform.sources.json"
            try:
                outputs = json.loads(sources.read_text(encoding="utf-8")).get("extensions", [])
            except (OSError, ValueError):
                outputs = []
        if not isinstance(outputs, list):
            raise PlatformError("扩展编译制品记录必须是列表；请重新准备平台。")
        records = [item for item in outputs if isinstance(item, dict) and item.get("id") == extension["id"]]
        if len(records) != 1 or not isinstance(records[0].get("output"), str):
            raise PlatformError(f"扩展 {extension['id']} 缺少已构建制品记录；请运行 prepare 或重新生成完整安装包。")
        output = (asset_root() / records[0]["output"]).resolve()
        if (not any(output.is_relative_to(asset_root() / path) for path in (".local/build-cache", "mcp/.local/build-cache"))
                or not (output / "plugin.js").is_file()):
            raise PlatformError(f"扩展 {extension['id']} 的编译制品不可用：{output}；请运行 prepare 或重新生成完整安装包。")
        return output
    command = [node_executable(), str(extension_entry(extension))]
    try:
        result = subprocess.run(command, env=runtime_environment(platform_home()),
                                capture_output=True, text=True, check=True, timeout=120)
        output = Path(result.stdout.strip()).resolve()
        if not (output.is_relative_to(asset_root() / ".local/build-cache") or output.is_relative_to(asset_root() / "mcp/.local/build-cache")):
            raise ValueError()
        return output
    except (OSError, ValueError, subprocess.SubprocessError):
        raise PlatformError(f"扩展 {extension['id']} {'定位' if path_only else '构建'}失败；请检查对应构建入口。") from None


def link_program_asset(target, source, relative):
    """重建已知程序生成链接；保留普通文件、目录与不明来源链接。"""
    if target.is_symlink():
        previous = target.resolve()
        if previous == source:
            return
        parts = Path(relative).parts
        old_program = previous.parents[len(parts) - 1] if len(previous.parts) > len(parts) else None
        if (tuple(previous.parts[-len(parts):]) != parts or old_program is None
                or old_program.exists() and not (old_program / "platform/dsh-platform").is_file()):
            raise PlatformError(f"生成链接来源不明，保留原路径：{target}")
        target.unlink()
    elif target.exists():
        raise PlatformError(f"生成链接位置已被文件或目录占用，保留原路径：{target}")
    target.symlink_to(source, target_is_directory=True)


def check_artifacts(applied=False, extension_outputs=None):
    for name in ("index.js", "client.js", "mcp-manager.js", "platform-mcp-manager.js"):
        path = PLUGIN / "lib" / name
        if not path.is_file():
            raise PlatformError(f"缺少插件构建产物：{path}；请先运行 prepare。")
    path = WEB / "lib" / "platform-webserver.mjs"
    if not path.is_file():
        raise PlatformError(f"缺少 Web 基址适配构建产物：{path}；请先运行 prepare。")
    for extension in ([] if applied else workspace_extensions()):
        if not (extension_output(extension, path_only=True, outputs=extension_outputs) / "plugin.js").is_file():
            raise PlatformError(f"扩展 {extension['id']} 尚未按当前来源构建；请运行 prepare。")


def merged_profile_manifest(source, template):
    try:
        manifest = json.loads(source)
    except ValueError:
        raise PlatformError("平台 Profile package.json 格式无效；保留原配置，请先修复。") from None
    if not isinstance(manifest, dict):
        raise PlatformError("平台 Profile package.json 必须是对象；保留原配置，请先修复。")
    dsh = manifest.setdefault("dsh", {})
    if not isinstance(dsh, dict):
        raise PlatformError("平台 Profile dsh 必须是对象；保留原配置，请先修复。")
    native = dsh.setdefault("profile", {})
    if not isinstance(native, dict):
        raise PlatformError("平台 Profile dsh.profile 必须是对象；保留原配置，请先修复。")
    bundles = native.get("bundles", [])
    if not isinstance(bundles, list) or any(not isinstance(bundle, str) for bundle in bundles):
        raise PlatformError("平台 Profile bundles 必须是字符串列表；保留原配置，请先修复。")
    required = json.loads(template)
    manifest["name"] = required["name"]
    manifest["private"] = required["private"]
    manifest.setdefault("dependencies", {})
    native["patchReload"] = required["dsh"]["profile"]["patchReload"]
    # 原生安装器维护额外插件的登记与启停；平台只固定自身必需的 bundle。
    native["bundles"] = list(dict.fromkeys(required["dsh"]["profile"]["bundles"] + bundles))
    return json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"


def check_profile(profile, rendered):
    bundle = profile / "node_modules" / "@harness-engineering-platform" / "harness-platform"
    if not bundle.is_symlink() or bundle.resolve() != PLUGIN:
        raise PlatformError("平台 bundle 未关联到当前仓库；请重新运行 prepare。")
    for name, content in rendered.items():
        path = profile / name
        try:
            actual = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise PlatformError(f"平台 Profile 尚未准备：{path}；请先运行 prepare。") from exc
        matches = (json.loads(merged_profile_manifest(actual, content)) == json.loads(actual)
                   if name == "package.json" else actual == content)
        if not matches:
            raise PlatformError(f"平台 Profile 与仓库模板不一致：{path}；请重新运行 prepare。")
    user_patch = profile / "cordis.patch.yml"
    if user_patch.is_file():
        source = user_patch.read_bytes().decode("utf-8")
        if normalized_mcp_patch(profile, source) != source or legacy_mcp_row(source) is not None:
            raise PlatformError("原生 MCP 配置尚未迁至数据工作区；请运行 prepare。")
    check_mcp_store()


def normalized_retry_patch(source):
    """使用 CodexConnect 原生策略；保留用户的退避设置及其他插件配置。"""
    import yaml
    document = yaml.compose(source, Loader=yaml.SafeLoader)
    replacements = []
    for row in document.value if isinstance(document, yaml.SequenceNode) else []:
        if not isinstance(row, yaml.MappingNode):
            continue
        fields = {k.value: v for k, v in row.value}
        if fields.get("id") is None or fields["id"].value != "llm-openai-codex":
            continue
        config = fields.get("config")
        if not isinstance(config, yaml.MappingNode):
            raise PlatformError("CodexConnect 配置必须是映射；未更改重试策略。")
        policy = next((v for k, v in config.value if k.value == "retryPolicy"), None)
        value = yaml.safe_load(yaml.serialize(policy)) if policy else {}
        if not isinstance(value, dict):
            raise PlatformError("CodexConnect retryPolicy 必须是映射。")
        original = dict(value)
        value.update(mode="normal", maxRetries=10, retryableCodes=["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"])
        if value == original:
            continue
        if policy and policy.flow_style:
            replacements.append((policy.start_mark.index, policy.end_mark.index, json.dumps(value)))
            continue
        if not policy and config.flow_style:
            at = config.end_mark.index - 1
            replacements.append((at, at, (", " if config.value else "") + "retryPolicy: " + json.dumps(value)))
            continue
        text = yaml.safe_dump(value, allow_unicode=True, sort_keys=False).rstrip()
        if policy:
            indent = policy.start_mark.column if isinstance(policy, yaml.ScalarNode) else config.start_mark.column + 2
            replacements.append((policy.start_mark.index, policy.end_mark.index, text.replace("\n", "\n" + " " * indent) + "\n" + " " * policy.end_mark.column))
        else:
            indent = config.start_mark.column
            replacements.append((config.end_mark.index, config.end_mark.index, " " * indent + "retryPolicy:\n" + "\n".join(" " * (indent + 2) + line for line in text.splitlines()) + "\n"))
    for start, end, text in reversed(replacements):
        source = source[:start] + text + source[end:]
    return source


def normalized_mcp_patch(profile, source=None):
    """核对旧 MCP 插件身份；规范化结果仅供判断旧 Profile 引用。"""
    try:
        import yaml
    except ImportError:
        raise PlatformError("检查原生 MCP 配置需要 Python 依赖 PyYAML；请为启动器使用的 Python 安装 PyYAML 后重试。") from None
    patch = profile / "cordis.patch.yml"
    source = patch.read_bytes().decode("utf-8") if source is None else source
    target = profile / "node_modules/@harness-engineering-platform/harness-platform/lib/platform-mcp-manager.js"
    # DSH 使用 Node 的 pathToFileURL；其包名中的 @ 保持原样，不能按 Path.as_uri 编码。
    expected = "file://" + quote(str(target.absolute()), safe="/:@!$&'()*+,;=")
    suffix = "/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform/lib/"
    # 原生序列化器可能将长 URL 折为多行；只解析节点位置，不执行配置标签。
    try:
        document = yaml.compose(source, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise PlatformError("原生 MCP Patch YAML 格式无效；保留原配置，请先修复。") from None
    if document is None:
        return source
    if not isinstance(document, yaml.SequenceNode):
        raise PlatformError("原生 MCP Patch 必须是 YAML 列表；保留原配置，请先修复。")
    replacements = []
    for row in document.value:
        if not isinstance(row, yaml.MappingNode):
            continue
        fields = {key.value: value for key, value in row.value if isinstance(key, yaml.ScalarNode)}
        identity = fields.get("id")
        if not isinstance(identity, yaml.ScalarNode) or identity.value != "mcp-session-manager":
            continue
        field = fields.get("name")
        if field is None:
            raise PlatformError("原生 MCP 插件缺少 name 身份；保留原配置并人工核对。")
        if not isinstance(field, yaml.ScalarNode) or field.tag != "tag:yaml.org,2002:str":
            raise PlatformError("原生 MCP 插件 name 必须是字符串；保留原配置。")
        name = field.value
        if name == expected:
            continue
        uri = urlparse(name)
        previous = Path(unquote(uri.path))
        if (uri.scheme != "file" or uri.netloc or not previous.is_absolute()
                or previous.name not in ("mcp-manager.js", "platform-mcp-manager.js")
                or not str(previous).endswith(suffix + previous.name)):
            raise PlatformError("原生 MCP 插件身份不属于已知平台 bundle；保留原配置，请核对其来源。")
        if previous.exists() and previous.resolve().parent != target.resolve().parent:
            raise PlatformError("原生 MCP 插件引用另一份程序；保留原配置，请核对迁移来源。")
        start, end = field.start_mark.index, field.end_mark.index
        if not row.start_mark.index <= start < end <= row.end_mark.index or source[start:end].lstrip().startswith("&"):
            raise PlatformError("原生 MCP 插件 name 使用共享 YAML 引用；保留原配置，请先改为独立字符串。")
        replacements.append((start, end, json.dumps(expected)))
    for start, end, replacement in sorted(replacements, reverse=True):
        source = source[:start] + replacement + source[end:]
    return source


def mcp_credential_paths():
    layout = json.loads((PLUGIN / "assets/mcp-credential-layout.json").read_text(encoding="utf-8"))
    root = asset_root()
    directory = root / ("mcp/.local/credentials" if (root / "mcp/manager.json").is_file() else layout["directory"])
    return {"directory": directory, "file": directory / layout["file"], "lock": directory / layout["lock"],
            "legacyFile": root / layout["legacyFile"], "legacyLock": root / layout["legacyLock"]}


def mcp_store_paths():
    root = asset_root()
    return root / ("mcp/manager.json" if (root / "mcp/manager.json").is_file() else "config/mcp-manager.json"), mcp_credential_paths()["file"]


def mcp_legacy_alias(path, target):
    expected = os.path.relpath(target, path.parent)
    if path.is_symlink():
        if os.readlink(path) != expected:
            raise PlatformError("MCP 旧路径不是受信迁移引用；保留现有文件。")
        return
    temporary = path.with_name(path.name + f".{os.getpid()}.{secrets.token_hex(6)}.link")
    created = False
    try:
        temporary.symlink_to(expected)
        created = True
        os.replace(temporary, path)
    finally:
        if created:
            temporary.unlink(missing_ok=True)


def migrate_mcp_credentials_locked(paths):
    for directory in (asset_root() / ".local", paths["directory"].parent, paths["directory"]):
        if directory.is_symlink() or directory.exists() and not directory.is_dir():
            raise PlatformError("MCP 凭据目录必须是实体目录；保留现有文件。")
    for key, target in (("legacyFile", paths["file"]), ("legacyLock", paths["lock"])):
        path = paths[key]
        if path.is_symlink() and os.readlink(path) != os.path.relpath(target, path.parent):
            raise PlatformError("MCP 旧路径不是受信迁移引用；保留现有文件。")
    current, legacy = paths["file"], paths["legacyFile"]
    if current.is_symlink() or current.exists() and not current.is_file() \
            or legacy.exists() and not legacy.is_file():
        raise PlatformError("MCP 凭据必须是实体文件或受信旧引用；保留现有文件。")
    if current.exists() and legacy.exists() and not legacy.is_symlink() and current.read_bytes() != legacy.read_bytes():
        raise PlatformError("MCP 新旧凭据冲突；保留两侧文件，请核对后重试。")
    paths["directory"].mkdir(parents=True, exist_ok=True, mode=0o700)
    if not paths["legacyLock"].is_symlink():
        try:
            os.link(paths["legacyLock"], paths["lock"])
        except FileExistsError:
            raise PlatformError("MCP 配置正在保存；保留现有文件并稍后重试。") from None
        mcp_legacy_alias(paths["legacyLock"], paths["lock"])
    if not current.exists() and legacy.exists():
        os.link(legacy, current)  # 保留原始字节与 inode，再原子替换旧入口，不产生读取缺失窗。
    mcp_legacy_alias(legacy, current)


def legacy_mcp_row(source):
    """只构造旧 Patch 中的 MCP 节点；其他插件可能含 SafeLoader 不识别的 JS 标签。"""
    try:
        import yaml
    except ImportError:
        raise PlatformError("迁移原生 MCP 配置需要 Python 依赖 PyYAML。") from None
    try:
        document = yaml.compose(source, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise PlatformError("原生 MCP Patch YAML 格式无效；保留原配置。") from None
    if document is None:
        return None
    if not isinstance(document, yaml.SequenceNode):
        raise PlatformError("原生 MCP Patch 必须是 YAML 列表；保留原配置。")
    def validate_keys(node, visited):
        identity = id(node)
        if identity in visited:
            raise PlatformError("原生 MCP 配置使用共享 YAML 引用；保留原配置并人工核对。")
        visited.add(identity)
        if isinstance(node, yaml.MappingNode):
            keys = set()
            for key, value in node.value:
                if not isinstance(key, yaml.ScalarNode) or key.value in keys:
                    raise PlatformError("原生 MCP 配置含重复或非标量 YAML 键；保留原配置并人工核对。")
                keys.add(key.value)
                validate_keys(value, visited)
        elif isinstance(node, yaml.SequenceNode):
            for value in node.value:
                validate_keys(value, visited)

    matches = []
    for row in document.value:
        if not isinstance(row, yaml.MappingNode):
            continue
        identities = [value.value for key, value in row.value
                      if isinstance(key, yaml.ScalarNode) and key.value == "id" and isinstance(value, yaml.ScalarNode)]
        if "mcp-session-manager" in identities:
            validate_keys(row, set())
            fields = {key.value: value for key, value in row.value}
            matches.append((row, fields))
    if len(matches) > 1:
        raise PlatformError("原生 MCP Patch 含多个 MCP 配置节点；保留原配置并人工核对。")
    return matches[0] if matches else None


def split_legacy_mcp(source):
    selected = legacy_mcp_row(source)
    if selected is None:
        return None
    row, fields = selected
    try:
        import yaml
        loader = yaml.SafeLoader(source)
        config = loader.construct_object(fields["config"], deep=True) if "config" in fields else {}
        loader.dispose()
    except (yaml.YAMLError, KeyError, TypeError, ValueError):
        raise PlatformError("原生 MCP 配置无法安全解析；保留原配置。") from None
    if not isinstance(config, dict) or not isinstance(config.get("servers", []), list) or not isinstance(config.get("groups", []), list):
        raise PlatformError("原生 MCP 服务或分组格式无效；保留原配置。")
    if set(config) - {"servers", "groups", "sharedToken"}:
        raise PlatformError("原生 MCP 配置包含未知字段；保留原配置并人工核对。")
    token = config.get("sharedToken", "")
    if not isinstance(token, str) or token and not re.fullmatch(r"[0-9a-f]{64}", token):
        raise PlatformError("原生 MCP 分组凭据格式无效；保留原配置。")
    public = {"schemaVersion": 1, "servers": [], "groups": config.get("groups", [])}
    private = {"schemaVersion": 1, "sharedToken": token, "servers": {}}
    for server in config.get("servers", []):
        if not isinstance(server, dict) or not isinstance(server.get("id"), str) or not server["id"]:
            raise PlatformError("原生 MCP 服务 ID 无效；保留原配置。")
        if set(server) - MCP_SERVER_FIELDS:
            raise PlatformError("原生 MCP 服务包含未知字段；保留原配置并人工核对。")
        if "tools" in server and (not isinstance(server["tools"], dict)
                                  or set(server["tools"]) - {"mode", "names"}):
            raise PlatformError("原生 MCP 工具策略包含未知字段；保留原配置并人工核对。")
        if not isinstance(server.get("enabled"), bool) or not isinstance(server.get("tools"), dict) \
                or server["tools"].get("mode") not in ("all", "selected") \
                or not isinstance(server["tools"].get("names"), list) \
                or any(not isinstance(name, str) for name in server["tools"]["names"]):
            raise PlatformError("原生 MCP 服务缺少已生效的 enabled/tools 字段；保留原配置并人工核对。")
        identity = server["id"]
        if identity in private["servers"]:
            raise PlatformError("原生 MCP 服务 ID 重复；保留原配置。")
        check_mcp_urls(server, "原生 MCP 服务")
        visible = {key: value for key, value in server.items() if key not in MCP_PRIVATE_FIELDS and key != "headers"}
        concealed = {key: server[key] for key in MCP_PRIVATE_FIELDS if key in server}
        if any(not isinstance(value, str) for value in concealed.values()):
            raise PlatformError("原生 MCP 服务凭据格式无效；保留原配置。")
        if "headers" in server:
            if not isinstance(server["headers"], list):
                raise PlatformError("原生 MCP Header 格式无效；保留原配置。")
            visible["headers"] = []
            concealed["headers"] = {}
            for header in server["headers"]:
                if not isinstance(header, dict) or set(header) != {"name", "value"} or not isinstance(header["name"], str) or not isinstance(header["value"], str):
                    raise PlatformError("原生 MCP Header 格式无效；保留原配置。")
                if any(name.lower() == header["name"].lower() for name in concealed["headers"]):
                    raise PlatformError("原生 MCP Header 重复；保留原配置。")
                visible["headers"].append({"name": header["name"]})
                concealed["headers"][header["name"]] = header["value"]
        public["servers"].append(visible)
        private["servers"][identity] = concealed
    for group in public["groups"]:
        if not isinstance(group, dict) or set(group) - {"id", "members"} or not isinstance(group.get("members"), list):
            raise PlatformError("原生 MCP 分组包含未知字段；保留原配置并人工核对。")
        if any(not isinstance(member, dict) or set(member) - {"serverId", "names", "resourceUris", "resourceTemplates"}
               or not isinstance(member.get("names"), list)
               for member in group.get("members", [])):
            raise PlatformError("原生 MCP 分组成员包含未知字段；保留原配置并人工核对。")
    return public, private, row


MCP_SERVER_FIELDS = {"id", "serverName", "description", "enabled", "specUrl", "apiKey", "authType",
                     "authHeader", "loginUrl", "loginUsername", "loginPassword", "loginTokenPath",
                     "url", "headers", "managementUrl", "tools"}
MCP_PRIVATE_FIELDS = ("apiKey", "loginUsername", "loginPassword")


def check_mcp_urls(server, label):
    for field in ("specUrl", "loginUrl", "url", "managementUrl"):
        address = server.get(field)
        if not address:
            continue
        if not isinstance(address, str):
            raise PlatformError(f"{label}地址格式无效；保留原配置。")
        try:
            parsed = urlsplit(address)
        except ValueError:
            raise PlatformError(f"{label}地址格式无效；保留原配置。") from None
        sensitive_query = any(re.search(r"(?:token|secret|password|passwd|api.?key|auth|signature|credential)", key, re.I)
                              for key, _ in parse_qsl(parsed.query, keep_blank_values=True))
        if parsed.username or parsed.password or sensitive_query:
            raise PlatformError(f"{label}地址含凭据；保留原配置并移出 URL 凭据后再迁移。")


def read_mcp_store(path, label):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise PlatformError(f"{label} 无法读取或 JSON 无效；保留原配置。") from None
    if not isinstance(value, dict) or value.get("schemaVersion") != 1:
        raise PlatformError(f"{label} schemaVersion 无效；保留原配置。")
    return value


def check_mcp_store():
    public_path, private_path = mcp_store_paths()
    if public_path.is_symlink() or private_path.is_symlink():
        raise PlatformError("MCP 配置或凭据路径不能是符号链接；保留原配置。")
    if not public_path.is_file():
        raise PlatformError("数据工作区尚无 config/mcp-manager.json；请运行 prepare。")
    public = read_mcp_store(public_path, "公开 MCP 配置")
    if set(public) != {"schemaVersion", "servers", "groups"} \
            or not isinstance(public.get("servers"), list) or not isinstance(public.get("groups"), list):
        raise PlatformError("公开 MCP 服务或分组格式无效；保留原配置。")
    for server in public["servers"]:
        if not isinstance(server, dict) or any(field in server for field in ("apiKey", "loginUsername", "loginPassword")):
            raise PlatformError("公开 MCP 配置包含服务凭据；保留原配置。")
        if set(server) - (MCP_SERVER_FIELDS - set(MCP_PRIVATE_FIELDS)):
            raise PlatformError("公开 MCP 服务包含未知字段；保留原配置。")
        check_mcp_urls(server, "公开 MCP 服务")
        if "tools" in server and (not isinstance(server["tools"], dict)
                                  or set(server["tools"]) - {"mode", "names"}):
            raise PlatformError("公开 MCP 工具策略包含未知字段；保留原配置。")
        if not isinstance(server.get("enabled"), bool) or not isinstance(server.get("tools"), dict) \
                or server["tools"].get("mode") not in ("all", "selected") \
                or not isinstance(server["tools"].get("names"), list) \
                or any(not isinstance(name, str) for name in server["tools"]["names"]):
            raise PlatformError("公开 MCP 服务缺少已生效的 enabled/tools 字段；保留原配置。")
        if "headers" in server and (not isinstance(server["headers"], list) or any(
                not isinstance(header, dict) or set(header) != {"name"} for header in server["headers"])):
            raise PlatformError("公开 MCP Header 包含凭据或格式无效；保留原配置。")
    for group in public["groups"]:
        if not isinstance(group, dict) or set(group) - {"id", "members"} or not isinstance(group.get("members"), list):
            raise PlatformError("公开 MCP 分组包含未知字段；保留原配置。")
        if any(not isinstance(member, dict) or set(member) - {"serverId", "names", "resourceUris", "resourceTemplates"}
               or not isinstance(member.get("names"), list)
               for member in group.get("members", [])):
            raise PlatformError("公开 MCP 分组成员包含未知字段；保留原配置。")
    if not private_path.is_file():
        raise PlatformError("本地 MCP 凭据缺失；请运行平台 prepare 初始化，或从备份恢复 .local/credentials/mcp-manager/credentials.json。")
    private = read_mcp_store(private_path, "本地 MCP 凭据")
    if set(private) != {"schemaVersion", "sharedToken", "servers"} \
            or not isinstance(private.get("sharedToken"), str) or not isinstance(private.get("servers"), dict):
        raise PlatformError("本地 MCP 凭据格式无效；保留原配置。")
    for identity, value in private["servers"].items():
        server = next((entry for entry in public["servers"] if entry.get("id") == identity), None)
        if server is None or not isinstance(value, dict) or set(value) - {*MCP_PRIVATE_FIELDS, "headers"} \
                or any(not isinstance(value[key], str) for key in MCP_PRIVATE_FIELDS if key in value):
            raise PlatformError("本地 MCP 凭据与公开服务不一致；保留原配置。")
        headers = value.get("headers", {})
        names = {header["name"] for header in server.get("headers", [])}
        if not isinstance(headers, dict) or any(name not in names or not isinstance(header, str)
                                                  for name, header in headers.items()):
            raise PlatformError("本地 MCP Header 与公开服务不一致；保留原配置。")
    if stat.S_IMODE(private_path.stat().st_mode) & 0o077:
        raise PlatformError("本地 MCP 凭据权限过宽；请设为 0600 后重试。")
    return public, private


def create_mcp_json(path, value, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            os.fchmod(handle.fileno(), mode)
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(temporary, path)  # 仅首次创建；并行写入者不会被覆盖。
        except FileExistsError:
            raise PlatformError("MCP 配置在迁移期间已由其他操作写入；保留原配置并重新核对。") from None
    finally:
        Path(temporary).unlink(missing_ok=True)


def mcp_row_removed(source, row):
    try:
        import yaml
    except ImportError:
        raise PlatformError("迁移原生 MCP 配置需要 Python 依赖 PyYAML。") from None
    def deepest_end(node):
        if isinstance(node, yaml.MappingNode):
            return max([deepest_end(part) for pair in node.value for part in pair], default=node.end_mark.index)
        if isinstance(node, yaml.SequenceNode):
            return max([deepest_end(part) for part in node.value], default=node.end_mark.index)
        return node.end_mark.index
    start = source.rfind("\n", 0, row.start_mark.index) + 1
    if not re.match(r"[ \t]*-[ \t]+", source[start:row.start_mark.index]):
        raise PlatformError("原生 MCP Patch 不是可独立迁移的 YAML 列表节点；保留原配置。")
    end = source.find("\n", deepest_end(row))
    end = len(source) if end < 0 else end + 1
    return source[:start] + source[end:]


def migrate_mcp_patch(profile):
    paths = mcp_credential_paths()
    for directory in (asset_root() / ".local", paths["directory"].parent, paths["directory"]):
        if directory.is_symlink() or directory.exists() and not directory.is_dir():
            raise PlatformError("MCP 凭据目录必须是实体目录；保留现有文件。")
    legacy_lock = paths["legacyLock"]
    if legacy_lock.is_symlink() and os.readlink(legacy_lock) != os.path.relpath(paths["lock"], legacy_lock.parent):
        raise PlatformError("MCP 旧锁不是受信迁移引用；保留现有文件。")
    lock = paths["lock"] if legacy_lock.is_symlink() else legacy_lock
    lock.parent.mkdir(parents=True, exist_ok=True)
    try:
        handle = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise PlatformError("MCP 配置正在保存或保存锁未释放；保留原配置并稍后重试。") from None
    try:
        migrate_mcp_credentials_locked(paths)
        lock = paths["lock"]
        migrate_mcp_patch_locked(profile)
        private = paths["file"]
        if os.geteuid() == 0:
            for directory in (asset_root() / ".local", private.parent.parent, private.parent):
                os.chmod(directory, stat.S_IMODE(directory.stat().st_mode) | 0o111)
            os.chown(private, 1000, 1000)
        os.chmod(private, 0o600)
    finally:
        owned = os.fstat(handle)
        os.close(handle)
        for candidate in (paths["lock"], paths["legacyLock"]):
            if candidate.is_file() and not candidate.is_symlink():
                state = candidate.stat()
                if (state.st_dev, state.st_ino) == (owned.st_dev, owned.st_ino):
                    candidate.unlink()


def migrate_mcp_patch_locked(profile):
    patch = profile / "cordis.patch.yml"
    if patch.is_symlink():
        raise PlatformError("原生 MCP Patch 是符号链接；保留原配置并人工核对。")
    original = patch.read_bytes()
    try:
        source = original.decode("utf-8")
    except UnicodeDecodeError:
        raise PlatformError("原生 MCP Patch 不是 UTF-8；保留原配置。") from None
    # 在读取旧配置前先验证插件身份；不从来源不明的 Patch 迁移凭据。
    normalized_mcp_patch(profile, source)
    split = split_legacy_mcp(source)
    public_path, private_path = mcp_store_paths()
    expected_public, expected_private, row = split if split else (
        {"schemaVersion": 1, "servers": [], "groups": []},
        {"schemaVersion": 1, "sharedToken": "", "servers": {}}, None)
    public_exists, private_exists = public_path.exists(), private_path.exists()
    if public_exists:
        public = read_mcp_store(public_path, "公开 MCP 配置")
        if split and public != expected_public:
            raise PlatformError("旧 Patch 与数据工作区 MCP 配置冲突；保留两份配置并人工核对。")
    elif private_exists and not split:
        raise PlatformError("仅有本地 MCP 凭据而无公开配置；请恢复 config/mcp-manager.json。")
    if private_exists:
        private = read_mcp_store(private_path, "本地 MCP 凭据")
        if split and private != expected_private:
            raise PlatformError("旧 Patch 与本地 MCP 凭据冲突；保留两份配置并人工核对。")
    # 本地凭据由 MCP 管理页维护：缺失时初始化为空并允许先进入平台，不阻断初始化。
    if split:
        backups = asset_root() / ".local/credentials/mcp-manager-patch-backups"
        if backups.is_symlink():
            raise PlatformError("旧 MCP Patch 备份目录不能是符号链接；保留原配置。")
        backups.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(backups, 0o700)
        digest = hashlib.sha256(original).hexdigest()
        backup = backups / f"{digest}.yml"
        if backup.is_symlink():
            raise PlatformError("旧 MCP Patch 备份不能是符号链接；保留原配置。")
        if not backup.exists():
            try:
                fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError:
                fd = None
            if fd is not None:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(original)
                    handle.flush()
                    os.fsync(handle.fileno())
        if backup.read_bytes() != original or stat.S_IMODE(backup.stat().st_mode) & 0o077:
            raise PlatformError("旧 MCP Patch 备份摘要或权限核对失败；保留原配置。")
    if not private_exists:
        create_mcp_json(private_path, expected_private, 0o600)
        if not split and public_exists and (public.get("servers") or public.get("groups")):
            print("未找到本地 MCP 凭据，已初始化为空；进入平台后可在 MCP 管理页补充服务凭据与分组 Token。", flush=True)
    if not public_exists:
        create_mcp_json(public_path, expected_public, 0o644)
    current_public, current_private = check_mcp_store()
    if split and (current_public != expected_public or current_private != expected_private):
        raise PlatformError("MCP 数据配置在迁移期间已变化；保留旧 Patch 并人工核对。")
    if row is None:
        return
    store_bytes = (public_path.read_bytes(), private_path.read_bytes())
    migrated = mcp_row_removed(source, row).encode("utf-8")
    if patch.read_bytes() != original:
        raise PlatformError("原生 MCP Patch 在迁移期间已变化；保留当前内容并人工核对。")
    fd, temporary = tempfile.mkstemp(prefix=".cordis.patch.", dir=profile)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), stat.S_IMODE(patch.stat().st_mode))
            handle.write(migrated)
            handle.flush()
            os.fsync(handle.fileno())
        if patch.read_bytes() != original or (public_path.read_bytes(), private_path.read_bytes()) != store_bytes:
            raise PlatformError("原生 MCP Patch 在迁移期间已变化；保留当前内容并人工核对。")
        os.replace(temporary, patch)
    finally:
        Path(temporary).unlink(missing_ok=True)


def link_bundle(profile):
    bundle = profile / "node_modules" / "@harness-engineering-platform" / "harness-platform"
    bundle.parent.mkdir(parents=True, exist_ok=True)
    link_program_asset(bundle, PLUGIN, Path("platform/plugin"))


def host_value(value):
    try:
        address = ipaddress.IPv4Address(value)
        if address.is_unspecified or address.is_multicast or str(address) == "255.255.255.255":
            raise ValueError()
        return str(address)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("监听地址必须是具体 IPv4 地址，例如 192.168.1.10 或 127.0.0.1。") from exc


def default_host():
    try:
        result = subprocess.run(["ip", "-j", "-4", "route", "get", "1.1.1.1"],
                                capture_output=True, text=True, check=True, timeout=5)
        return host_value(json.loads(result.stdout)[0]["prefsrc"])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError,
            TypeError, argparse.ArgumentTypeError) as exc:
        raise PlatformError("无法确定本机局域网 IPv4；请通过 --host 指定监听地址。") from exc


def check_port(host, port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        # 与 Node 监听行为一致，允许停止后的 TIME_WAIT 连接释放端口。
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind((host, port))
        except OSError as exc:
            raise PlatformError(f"平台端口不可用：{host}:{port}；请停止占用进程或指定 --port。") from exc


SENSITIVE_OUTPUT = re.compile(r"password|token|secret|api.?key|sk-", re.I)


def build_command(label, command, **options):
    """执行构建命令；完整输出留给启动终端，只向启动器回传一行可展示原因。"""
    try:
        result = subprocess.run(command, capture_output=True, text=True, umask=0o022, **options)
    except OSError as exc:
        raise PlatformError(f"{label}无法执行：{exc.strerror or exc}；平台 Profile 未更新。") from None
    if not result.returncode:
        return result
    sys.stderr.write(result.stdout + result.stderr)
    reason = ""
    for stream in (result.stderr, result.stdout):
        for line in reversed([line.strip() for line in (stream or "").splitlines() if line.strip()]):
            if re.search(r"\[ERR_|error|failed|失败|无法", line, re.I) and not SENSITIVE_OUTPUT.search(line):
                reason = "：" + re.sub(r"\s+", " ", line)[:300]
                break
        if reason:
            break
    raise PlatformError(f"{label}失败（退出码 {result.returncode}）{reason}；平台 Profile 未更新。")


def synchronize_runtime_image_references(home):
    """登记当前工作区的镜像引用；不影响无 Docker 时的平台管理功能。"""
    docker = shutil.which("docker")
    if not docker:
        return
    try:
        available = subprocess.run([docker, "info", "--format", "{{.ServerVersion}}"],
                                   capture_output=True, text=True, timeout=10)
        if available.returncode:
            return
        result = subprocess.run([node_executable(), str(REPO / "platform/deploy/cli.mts"),
                                 "runtime-image-sync", "--program-root", str(REPO),
                                 "--data-root", str(asset_root())], env=runtime_environment(home),
                                capture_output=True, text=True, timeout=120)
        if result.returncode:
            print(f"警告：Runtime 镜像引用登记未完成：{result.stderr.strip() or result.stdout.strip()}", file=sys.stderr)
            return
        reference = json.loads(result.stdout)
        for warning in reference.get("warnings", []):
            print(f"警告：{warning}", file=sys.stderr)
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        print(f"警告：Runtime 镜像引用登记未完成：{exc}", file=sys.stderr)


def prepare_plugin_dependencies(offline=False):
    pnpm = os.environ.get("HEP_PNPM") or shutil.which("pnpm")
    if not pnpm:
        raise PlatformError("PATH 中没有 pnpm；请先安装插件构建工具。")
    if not (PLUGIN / "pnpm-lock.yaml").is_file():
        raise PlatformError(f"缺少插件依赖锁：{PLUGIN / 'pnpm-lock.yaml'}")
    if offline:
        for directory in (PLUGIN, WEB):
            if not (directory / "node_modules").is_dir():
                raise PlatformError(f"离线模式缺少依赖目录：{directory / 'node_modules'}；请确认安装包包含依赖")
        print("离线模式：跳过 pnpm install，使用安装包内的 node_modules。", flush=True)
    else:
        # Web 基址适配的依赖在构建时按需安装；失败原因必须回传到启动器，不能只留一行笼统提示。
        print("安装插件依赖…", flush=True)
        build_command("插件依赖安装", [pnpm, "install", "--frozen-lockfile"], cwd=PLUGIN)
    return pnpm


def build_artifacts(home, offline=False):
    pnpm = prepare_plugin_dependencies(offline)
    print("构建平台插件与 Web 基址适配…", flush=True)
    build_environment = runtime_environment(home)
    if offline:
        # pnpm run 默认可能隐式安装；离线准备不能改写已校验的依赖。
        build_environment["pnpm_config_verify_deps_before_run"] = "false"
    build_command("插件构建", [pnpm, "run", "build"], cwd=PLUGIN, env=build_environment)
    has_workspace = (asset_root() / "workspace.json").is_file()
    outputs = [{"id": extension["id"], "output": str(extension_output(extension).relative_to(asset_root()))}
               for extension in (workspace_extensions() if has_workspace else [])]
    check_artifacts(applied=not has_workspace, extension_outputs=outputs)
    return outputs


def prepare(home, offline=False, use_prebuilt=False, build_only=False):
    if use_prebuilt and build_only:
        raise PlatformError("--use-prebuilt 和 --build-only 不能同时使用。")
    if offline:
        os.environ["HEP_OFFLINE"] = "1"
    if build_only:
        build_artifacts(home, offline)
        return
    check_workspace()
    if (REPO / "platform/mcp/lfx/requirements.txt").is_file():
        build_command("LFX 运行环境准备", [node_executable(), str(REPO / "platform/deploy/cli.mts"),
                      "lfx-prepare", "--program-root", str(REPO)] + (["--offline"] if offline else []))
    executable, version = runtime_dsh(home)
    profile = home / "profiles" / PROFILE_NAME
    versioned = repository_home(home)
    if versioned:
        check_repository_profile(profile)
    # 先核对并准备原生 Profile 的依赖，扩展装载路径在制品就绪后填写。
    rendered = rendered_profile(include_extensions=False)
    manifest = profile / "package.json"
    if not versioned:
        rendered["package.json"] = merged_profile_manifest(
            manifest.read_text(encoding="utf-8") if manifest.exists() else rendered["package.json"],
            rendered["package.json"],
        )
    if versioned:
        if offline:
            check_profile_dependencies(profile)
            print("离线模式：已核对版本化 Profile 的 package/lock 与 node_modules。", flush=True)
        else:
            pnpm = os.environ.get("HEP_PNPM") or shutil.which("pnpm")
            if not pnpm:
                raise PlatformError("PATH 中没有 pnpm；请先安装插件构建工具。")
            print("安装管理助手 Profile 依赖…", flush=True)
            build_command("管理助手 Profile 依赖安装", [pnpm, "install", "--frozen-lockfile"],
                          cwd=profile, env=runtime_environment(home))
    if use_prebuilt:
        prepare_plugin_dependencies(offline)
        installation = REPO / ".local/installation.json"
        try:
            extension_outputs = json.loads(installation.read_text(encoding="utf-8")).get("extensions", [])
        except (OSError, ValueError):
            extension_outputs = []
        check_artifacts(extension_outputs=extension_outputs)
        print("使用随包编译产物，配置平台 Profile 与链接。", flush=True)
    else:
        extension_outputs = build_artifacts(home, offline)
    rendered[PLATFORM_PATCH] = rendered_profile(extension_outputs=extension_outputs)[PLATFORM_PATCH]
    for extension in workspace_extensions():
        target = extension_output(extension, path_only=True, outputs=extension_outputs)
        link_program_asset(target / "node_modules", PLUGIN / "node_modules", "platform/plugin/node_modules")
    profile.mkdir(parents=True, exist_ok=True)
    # 原生用户 Patch 保存 DSH 设置；仓库组合通过独立 overlay 装载。
    user_patch = profile / "cordis.patch.yml"
    if not user_patch.exists():
        user_patch.write_text("[]\n", encoding="utf-8")
    # 在重建 bundle 链接前核对旧 MCP 身份并迁出配置；换链后会丢失旧来源关系。
    if not versioned:
        migrate_mcp_patch(profile)
    link_bundle(profile)
    if versioned:
        rendered = {PLATFORM_PATCH: rendered[PLATFORM_PATCH]}
    for name, content in rendered.items():
        (profile / name).write_text(content, encoding="utf-8")
    inputs = [REPO / "runtime/adapters/dsh-container/source.lock.json",
              REPO / "platform/plugin/pnpm-lock.yaml", REPO / "platform/profile/package.json"]
    sources = {"schemaVersion": 1, "dshVersion": version, "extensions": extension_outputs,
               "inputs": {str(path.relative_to(REPO)): hashlib.sha256(path.read_bytes()).hexdigest()
                          for path in inputs if path.is_file()},
               "overlaySha256": hashlib.sha256((profile / PLATFORM_PATCH).read_bytes()).hexdigest()}
    (profile / "harness-platform.sources.json").write_text(json.dumps(sources, indent=2) + "\n", encoding="utf-8")
    synchronize_runtime_image_references(home)
    print(f"平台准备完成：DSH {version} ({executable})")
    print(f"Profile：{profile}")
    print("启动：./platform/dsh-platform start")


def bootstrap_state():
    node = node_executable()
    if not node:
        raise PlatformError("初始化检查需要 Node.js 24.9 或更新版本；请安装后将 node 加入 PATH。")
    try:
        result = subprocess.run([node, str(REPO / "platform/bootstrap/server.ts"), "--check", str(asset_root())],
                                capture_output=True, text=True, check=True, timeout=15)
        state = json.loads(result.stdout)
        missing = [item["id"] for item in state.get("checks", [])
                   if item["id"] in {"dsh", "pnpm", "git"} and item["status"] != "ok"]
        if missing:
            raise PlatformError("启动依赖不可用：" + ", ".join(missing) + "；请恢复命令后重试。")
        return state
    except (OSError, ValueError, subprocess.SubprocessError):
        raise PlatformError("无法检查数据工作区；请核对 Node.js 24.9 及以上版本、Git 与数据目录读取权限。") from None


def trust_codex_browser_origin(executable, home, profile, public_url, host, port):
    """把当前平台公开入口登记到 Codex Connect 的精确浏览器来源清单。

    Codex Connect 将远程浏览器 OAuth 来源保存在 DSH HOME 旁路文件中，不能依赖
    一次性的人工命令，否则平台换 IP 或重建 HOME 后设置页会再次出现未信任来源。
    仅在 Profile 实际安装该插件时执行；其它平台 Profile 不增加任何外部调用。
    """
    from urllib.parse import urlsplit

    package = profile / "node_modules/dsh-codex-connect/package.json"
    if not package.is_file() or package.is_symlink():
        return
    raw = public_url or f"http://{host}:{port}{base_path()}"
    parsed = urlsplit(raw)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise PlatformError("平台公开入口不是有效的 HTTP(S) 地址，无法同步 Codex Connect 浏览器来源。")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    command = [executable, "plugin", "--profile", PROFILE_NAME, "exec", "dsh-codex-connect",
               "trust-origin", origin]
    result = subprocess.run(command, cwd=manager_workspace_root(), env=native_home_environment(home),
                            capture_output=True, text=True, timeout=30)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        raise PlatformError(f"无法登记 Codex Connect 浏览器来源 {origin}：{detail or '命令失败'}")


def initialize_from_browser(host, port):
    check_port(host, port)
    with tempfile.TemporaryDirectory(prefix="harness-platform-initialize-") as temporary:
        result_file = Path(temporary) / "result.json"
        access_file = Path(temporary) / "access-url"
        token = secrets.token_urlsafe(32)
        url = f"http://{host}:{port}/hep/?bootstrap={token}"
        access_file.write_text(url + "\n", encoding="utf-8")
        access_file.chmod(0o600)
        print("平台数据工作区尚未就绪，已进入初始化引导。", flush=True)
        if sys.stdout.isatty():
            print(f"一次性初始化入口：{url}", flush=True)
        else:
            print(f"一次性初始化入口已保存到仅当前用户可读的文件：{access_file}", flush=True)
        options = {"root": str(asset_root()), "host": host, "port": port, "token": token,
                   "resultFile": str(result_file), "programRoot": str(REPO), "python": sys.executable}
        result = subprocess.run([node_executable(), str(REPO / "platform/bootstrap/server.ts")],
                                env={**os.environ, "HARNESS_BOOTSTRAP_OPTIONS": json.dumps(options)})
        if result.returncode != 0 or not result_file.is_file():
            raise PlatformError("初始化未完成；未启动平台，已创建的数据会保留供下次接续。")
        selected = json.loads(result_file.read_text(encoding="utf-8"))["root"]
        if not isinstance(selected, str) or not Path(selected).is_absolute():
            raise PlatformError("初始化返回的数据根无效。")
        os.environ["HARNESS_ASSET_ROOT"] = selected


def start(home, host, port, dry_run, public_url=None, applied=False):
    state = {"ready": True} if applied else bootstrap_state()
    if not state["ready"]:
        host = host or default_host()
        if dry_run:
            print(json.dumps({"mode": "initialization", "asset_root": str(asset_root()),
                              "base_url": f"http://{host}:{port}/hep/", "checks": state["checks"]}, ensure_ascii=False, indent=2))
            return
        initialize_from_browser(host, port)
        home = platform_home()
    workspace = check_workspace()
    executable, version = runtime_dsh(home)
    profile = home / "profiles" / PROFILE_NAME
    if applied:
        # 故障恢复使用已应用的 Profile，不重新解析尚在编辑的扩展源码。
        check_artifacts(applied=True)
        if repository_home(home):
            check_repository_profile(profile)
            check_profile_dependencies(profile)
        bundle = profile / "node_modules/@harness-engineering-platform/harness-platform"
        if not bundle.is_symlink() or bundle.resolve() != PLUGIN:
            raise PlatformError("已应用 Profile 的平台链接不属于当前程序目录。")
        for name in ("package.json", "pnpm-workspace.yaml", PLATFORM_PATCH, "cordis.patch.yml"):
            if not (profile / name).is_file():
                raise PlatformError(f"已应用 Profile 缺少 {name}，请通过更新工具恢复。")
        json.loads((profile / "package.json").read_text())
    else:
        check_artifacts()
        if repository_home(home):
            check_repository_profile(profile)
            check_profile_dependencies(profile)
            bundle = profile / "node_modules/@harness-engineering-platform/harness-platform"
            if not bundle.is_symlink() or bundle.resolve() != PLUGIN:
                raise PlatformError("原生 Profile 尚未关联当前程序，请运行 prepare。")
            check_mcp_store()
        else:
            check_profile(profile, rendered_profile())
    host = host or default_host()
    if not dry_run:
        check_port(host, port)
    # Launcher 选项必须先于 Web app 选项，否则 DSH 会将其透传给 Web。
    command = [executable, "--profile", PROFILE_NAME, "--patch", str(profile / PLATFORM_PATCH),
               "--host", host, "--port", str(port), "--no-open"]
    if public_url:
        from urllib.parse import urlsplit
        command.extend(["--public-url", public_url, "--trusted-host", urlsplit(public_url).netloc,
                        f"{host}:{port}", f"127.0.0.1:{port}", f"localhost:{port}"])
    if dry_run:
        print(json.dumps({
            "repository": str(REPO), "asset_root": str(asset_root()), "workspace_id": workspace["id"],
            "dsh": executable, "dsh_version": version,
            "home": str(home), "profile": str(profile),
            "patch": str(profile / PLATFORM_PATCH),
            "plugin": str(PLUGIN / "lib" / "index.js"),
            "client": str(PLUGIN / "lib" / "client.js"),
            "webserver": str(WEB / "lib" / "platform-webserver.mjs"),
            "base_url": f"http://{host}:{port}{base_path()}",
            "public_url": public_url or f"http://{host}:{port}{base_path()}",
            "host": host, "port": port, "command": command,
        }, ensure_ascii=False, indent=2))
        return
    trust_codex_browser_origin(executable, home, profile, public_url, host, port)
    print(f"平台地址：{public_url or f'http://{host}:{port}{base_path()}'}（打开页面登录）", flush=True)
    print("平台运行中；使用 dsh-platform stop 停止，重启复用同一平台 HOME。", flush=True)
    os.chdir(manager_workspace_root())
    os.execvpe(executable, command, {**native_home_environment(home),
                                  "HARNESS_DSH_ENTRY": str(Path(executable).resolve())})


def port_value(value):
    try:
        port = int(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("端口必须是 1 至 65535 的整数。") from exc
    if not 1 <= port <= 65535:
        raise argparse.ArgumentTypeError("端口必须是 1 至 65535 的整数。")
    return port


def main():
    if sys.version_info < (3, 10):
        print("dsh-platform: 需要 Python 3.10 或更新版本；请用兼容解释器运行本入口。", file=sys.stderr)
        return 1
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare_parser = commands.add_parser("prepare", help="安装插件构建依赖、构建并生成独立平台 Profile")
    prepare_parser.add_argument("--offline", action="store_true", help="跳过 pnpm install，使用安装包内的 node_modules")
    preparation = prepare_parser.add_mutually_exclusive_group()
    preparation.add_argument("--build-only", action="store_true", help="仅构建平台及已声明扩展的制品，不修改 Profile 或运行配置")
    preparation.add_argument("--use-prebuilt", action="store_true", help="使用已有编译产物，只准备运行依赖、Profile 与链接")
    start_parser = commands.add_parser("start", help="使用全局 DSH 前台启动平台")
    start_parser.add_argument("--port", type=port_value, default=18120, help="监听端口，默认 18120")
    start_parser.add_argument("--host", type=host_value, help="监听 IPv4，默认选择本机局域网地址")
    start_parser.add_argument("--public-url", help="公开访问入口，与本机监听地址分开")
    start_parser.add_argument("--applied", action="store_true", help=argparse.SUPPRESS)
    start_parser.add_argument("--dry-run", action="store_true", help="只读检查并预览启动参数")
    args = parser.parse_args()
    try:
        home = platform_home()
        if args.command == "prepare":
            prepare(home, offline=args.offline, use_prebuilt=args.use_prebuilt, build_only=args.build_only)
        else:
            start(home, args.host, args.port, args.dry_run, args.public_url, args.applied)
    except (PlatformError, OSError, ValueError) as exc:
        print(f"dsh-platform: {exc}", file=sys.stderr)
        return 78
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
