#!/usr/bin/env python3
"""将 business-agents 来源解析为 DSH 运行合同。

旧 Experiment/Candidate 资产已经从当前数据工作区移除，运行时不再提供
兼容读取或路径回退。历史来源必须在上游迁移后改写为 ``business:``。
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

from workspace_paths import PROGRAM_ROOT, asset_root, business_source_identity, workspace_id, workspace_local_path


ADAPTER = Path(__file__).resolve().parent
REPO = asset_root()
LOCK = ADAPTER / "source.lock.json"


def selected_workspace_image(repo: Path) -> dict:
    """读取新实例与评测共用的数据根 Runtime 选择。"""
    path = workspace_local_path(repo, "runtime-images", "registry.json")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        selected = value.get("selected") if isinstance(value, dict) else None
        if not isinstance(selected, dict):
            return {}
        if value.get("schemaVersion") != 1:
            print(f"dsh-dev warning: Runtime 镜像登记版本为 {value.get('schemaVersion')}，继续读取所选镜像。", file=sys.stderr)
        tag, image_id, fingerprint = (selected.get("tag"), selected.get("id"), selected.get("fingerprint"))
        arch = selected.get("arch")
        if not image_id and not tag:
            raise ValueError("selected 没有镜像引用")
        if arch not in ("amd64", "arm64"):
            print(f"dsh-dev warning: Runtime 镜像架构记录未识别：{arch}，继续使用所选镜像。", file=sys.stderr)
        return {"local_image_tag": tag or image_id, "image_id": image_id, "build_fingerprint": fingerprint, "workspace_default": True,
                "platform": f"linux/{arch}"}
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, TypeError) as error:
        print(f"dsh-dev warning: Runtime 镜像默认登记不可用（{path}: {error}），沿用来源默认镜像", file=sys.stderr)
        return {}


def effective_node():
    """Use the activated runtime instead of an arbitrary host Node."""
    for value in (os.environ.get("HEP_NODE"), os.environ.get("HARNESS_NODE")):
        if not value:
            continue
        resolved = shutil.which(value) if "/" not in value else value
        if not resolved or not os.access(resolved, os.X_OK):
            raise ValueError(f"环境变量指定的 Node.js 不可执行：{value}")
        return resolved
    resolved = shutil.which("node")
    if not resolved:
        raise ValueError("无法找到已生效的 Node.js；请先加载 platform/tool-env.sh，或设置 HEP_NODE。")
    return resolved
DEFAULT_SOURCE = ""
NAME = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
_EXPERIMENT_BASE = r"^(?!VAR-.*-[0-9]{3}-[mf]-r[0-9a-f]{12}$)(?:EXP|VAR)-([a-z0-9]+(?:-[a-z0-9]+)*)-[0-9]{3}"
# 解析器保留历史格式；新建与仓库校验另按 NEW_EXPERIMENT 和固定兼容集合判断。
EXPERIMENT = re.compile(_EXPERIMENT_BASE + r"(?:-[mf]-r[0-9a-f]{12}|(?:-r[0-9a-f]{12})?)$")
NEW_EXPERIMENT = re.compile(_EXPERIMENT_BASE + r"(?:-[mf])?-r[0-9a-f]{12}$")
# d89ad8b 生效前的 14 个身份；013/020 是之后误建并已入库的历史违规，保留原始身份。
# 不按“已经存在/已经提交”自动扩展，避免新无后缀 Experiment 再次被当作旧版放行。
LEGACY_EXPERIMENT_IDS = frozenset(
    {f"EXP-security-operations-expert-{number:03d}" for number in range(1, 13)}
    | {"EXP-test01-001", "EXP-test01-002",
       "EXP-security-operations-expert-013", "EXP-security-operations-expert-020"}
)
RELEASE_NAME = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*-v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$")
ROLES = ("subject", "scoring")
# evaluation.md 是判分材料：评分角色可读，被测角色不可读。
GRADING_ROLES = ("scoring",)
CONTAINER_WORKSPACE = "/work/harness/workspace"
CONTAINER_NATIVE_TASK = "/work/task"
CONTAINER_DSH_HOME = "/var/lib/dsh"
CONTAINER_REFERENCE = "/work/reference"
CONTAINER_EVAL_INPUT = "/work/eval-input"
IMAGE_LABEL_KEY = "org.harness-engineering-platform.dsh.image-build-fingerprint"
# source_contract.py 只在宿主读取来源，不进入镜像；路径/目录调整不能改变 Runtime 镜像身份。
IMAGE_ARCHITECTURES = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}


def image_platform() -> str:
    """将受支持的 Linux 宿主架构映射为 Docker 平台名。"""
    system = platform.system()
    machine = platform.machine()
    architecture = IMAGE_ARCHITECTURES.get(machine.lower())
    if system != "Linux" or architecture is None:
        raise ValueError(f"unsupported DSH image host: {system}/{machine}; expected Linux amd64 or arm64")
    return f"linux/{architecture}"


def _node_image_identity(platform_name=None, *, lock_path=LOCK, adapter=ADAPTER, runtime_role="standalone",
                         lock=None, digests=False, timeout=20):
    """旧评测工具复用 Node 镜像事实源。"""
    arguments = [effective_node(), str(ADAPTER / "image-identity.mts"), "--adapter", str(adapter),
                 "--lock-path", str(lock_path), "--runtime-role", runtime_role]
    if digests:
        arguments.append("--image-input-digests")
    else:
        arguments.extend(("--image-metadata", "--image-identity-for", platform_name or image_platform(), "--lock-stdin"))
    checked = subprocess.run(arguments, input=json.dumps(lock), text=True, capture_output=True, timeout=timeout)
    if checked.stderr:
        print(checked.stderr.rstrip(), file=sys.stderr)
    if checked.returncode:
        raise ValueError(checked.stderr.strip() or "Node 镜像信息不可读取")
    return json.loads(checked.stdout)


def image_build_input_digests(*, lock_path: Path = LOCK, adapter: Path = ADAPTER, runtime_role: str = "standalone") -> dict[str, str]:
    return _node_image_identity(lock_path=lock_path, adapter=adapter, runtime_role=runtime_role, digests=True)


def image_build_fingerprint(lock: dict, *, image_platform_name: str | None = None,
                            lock_path: Path = LOCK, adapter: Path = ADAPTER, runtime_role: str = "standalone") -> str:
    return _node_image_identity(image_platform_name, lock_path=lock_path, adapter=adapter,
                                runtime_role=runtime_role, lock=lock)["build_fingerprint"]


def standard_runtime_image(lock: dict, *, lock_path: Path = LOCK, image_platform_name: str | None = None,
                           runtime_role: str = "standalone", timeout: float = 20) -> dict:
    return _node_image_identity(image_platform_name, lock_path=lock_path, runtime_role=runtime_role, lock=lock, timeout=timeout)


def locked_runtime_image(lock_path: Path = LOCK, *, timeout: float = 20) -> dict:
    return standard_runtime_image(_read_source_lock(lock_path), lock_path=lock_path, timeout=timeout)


def strict_json(path: Path, max_bytes: int = 1024 * 1024) -> dict:
    if path.stat().st_size > max_bytes:
        raise ValueError(f"oversized contract: {path.name}")

    def unique_pairs(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"duplicate key in {path.name}: {key}")
            result[key] = value
        return result

    with path.open(encoding="utf-8") as stream:
        value = json.load(stream, object_pairs_hook=unique_pairs)
    if not isinstance(value, dict):
        raise ValueError(f"contract must be an object: {path.name}")
    return value


def safe_relative(value: str) -> Path:
    if not isinstance(value, str) or "\\" in value:
        raise ValueError("source path must be a POSIX relative string")
    path = Path(value)
    if not value or path.is_absolute() or path.as_posix() != value \
            or any(part in ("", ".", "..") for part in path.parts):
        raise ValueError(f"unsafe relative path: {value}")
    return path


def real_file_below(root: Path, relative: Path) -> bool:
    """拒绝路径任一层的链接，不只检查最终文件名。"""
    current = root
    for part in relative.parts:
        current = current / part
        try:
            info = current.lstat()
        except OSError:
            return False
        if stat.S_ISLNK(info.st_mode):
            return False
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1


def _agent_asset_roots(repo: Path, agent_id: str) -> dict:
    """Agent 当前评测事实源根；缺失时不伪造空目录。"""
    candidates = []
    explicit = os.environ.get("HARNESS_BUSINESS_AGENTS_ROOT")
    if explicit:
        candidates.append(Path(explicit).expanduser().resolve())
    config = repo / "config" / "repositories.json"
    try:
        value = json.loads(config.read_text(encoding="utf-8"))
        entry = next((item for item in value.get("repositories", []) if item.get("id") == "business-agents"), None)
        if isinstance(entry, dict) and isinstance(entry.get("path"), str):
            candidates.append((repo / entry["path"]).resolve())
    except (OSError, ValueError, TypeError):
        pass
    for base in candidates:
        agent_dir = base / "agents" / agent_id
        if agent_dir.is_dir() and not agent_dir.is_symlink() and real_file_below(agent_dir, Path("evaluation.md")):
            return {"reference_root": str(agent_dir), "business_root": str(base)}
    # 配置缺失时必须失败关闭；不能把 data 根或 sibling 目录猜成业务来源。
    return {"reference_root": None, "business_root": None}


def _business_contract(
    item: dict,
    *,
    repo: Path,
    lock_path: Path,
    profile_manifest: Path,
    require_assets: bool,
    business_root: Path,
) -> dict:
    agent, variant, revision = business_source_identity(item["source_id"])
    main_root = Path("agents") / agent
    source_path = main_root / "variants" / variant if variant else main_root
    if item["agent_id"] != agent or item.get("variant_id") != variant or safe_relative(item.get("source_path", source_path.as_posix())) != source_path:
        raise ValueError("来源工具返回的业务 Harness 身份与目录不一致")
    if variant and item.get("source_commit") != revision:
        raise ValueError("变体 Git 提交与业务来源身份不一致")
    expected = (source_path if variant and not revision else main_root) / "dsh"
    if safe_relative(item["candidate_root"]) != expected:
        raise ValueError("candidate root does not belong to selected business agent")
    for key in ("patch", "preset"):
        safe_relative(item[key])
    if item["guard"] is not None:
        safe_relative(item["guard"])
    root = business_root / expected
    profile = item["profile"]
    if profile not in {"web", "sdk"}:
        raise ValueError("only the DSH web and sdk profiles are supported")
    native = item.get("harness_schema_version") == "2.0"
    profile_path = Path("profiles") / profile
    bundle_path = profile_path / "harness-bundle"
    presets = bundle_path / "presets" if native else Path("presets")
    plugins = bundle_path / "plugins" if native else Path("managed")
    patch_root = bundle_path if native else plugins
    runtime = item.get("harness_runtime") or {}
    workspace = root.parent / "project" if native else root / "workspace"
    container_bundle = f"{CONTAINER_DSH_HOME}/{bundle_path.as_posix()}"
    container_presets = f"{container_bundle}/presets" if native else "/opt/dsh-presets"
    container_plugins = f"{container_bundle}/plugins" if native else "/opt/dsh-managed"
    container_patch = f"{container_bundle}/{item['patch']}" if native else f"/opt/dsh-managed/{item['patch']}"
    if require_assets:
        for parent in (business_root / Path(*expected.parts[:depth]) for depth in range(1, len(expected.parts) + 1)):
            if parent.is_symlink() or not parent.is_dir():
                raise ValueError(f"missing or symlinked source ancestor: {parent}")
        directories = (root / presets,) if native else (workspace, root / presets, root / plugins)
        for directory in directories:
            if directory.is_symlink() or not directory.is_dir():
                raise ValueError(f"missing or symlinked source directory: {directory}")
        for key, folder in (("patch", patch_root), ("preset", presets), ("guard", plugins)):
            if key == "guard" and item[key] is None:
                continue
            relative = safe_relative(item[key])
            if not real_file_below(root, folder / relative):
                raise ValueError(f"missing or unsafe source file: {key}")
        if native:
            for relative in (Path("AGENTS.md"), profile_path / "package.json", profile_path / "cordis.patch.yml",
                             bundle_path / "package.json"):
                if not real_file_below(root, relative):
                    raise ValueError(f"missing or unsafe native HOME file: {relative}")
            for name in ("workspace", "managed", "presets"):
                if (root / name).exists() or (root / name).is_symlink():
                    raise ValueError(f"legacy directory in native HOME: {name}")
            bundle = strict_json(root / bundle_path / "package.json")
            manifest = strict_json(profile_manifest)
            profile_dsh = manifest.get("dsh")
            bundle_dsh = bundle.get("dsh")
            profile_config = profile_dsh.get("profile") if isinstance(profile_dsh, dict) else None
            bundle_config = bundle_dsh.get("bundle") if isinstance(bundle_dsh, dict) else None
            configured = profile_config.get("bundles") if isinstance(profile_config, dict) else None
            dependencies = manifest.get("dependencies")
            name = bundle.get("name")
            if not isinstance(name, str) or not re.fullmatch(r"(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*", name) \
                    or not isinstance(dependencies, dict) or dependencies.get(name) != "link:./harness-bundle" \
                    or not isinstance(configured, list) or configured.count(name) != 1 \
                    or not isinstance(bundle_config, dict) or bundle_config.get("patch") != "./cordis.patch.yml":
                raise ValueError("native Profile must select its local Harness Bundle exactly once")
    for key in ("config_markers", "required_env_names", "optional_env_names"):
        values = item.get(key, [])
        if not isinstance(values, list) or (key == "config_markers" and not values) \
                or any(not isinstance(value, str) or not value for value in values):
            raise ValueError(f"invalid {key}")
        if len(values) != len(set(values)):
            raise ValueError(f"duplicate {key}")
    optional_env_names = item.get("optional_env_names", [])
    if set(item["required_env_names"]) & set(optional_env_names):
        raise ValueError("environment name cannot be both required and optional")
    for name in item["required_env_names"] + optional_env_names:
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*", name):
            raise ValueError("invalid environment name")
    # preset_id 是运行时组合身份，agent_id 是业务 Agent 身份；两者允许不同。
    # 实际装载一致性由候选 harness.yaml 与基础 patch 默认值的一致性检查保证。
    declared_preset = preset_id(item["preset"])
    image = locked_runtime_image(lock_path)
    contract = {
        "schema_version": "2.1",
        "source_kind": "business",
        "source_id": item["source_id"],
        "experiment_id": item["agent_id"],
        "agent_id": item["agent_id"],
        "source_path": source_path.as_posix(),
        **({"variant_id": variant} if variant else {}),
        "candidate_root": str(root),
        "experiment_root": str(root.parent),
        "workspace": str(workspace),
        "presets": str(root / presets),
        "managed": str(root / plugins),
        "profile": item["profile"],
        "profile_manifest": str(profile_manifest),
        "runtime_lock": str(lock_path),
        "program_root": str(PROGRAM_ROOT),
        "asset_root": str(repo),
        "workspace_id": workspace_id(repo),
        "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml",
        "patch": container_patch,
        "preset": f"{container_presets}/{item['preset']}",
        "preset_id": declared_preset,
        "guard": f"{container_plugins}/{item['guard']}" if item["guard"] else None,
        "config_markers": item["config_markers"],
        "required_env_names": item["required_env_names"],
        "optional_env_names": optional_env_names,
        "environment_defaults": item.get("environment_defaults", {}),
        "image": image,
    }
    if native:
        selected = [Path("AGENTS.md"), bundle_path]
        for relative in (Path("skills"), Path("references")):
            directory = root / relative
            if directory.is_symlink() or directory.exists() and not directory.is_dir():
                raise ValueError(f"unsafe native HOME directory: {relative}")
            if directory.is_dir():
                selected.append(relative)
        contract["native_home"] = {
            "bundle": container_bundle,
            "patch_host": str(root / patch_root / item["patch"]),
            "profile_seed": str(root / profile_path / "cordis.patch.yml"),
            "mounts": [{"source": str(root / relative), "target": f"{CONTAINER_DSH_HOME}/{relative.as_posix()}"}
                       for relative in selected],
        }
    if item.get("harness_runtime"):
        candidate = root.parent
        if require_assets:
            for file in [*runtime["preset_files"].values(), *runtime["role_instructions"].values()]:
                if not real_file_below(candidate, safe_relative(file)):
                    raise ValueError("missing or unsafe Harness runtime asset")
            if runtime.get("project_workspace"):
                project = candidate / safe_relative(runtime["project_workspace"]["path"])
                if project.is_symlink() or not project.is_dir() or project.resolve() != project:
                    raise ValueError("project workspace seed must be a plain Candidate directory")
        contract["harness_runtime"] = runtime
        contract["candidate_source_root"] = str(candidate)
        # 受管 Web 路径由启动阶段决定；源解析只给 SDK 保留显式种子的 cwd。
        if item["profile"] == "sdk" and runtime.get("project_workspace"):
            contract["workspace_path"] = "/work/project"
    contract.update(_agent_asset_roots(repo, item["agent_id"]))
    contract.update({"reference_root": str(root.parent), "candidate_source_root": str(root.parent),
                     "business_repository": item["business_repository"]})
    if item.get("source_commit"):
        contract.update({"source_ref": "git:" + item["source_commit"], "source_tag": item.get("tag"),
                         "source_snapshot_root": str(business_root)})
    return contract


def preset_id(preset_relative: str) -> str:
    """从来源声明的 preset 相对路径取 preset ID，避免在通用适配层硬编码业务 Agent 名。"""
    parts = safe_relative(preset_relative).parts
    if len(parts) < 2:
        raise ValueError("preset 必须声明为 <preset-id>/<file>，以便确定运行目标身份")
    return parts[0]


def _resolve_business(source_id: str, *, repo: Path, lock_path: Path, require_assets: bool) -> dict:
    command = [effective_node(), str(ADAPTER / "version-source.mts"), str(repo), source_id]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ValueError("版本来源读取未完成，请核对运行环境后重试") from error
    if result.returncode:
        raise ValueError(result.stderr.strip() or "版本装载声明读取失败")
    item = json.loads(result.stdout)
    if item.get("source_kind") != "business":
        raise ValueError("来源工具未返回业务 Harness 合同")
    business_root = Path(item["repository_root"])
    agent_root = safe_relative(item["candidate_root"]).parent
    profile_manifest = ADAPTER / "verification-home-controls" / f"{item['profile']}-profile.package.json"
    if "profile_manifest" in item:
        relative = safe_relative(item["profile_manifest"])
        expected = (f"dsh/profiles/{item['profile']}/package.json" if item.get("harness_schema_version") == "2.0"
                    else f"dsh/managed/{item['profile']}-profile.package.json")
        if relative != agent_root / expected \
                or not real_file_below(business_root, relative):
            raise ValueError("invalid business profile manifest")
        profile_manifest = business_root / relative
    contract = _business_contract(item, repo=repo, lock_path=lock_path, profile_manifest=profile_manifest,
                                  require_assets=require_assets, business_root=business_root)
    contract["evaluation_path"] = str(Path(contract["reference_root"]) / "evaluation.md")
    contract["evaluation_source_path"] = str(Path(contract["source_path"]) / "evaluation.md")
    return contract


def _read_source_lock(lock_path: Path) -> dict:
    lock = strict_json(lock_path)
    if lock.get("schema_version") != "1.1" or "platform" in lock:
        print("DSH source warning: 来源记录版本或固定平台字段有调整，继续读取实际记录。", file=sys.stderr)
    for key in ("repository", "commit", "tree", "pnpm_lock_sha256", "package_manager",
                "node_base", "local_image_tag", "cli_version"):
        if not isinstance(lock.get(key), str) or not lock[key]:
            print(f"DSH source warning: 来源记录未提供 {key}，继续使用实际运行资源。", file=sys.stderr)
    return lock


def _resolve_release(release_name: str, *, repo: Path) -> dict:
    if not RELEASE_NAME.fullmatch(release_name):
        raise ValueError(f"invalid release identity: {release_name}")
    release_dir = repo / "releases" / release_name
    if not release_dir.is_dir() or release_dir.is_symlink() \
            or not real_file_below(release_dir, Path("manifest.yaml")) \
            or not real_file_below(release_dir, Path("artifact-manifest.json")):
        raise ValueError(f"unknown release source: {release_name}")
    raise ValueError("release sources resolve only after the first immutable Release is published and its container mapping is wired")


def instance_desired_source(manifest: dict, *, repo: Path = REPO) -> str:
    """返回当前实例唯一允许的 business source。"""
    source = manifest["source_id"]
    if source.startswith("business:"):
        return source
    raise ValueError("incompatible legacy source: experiment/Candidate 来源已停用，请使用 business:<agent-id>")


def resolve(source_id: str = DEFAULT_SOURCE, *, repo: Path = REPO, lock_path: Path = LOCK,
            require_assets: bool = True, source_ref: str | None = None, evaluation_source: str = "source") -> dict:
    repo = repo.expanduser().resolve()
    if evaluation_source not in {"source", "current"}:
        raise ValueError("evaluation_source 必须是 source 或 current")
    if source_id.startswith("business:"):
        contract = _resolve_business(source_id, repo=repo, lock_path=lock_path, require_assets=require_assets)
        if source_ref and source_ref != contract.get("source_ref"):
            raise ValueError("固定提交与业务 Git tag 不一致；当前工作树不接受 source_ref")
        if evaluation_source == "current":
            evaluation_path = Path("agents") / contract["agent_id"] / "evaluation.md"
            contract["evaluation_path"] = str(Path(contract["business_repository"]) / evaluation_path)
            contract["evaluation_source_path"] = evaluation_path.as_posix()
        return contract
    if source_ref:
        raise ValueError("source_ref 只能用于 business:<agent-id> 来源；旧 Experiment 评测来源已停用")
    if not source_id:
        return resolve("business:security-operations-expert", repo=repo, lock_path=lock_path,
                       require_assets=require_assets)
    if source_id.startswith("experiment:"):
        raise ValueError("incompatible legacy source: experiment/Candidate 来源已停用")
    if source_id.startswith("release:"):
        return _resolve_release(source_id[len("release:"):], repo=repo)
    if ":" in source_id:
        raise ValueError(f"unknown source selector: {source_id}")
    raise ValueError("source selector 必须使用 business:<agent-id>")


def mount_plan(contract: dict, role: str, *, task_dir: str = None, output_dir: str = None,
               eval_input: str = None) -> dict:
    """按运行角色生成挂载视图。

    当前研究定义只挂给评分角色。被测角色默认不挂任何评测材料；确需给被测侧数据时，
    必须显式声明一个已确认不含预期答案的输入根。
    """
    if role not in ROLES:
        raise ValueError("role must be subject 或 scoring")
    if eval_input is not None and role != "subject":
        raise ValueError("eval-input 只允许挂载给被测角色（subject）")
    mounts = ([{"host": mount["source"], "container": mount["target"], "mode": "ro", "purpose": "native-home"}
               for mount in contract["native_home"]["mounts"]]
              if contract.get("native_home") else [
        {"host": contract["workspace"], "container": CONTAINER_WORKSPACE, "mode": "ro", "purpose": "harness-workspace"},
        {"host": contract["presets"], "container": "/opt/dsh-presets", "mode": "ro", "purpose": "presets"},
        {"host": contract["managed"], "container": "/opt/dsh-managed", "mode": "ro", "purpose": "managed"},
    ])
    grading = role in GRADING_ROLES
    if grading:
        host = contract.get("reference_root")
        if host:
            mounts.append({"host": host, "container": CONTAINER_REFERENCE, "mode": "ro", "purpose": "reference"})
    elif eval_input:
        mounts.append({"host": eval_input, "container": CONTAINER_EVAL_INPUT, "mode": "ro", "purpose": "eval-input"})
    if task_dir:
        mounts.append({"host": task_dir, "container": "/work/task", "mode": "rw", "purpose": "task-workspace"})
    if output_dir:
        mounts.append({"host": output_dir, "container": "/work/output", "mode": "rw", "purpose": "run-output"})
    return {
        "schema_version": "2.1",
        "role": role,
        "source_id": contract["source_id"],
        "grading_material_exposed": grading,
        "subject_input_declared": bool(eval_input) if role == "subject" else None,
        "mounts": mounts,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", default=DEFAULT_SOURCE)
    parser.add_argument("--source-ref", help="固定 Git 来源 git:<40位提交>；不改写当前 Candidate")
    parser.add_argument("--repo", type=Path, default=REPO, help="用户数据工作区根目录")
    parser.add_argument("--image-identity-for", choices=("linux/amd64", "linux/arm64"),
                        help="print the locked standard image identity for a target platform")
    parser.add_argument("--image-metadata", action="store_true",
                        help="print locked Standard Runtime build metadata; with --image-identity-for use its target platform")
    parser.add_argument("--runtime-role", choices=("managed", "standalone"), default="standalone")
    parser.add_argument("--field", help="print one top-level scalar field")
    parser.add_argument("--image-input-digests", action="store_true",
                        help="print image build input SHA-256 digests")
    parser.add_argument("--env-names", action="store_true", help="print selected Runtime environment names, one per line")
    parser.add_argument("--allow-missing-assets", action="store_true", help="resolve identity for frozen recovery")
    parser.add_argument("--mount-plan", choices=ROLES, help="print the role mount plan instead of the contract")
    parser.add_argument("--task-dir", help="task workspace host path for the mount plan")
    parser.add_argument("--output-dir", help="run output host path for the mount plan")
    parser.add_argument("--eval-input", help="已确认不含预期答案的被测输入根；只对 subject 角色有效")
    args = parser.parse_args()
    try:
        if args.image_metadata or args.image_identity_for:
            image = standard_runtime_image(_read_source_lock(LOCK), image_platform_name=args.image_identity_for,
                                           runtime_role=args.runtime_role)
            if not args.image_metadata:
                image = {"tag": image["local_image_tag"], "fingerprint": image["build_fingerprint"]}
            print(json.dumps(image, separators=(",", ":")))
            return
        selected = sum(flag is not None and flag is not False
                       for flag in (args.field, args.image_input_digests, args.env_names, args.mount_plan))
        if selected > 1:
            raise ValueError("choose only one of --field、--image-input-digests、--env-names、--mount-plan")
        if args.image_input_digests:
            print(json.dumps(image_build_input_digests(runtime_role=args.runtime_role),
                             ensure_ascii=False, sort_keys=True, separators=(",", ":")))
            return
        contract = resolve(args.source, repo=args.repo, require_assets=not args.allow_missing_assets, source_ref=args.source_ref)
        if args.mount_plan:
            plan = mount_plan(
                contract,
                args.mount_plan,
                task_dir=args.task_dir,
                output_dir=args.output_dir,
                eval_input=args.eval_input,
            )
            print(json.dumps(plan, ensure_ascii=False, separators=(",", ":")))
        elif args.env_names:
            if contract["required_env_names"]:
                print("\n".join(contract["required_env_names"]))
        elif args.field:
            value = contract
            for key in args.field.split("."):
                value = value.get(key) if isinstance(value, dict) else None
            if not isinstance(value, str):
                raise ValueError("field must name a top-level string")
            print(value)
        else:
            print(json.dumps(contract, ensure_ascii=False, separators=(",", ":")))
    except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError) as error:
        print(f"DSH source resolution failed: {error}", file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
