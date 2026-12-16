#!/usr/bin/env python3
"""准备和前台启动使用全局 DSH 的研究资产平台。"""

import argparse
from functools import cache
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
from urllib.parse import urlsplit

REPO = Path(__file__).resolve().parent.parent
PLUGIN = REPO / "platform" / "plugin"
PROFILE_NAME = "harness-platform"
PROFILE_FILES = ("package.json", "cordis.patch.yml", "pnpm-workspace.yaml")
PROFILE_PNPM_CONFIG = ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs")
PLATFORM_PATCH = "harness-platform.patch.yml"
MANAGER_PRESET_PATCH_SECTION = "\n# 平台管理 Preset 的 Skill 目录\n"
PLATFORM_BUNDLE_LINK = "@harness-engineering-platform/harness-platform"
PROFILE_MIGRATION_OWNER = ".hep-native-pnpm-migration.json"
WEB = REPO / "runtime" / "adapters" / "dsh-web"

sys.path.insert(0, str(REPO / "runtime/adapters/dsh-container"))
from workspace_paths import asset_root as selected_asset_root, workspace_local_path, workspace_locator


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


def base_path(applied=None):
    value = (applied if applied is not None else json.loads(
        (asset_root() / "config" / "sites.json").read_text(encoding="utf-8")))["platform"]
    if not isinstance(value, str) or not re.fullmatch(r"/(?:[A-Za-z0-9_-]+/)+", value):
        raise PlatformError("工作区 config/sites.json 的 platform 基址无效。")
    return value


class PlatformError(Exception):
    pass


@cache
def asset_root():
    # 单次平台命令绑定同一个数据根，准备阶段复用解析结果。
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
        try:
            locator = workspace_locator()
            if locator.is_file():
                workspace = json.loads(locator.read_text())
                if workspace.get("assetRoot") and Path(workspace["assetRoot"]).resolve() == asset_root().resolve():
                    selected = workspace.get("managerDshHome")
        except (OSError, ValueError):
            raise PlatformError("无法读取平台管理助手 HOME 定位。") from None
    data = asset_root()
    if data.name == "harness-engineering-platform-data" and data.parent.name == "manager-workspace":
        home = data.parent.parent / "platform-manager-dsh-home"
        chosen = Path(selected).expanduser() if selected else home
        if not chosen.is_absolute() or Path(os.path.abspath(chosen)) != home:
            raise PlatformError(f"管理助手 HOME 须使用对应的五仓目录：{home}")
        if not home.is_dir() or home.is_symlink() or home.resolve() != home:
            raise PlatformError(f"缺少已登记的实体管理助手 HOME：{home}")
        return home
    if not selected:
        parent = data.parent
        candidates = [parent / "platform-manager-dsh-home"]
        if parent.name == "manager-workspace":
            candidates.append(parent.parent / "platform-manager-dsh-home")
        selected = next((str(path) for path in candidates if (path / "profiles" / PROFILE_NAME / "package.json").is_file()), None)
    if selected:
        path = Path(selected).expanduser()
        if not path.is_absolute() or not path.is_dir():
            raise PlatformError("平台管理助手 HOME 必须是已存在的绝对目录。")
        return path.resolve()
    return workspace_local_path(asset_root(), "platform-home").resolve()


def repository_home(home):
    """原生 HOME 仓库直接装载；不将程序模板覆盖到版本化 Profile。"""
    return (home / ".git").exists()


def check_workspace():
    descriptor = asset_root() / "workspace.json"
    try:
        value = json.loads(descriptor.read_text(encoding="utf-8"))
        if value.get("schemaVersion") != 1:
            print(f"警告：工作区记录版本为 {value.get('schemaVersion')}，继续使用当前目录。", file=sys.stderr)
        if not re.fullmatch(r"workspace-[a-zA-Z0-9-]+", value.get("id", "")):
            raise ValueError()
    except (OSError, ValueError, TypeError, AttributeError):
        raise PlatformError(f"无法读取工作区身份：{descriptor}；请先准备独立数据工作区。") from None
    return value


def applied_platform_path():
    return workspace_local_path(REPO, "applied-platform.json")


def applied_platform():
    path = applied_platform_path()
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if value["dataRoot"] != str(asset_root()):
            return None
        if value["schemaVersion"] != 1 or not re.fullmatch(r"workspace-[a-zA-Z0-9-]+", value["workspace"]["id"]):
            raise ValueError()
        return value
    except (OSError, KeyError, ValueError, TypeError):
        raise PlatformError(f"无法读取已准备的平台启动记录：{path}") from None


def write_applied_platform(extension_outputs, data_generation=None):
    root = asset_root()
    workspace = check_workspace()
    sites = json.loads((root / "config/sites.json").read_text(encoding="utf-8"))
    scope = json.loads((root / "config/assistant-workspace.json").read_text(encoding="utf-8"))
    manager_root = manager_workspace_root()
    business_root = business_agents_root()
    if (root.parent != manager_root or manager_root.name != "manager-workspace"
            or business_root != manager_root / "business-agents"
            or scope.get("workspaceRoot") != ".." or scope.get("defaultRepositoryId") != "manager-workspace"):
        raise PlatformError("已安装平台的管理工作区和业务仓路径不符合五仓布局。")
    base_path(sites)
    if not re.fullmatch(r"/(?:[A-Za-z0-9_-]+/)+", sites.get("assistant", "")):
        raise PlatformError("工作区 config/sites.json 的 assistant 基址无效。")
    value = {"schemaVersion": 1, "dataRoot": str(root), "managerWorkspaceRoot": str(manager_root),
             "businessRoot": str(business_root), "platform": sites["platform"], "assistant": sites["assistant"],
             "workspace": {"schemaVersion": workspace.get("schemaVersion"), "id": workspace["id"],
                           "legacyRoots": workspace.get("legacyRoots", [])}, "assistantWorkspace": scope,
             "extensions": [{"id": item["id"], "name": str(extension_output(item, path_only=True, outputs=extension_outputs) / "plugin.js"),
                             "disabled": False} for item in workspace_extensions()]}
    if data_generation is not None:
        value["dataExtensionGeneration"] = data_generation
    path = applied_platform_path()
    original = path.read_bytes() if path.is_file() else None
    replacement = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()
    replace_configuration_file(path, original, replacement, 0o600)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def runtime_environment(home, applied=None):
    environment = dict(os.environ)
    credentials = workspace_local_path(asset_root(), "credentials", "models.llm-api-key")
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
            "HARNESS_BUSINESS_AGENTS_ROOT": applied["businessRoot"] if applied else str(business_agents_root()),
            "HARNESS_MANAGER_WORKSPACE_ROOT": applied["managerWorkspaceRoot"] if applied else str(manager_workspace_root()),
            "HARNESS_PYTHON": sys.executable,
            "HARNESS_SITES_CONFIG": str(applied_platform_path() if applied else asset_root() / "config/sites.json")}


