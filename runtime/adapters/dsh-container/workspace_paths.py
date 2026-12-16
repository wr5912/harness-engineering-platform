"""程序安装位置与可迁移的用户数据工作区寻址。"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path
from functools import cached_property, lru_cache
from urllib.parse import unquote


_SOURCE_ROOT = Path(__file__).resolve().parents[3]
_NODE = os.environ.get("HEP_NODE") or os.environ.get("HARNESS_NODE") or shutil.which("node") or "node"
PROGRAM_ROOT = Path(os.environ.get("HEP_ROOT") or os.environ.get("HARNESS_PROGRAM_ROOT") or _SOURCE_ROOT).expanduser().resolve()

def platform_service_root(program: Path) -> Path:
    """使用协调平台的运行配置，执行器继续从所选程序根装载代码。"""
    configured = os.environ.get("HARNESS_PLATFORM_SERVICE_ROOT")
    return Path(configured).expanduser().resolve() if configured else program


def _run_paths(*flags: str, data_root: Path | None = None) -> str:
    env = dict(os.environ)
    node = env.get("HEP_NODE") or env.get("HARNESS_NODE") or _NODE
    if data_root is not None:
        env["HEP_DATA_ROOT"] = str(data_root)
    command = [node, str(_SOURCE_ROOT / "platform/paths-cli.mts"), *flags]
    result = subprocess.run(command, env=env, capture_output=True, text=True, timeout=10)
    if result.returncode:
        raise ValueError(result.stderr.strip() or "无法运行 hep paths --json")
    return result.stdout


def _paths(*, data_root: Path | None = None) -> dict:
    return json.loads(_run_paths("--json", data_root=data_root))


@contextmanager
def instance_scratch(root: Path, destination: Path | None = None):
    flags = ["--instance-scratch", str(root.resolve(strict=True))]
    if destination is not None:
        flags.append(str(destination.absolute()))
    directory = Path(json.loads(_run_paths(*flags)))
    try:
        yield directory
    finally:
        shutil.rmtree(directory)


def asset_root() -> Path:
    return Path(_paths()["dataRoot"])


@lru_cache(maxsize=16)
def _local_root(root: Path) -> Path:
    return Path(_paths(data_root=root)["local"])


def workspace_local_path(root: Path, *parts: str) -> Path:
    return _local_root(root.resolve()).joinpath(*parts)


def workspace_locator() -> Path:
    return Path(_paths()["locator"])


def source_catalog(root: Path) -> Path:
    """初始化工作区只认当前目录；旧提交和隔离 fixture 保留原布局。"""
    current = root / "config/sources.json"
    if current.exists() or (root / "workspace.json").exists():
        return current
    return root / "runtime/adapters/dsh-container/sources.json"


def sites_config(root: Path) -> Path:
    current = root / "config/sites.json"
    if current.exists() or (root / "workspace.json").exists():
        return current
    legacy = root / "runtime/adapters/dsh-web/sites.json"
    return legacy if legacy.is_file() else current


def workspace_descriptor(root: Path) -> dict | None:
    path = root / "workspace.json"
    if not path.exists():
        return None
    descriptor = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(descriptor, dict) and descriptor.get("schemaVersion") != 1:
        print(f"workspace warning: 工作区记录版本为 {descriptor.get('schemaVersion')}，继续读取 {path}。", file=sys.stderr)
    if not isinstance(descriptor, dict) or not isinstance(descriptor.get("id"), str) \
            or not re.fullmatch(r"workspace-[a-zA-Z0-9-]+", descriptor["id"]) \
            or not isinstance(descriptor.get("legacyRoots", []), list) \
            or any(not isinstance(value, str) or not Path(value).is_absolute()
                   for value in descriptor.get("legacyRoots", [])):
        raise ValueError("workspace.json 的 id 或 legacyRoots 无效")
    return descriptor


def workspace_id(root: Path) -> str | None:
    descriptor = workspace_descriptor(root)
    return descriptor["id"] if descriptor else None


_BUSINESS_SOURCE = re.compile(
    r"business:(?P<agent>[a-z0-9]+(?:-[a-z0-9]+)*)(?:/variants/(?P<variant>VAR-[A-Za-z0-9][A-Za-z0-9_-]{0,90}))?"
    r"(?:@(?P<revision>[^\s\\]+))?"
)
_BUSINESS_COMMIT = re.compile(r"[0-9a-f]{40}")


def business_source_identity(source: str) -> tuple[str, str | None, str | None]:
    """读取平台业务来源，固定变体只使用未编码的完整 Git 提交。"""
    match = _BUSINESS_SOURCE.fullmatch(source) if isinstance(source, str) else None
    if not match:
        raise ValueError("业务来源身份无效")
    agent, variant, revision = match.groups()
    if revision is not None:
        if variant:
            if not _BUSINESS_COMMIT.fullmatch(revision):
                raise ValueError("固定变体须使用完整 Git 提交")
        else:
            if re.search(r"%(?![0-9a-fA-F]{2})", revision):
                raise ValueError("业务来源 Git 标签编码无效")
            revision = unquote(revision, errors="strict")
    return agent, variant, revision


def fixed_business_source(source: str) -> bool:
    try:
        _agent, _variant, revision = business_source_identity(source)
        return bool(revision and _BUSINESS_COMMIT.fullmatch(revision) and source.endswith("@" + revision))
    except ValueError:
        return False


def instance_belongs_to_workspace(root: Path, manifest: dict) -> bool:
    """只接受当前 business source，拒绝旧 Experiment/Candidate 实例。"""
    if not isinstance(manifest, dict):
        return False
    source = manifest.get("source_id", "")
    try:
        _agent, variant, revision = business_source_identity(source)
    except ValueError:
        return False
    reference = manifest.get("source_ref")
    if reference is not None and (not isinstance(reference, str) or not re.fullmatch(r"git:[a-f0-9]{40}", reference)):
        return False
    if variant and (revision is None or reference != "git:" + revision):
        return False
    if variant and (manifest.get("agent_id") not in (None, _agent)
                    or manifest.get("variant_id") not in (None, variant)
                    or manifest.get("source_path") not in (None, f"agents/{_agent}/variants/{variant}")):
        return False
    if not variant and "/" in source:
        return False
    descriptor = workspace_descriptor(root)
    roots = [root.resolve(), *(Path(value).resolve() for value in (descriptor or {}).get("legacyRoots", []))]
    recorded_id, recorded_root = manifest.get("workspace_id"), manifest.get("asset_root")
    if recorded_id is not None and recorded_id != (descriptor or {}).get("id"):
        return False
    if recorded_root is not None and (not isinstance(recorded_root, str)
            or not Path(recorded_root).is_absolute() or Path(recorded_root).resolve() not in roots):
        return False
    return recorded_root is not None


def instances_root(root: Path) -> Path:
    return Path(_paths(data_root=root)["instances"])


class InstancePortConflict(RuntimeError):
    """数据库的实例端口唯一约束拒绝本次登记。"""


class InstanceRegistry:
    def __init__(self, program: Path, data: Path, node: str):
        self.program = platform_service_root(program)
        self.data = data
        self.node = node

    def _call(self, operation: str, name: str | None = None, value: dict | None = None, generation: str | None = None,
              *, raw: bool = False):
        entry = self.program / "platform/store/instance-io-cli.mts"
        args = [self.node, str(entry), operation, str(self.program), str(self.data)]
        if name is not None:
            args.append(name)
        if generation is not None:
            args.append(generation)
        # 存储子进程还会用程序根读取已应用的工作区身份与路由投影。
        environment = ({**os.environ, "HEP_ROOT": str(self.program), "HARNESS_PROGRAM_ROOT": str(self.program)}
                       if os.environ.get("HARNESS_PLATFORM_SERVICE_ROOT") else None)
        result = subprocess.run(args, input=json.dumps(value, ensure_ascii=False) if value is not None else None,
                                text=True, capture_output=True, timeout=40, env=environment)
        if result.returncode == 73:
            raise InstancePortConflict(result.stderr.strip() or "实例端口已被其他登记占用")
        if result.returncode != 0:
            raise RuntimeError(result.stderr.strip() or "无法访问 PostgreSQL 实例登记")
        return result.stdout.removesuffix("\n").encode() if raw else json.loads(result.stdout)

    @cached_property
    def postgres(self) -> bool:
        if os.environ.get("HEP_TEST_INSTANCE_REGISTRY") == "file":
            return False
        if not (self.program / "config/hep-platform.env").is_file():
            return False
        return self._call("authority")["enabled"]

    def read(self, directory: Path):
        if not self.postgres:
            return json.loads((directory / "instance.json").read_text(encoding="utf-8"))
        value = self._call("read", directory.name)
        if value is None:
            raise FileNotFoundError(directory.name)
        return value

    def read_payload(self, directory: Path) -> bytes:
        if not self.postgres:
            return (directory / "instance.json").read_bytes()
        payload = self._call("read", directory.name, raw=True)
        if payload == b"null":
            raise FileNotFoundError(directory.name)
        return payload

    def write(self, directory: Path, manifest: dict, generation: str | None = None):
        if self.postgres:
            if manifest.get("name") != directory.name:
                raise ValueError("实例登记名与状态目录不一致")
            self._call("write", directory.name, manifest, generation)
        else:
            (directory / "instance.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
                                                     encoding="utf-8")

    def delete(self, directory: Path):
        if self.postgres:
            self._call("delete", directory.name)
        else:
            (directory / "instance.json").unlink()

    def confirm(self, directory: Path, status: str, generation: str | None = None):
        if self.postgres:
            self._call("confirm", directory.name, {"status": status}, generation)

    def list(self) -> dict[str, dict]:
        if not self.postgres:
            raise RuntimeError("当前实例登记使用文件状态")
        return {record["name"]: record for record in self._call("list")}
