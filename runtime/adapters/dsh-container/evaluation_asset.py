"""只从明确登记的私有评测工作区读取已授权且按内容寻址的评测资产。"""

from __future__ import annotations

from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import stat

from evaluation_contract import parse_evaluation
from workspace_paths import workspace_descriptor, workspace_local_path


SHA256 = re.compile(r"[0-9a-f]{64}")
FIXED_SOURCE = re.compile(r"business:[a-z0-9]+(?:-[a-z0-9]+)*@[0-9a-f]{40}")


def _read_private_file(directory: int, name: str) -> bytes:
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError("独立评测资产须为评测者拥有的私有普通文件")
        return stream.read()


def read_independent_evaluation(repo: Path, asset_id: str, source: str, *, shared_evaluation_store: bool = False):
    if (not isinstance(asset_id, str) or not SHA256.fullmatch(asset_id)
            or not isinstance(source, str) or not FIXED_SOURCE.fullmatch(source)):
        raise ValueError("独立评测须指定资产清单 SHA-256 和固定业务提交")
    repo = repo.resolve(strict=True)
    mode = repo.stat()
    descriptor_path = repo / "workspace.json"
    if (shared_evaluation_store or not stat.S_ISDIR(mode.st_mode) or mode.st_uid != os.geteuid() or mode.st_mode & 0o077
            or not descriptor_path.is_file() or descriptor_path.is_symlink()):
        raise ValueError("独立评测只允许使用专用私有工作区及独立本地 Run 存储")
    descriptor = workspace_descriptor(repo) or {}
    private = descriptor.get("privateEvaluation")
    if not isinstance(private, dict):
        raise ValueError("独立评测只允许使用专用私有工作区及独立本地 Run 存储")
    origin = private.get("origin_workspace_id")
    approvals = private.get("authorized_manifests")
    if (not isinstance(origin, str) or not re.fullmatch(r"workspace-[a-zA-Z0-9-]+", origin)
            or origin == descriptor.get("id") or not isinstance(approvals, dict)):
        raise ValueError("独立评测工作区缺少原批次身份或受信任的业务复核授权")
    approval = approvals.get(asset_id)
    if not isinstance(approval, str) or not SHA256.fullmatch(approval):
        raise ValueError("独立评测资产未获当前工作区对指定清单的授权")
    path = workspace_local_path(repo, "independent-evaluation", asset_id)
    try:
        parts = path.relative_to(repo).parts
        with ExitStack() as stack:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            directory = os.open(repo, flags)
            stack.callback(os.close, directory)
            info = os.fstat(directory)
            if info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise ValueError("独立评测须使用评测者拥有的私有工作区")
            # Run 写入沿用现有文件存储，拒绝把私有 Run 写到其他工作区。
            run_parent = directory
            for part in ("evolution", "runs"):
                try:
                    run_parent = os.open(part, flags, dir_fd=run_parent)
                except FileNotFoundError:
                    break
                stack.callback(os.close, run_parent)
                info = os.fstat(run_parent)
                if info.st_uid != os.geteuid() or info.st_mode & 0o022:
                    raise ValueError("独立评测的 Run 存储须由当前评测者控制")
            for part in parts:
                if part in {"", ".", ".."}:
                    raise ValueError("独立评测资产必须位于专用数据根内")
                directory = os.open(part, flags, dir_fd=directory)
                stack.callback(os.close, directory)
            info = os.fstat(directory)
            if info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise ValueError("独立评测资产目录必须由当前评测者私有")
            metadata = _read_private_file(directory, "manifest.json")
            if hashlib.sha256(metadata).hexdigest() != asset_id:
                raise ValueError("独立评测资产清单摘要不符")
            manifest = json.loads(metadata)
            if not isinstance(manifest, dict) or set(manifest) != {
                "schema_version", "workspace_id", "origin_workspace_id", "authorization_sha256",
                "source_ids", "evaluation_sha256", "case_ids",
            }:
                raise ValueError("独立评测资产清单字段无效")
            sources = manifest["source_ids"]
            if (type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1
                    or manifest["workspace_id"] != descriptor["id"]
                    or manifest["origin_workspace_id"] != origin or manifest["authorization_sha256"] != approval
                    or not isinstance(sources, list) or source not in sources
                    or any(not isinstance(value, str) or not FIXED_SOURCE.fullmatch(value) for value in sources)):
                raise ValueError("独立评测资产未获当前工作区和固定来源的授权")
            content = _read_private_file(directory, "evaluation.md")
    except OSError as error:
        raise ValueError("无法从私有工作区打开独立评测资产") from error
    digest = hashlib.sha256(content).hexdigest()
    if digest != manifest["evaluation_sha256"]:
        raise ValueError("独立评测原文字节摘要不符")
    evaluation = parse_evaluation(content.decode("utf-8"))
    ids = manifest["case_ids"]
    if (not isinstance(ids, list) or any(not isinstance(value, str) for value in ids)
            or ids != evaluation["case_ids"]):
        raise ValueError("独立评测原文 Case 与批准的集合不同")
    receipt = {"manifest_sha256": asset_id, "evaluation_sha256": digest,
               "authorization_sha256": manifest["authorization_sha256"], "origin_workspace_id": origin}
    return path / "evaluation.md", evaluation, receipt