def native_home_environment(home, applied=None):
    environment = runtime_environment(home, applied)
    skill_dirs = [platform_home() / ".agents/skills"]
    extensions = [{"id": item["id"], "name": str(extension_output(item, path_only=True) / "plugin.js"),
                   "disabled": False} for item in workspace_extensions()] if applied is None else applied["extensions"]
    environment["HARNESS_MANAGER_SKILL_DIRS"] = json.dumps([str(path) for path in skill_dirs])
    environment["HARNESS_MANAGER_EXTENSIONS"] = json.dumps(extensions)
    environment.pop("HARNESS_DATA_EXTENSION_GENERATION", None)
    if applied and applied.get("dataExtensionGeneration"):
        environment["HARNESS_DATA_EXTENSION_GENERATION"] = applied["dataExtensionGeneration"]
    return environment






def packaged_dsh_version(executable):
    """仅从与实际可执行文件绑定的原生 DSH npm 包读取版本。"""
    try:
        entry = Path(executable).resolve(strict=True)
        package_dir = entry.parent.parent
        if not os.access(entry, os.X_OK):
            return None
        manifest = json.loads((package_dir / "package.json").read_text(encoding="utf-8"))
        if manifest.get("name") == "@deepseek-ai/dsh" and (package_dir / manifest["bin"]["dsh"]).resolve() == entry:
            version = manifest.get("version")
            if isinstance(version, str) and re.fullmatch(r"\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?", version):
                return version
    except (OSError, ValueError, AttributeError, KeyError, TypeError, RuntimeError):
        pass
    return None


def runtime_dsh(home, applied_preflight=False):
    executable = os.environ.get("HEP_DSH") or shutil.which("dsh")
    if not executable:
        raise PlatformError("统一环境未找到 DSH；请先准备平台运行资源。")
    lock_path = REPO / "runtime/adapters/dsh-container/source.lock.json"
    version_format = r"\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?"
    try:
        expected = json.loads(lock_path.read_text(encoding="utf-8"))["cli_version"]
        if not isinstance(expected, str) or not re.fullmatch(version_format, expected):
            raise ValueError("cli_version 无效")
    except (OSError, ValueError, TypeError, KeyError):
        raise PlatformError(f"无法读取锁定的 DSH 版本：{lock_path}") from None
    version = packaged_dsh_version(executable) if applied_preflight else None
    if version is None:
        try:
            result = subprocess.run(
                [executable, "--version"], capture_output=True, text=True,
                env=runtime_environment(home), check=True, timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            version = ""
        else:
            version = result.stdout.strip()
    if version != expected:
        actual = version if re.fullmatch(version_format, version) else "无法确认"
        raise PlatformError(
            f"DSH 版本不匹配：要求 {expected}，实际 {actual}（{executable}）。"
            "如已设置旧入口，请执行 unset HEP_DSH HARNESS_DSH_ENTRY 后重新加载 tools/hep-env.sh"
        )
    manifest_path = PLUGIN / "package.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        peers = manifest["peerDependencies"]
        requirements = {name: value for name, value in peers.items()
                        if name.startswith("@deepseek-ai/dsh-")}
    except (OSError, ValueError, KeyError, AttributeError, TypeError):
        raise PlatformError(f"无法读取插件 DSH 兼容声明：{manifest_path}") from None
    if not requirements:
        raise PlatformError("插件没有声明 DSH API peerDependencies。")
    incompatible = [f"{name}={required}" for name, required in requirements.items()
                    if required != version]
    if incompatible:
        raise PlatformError(
            f"锁定的 DSH {version} 与插件精确 peerDependencies 不兼容：" + ", ".join(incompatible)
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
        source = re.sub(r"\{\{HARNESS_PLATFORM_ARTIFACT:([a-z0-9-]+\.js)\}\}",
                        lambda match: json.dumps(str(PLUGIN / "lib" / match[1])), source)
        result[runtime_name] = source.replace(
            "{{HARNESS_PLATFORM_SKILL_DIRS}}", json.dumps([str(path) for path in skill_dirs])
        ).replace(
            "{{HARNESS_PLATFORM_WEBSERVER}}", json.dumps(str(WEB / "lib" / "platform-webserver.mjs"))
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


def apply_manager_preset_skill_scope(home, executable):
    """从实际 DSH Profile 生成作用于管理 Preset 的原生 Patch。"""
    if not packaged_dsh_version(executable):
        return
    profile = home / "profiles" / PROFILE_NAME
    overlay = profile / PLATFORM_PATCH
    if not overlay.is_file():
        return  # 缺少生成的 Profile 由原生启动入口报告。
    script = """
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
const [entry, home, profileDir] = process.argv.slice(1);
const anchor = join(dirname(dirname(entry)), 'package.json');
const require = createRequire(anchor);
const { composeEntries, loadOptionalPatches, loadProfileDirectory, renderConfigDump } = require('@deepseek-ai/dsh-app-boot');
const { parseEntryYaml, stringifyEntryYaml } = require('@deepseek-ai/cordis-plugin-include');
const profile = loadProfileDirectory('hep', profileDir, anchor);
const layers = [...profile.layers, { label: 'profile', patches: profile.patches },
  { label: 'home', patches: loadOptionalPatches('hep', join(home, 'cordis.patch.yml')) ?? [] }];
const configPath = join(profileDir, 'cordis.yml');
const rows = existsSync(configPath)
  ? parseEntryYaml(renderConfigDump('hep', configPath, layers.map(layer => ({ ...layer, label: layer.label ?? layer.packageName })), () => {}))
  : composeEntries(layers.map(layer => layer.patches), () => {});
const patches = [];
for (const id of ['preset-standard', 'preset-ptc', 'preset-cordis']) {
  const row = rows.find(row => row.id === id && row.name === '@deepseek-ai/dsh-agent-preset');
  const filesystem = row?.config?.plugins?.find(plugin => plugin.name === '@deepseek-ai/dsh-skill-filesystem');
  if (!filesystem) continue;
  const config = filesystem.config;
  if (config?.includeDefaultRoots === false) continue;
  filesystem.config = config?.__jsExpr
    ? { __jsExpr: `({ ...(${config.__jsExpr}), includeDefaultRoots: false })` }
    : { ...config, includeDefaultRoots: false };
  patches.push({ id, config: row.config });
}
if (patches.length) process.stdout.write(stringifyEntryYaml(patches));
"""
    try:
        result = subprocess.run([node_executable(), "--input-type=module", "-e", script,
                                 str(Path(executable).resolve()), str(home), str(profile)],
                                capture_output=True, check=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        raise PlatformError("无法解析管理助手的原生 Preset；请检查已选择的 DSH 安装和 Profile。") from None
    original = overlay.read_bytes()
    base = original.partition(MANAGER_PRESET_PATCH_SECTION.encode())[0]
    replacement = base + (MANAGER_PRESET_PATCH_SECTION.encode() + result.stdout if result.stdout else b"")
    if replacement != original:
        replace_configuration_file(overlay, original, replacement, 0o600)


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
    declared = extension.get("entry") if isinstance(extension, dict) else None
    if declared is not None:
        if not isinstance(declared, str) or not declared or Path(declared).is_absolute():
            raise PlatformError("工作区扩展 entry 必须是数据根内的相对路径。")
        parts = Path(declared).parts
        if any(not part or part in (".", "..") or any(char in part for char in "\\:\x00") for part in parts):
            raise PlatformError("工作区扩展 entry 路径无效。")
        target = (asset_root() / declared).resolve()
        if not target.is_relative_to(asset_root().resolve()):
            raise PlatformError("工作区扩展 entry 超出数据根。")
        return target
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
        root = asset_root()
        if (not any(output.is_relative_to(path) for path in (workspace_local_path(root, "build-cache"), root / ".hep/state/mcp/build-cache"))
                or not (output / "plugin.js").is_file()):
            raise PlatformError(f"扩展 {extension['id']} 的编译制品不可用：{output}；请运行 prepare 或重新生成完整安装包。")
        return output
    command = [node_executable(), str(extension_entry(extension))]
    try:
        result = subprocess.run(command, env=runtime_environment(platform_home()),
                                capture_output=True, text=True, check=True, timeout=120)
        output = Path(result.stdout.strip()).resolve()
        root = asset_root()
        if not (output.is_relative_to(workspace_local_path(root, "build-cache")) or output.is_relative_to(root / ".hep/state/mcp/build-cache")):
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
    for name in ("index.js", "client.js", "mcp-manager.js", "platform-mcp-manager.js",
                 "hep-gateway.js", "hep-business-control.js", "hep-evaluation.js", "hep-assistant-tools.js",
                 "platform-database-browser.js"):
        path = PLUGIN / "lib" / name
        if not path.is_file():
            print(f"警告：缺少插件构建产物：{path}。", file=sys.stderr)
    path = WEB / "lib" / "platform-webserver.mjs"
    if not path.is_file():
        print(f"警告：缺少 Web 基址适配构建产物：{path}。", file=sys.stderr)
    for extension in ([] if applied else workspace_extensions()):
        if not (extension_output(extension, path_only=True, outputs=extension_outputs) / "plugin.js").is_file():
            print(f"警告：扩展 {extension['id']} 没有可用的编译产物。", file=sys.stderr)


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




def without_codex_patch(source):
    """移除已卸载插件的专属配置，原样保留其他插件及 YAML 标签。"""
    import yaml
    document = yaml.compose(source, Loader=yaml.SafeLoader)
    if not isinstance(document, yaml.SequenceNode):
        return source
    for row in reversed(document.value):
        if isinstance(row, yaml.MappingNode) and any(k.value == "id" and v.value == "llm-openai-codex" for k, v in row.value):
            source = source[:source.rfind("\n", 0, row.start_mark.index) + 1] + source[row.end_mark.index:]
    return source if source.strip() else "[]\n"


def uninstall_codex_connect(home):
    """清理平台管理助手 HOME 中的 Codex Connect 注册、安装与专属状态。"""
    profile = home / "profiles" / PROFILE_NAME
    manifest = profile / "package.json"
    if manifest.is_file():
        try:
            value = json.loads(manifest.read_text())
        except ValueError:
            raise PlatformError("原生 Profile 清单 JSON 格式无效；保留原配置，请先修复。") from None
        if not isinstance(value, dict):
            raise PlatformError("原生 Profile 清单必须是对象；保留原配置，请先修复。")
        dependencies = value.get("dependencies")
        native = value.get("dsh", {}).get("profile", {}) if isinstance(value.get("dsh"), dict) and isinstance(value["dsh"].get("profile"), dict) else {}
        # 仅迁移确实登记该插件的有效清单，不重写或纠正其他用户配置。
        if isinstance(dependencies, dict) and "dsh-codex-connect" in dependencies:
            dependencies.pop("dsh-codex-connect")
        elif not isinstance(native.get("bundles"), list) or "dsh-codex-connect" not in native["bundles"]:
            value = None
        if value is not None and isinstance(native.get("bundles"), list):
            native["bundles"] = [name for name in native["bundles"] if name != "dsh-codex-connect"]
        text = json.dumps(value, ensure_ascii=False, indent=2) + "\n"
        if value is not None and manifest.read_text() != text:
            manifest.write_text(text)
    patch = profile / "cordis.patch.yml"
    if patch.is_file():
        before = patch.read_text()
        after = without_codex_patch(before)
        if after != before:
            patch.write_text(after)
    lock = profile / "pnpm-lock.yaml"
    if lock.is_file():
        before = lock.read_text()
        after = re.sub(r"^      dsh-codex-connect:\n(?:^        .*\n)*", "", before, flags=re.M)
        after = re.sub(r"^  dsh-codex-connect@[^\n]*\n(?:(?:^    .*|^)\n)*", "", after, flags=re.M)
        if after != before:
            lock.write_text(after)
    modules = profile / "node_modules"
    for entry in [
        modules / "dsh-codex-connect",
        *modules.glob(".pnpm/dsh-codex-connect@*"),
        *(modules / ".bin").glob("dsh-codex-connect*"),
        home / ".openai-codex-auth.json",
        home / ".openai-codex-auth.json.v1-backup",
        home / ".openai-codex-trusted-origins.json",
        home / "dsh-codex-connect",
        home / "codex-connect-tasks",
    ]:
        if entry.is_symlink() or entry.is_file():
            entry.unlink()
        elif entry.is_dir():
            shutil.rmtree(entry)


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


def check_mcp_patch_owner(patch):
    if patch.is_symlink():
        raise PlatformError("原生 MCP Patch 是符号链接；保留原配置。")
    try:
        import yaml
    except ImportError:
        raise PlatformError("检查原生 MCP 配置需要 Python 依赖 PyYAML；请为启动器使用的 Python 安装 PyYAML 后重试。") from None
    try:
        document = yaml.compose(patch.read_text(encoding="utf-8"), Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise PlatformError("原生 MCP Patch YAML 格式无效；保留原配置，请先修复。") from None
    if document is None:
        return
    if not isinstance(document, yaml.SequenceNode):
        raise PlatformError("原生 MCP Patch 必须是 YAML 列表；保留原配置，请先修复。")
    for row in document.value:
        if isinstance(row, yaml.MappingNode) and any(
            isinstance(key, yaml.ScalarNode) and key.value == "id"
            and isinstance(value, yaml.ScalarNode) and value.value == "mcp-session-manager"
            for key, value in row.value
        ):
            raise PlatformError("原生 Patch 仍含 MCP 配置；请先运行 hep mcp migrate。")


def retired_mcp_source_paths(root):
    layout = json.loads((REPO / "platform/deploy/mcp-migration-layout.json").read_text(encoding="utf-8"))
    return root / layout["previousManager"], [root / path for path in layout["sidecars"].values()]


def prepare_mcp_configuration(profile):
    root = asset_root()
    canonical = root / "mcp/manager.json"
    if canonical.is_symlink() or canonical.parent.is_symlink():
        raise PlatformError("MCP 配置路径必须是实体路径。")
    check_mcp_patch_owner(profile / "cordis.patch.yml")
    initialized = not canonical.exists()
    if initialized:
        previous, sidecars = retired_mcp_source_paths(root)
        if previous.is_symlink() or previous.parent.is_symlink():
            raise PlatformError("MCP 配置路径必须是实体路径。")
        if previous.exists():
            raise PlatformError("MCP 管理文件仍在旧路径；请先运行 hep mcp migrate。")
        if any(path.exists() or path.is_symlink() for path in sidecars):
            raise PlatformError("仅有旧 MCP 凭据而无管理文件；请恢复旧配置后运行 hep mcp migrate。")
        create_mcp_json(canonical, {"schemaVersion": 2, "servers": [], "groups": [],
                                   "publicationAuth": {"bearerToken": ""}}, 0o600)
    created = canonical.read_bytes() if initialized else None
    try:
        prepare_mcp_catalog(root)
    except (PlatformError, OSError):
        if created is not None and canonical.is_file() and not canonical.is_symlink() and canonical.read_bytes() == created:
            canonical.unlink()
        raise


def prepare_mcp_catalog(root):
    result = subprocess.run([node_executable(), str(REPO / "platform/mcp-store-prepare.mts"),
                             str(root)], capture_output=True, text=True)
    if result.returncode != 0:
        raise PlatformError(result.stderr.strip() or "MCP 单文件配置准备失败。")


def configuration_file_signature(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def replace_configuration_file(path, original, replacement, mode, *, expected=None):
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            if expected is not None:
                staged = os.fstat(handle.fileno())
                if (staged.st_uid, staged.st_gid) != (expected.st_uid, expected.st_gid):
                    os.fchown(handle.fileno(), expected.st_uid, expected.st_gid)
            os.fchmod(handle.fileno(), mode)
            handle.write(replacement)
            handle.flush()
            os.fsync(handle.fileno())
        if original is None:
            try:
                os.link(temporary, path)
            except FileExistsError:
                raise PlatformError("配置在迁移期间发生修改；保留并行写入。") from None
        else:
            signature = configuration_file_signature(expected) if expected is not None else None
            if (path.is_symlink() or signature is not None and configuration_file_signature(path.lstat()) != signature
                    or path.read_bytes() != original
                    or signature is not None and configuration_file_signature(path.lstat()) != signature):
                raise PlatformError("配置在迁移期间发生修改；保留并行写入。")
            os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def shared_yaml_nodes(document):
    """PyYAML 的别名复用节点；修改共享值会改动其他设置。"""
    from yaml import MappingNode, SequenceNode

    seen = set()
    shared = set()

    def visit(node):
        if node in seen:
            shared.add(node)
            return
        seen.add(node)
        if isinstance(node, MappingNode):
            for key, value in node.value:
                visit(key)
                visit(value)
        elif isinstance(node, SequenceNode):
            for child in node.value:
                visit(child)

    visit(document)
    return shared


def native_model_patch_rows(document):
    from yaml import MappingNode, ScalarNode

    def literal(node):
        return node.value if isinstance(node, ScalarNode) and node.tag == "tag:yaml.org,2002:str" else None

    for row in document.value:
        if not isinstance(row, MappingNode):
            continue
        fields = {key.value: value for key, value in row.value if isinstance(key, ScalarNode)}
        if len(fields) != len(row.value) or "insert" in fields:
            continue
        if literal(fields.get("id")) != "llm-pi-ai":
            continue
        if "name" in fields and literal(fields["name"]) != "@deepseek-ai/dsh-llm-pi-ai":
            continue
        yield row, fields.get("config")


def model_key_scalar_edits(source, row, config, shared):
    from yaml import MappingNode, ScalarNode

    def lookup(node, name):
        if not isinstance(node, MappingNode):
            return None
        matches = [value for key, value in node.value if isinstance(key, ScalarNode) and key.value == name]
        return matches[0] if len(matches) == 1 else None

    providers = lookup(config, "providers")
    edits = []
    for provider, key in (("local-qwen", "LOCAL_LLM_API_KEY"), ("xiaomi-token-plan-cn", "XIAOMI_TOKEN_PLAN_CN_API_KEY")):
        entry = lookup(providers, provider)
        value = lookup(entry, "apiKeyEnv")
        if not isinstance(value, ScalarNode) or value.tag != "tag:yaml.org,2002:js":
            continue
        if any(node in shared for node in (row, config, providers, entry, value)):
            continue
        expression = (f"process.env.HEP_LLM_API_KEY_PROVIDER === '{provider}' && process.env.HEP_LLM_API_KEY_FILE "
                      f"? 'HEP_MANAGED_LLM_API_KEY' : '{key}'")
        start, end = value.start_mark.index, value.end_mark.index
        scalar = source[start:end]
        if value.value == expression and scalar.startswith("!!js ") and scalar[5:].lstrip().startswith(('"', "'")):
            edits.append((start, end, key))
    return edits


def native_model_reference_edits(source):
    """只定位旧管理 HOME 的两条模板表达式，保留原生 Patch 的其他字节。"""
    import yaml

    try:
        document = yaml.compose(source, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise PlatformError("原生 Profile Patch YAML 格式无效；保留原配置。") from None
    if not isinstance(document, yaml.SequenceNode):
        return []
    shared = shared_yaml_nodes(document)
    return [edit for row, config in native_model_patch_rows(document)
            for edit in model_key_scalar_edits(source, row, config, shared)]


def replace_native_model_patch(patch, original, replacement, snapshot):
    # 与 DSH ConfigEditor、PluginManager 共用原生 Profile 写入锁。
    lock = patch.parent / "package.json.lock"
    try:
        descriptor = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise PlatformError("原生 Profile 正在写入；保留原配置，请稍后重试。") from None
    with os.fdopen(descriptor, "w", encoding="ascii") as handle:
        owner = os.fstat(handle.fileno())
        try:
            os.fchmod(handle.fileno(), 0o600)
            handle.write(f"{os.getpid()}\n")
            handle.flush()
            replace_configuration_file(patch, original, replacement, stat.S_IMODE(snapshot.st_mode), expected=snapshot)
        finally:
            try:
                if os.path.samestat(lock.lstat(), owner):
                    lock.unlink(missing_ok=True)
            except FileNotFoundError:
                pass


def migrate_native_model_key_references(profile):
    patch = profile / "cordis.patch.yml"
    if profile.is_symlink() or patch.is_symlink() or not patch.is_file():
        return
    descriptor = os.open(patch, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as handle:
        snapshot = os.fstat(handle.fileno())
        if not stat.S_ISREG(snapshot.st_mode):
            return
        original = handle.read()
    if b"HEP_MANAGED_LLM_API_KEY" not in original:
        return
    source = original.decode("utf-8")
    edits = native_model_reference_edits(source)
    if edits:
        for start, end, key in sorted(edits, reverse=True):
            source = source[:start] + key + source[end:]
        replace_native_model_patch(patch, original, source.encode("utf-8"), snapshot)


def migrate_mcp_home(profile, dry_run=False):
    from deploy.mcp_home_migration import (
        check_native_mcp_plugin_identity, mcp_row_removed, native_mcp_patch_row,
        split_native_mcp_configuration,
    )

    root = asset_root()
    patch = profile / "cordis.patch.yml"
    if patch.is_symlink() or patch.parent.is_symlink():
        raise PlatformError("原生 MCP Patch 路径必须为实体路径。")
    if not patch.is_file():
        return {"status": "unchanged", "paths": []}
    original = patch.read_bytes()
    source = original.decode("utf-8")
    selected = native_mcp_patch_row(source)
    if selected is None:
        return {"status": "unchanged", "paths": []}
    row, fields = selected
    check_native_mcp_plugin_identity(profile, source, row, fields)
    public, private = split_native_mcp_configuration(source, fields)
    manager = root / "mcp/manager.json"
    previous, sidecars = retired_mcp_source_paths(root)
    existing = [manager, previous, *sidecars]
    if any(path.exists() or path.is_symlink() for path in existing):
        raise PlatformError("原生 HOME 与独立 MCP 配置或凭据并存；核对归属后再迁移，保留两侧文件。")
    entries = [str(manager.relative_to(root)), "profiles/harness-platform/cordis.patch.yml"]
    if dry_run:
        return {"status": "planned", "paths": entries}
    converted = subprocess.run([node_executable(), str(REPO / "platform/deploy/mcp-schema-migration.mts"), "--convert-home"],
                               input=json.dumps({"publicConfiguration": public, "credentials": private}),
                               capture_output=True, text=True)
    if converted.returncode != 0:
        raise PlatformError(converted.stderr.strip() or "原生 MCP 配置转换失败。")
    canonical = json.loads(converted.stdout)
    replacement = mcp_row_removed(source, row).encode("utf-8")
    mode = stat.S_IMODE(patch.stat().st_mode)
    receipt = publish_migrated_mcp_home(root, existing, patch, original, replacement, canonical, mode)
    return {"status": "applied", "paths": entries, "receipt": str(receipt)}


def mcp_runtime_snapshot(runtime):
    if runtime.is_symlink() or (runtime.exists() and not runtime.is_file()):
        raise PlatformError("MCP 运行视图必须是实体文件。")
    if not runtime.exists():
        return None, None
    return runtime.read_bytes(), stat.S_IMODE(runtime.stat().st_mode)


def restore_mcp_runtime(runtime, snapshot):
    previous, mode = snapshot
    current, _ = mcp_runtime_snapshot(runtime)
    if current == previous:
        return
    if previous is None:
        runtime.unlink()
    else:
        replace_configuration_file(runtime, current, previous, mode)


def publish_migrated_mcp_home(root, existing, patch, original, replacement, canonical, mode):
    manager = existing[0]
    local = workspace_local_path(root)
    runtime = root / ".hep/state/mcp/runtime/manager.json"
    for directory in (manager.parent, local, local / "mcp-migrations", runtime.parent.parent, runtime.parent):
        if directory.is_symlink() or directory.exists() and not directory.is_dir():
            raise PlatformError("MCP 迁移目录必须是实体目录。")
    lock = local / "mcp-migration.lock"
    local.mkdir(parents=True, exist_ok=True)
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise PlatformError("MCP 配置正在迁移，保留原配置并稍后重试。") from None
    try:
        if any(path.exists() or path.is_symlink() for path in existing):
            raise PlatformError("迁移来源在检查后发生变化；保留原配置，请重新核对。")
        runtime_before = mcp_runtime_snapshot(runtime)
        recovery_root = local / "mcp-migrations"
        recovery_root.mkdir(mode=0o700, exist_ok=True)
        recovery = Path(tempfile.mkdtemp(prefix="home-", dir=recovery_root))
        backup = recovery / "cordis.patch.yml"
        manager_bytes = None
        patched = False
        try:
            replace_configuration_file(backup, None, original, 0o600)
            create_mcp_json(manager, canonical, 0o600)
            manager_bytes = manager.read_bytes()
            replace_configuration_file(patch, original, replacement, mode)
            patched = True
            prepare_mcp_catalog(root)
            return recovery
        except (OSError, ValueError, PlatformError):
            try:
                if patched:
                    replace_configuration_file(patch, replacement, original, mode)
                    restore_mcp_runtime(runtime, runtime_before)
                if manager_bytes is not None:
                    if manager.is_symlink() or manager.read_bytes() != manager_bytes:
                        raise PlatformError("MCP 管理文件已由其他操作更新。")
                    manager.unlink()
            except (OSError, PlatformError) as recovery_error:
                raise PlatformError(f"MCP 配置恢复未完成；请核对恢复目录 {recovery}。") from recovery_error
            backup.unlink(missing_ok=True)
            recovery.rmdir()
            raise
    finally:
        lock.rmdir()


def link_bundle(profile):
    bundle = profile / "node_modules" / PLATFORM_BUNDLE_LINK
    bundle.parent.mkdir(parents=True, exist_ok=True)
    link_program_asset(bundle, PLUGIN, Path("platform/plugin"))


def host_value(value):
    try:
        address = ipaddress.IPv4Address(value)
        if address.is_multicast or str(address) == "255.255.255.255":
            raise ValueError()
        return str(address)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("监听地址必须是 IPv4 地址，例如 0.0.0.0、192.168.1.10 或 127.0.0.1。") from exc


def default_host():
    try:
        result = subprocess.run(["ip", "-j", "-4", "route", "get", "1.1.1.1"],
                                capture_output=True, text=True, check=True, timeout=5)
        address = host_value(json.loads(result.stdout)[0]["prefsrc"])
        if address == "0.0.0.0":
            raise ValueError()
        return address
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
        print(f"警告：缺少插件依赖锁：{PLUGIN / 'pnpm-lock.yaml'}。", file=sys.stderr)
    if offline:
        for directory in (PLUGIN, WEB):
            if not (directory / "node_modules").is_dir():
                print(f"警告：离线依赖目录不存在：{directory / 'node_modules'}；继续执行实际构建。", file=sys.stderr)
        print("离线模式：跳过 pnpm install，使用安装包内的 node_modules。", flush=True)
    else:
        # Web 基址适配的依赖在构建时按需安装；失败原因必须回传到启动器，不能只留一行笼统提示。
        print("安装插件依赖…", flush=True)
        build_command("插件依赖安装", [pnpm, "install", "--no-frozen-lockfile"], cwd=PLUGIN)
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


def native_pnpm_environment(pnpm, environment):
    tools = str(REPO / "platform/bin")
    path = (entry for entry in environment.get("PATH", "").split(os.pathsep) if entry and entry != tools)
    return {"HEP_PNPM": pnpm, "PATH": os.pathsep.join((tools, *path))}


def legacy_profile_store(profile):
    metadata = profile / "node_modules/.modules.yaml"
    if not metadata.is_file():
        return False
    import yaml
    try:
        value = yaml.safe_load(metadata.read_bytes())
    except yaml.YAMLError as error:
        raise PlatformError("无法读取管理助手 Profile 的 pnpm 模块元数据；请检查 .modules.yaml。") from error
    store = value.get("storeDir") if isinstance(value, dict) else None
    return isinstance(store, str) and Path(store).name == "v10"


def exchange_module_trees(active, replacement):
    # Node 和 Python 的常规 rename 都无法原子替换非空目录。
    import ctypes
    renameat2 = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if renameat2 is None:
        raise PlatformError("当前系统没有目录原子交换能力；平台 Profile 未更新。")
    cwd_fd, exchange = -100, 2  # Linux AT_FDCWD, RENAME_EXCHANGE
    if renameat2(cwd_fd, os.fsencode(active), cwd_fd, os.fsencode(replacement), exchange) != 0:
        raise PlatformError(f"管理助手 Profile 目录原子交换失败：{os.strerror(ctypes.get_errno())}；平台 Profile 未更新。")


def profile_pnpm_config(profile):
    return {name: (profile / name).read_bytes() for name in PROFILE_PNPM_CONFIG if (profile / name).is_file()}


def profile_process_alive(pid, grouped):
    try:
        os.kill(-pid if grouped else pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def ensure_native_profile_idle(profile):
    record = profile / ".plugin-manager/run.json"
    try:
        run = json.loads(record.read_bytes())
        pid = run["pid"]
        grouped = run["grouped"]
        if type(pid) is not int or not 0 < pid < 2**31 or not isinstance(grouped, bool):
            raise ValueError()
    except FileNotFoundError:
        return
    except (TypeError, KeyError, ValueError):
        raise PlatformError("无法确认原生插件安装已结束；请核对 Profile 的 .plugin-manager/run.json 后重试。") from None
    if profile_process_alive(pid, grouped):
        raise PlatformError(f"原生插件包管理操作仍在运行（PID {pid}）；请等操作结束后重试。")


def profile_migration_prefix(profile):
    return f".{profile.name}-hep-pnpm11-"


def owned_profile_migrations(profile):
    for path in profile.parent.glob(profile_migration_prefix(profile) + "*"):
        marker = path / PROFILE_MIGRATION_OWNER
        try:
            directory = path.lstat()
            owner_file = marker.lstat()
            if not (stat.S_ISDIR(directory.st_mode) and directory.st_uid == os.getuid()
                    and not directory.st_mode & 0o077 and stat.S_ISREG(owner_file.st_mode)
                    and owner_file.st_uid == os.getuid()):
                continue
            owner = json.loads(marker.read_bytes())
            pid = owner["pid"]
            if owner["profile"] == str(profile) and type(pid) is int and 0 < pid < 2**31:
                yield path, pid
        except (OSError, KeyError, TypeError, ValueError):
            continue


def ensure_relocatable_modules(staging, modules):
    for parent, directories, files in os.walk(modules):
        for name in (*directories, *files):
            entry = Path(parent) / name
            if not entry.is_symlink():
                continue
            target = Path(os.readlink(entry))
            destination = Path(os.path.abspath(entry.parent / target))
            if destination.is_relative_to(staging) and (target.is_absolute() or not destination.is_relative_to(modules)):
                raise PlatformError("暂存依赖包含不可搬移的本地链接；平台 Profile 未更新。")


def migrate_native_profile_store(profile, pnpm, offline):
    manifest_lock = profile / "package.json.lock"
    lock_owner = f"{os.getpid()}\n"
    if not manifest_lock.is_file() or manifest_lock.read_text(encoding="utf-8") != lock_owner:
        raise PlatformError("管理助手 Profile 迁移须取得原生 package.json 文件锁。")
    try:
        # 等待原生安装或另一同类迁移结束后，重新读取其提交结果。
        ensure_native_profile_idle(profile)
        for staging, owner in owned_profile_migrations(profile):
            if not profile_process_alive(owner, grouped=True):
                shutil.rmtree(staging)
        if not legacy_profile_store(profile):
            return
        modules = profile / "node_modules"
        lockfile = profile / "pnpm-lock.yaml"
        if modules.is_symlink() or not lockfile.is_file():
            raise PlatformError("管理助手 Profile 迁移需要本地 node_modules 目录和 pnpm-lock.yaml。")
        # 进程组的存活覆盖强杀后仍在写暂存目录的 pnpm 子进程。
        if os.getpgrp() != os.getpid():
            os.setpgid(0, 0)
        with tempfile.TemporaryDirectory(prefix=profile_migration_prefix(profile), dir=profile.parent,
                                         ignore_cleanup_errors=True) as temp:
            staging = Path(temp)
            (staging / PROFILE_MIGRATION_OWNER).write_text(json.dumps({"profile": str(profile), "pid": os.getpid()}))
            inputs = profile_pnpm_config(profile)
            for name, data in inputs.items():
                (staging / name).write_bytes(data)
            env = {**os.environ, **native_pnpm_environment(pnpm, os.environ),
                   "npm_config_manage_package_manager_versions": "false"}
            build_command("管理助手 Profile pnpm 存储迁移", [pnpm, "install", "--frozen-lockfile"]
                          + (["--offline"] if offline else []), cwd=staging, env=env)
            staged_modules = staging / "node_modules"
            try:
                metadata = json.loads((staged_modules / ".modules.yaml").read_bytes())
            except (OSError, ValueError):
                raise PlatformError("暂存 Profile 缺少有效的 pnpm 11 模块元数据；平台 Profile 未更新。") from None
            store = metadata.get("storeDir", "") if isinstance(metadata, dict) else ""
            if not (isinstance(store, str) and Path(store).is_absolute() and Path(store).name == "v11"
                    and not Path(store).resolve().is_relative_to(staging)
                    and str(metadata.get("packageManager", "")).startswith("pnpm@11.")
                    and metadata.get("virtualStoreDir") == ".pnpm"):
                raise PlatformError("暂存 Profile 的 pnpm 存储布局不能迁移；平台 Profile 未更新。")
            if profile_pnpm_config(profile) != inputs or profile_pnpm_config(staging) != inputs:
                raise PlatformError("管理助手 Profile 的 pnpm 输入发生变化；请重试准备。")
            ensure_relocatable_modules(staging, staged_modules)
            current_bundle = modules / PLATFORM_BUNDLE_LINK
            if current_bundle.is_symlink():
                target = staged_modules / PLATFORM_BUNDLE_LINK
                target.parent.mkdir(parents=True, exist_ok=True)
                target.symlink_to(os.readlink(current_bundle), target_is_directory=True)
            elif current_bundle.exists():
                raise PlatformError("原平台插件路径已被文件或目录占用；平台 Profile 未更新。")
            link_bundle(staging)
            exchange_module_trees(modules, staged_modules)
        print("管理助手 Profile 的 pnpm 存储已从 v10 迁移到 v11。", flush=True)
    finally:
        # execve 后 PID 保持不变，按原生文件锁协议释放本次锁。
        if manifest_lock.is_file() and manifest_lock.read_text(encoding="utf-8") == lock_owner:
            manifest_lock.unlink()


def upgrade_legacy_profile(profile, executable, pnpm, offline):
    has_pnpm_v10_store = legacy_profile_store(profile)
    if not has_pnpm_v10_store and not next(owned_profile_migrations(profile), None):
        return False
    if not pnpm:
        raise PlatformError("旧版管理助手 Profile 迁移缺少锁定的 pnpm；请运行 ./platform/dsh-platform prepare。")
    command = [node_executable(), str(REPO / "platform/native-profile-store.mts"), executable,
               sys.executable, __file__, str(profile), pnpm] + (["--offline"] if offline else [])
    result = build_command("管理助手 Profile 迁移", command)
    print(result.stdout, end="", flush=True)
    return has_pnpm_v10_store


def prepare(home, offline=False, use_prebuilt=False, build_only=False, native_pnpm=None):
    if use_prebuilt and build_only:
        raise PlatformError("--use-prebuilt 和 --build-only 不能同时使用。")
    if offline:
        os.environ["HEP_OFFLINE"] = "1"
    if build_only:
        build_artifacts(home, offline)
        return
    check_workspace()
    executable, version = runtime_dsh(home)
    profile = home / "profiles" / PROFILE_NAME
    migrated = upgrade_legacy_profile(profile, executable, native_pnpm, offline)
    uninstall_codex_connect(home)
    if (REPO / "platform/mcp/lfx/requirements.txt").is_file():
        build_command("LFX 运行环境准备", [node_executable(), str(REPO / "platform/deploy/cli.mts"),
                      "lfx-prepare", "--program-root", str(REPO)] + (["--offline"] if offline else []))
    versioned = repository_home(home)
    # 先核对并准备原生 Profile 的依赖，扩展装载路径在制品就绪后填写。
    rendered = rendered_profile(include_extensions=False)
    manifest = profile / "package.json"
    if not versioned and not migrated:
        rendered["package.json"] = merged_profile_manifest(
            manifest.read_text(encoding="utf-8") if manifest.exists() else rendered["package.json"],
            rendered["package.json"],
        )
    if versioned:
        if offline:
            print("离线模式：使用已安装的 Profile 依赖。", flush=True)
        elif not migrated:
            pnpm = native_pnpm or os.environ.get("HEP_PNPM") or shutil.which("pnpm")
            if not pnpm:
                raise PlatformError("PATH 中没有 pnpm；请先安装插件构建工具。")
            print("安装管理助手 Profile 依赖…", flush=True)
            environment = {**runtime_environment(home), **native_pnpm_environment(pnpm, os.environ),
                           "npm_config_manage_package_manager_versions": "false"}
            lock_mode = "--frozen-lockfile" if (profile / "pnpm-lock.yaml").is_file() else "--no-frozen-lockfile"
            build_command("管理助手 Profile 依赖安装", [pnpm, "install", lock_mode],
                          cwd=profile, env=environment)
    installation = workspace_local_path(REPO, "installation.json")
    manifest = json.loads(installation.read_text(encoding="utf-8")) if installation.is_file() else {}
    data_generation = None
    if use_prebuilt:
        extension_outputs = manifest.get("extensions", [])
        components = workspace_local_path(REPO, "applied-components.json")
        if manifest.get("workspace") and components.is_file():
            result = subprocess.run([node_executable(), str(REPO / "platform/deploy/cli.mts"),
                                     "validate-component-extensions", "--program-root", str(REPO),
                                     "--data-root", str(asset_root())], text=True, stdout=subprocess.PIPE)
            if result.returncode != 0:
                raise PlatformError("已应用的数据扩展制品校验失败。")
            data = json.loads(result.stdout)
            if data is not None:
                extension_outputs = data["extensions"]
                data_generation = data["generation"]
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
    # 先核对 Profile 与 MCP 登记，再重建 bundle 链接。
    prepare_mcp_configuration(profile)
    migrate_native_model_key_references(profile)
    link_bundle(profile)
    if versioned or migrated:
        rendered = {PLATFORM_PATCH: rendered[PLATFORM_PATCH]}
    for name, content in rendered.items():
        (profile / name).write_text(content, encoding="utf-8")
    apply_manager_preset_skill_scope(home, executable)
    inputs = [REPO / "runtime/adapters/dsh-container/source.lock.json",
              REPO / "platform/plugin/pnpm-lock.yaml", REPO / "platform/profile/package.json"]
    sources = {"schemaVersion": 1, "dshVersion": version, "extensions": extension_outputs,
               "inputs": {str(path.relative_to(REPO)): hashlib.sha256(path.read_bytes()).hexdigest()
                          for path in inputs if path.is_file()},
               "overlaySha256": hashlib.sha256((profile / PLATFORM_PATCH).read_bytes()).hexdigest()}
    (profile / "harness-platform.sources.json").write_text(json.dumps(sources, indent=2) + "\n", encoding="utf-8")
    synchronize_runtime_image_references(home)
    if manifest.get("workspace") and manifest.get("data"):
        write_applied_platform(extension_outputs, data_generation)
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


def initialize_login_account():
    node = node_executable()
    if not node:
        raise PlatformError("初始化本地平台账号需要 Node.js 24.9 或更新版本。")
    try:
        subprocess.run([node, str(REPO / "platform/bootstrap/server.ts"), "--initialize-account",
                        str(asset_root())], capture_output=True, text=True, check=True, timeout=15)
    except subprocess.CalledProcessError as error:
        raise PlatformError(error.stderr.strip() or "无法初始化本地平台账号，请检查数据目录权限。") from None
    except (OSError, subprocess.TimeoutExpired):
        raise PlatformError("无法初始化本地平台账号，请检查 Node.js 与数据目录权限。") from None


def initialize_from_browser(host, port):
    check_port(host, port)
    with tempfile.TemporaryDirectory(prefix="harness-platform-initialize-") as temporary:
        result_file = Path(temporary) / "result.json"
        access_file = Path(temporary) / "access-url"
        token = secrets.token_urlsafe(32)
        access_host = default_host() if host == "0.0.0.0" else host
        url = f"http://{access_host}:{port}/hep/?bootstrap={token}"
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
        os.environ.update(HEP_DATA_ROOT=selected, HARNESS_ASSET_ROOT=selected)
        asset_root.cache_clear()


def use_pnpm_prepared_by_browser():
    # 浏览器内的 prepare 可能刚安装锁定的 pnpm，重新发现它后再接续原生 DSH。
    script = """
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.argv[1];
const { nativePlatformRuntimeEnvironment } = await import(pathToFileURL(join(root, 'platform/lifecycle.mts')));
try { process.stdout.write((await nativePlatformRuntimeEnvironment(root)).HEP_PNPM); }
catch (error) { console.error(error.message); process.exitCode = 1; }
"""
    try:
        result = subprocess.run([node_executable(), "--input-type=module", "-e", script, str(REPO)],
                                capture_output=True, text=True, timeout=20)
    except subprocess.TimeoutExpired:
        raise PlatformError("初始化完成后检查原生 DSH 锁定的 pnpm 超时。") from None
    if result.returncode or not result.stdout:
        raise PlatformError(result.stderr.strip() or "初始化完成后未找到原生 DSH 锁定的 pnpm。")
    os.environ.update(native_pnpm_environment(result.stdout, os.environ))


def start(home, host, port, dry_run, public_url=None, applied=False):
    boot = applied_platform()
    state = {"ready": True} if boot or applied or (asset_root() / "workspace.json").is_file() else bootstrap_state()
    if not state["ready"]:
        host = host or default_host()
        if dry_run:
            print(json.dumps({"mode": "initialization", "asset_root": str(asset_root()),
                              "base_url": f"http://{'127.0.0.1' if host == '0.0.0.0' else host}:{port}/hep/",
                              "public_url": public_url, "host": host, "port": port,
                              "checks": state["checks"]}, ensure_ascii=False, indent=2))
            return
        initialize_from_browser(host, port)
        home = platform_home()
    workspace = boot["workspace"] if boot else check_workspace()
    # systemd 先通过预检再启动子进程。正式启动仍执行原生 CLI 版本探测。
    executable, version = runtime_dsh(home, applied_preflight=applied and dry_run)
    if not state["ready"]:
        use_pnpm_prepared_by_browser()
    profile = home / "profiles" / PROFILE_NAME
    # 启动直接使用现场 Profile 和编译产物，源码、配置及依赖记录的调整不作门禁。
    check_artifacts(applied=True)
    host = host or default_host()
    if host == "0.0.0.0" and not public_url:
        public_url = f"http://{default_host()}:{port}{base_path(boot)}"
    if not dry_run:
        check_port(host, port)
        initialize_login_account()
    # Launcher 选项必须先于 Web app 选项，否则 DSH 会将其透传给 Web。
    command = [executable, "--profile", PROFILE_NAME, "--patch", str(profile / PLATFORM_PATCH)]
    if host == "0.0.0.0":
        # 原生 Web CLI 拒绝通配地址；由平台 WebServer 的配置层承接显式监听请求。
        command.extend(["--patch", str(REPO / "platform/profile/listen-all.patch.yml")])
    else:
        command.extend(["--host", host])
    command.extend(["--port", str(port), "--no-open"])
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
            "base_url": f"http://{'127.0.0.1' if host == '0.0.0.0' else host}:{port}{base_path(boot)}",
            "public_url": public_url or f"http://{host}:{port}{base_path(boot)}",
            "host": host, "port": port, "command": command,
        }, ensure_ascii=False, indent=2))
        return
    uninstall_codex_connect(home)
    migrate_native_model_key_references(profile)
    apply_manager_preset_skill_scope(home, executable)
    print(f"平台地址：{public_url or f'http://{host}:{port}{base_path(boot)}'}（打开页面登录）", flush=True)
    print("平台运行中；使用 dsh-platform stop 停止，重启复用同一平台 HOME。", flush=True)
    os.chdir(boot["managerWorkspaceRoot"] if boot else manager_workspace_root())
    os.execvpe(executable, command, {**native_home_environment(home, boot),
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
    prepare_parser.add_argument("--offline", action="store_true", help="复用已安装依赖，旧版 Profile 从本地缓存迁移")
    prepare_parser.add_argument("--native-pnpm", help=argparse.SUPPRESS)
    preparation = prepare_parser.add_mutually_exclusive_group()
    preparation.add_argument("--build-only", action="store_true", help="仅构建平台及已声明扩展的制品，不修改 Profile 或运行配置")
    preparation.add_argument("--use-prebuilt", action="store_true", help="使用已有编译产物，只准备运行依赖、Profile 与链接")
    migrate = commands.add_parser("migrate-mcp-home", help=argparse.SUPPRESS)
    migrate.add_argument("--dry-run", action="store_true")
    native_store = commands.add_parser("migrate-native-profile-store", help=argparse.SUPPRESS)
    native_store.add_argument("profile", type=Path)
    native_store.add_argument("pnpm")
    native_store.add_argument("--offline", action="store_true")
    start_parser = commands.add_parser("start", help="使用全局 DSH 前台启动平台")
    start_parser.add_argument("--port", type=port_value, help="监听端口，默认读取平台安装配置")
    start_parser.add_argument("--host", type=host_value, help="监听 IPv4，默认选择本机局域网地址")
    start_parser.add_argument("--public-url", help="公开访问入口，与本机监听地址分开")
    start_parser.add_argument("--applied", action="store_true", help=argparse.SUPPRESS)
    start_parser.add_argument("--dry-run", action="store_true", help="只读检查并预览启动参数")
    args = parser.parse_args()
    try:
        if args.command == "migrate-native-profile-store":
            migrate_native_profile_store(args.profile, args.pnpm, args.offline)
            return 0
        home = platform_home()
        if args.command == "prepare":
            prepare(home, offline=args.offline, use_prebuilt=args.use_prebuilt, build_only=args.build_only,
                    native_pnpm=args.native_pnpm)
        elif args.command == "migrate-mcp-home":
            print(json.dumps(migrate_mcp_home(home / "profiles" / PROFILE_NAME, args.dry_run), ensure_ascii=False))
        else:
            port = args.port
            if port is None:
                result = subprocess.run([node_executable(), str(REPO / "platform/env/cli.mts"),
                                         "defaults", "--program-root", str(REPO), "--json"], capture_output=True, text=True, timeout=10)
                if result.returncode != 0:
                    raise PlatformError("无法读取平台默认监听端口，请运行 hep config lint 校验。")
                port = json.loads(result.stdout)["platformPort"]
            start(home, args.host, port, args.dry_run, args.public_url, args.applied)
    except (PlatformError, OSError, ValueError) as exc:
        print(f"dsh-platform: {exc}", file=sys.stderr)
        return 78
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
