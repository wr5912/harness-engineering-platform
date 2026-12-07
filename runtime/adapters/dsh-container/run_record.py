#!/usr/bin/env python3
"""创建、查询并封存 Research Run，生成场景分析报告。"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import importlib.util
from importlib.machinery import SourceFileLoader
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
import yaml
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from datetime import datetime, timezone
from pathlib import Path

ADAPTER = Path(__file__).resolve().parent
sys.path.insert(0, str(ADAPTER))
from workspace_paths import PROGRAM_ROOT, asset_root, business_source_identity, platform_service_root, workspace_id, workspace_local_path
REPO = asset_root()
EVALUATION_SCRIPTS = PROGRAM_ROOT / "runtime/research"
for import_root in (ADAPTER, EVALUATION_SCRIPTS):
    if str(import_root) not in sys.path:
        sys.path.insert(0, str(import_root))

from evaluation_asset import read_independent_evaluation
from evaluation_contract import cases_digest, execution_from, load_evaluation
from scenario_analysis import (SOURCE_DIAGNOSIS_MODES, analyze, missing_tool_receipt, process_error_detail, source_diagnosis_mode,
                               summarize_review, summarize_source_diagnosis, validate_analysis)
from source_contract import effective_node, resolve, selected_workspace_image


_MUTATION_PATH = Path(__file__).with_name("mutation-receipt.py")
_MUTATION_SPEC = importlib.util.spec_from_file_location("dsh_mutation_receipt", _MUTATION_PATH)
_mutation_receipt = importlib.util.module_from_spec(_MUTATION_SPEC)
_MUTATION_SPEC.loader.exec_module(_mutation_receipt)
snapshot = _mutation_receipt.snapshot

RUN_ID_RE = re.compile(
    r"^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
RELEASE_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*-v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$")
RESULT_FIELDS = (
    "run_id", "trial_id", "input_id", "execution_status", "verdict", "observation", "evidence_ref"
)
EXECUTION_STATUSES = ("completed", "error", "skipped")
VERDICTS = ("passed", "failed", "inconclusive")
RUN_STATUSES = ("planned", "running", "completed", "failed", "cancelled")
FINAL_STATUSES = ("completed", "failed", "cancelled")
RUN_KINDS = ("research", "technical")
GAP_CLASSIFICATIONS = ("harness", "input", "method", "environment", "unknown")
STATUS_ZH = {"planned": "计划", "running": "运行中", "completed": "已完成", "failed": "失败", "cancelled": "已取消"}
EXECUTION_STATUS_ZH = {"completed": "已完成", "error": "执行错误", "skipped": "已跳过"}
VERDICT_ZH = {"passed": "通过", "failed": "失败", "inconclusive": "无法判定"}
NODE_EXECUTABLE = effective_node()
_evaluation_projection = ContextVar("evaluation_projection", default=None)
_evaluation_source = ContextVar("evaluation_source", default=None)


def evaluation_store(repo: Path, command: str, *args: str):
    service_root = platform_service_root(PROGRAM_ROOT)
    environment = {**os.environ, "HEP_ROOT": str(service_root), "HARNESS_PROGRAM_ROOT": str(service_root)}
    completed = subprocess.run(
        [NODE_EXECUTABLE, str(service_root / "platform/store/evaluation-io-cli.mts"),
         command, "--data-root", str(repo), *args],
        capture_output=True, text=True, timeout=60, check=False, env=environment,
    )
    if completed.returncode:
        raise ValueError(completed.stderr.strip() or "评测数据服务不可用")
    return json.loads(completed.stdout) if completed.stdout.strip() else None


@lru_cache(maxsize=1)
def evaluation_pg_enabled() -> bool:
    if os.environ.get("HARNESS_PLATFORM_SERVICE_ROOT"):
        return evaluation_store(REPO, "mode") is True
    cli = PROGRAM_ROOT / "platform/store/evaluation-io-cli.mts"
    return cli.is_file() and evaluation_store(REPO, "mode") is True


def store_sealed_run(repo: Path, run_id: str) -> None:
    if evaluation_pg_enabled():
        receipt = evaluation_store(repo, "seal", "--run", run_id)
        marker = runs_root(repo) / run_id / ".postgres-sealed.json"
        temporary = marker.with_name(f".postgres-sealed.{uuid.uuid4().hex}.tmp")
        try:
            temporary.write_text(json.dumps(receipt) + "\n", encoding="utf-8")
            temporary.replace(marker)
        finally:
            temporary.unlink(missing_ok=True)


@contextmanager
def evaluation_view(repo: Path, *runs: str, listing: bool = False):
    if not evaluation_pg_enabled() or _evaluation_projection.get() == repo:
        yield repo
        return
    with tempfile.TemporaryDirectory(prefix="hep-eval-view-") as temporary:
        target = Path(temporary)
        args = ["--destination", temporary]
        for run in runs:
            args.extend(["--run", run])
        if listing:
            args.append("--listing")
        view = evaluation_store(repo, "view", *args)
        output = target / "evolution/runs"
        output.mkdir(parents=True, exist_ok=True)
        staged = runs_root(repo)
        candidates = view["missing"] if runs else [entry.name for entry in staged.glob("run-*")
                                                   if entry.name not in view["available"]]
        for run in candidates:
            directory = staged / run
            if not RUN_ID_RE.fullmatch(run) or not directory.is_dir() or directory.is_symlink():
                continue
            if any(item.is_symlink() for item in directory.rglob("*")):
                raise ValueError("运行中的评测证据包含符号链接")
            manifest = directory / "run.yaml"
            if manifest.is_file() and read_run_manifest(manifest)["status"] in FINAL_STATUSES:
                if runs:
                    raise ValueError("Run 已在本地封存，等待提交至 PostgreSQL")
                continue
            if listing:
                (output / run).mkdir()
                for name in ("run.yaml", "inputs.lock.json", "results.jsonl", "summary.json", "analysis.json"):
                    if (directory / name).is_file():
                        shutil.copyfile(directory / name, output / run / name)
            else:
                shutil.copytree(directory, output / run)
        token = _evaluation_projection.set(target)
        source = _evaluation_source.set(repo)
        try:
            yield target
        finally:
            _evaluation_source.reset(source)
            _evaluation_projection.reset(token)


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def evaluation_implementation() -> dict:
    """冻结实际执行及评审资产身份；缺失文件保留 null，不用当前版本回填旧 Run。"""
    names = ["dsh-eval", "dsh-dev", "workspace_paths.py", "source_contract.py", "evaluation_asset.py", "version-source.mts", "mcp-fixture.mts", "dsh-eval-api.mjs", "dsh-eval-browser.mjs", "dsh-eval-common.mjs", "harness-runtime.mts",
             "run_record.py", "scenario_analysis.py", "business.ts", "evaluation-registry.patch.yml", "evaluation-wait.mts", "evaluation-judge-guard.mjs",
             "scenario-analysis-guard.mjs", "evaluation-case-scheduler.mts"]
    if (ADAPTER / "dsh-dev.mts").is_file():
        names += ["dsh-dev.mts", "instance-execution.mts", "instance-compose.mts", "instance.compose.json",
                  "instance-workspace.mts", "verification.compose.yaml", "managed-compose.mts",
                  "standalone-instance.mts", "standalone-compose.mts", "sdk-input.mts", "install-location.mts"]
    if (ADAPTER / "instance_startup.py").is_file():
        names.append("instance_startup.py")
    names += [path.relative_to(ADAPTER).as_posix()
              for path in sorted((ADAPTER / "evaluation-presets").rglob("*")) if path.is_file()]
    result = {name: hashlib.sha256((ADAPTER / name).read_bytes()).hexdigest()
              if (ADAPTER / name).is_file() else None for name in names}
    for name in ("runtime/research/evaluation_contract.py", "platform/plugin/src/agents/asset-build.ts", "platform/plugin/src/agents/asset-build-core.ts",
                 "platform/plugin/src/agents/asset-dependencies.ts",
                 "platform/plugin/src/agents/version-source.ts", "platform/plugin/src/models/harness-runtime.ts",
                 "platform/plugin/src/evaluation/jobs.ts", "platform/plugin/src/evaluation/model-usage.ts",
                 "platform/plugin/src/evaluation/model-attempts.ts", "platform/plugin/src/business-control/local-capabilities.ts",
                 "platform/plugin/src/redact.ts", "platform/plugin/lib/evaluation-wait.mjs", "platform/plugin/lib/dsh-eval-common.mjs"):
        path = PROGRAM_ROOT / name
        result[name] = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
    return result


def review_model_contract(executor: str | None, review_mode: str) -> str | None:
    if review_mode == "ai":
        return "review_contract"
    return "judge_contract" if executor == "api" else None


def prepare_review_model_policy(repo: Path, agent_id: str, policy_path: str | None,
                                *, contract: dict | None = None) -> tuple[dict, dict]:
    """解析业务统一默认模型，预览和 Run 封存共用同一份独立评审策略。"""
    spec = importlib.util.spec_from_loader("run_review_dsh_dev", SourceFileLoader(
        "run_review_dsh_dev", str(ADAPTER / "dsh-dev")))
    dev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dev)
    source = Path(policy_path) if policy_path else repo / "config/business-model-default.json"
    try:
        original = source.read_bytes() if source.exists() else b""
        policy = dev.read_model_policy(policy_path, agent_id, repo=repo, contract=contract)
        business = dev.read_business_model_policy(repo)
        if policy["business_model_revision"] != business["revision"]:
            raise ValueError("评测模型策略与当前业务默认模型配置修订不一致，请重新预览")
        route = business["default"]
        if business["migration_required"] or route is None:
            raise ValueError("评测模型策略没有明确可用的默认评审模型")
        if not any(item["provider"] == route["provider"] and item["model"] == route["model"]
                   for item in policy["allowed"]):
            raise ValueError("业务默认评审模型不在当前可用模型范围中")
        if (source.read_bytes() if source.exists() else b"") != original:
            raise ValueError("评测模型策略在创建 Run 时变化")
        fields = ("agent_id", "manifest_sha256", "business_model_revision", "allowed", "default", "patch", "credential_refs")
        projected = {key: policy[key] for key in fields if key in policy}
        projected["default"] = route
        projected["patch"] = [{**entry, "config": route} if entry["id"] == "agent-default-model" else entry
                              for entry in policy["patch"]]
        review_policy = dev.analysis_model_policy(agent_id, projected)
    except SystemExit as error:
        raise ValueError("评测模型策略无法按当前显式配置装载") from error
    route = review_policy.get("default")
    if not isinstance(route, dict) or not route.get("provider") or not route.get("model"):
        raise ValueError("评测模型策略没有明确可用的默认评审模型")
    return projected, review_policy


def freeze_review_contract(repo: Path, agent_id: str, run_dir: Path, policy_path: str | None,
                           *, contract: dict | None = None) -> dict:
    projected, review_policy = prepare_review_model_policy(repo, agent_id, policy_path, contract=contract)
    content = (json.dumps(projected, ensure_ascii=False, indent=2) + "\n").encode()
    relative = "evidence/analysis/model-policy.json"
    target = run_dir / relative
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    target.chmod(0o444)
    return {"schema_version": 1, "effect_scope": "business-evidence", "source_scope": "frozen-harness",
            "model_route": review_policy["default"], "model_policy_sha256": review_policy["sha256"],
            "model_policy_snapshot": {"path": relative, "sha256": hashlib.sha256(content).hexdigest()}}


def freeze_harness_review(repo: Path, source_id: str, candidate: Path, source_digest: str) -> dict | None:
    """复用受控编译核验，将已验证制品和实际源码绑定到本次 Candidate。"""
    manifest = candidate / "harness.yaml"
    if not manifest.is_file():
        return None
    declared = (yaml.safe_load(manifest.read_text(encoding="utf-8")) or {}).get("asset_builds")
    if not declared:
        return None
    if not isinstance(declared, dict) or any(not isinstance(entry, str) or not entry.endswith(".ts") for entry in declared):
        raise ValueError("受控构建审读声明格式无效")
    command = [NODE_EXECUTABLE, "--experimental-transform-types", str(ADAPTER / "harness-runtime.mts"),
               "--build-evidence", str(repo), source_id]
    try:
        process = subprocess.run(command, capture_output=True, text=True, timeout=30, check=True)
        evidence = json.loads(process.stdout)
    except subprocess.TimeoutExpired as error:
        raise ValueError("受控制品核验超时，评审尚未开始") from error
    except subprocess.CalledProcessError as error:
        detail = process_error_detail(error.stderr, "核验命令未提供错误说明")
        raise ValueError(f"无法核验已声明的受控制品（退出码 {error.returncode}），评审尚未开始。{detail}") from error
    except OSError as error:
        raise ValueError(f"无法启动受控制品核验命令：{type(error).__name__}") from error
    except ValueError as error:
        raise ValueError("受控制品核验未返回有效 JSON，评审尚未开始") from error
    if not isinstance(evidence, dict) or evidence.get("schema_version") != 1 \
            or not isinstance(evidence.get("generated"), list) or not isinstance(evidence.get("sources"), list):
        raise ValueError("受控构建审读证据格式无效")
    expected = {entry.removesuffix(".ts") + ".mjs" for entry in declared}
    if any(not isinstance(item, dict) or not isinstance(item.get("path"), str) for item in evidence["generated"]) \
            or len(evidence["generated"]) != len(expected) or {item["path"] for item in evidence["generated"]} != expected:
        raise ValueError("未能核验全部已声明的受控制品，评审尚未开始，请重新构建后再预览")
    if evidence.get("candidate_sha256") != source_digest:
        raise ValueError("受控构建审读证据与本次 Candidate 不一致，请重新预览")
    return evidence


def runs_root(repo: Path) -> Path:
    """文件模式使用旧目录，数据库模式使用运行期间的暂存目录。"""
    if _evaluation_projection.get() != repo and evaluation_pg_enabled():
        return workspace_local_path(repo, "evaluation-staging")
    return repo / "evolution" / "runs"


def valid_baseline_ref(value: str) -> bool:
    if value == "none:first-business-run":
        return True
    if value.startswith("git:"):
        return bool(COMMIT_RE.fullmatch(value[4:]))
    if value.startswith("release:"):
        return bool(RELEASE_RE.fullmatch(value[8:]))
    return False


def tree_digest(repo: Path, root: Path) -> dict:
    root = root.absolute()
    try:
        root.relative_to(repo)
    except ValueError as exc:
        raise ValueError("run inputs must live inside the repository") from exc
    return snapshot(root, allowed_roots={root})


CANDIDATE_STATE = frozenset({"runs", "history", "RuntimeHOME", "sessions", "cache", ".git", "node_modules", "__pycache__"})


def excluded_candidate_entry(name: str) -> bool:
    return name in CANDIDATE_STATE or name.endswith(".llm-api-key")


def external_tree_digest(root: Path, exclude_root_names: tuple[str, ...] = ()) -> dict:
    """冻结业务仓中的资产目录，沿用 Candidate 评测前已排除的运行状态。"""
    root = root.absolute()
    return snapshot(root, allowed_roots={root}, exclude_entry=excluded_candidate_entry, exclude_root_names=exclude_root_names)


def candidate_digest(root: Path, exclude_root_names: tuple[str, ...] = ()) -> str:
    """与平台版本验证相同：记录 Candidate 文件路径、权限与内容，排除运行状态和依赖。"""
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Candidate must be a real directory")
    digest = hashlib.sha256()

    def walk(folder: Path) -> None:
        for entry in sorted(folder.iterdir(), key=lambda path: path.name):
            if excluded_candidate_entry(entry.name) or (folder == root and entry.name in exclude_root_names):
                continue
            if entry.is_symlink():
                raise ValueError("Candidate must not contain symlinks")
            if entry.is_dir():
                walk(entry)
            elif entry.is_file():
                record = [entry.relative_to(root).as_posix(), 0o755 if entry.stat().st_mode & 0o111 else 0o644,
                          hashlib.sha256(entry.read_bytes()).hexdigest()]
                digest.update(json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    walk(root)
    return digest.hexdigest()


def business_root_exclusions(contract: dict) -> tuple[str, ...]:
    return ("variant.json",) if contract.get("variant_id") else ("variants",)


def validate_required_mcp_tools(value: list[str], executor: str | None) -> list[str]:
    if not isinstance(value, list) or any(not isinstance(name, str) or not re.fullmatch(r"mcp__[A-Za-z0-9_-]{1,59}", name)
                                         for name in value) or len(set(value)) != len(value):
        raise ValueError("必需 MCP 工具须使用唯一的原生公开工具名")
    if value and executor != "api":
        raise ValueError("必需 MCP 工具的会话就绪检查仅支持 API 评测")
    return sorted(value)


def run_input_fingerprint(contract: dict, source_digest: str, cases: list[dict], model_policy: str | None, *,
                          source_diagnosis: str = "always", required_mcp_tools: list[str] | None = None) -> str:
    """绑定预览与实际封存的来源、用例、运行策略及镜像身份。"""
    inputs = [contract["source_id"], contract.get("source_ref"), source_digest, cases_digest(cases),
              hashlib.sha256(Path(model_policy).read_bytes()).hexdigest() if model_policy else None,
              contract.get("image", {})]
    if "evaluation_instance" in contract:
        inputs.append(contract["evaluation_instance"])
    if "independent_evaluation" in contract:
        inputs.append(["independent_evaluation", contract["independent_evaluation"]])
    if source_diagnosis != "always":
        inputs.append(["source_diagnosis_mode", source_diagnosis])
    if required_mcp_tools:
        inputs.append(["required_mcp_tools", required_mcp_tools])
    return hashlib.sha256(json.dumps(inputs, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest()


def evaluation_instance_contract(contract: dict, name: str, binding: dict) -> dict:
    """只接收评测入口已核对的实际镜像与运行代次，冻结后不再使用来源默认镜像。"""
    instance_fields = ("name", "container_id", "started_at", "asset_digest", "runtime_generation", "image")
    image_fields = ("local_image_tag", "image_id", "build_fingerprint", "platform")
    if not isinstance(binding, dict) or set(binding) != set(instance_fields) or binding.get("name") != name:
        raise ValueError("既有实例评测缺少实际运行身份")
    image = binding["image"]
    if not isinstance(image, dict) or set(image) != set(image_fields) or any(
        not isinstance(value, str) or not value for value in [*image.values(), *(binding[key] for key in instance_fields[:-1])]
    ) or not re.fullmatch(r"[0-9a-f]{64}", binding["container_id"]) or any(
        not re.fullmatch(r"sha256:[0-9a-f]{64}", value)
        for value in (binding["asset_digest"], image["image_id"], image["build_fingerprint"])
    ):
        raise ValueError("既有实例评测的镜像或运行身份无效")
    return {**contract, "image": {key: image[key] for key in image_fields},
            "evaluation_instance": {key: binding[key] for key in instance_fields[:-1]}}


def verify_run_source(repo: Path, manifest: dict, inputs: dict) -> dict:
    """封存前核对初始 Candidate 及挂载清单；清单摘要也包含目录权限。"""
    checks = []

    def check(component: str, expected: str | None, read) -> None:
        actual = None
        error_type = None
        try:
            if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
                raise ValueError("Run did not record a source digest")
            actual = read()
            status = "matched" if actual == expected else "changed"
        except (OSError, ValueError, KeyError, TypeError) as error:
            status = "unavailable"
            error_type = type(error).__name__
        checks.append({"component": component, "status": status,
                       "expected_sha256": expected, "actual_sha256": actual,
                       **({"error_type": error_type} if error_type else {})})

    trees = inputs.get("harness_trees", {})
    contract = None
    try:
        contract = resolve(inputs["source_id"], repo=repo, source_ref=inputs.get("source_ref"))
    except (OSError, ValueError, KeyError, TypeError):
        pass
    def source_candidate_digest() -> str:
        if contract is None:
            raise ValueError("Run source can no longer be resolved")
        return candidate_digest(Path(contract["candidate_root"]).parent, business_root_exclusions(contract))
    check("candidate", inputs.get("candidate_sha256"), source_candidate_digest)
    independent = inputs.get("independent_evaluation")
    if independent is not None:
        def independent_digest():
            _path, _evaluation, receipt = read_independent_evaluation(
                repo, independent["manifest_sha256"], inputs.get("source_id"), shared_evaluation_store=evaluation_pg_enabled(),
            )
            return receipt["evaluation_sha256"]
        expected = independent.get("evaluation_sha256") if isinstance(independent, dict) else None
        check("independent_evaluation", expected, independent_digest)
    if inputs.get("mcp_fixture"):
        fixture = runs_root(repo) / manifest["run_id"] / "evidence/mcp-fixture.json"
        check("mcp_fixture", inputs["mcp_fixture"].get("sha256"), lambda: hashlib.sha256(fixture.read_bytes()).hexdigest())

    def snapshot_digest(value: dict) -> str:
        return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                         separators=(",", ":")).encode("utf-8")).hexdigest()

    def current_tree(name: str) -> str:
        if contract is None:
            raise ValueError("Run source can no longer be resolved")
        return snapshot_digest(external_tree_digest(Path(contract[name])))

    for name in ("workspace", "presets", "managed"):
        frozen = trees.get(name) if isinstance(trees, dict) else None
        check(name, snapshot_digest(frozen) if isinstance(frozen, dict) else None,
              lambda name=name: current_tree(name))
    implementation = inputs.get("evaluation_implementation")
    if isinstance(implementation, dict):
        check("evaluation_implementation", snapshot_digest(implementation),
              lambda: snapshot_digest(evaluation_implementation()))
    statuses = {item["status"] for item in checks}
    status = "changed" if "changed" in statuses else "unavailable" if "unavailable" in statuses else "matched"
    return {"status": status, "reason": "source-changed" if status == "changed" else
            "source-unavailable" if status == "unavailable" else None, "checks": checks}


def git_version(repo: Path) -> dict:
    def git(*args: str) -> tuple[int, str]:
        completed = subprocess.run(
            ["git", *args], cwd=repo, text=True, capture_output=True, check=False, timeout=60
        )
        return completed.returncode, completed.stdout.strip()

    commit_code, commit = git("rev-parse", "HEAD")
    status_code, status = git("status", "--porcelain")
    if commit_code != 0 or status_code != 0:
        return {"commit": None, "dirty": None, "detail": "无法读取 Git 版本"}
    changed = [line for line in status.splitlines() if line.strip()]
    return {"commit": commit, "dirty": bool(changed), "changed_path_count": len(changed)}


def read_flat_yaml(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or ":" not in stripped:
                continue
            key, _, value = stripped.partition(":")
            if key in values:
                raise ValueError(f"duplicate key in {path.name}: {key}")
            raw = value.strip()
            if raw.startswith('"') and raw.endswith('"'):
                raw = json.loads(raw)
                if not isinstance(raw, str):
                    raise ValueError(f"invalid string value in {path.name}: {key}")
            values[key] = raw
    return values


def read_change_yaml(path: Path) -> dict:
    """change.yaml 可以包含继承来源和特性等嵌套数据。Run 清单仍使用原有标量合同。"""
    value = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path.name} must contain a YAML mapping")
    return value


def write_flat_yaml(path: Path, values: dict[str, str]) -> None:
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        temporary.write_text("".join(f"{key}: {json.dumps(value, ensure_ascii=False)}\n"
                                     for key, value in values.items()), encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def append_jsonl(path: Path, value: dict) -> None:
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")


def write_report(
    path: Path,
    manifest: dict[str, str],
    summary: dict,
    rows: list[dict],
    executor: str | None,
    case_contracts: dict[str, dict] | None = None,
    analysis: dict | None = None,
    selection_mode: str | None = None,
    gaps: list[dict] | None = None,
    comparison_markdown: str | None = None,
    inputs: dict | None = None,
) -> None:
    inputs = inputs or {}
    def cell(value: object) -> str:
        return str(value).replace("\\", "\\\\").replace("|", "\\|").replace("\r", "").replace("\n", "<br>")

    machine_counts = summary.get("machine_trial_verdict_counts", summary.get("verdict_counts", {}))
    machine_overall = summary.get("machine_overall_verdict", summary.get("overall_verdict"))
    effective = summary.get("effective_verdict", summary.get("overall_verdict"))
    review_counts = summary.get("reviewed_case_verdict_counts")
    review_status = summary.get("review_status", "legacy")
    reviews = {
        item["case_id"]: item
        for scene in (analysis or {}).get("scenes", [])
        for item in scene.get("case_reviews", [])
    }
    lines = [
        "# 测试评估报告",
        "",
        "> 本文件由 `run_record.py finalize` 根据本 Run 的结构化记录自动生成，请勿手工编辑。",
        "",
        f"- Run：`{manifest['run_id']}`",
        f"- 来源：`{manifest['source_id']}`",
        f"- Agent：`{manifest['agent_id']}`",
        f"- 状态：{STATUS_ZH.get(manifest['status'], manifest['status'])}",
        f"- 有效结论：{VERDICT_ZH.get(effective, effective)}",
        f"- 机器结论：{VERDICT_ZH.get(machine_overall, machine_overall)}",
        f"- 证据复核：`{review_status}`",
        f"- 开始时间：`{manifest['created_at']}`",
        f"- 完成时间：`{manifest['finished_at']}`",
    ]
    if inputs.get("review_contract"):
        diagnosis = summary.get("source_diagnosis") or {}
        lines.extend([
            "- 复核方法：业务效果与源码诊断分别评估；有效结论来自业务结果与效果复核。",
            f"- 源码诊断：`{diagnosis.get('status', 'not_requested')}`；"
            f"已完整读取 {diagnosis.get('read_parts', 0)}/{diagnosis.get('required_parts', 0)} 个源码证据分包。",
            "- 源码诊断完成仅表示本次声明范围已审读，不表示所有代码正确或业务通过。",
        ])
    if executor:
        lines.append(f"- 执行通道：`{executor}`")
    if inputs.get("source_ref"):
        lines.append(f"- 固定运行来源：`{inputs['source_ref']}`；当前数据仓库与运行来源分别记录。")
    if inputs.get("mcp_fixture"):
        lines.append(f"- 接口环境：`mock`；MCP fixture SHA-256：`{inputs['mcp_fixture']['sha256']}`。本报告不证明真实业务系统通过。")
    if selection_mode:
        lines.append(f"- Case 选择：`{selection_mode}`")
    source_verification = summary.get("source_verification")
    if source_verification:
        lines.append(f"- 封存来源核对：`{source_verification['status']}`")
        if source_verification["status"] != "matched":
            changed = ", ".join(item["component"] for item in source_verification["checks"]
                                if item["status"] != "matched")
            lines.extend(["", f"`{source_verification['reason']}`：{changed} 与初始锁定来源不一致或无法读取。"
                          "原始 Case 结果保留，本 Run 不能用于证明锁定来源通过；请固定来源后重新运行。"])
    lines.extend([
        "",
        "## 统计",
        "",
        "| 口径 | 总数 | 已完成 | 执行错误 | 已跳过 | 通过 | 失败 | 无法判定 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        (
            f"| 机器 Trial | {summary['trial_count']} | {summary['execution_status_counts']['completed']} | "
            f"{summary['execution_status_counts']['error']} | "
            f"{summary['execution_status_counts']['skipped']} | "
            f"{machine_counts['passed']} | {machine_counts['failed']} | {machine_counts['inconclusive']} |"
        ),
    ])
    if review_counts is not None:
        lines.append(
            f"| 证据复核 Case | {summary['reviewed_case_count']} | - | - | - | "
            f"{review_counts['passed']} | {review_counts['failed']} | {review_counts['inconclusive']} |"
        )
    lines.extend([
        "",
        "机器 Trial 与证据复核 Case 是两种口径；有效结论优先采用完整证据复核。未选场景不代表通过。",
        "",
    ])
    if analysis and analysis.get("scenes"):
        lines.extend([
            "## 场景覆盖与归因",
            "",
            "| 场景 | 定义 Case | 已选 | 机器通过 | 机器失败 | 机器无法判定 | 未执行 | 复核状态 | 复核通过/失败/无法判定 |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
        ])
        for scene in analysis["scenes"]:
            counts = scene.get("machine_counts", scene.get("counts"))
            scene_reviews = scene.get("case_reviews", [])
            reviewed = {name: sum(item.get("reviewed_verdict") == name for item in scene_reviews) for name in VERDICTS}
            lines.append(
                f"| {cell(scene['scene'])} | {len(scene['case_ids'])} | "
                f"{len(scene['selected_case_ids'])} | "
                f"{counts['passed']} | {counts['failed']} | {counts['inconclusive']} | "
                f"{counts['not_executed']} | {scene.get('review_status', scene.get('status'))} | "
                f"{reviewed['passed']}/{reviewed['failed']}/{reviewed['inconclusive']} |"
            )
        lines.append("")
        for scene in analysis["scenes"]:
            session = scene.get("analysis_session") or {}
            reference = session.get("evidence_ref")
            link = f" [阅读核对记录]({reference})" if reference else ""
            lines.append(f"- {cell(scene['scene'])}：{cell(scene.get('review_reason', ''))}{link}")
        lines.extend(["", "### 缺口与归因", ""])
        findings = [(scene["scene"], item) for scene in analysis["scenes"] for item in scene.get("findings", [])]
        if inputs.get("review_contract"):
            diagnosis = analysis.get("source_diagnosis") or {}
            session = diagnosis.get("analysis_session") or {}
            reference = session.get("evidence_ref")
            link = f" [源码阅读记录]({reference})" if reference else ""
            lines.extend([f"源码诊断：{cell(diagnosis.get('reason', '尚未请求。'))}{link}", ""])
            findings.extend(("源码诊断", item) for item in diagnosis.get("findings", []))
        if not findings:
            lines.extend(["未形成结构化缺口与根因假设；这不表示不存在缺口。", ""])
        for scene_name, finding in findings:
            refs = "、".join(f"[{cell(ref)}]({ref})" for ref in finding["evidence_refs"])
            lines.extend([
                f"#### {cell(scene_name)} · {cell(finding['category'])}",
                "",
                f"- 观察到的缺口：{cell(finding['observed_gap'])}",
                f"- 根因假设：{cell(finding['root_cause_hypothesis'])}",
                f"- 支持 Case：{', '.join(finding['support_case_ids'])}；证据：{refs}",
                f"- 反例 Case：{', '.join(finding['counterexample_case_ids']) or '无'}",
                f"- 替代解释：{cell(finding['alternative'])}",
                f"- 证伪方法：{cell(finding['falsification'])}",
                "",
            ])

        lines.extend(["### 人工记录的研究缺口", ""])
        if gaps:
            lines.extend([
                "| 分类 | 标题 | 观察 | 下一步 | 证据 |",
                "| --- | --- | --- | --- | --- |",
            ])
            for gap in gaps:
                ref = gap.get("evidence_ref")
                evidence = f"[{cell(ref)}]({ref})" if ref else "-"
                lines.append(
                    f"| {cell(gap['classification'])} | {cell(gap['title'])} | {cell(gap['observed'])} | "
                    f"{cell(gap['next_step'])} | {evidence} |"
                )
            lines.append("")
        else:
            lines.extend(["本 Run 未追加人工研究缺口。", ""])
    lines.extend([
        "## Case 结果与证据复核",
        "",
    ])
    if analysis:
        lines.extend([
            cell(analysis.get("review_reason", "历史 Run 未记录统一复核状态。")),
            "",
        ])
    lines.extend([
        "有逐 Case 复核时，判定说明采用复核理由；否则采用机器观察。原始机器观察保留在 [`results.jsonl`](results.jsonl)。",
        "",
        "| Case | 输入 | 判定依据 | 执行状态 | 机器结论 | 复核结论 | 是否修正 | 判定说明 | 证据 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ])
    for row in rows:
        evidence_ref = row["evidence_ref"]
        contract = (case_contracts or {}).get(row["input_id"], {})
        basis = cell(contract.get("expected_behavior", ""))
        verdict = VERDICT_ZH.get(row["verdict"], row["verdict"])
        reviewed = reviews.get(row["input_id"])
        reviewed_verdict = VERDICT_ZH[reviewed["reviewed_verdict"]] if reviewed else "-"
        corrected = (
            "是" if reviewed and reviewed["machine_verdict"] != reviewed["reviewed_verdict"]
            else "否" if reviewed else "-"
        )
        decision_reason = cell(reviewed["reason"] if reviewed else row["observation"])
        evidence_refs = list(dict.fromkeys([
            evidence_ref,
            *(reviewed["evidence_refs"] if reviewed else []),
        ]))
        evidence = "、".join(f"[{cell(ref)}]({ref})" for ref in evidence_refs)
        case_label = f"`{cell(row['input_id'])}`"
        if row["execution_status"] == "skipped":
            case_label = f"~~{case_label}~~"
        lines.append(
            f"| {case_label} | {cell('<br>'.join(contract.get('inputs', [])))} | {basis} | "
            f"{EXECUTION_STATUS_ZH.get(row['execution_status'], row['execution_status'])} | "
            f"{verdict} | {reviewed_verdict} | {corrected} | {decision_reason} | {evidence} |"
        )
    if not rows:
        lines.append("| - | - | - | - | - | - | - | 本 Run 未记录 Case 结果。 | - |")
    if comparison_markdown:
        lines.extend(["", comparison_markdown])
    lines.extend([
        "",
        "## 结构化记录",
        "",
        "机器结果、证据复核与后续分析以 [`summary.json`](summary.json)、[`results.jsonl`](results.jsonl) 和 [`analysis.json`](analysis.json) 为准。人工缺口以 `gaps.jsonl` 为准（如存在）。",
        "",
    ])
    path.write_text("\n".join(lines), encoding="utf-8")


def case_contracts_for(run_dir: Path) -> dict[str, dict]:
    value = read_frozen_inputs(run_dir)
    cases = value.get("evaluation_cases", []) if isinstance(value, dict) else []
    return {
        case["case_id"]: case
        for case in cases
        if isinstance(case, dict) and isinstance(case.get("case_id"), str)
    }


def assert_frozen_run_identity(manifest: dict, inputs: dict | None = None) -> None:
    """仅核对 Run 已冻结的身份，当前业务工作树不能补齐或覆盖它。"""
    source = manifest.get("source_id")
    try:
        agent, variant, revision = business_source_identity(source)
    except ValueError as error:
        raise ValueError("Run 清单的业务来源身份无效") from error
    if manifest.get("agent_id") != agent:
        raise ValueError("Run 清单的 Agent 与业务来源身份冲突")
    identity = {"agent_id": agent, "source_id": source, "experiment_id": source, "run_id": manifest.get("run_id")}
    if variant:
        if not revision:
            raise ValueError("变体 Run 须绑定固定 Git 提交")
        identity.update({"variant_id": variant, "source_ref": "git:" + revision,
                         "source_path": f"agents/{agent}/variants/{variant}"})
        if inputs is not None and any(inputs.get(key) != identity[key] for key in ("variant_id", "source_ref", "source_path")):
            raise ValueError("变体 Run 缺少匹配的冻结来源记录")
    for value in (manifest, inputs):
        if value is not None and any(key in value and value[key] != expected for key, expected in identity.items()):
            raise ValueError("冻结来源 Agent、版本或 Run 身份与实际 Run 不一致")


def read_run_manifest(path: Path) -> dict[str, str]:
    if path.is_symlink() or path.parent.is_symlink():
        raise ValueError("Run 清单不能是符号链接")
    manifest = read_flat_yaml(path)
    if not RUN_ID_RE.fullmatch(path.parent.name) or manifest.get("run_id") != path.parent.name:
        raise ValueError("run.yaml 的 run_id 缺失或与目录不一致")
    if manifest.get("status") not in RUN_STATUSES:
        raise ValueError("run.yaml 的 status 缺失或无效")
    assert_frozen_run_identity(manifest)
    return manifest


def read_frozen_inputs(run_dir: Path, manifest: dict | None = None) -> dict:
    path = run_dir / "inputs.lock.json"
    if path.is_symlink():
        raise ValueError("inputs.lock.json 不能是符号链接")
    inputs = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(inputs, dict):
        raise ValueError("inputs.lock.json 必须是对象")
    assert_frozen_run_identity(manifest if manifest is not None else read_run_manifest(run_dir / "run.yaml"), inputs)
    return inputs


def load_run_manifest(repo: Path, run_id: str) -> tuple[Path, dict[str, str]]:
    if not RUN_ID_RE.fullmatch(run_id):
        raise ValueError("run 必须是 run-<UUIDv4>")
    run_dir = runs_root(repo) / run_id
    if not run_dir.is_dir() or run_dir.is_symlink():
        raise ValueError(f"unknown run: {run_id}")
    return run_dir, read_run_manifest(run_dir / "run.yaml")


def selected_input_ids(run_dir: Path) -> set[str]:
    value = read_frozen_inputs(run_dir)
    cases = value.get("evaluation_cases") if isinstance(value, dict) else None
    identifiers = [case.get("case_id") for case in cases] if isinstance(cases, list) else None
    if not isinstance(identifiers, list) or not identifiers \
            or any(not isinstance(identifier, str) or not identifier for identifier in identifiers):
        raise ValueError("inputs.lock.json 缺少有效的 Case 锁定")
    return set(identifiers)


def validate_evidence_ref(run_dir: Path | None, value: object) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("evidence_ref must be a non-empty relative path")
    relative = Path(value)
    if relative.is_absolute() or any(part in {"", ".", ".."} for part in relative.parts):
        raise ValueError("evidence_ref must be a safe relative path")
    if run_dir is None:
        return
    target = run_dir / relative
    material = target.is_file() and not target.is_symlink() and target.stat().st_size > 0
    if target.is_dir() and not target.is_symlink():
        material = any(path.is_file() and not path.is_symlink() and path.stat().st_size > 0
                       for path in target.rglob("*"))
    if not material:
        raise ValueError("evidence_ref must point to material evidence inside the Run")


def validate_trial_row(
    run_id: str,
    row: dict,
    allowed_input_ids: set[str] | None = None,
    run_dir: Path | None = None,
) -> None:
    missing = [field for field in RESULT_FIELDS if field not in row]
    if missing:
        raise ValueError("trial row missing fields: " + ", ".join(missing))
    if row["run_id"] != run_id:
        raise ValueError("trial row run_id must match the selected Run")
    for field in ("trial_id", "input_id", "observation"):
        if not isinstance(row[field], str) or not row[field].strip():
            raise ValueError(f"{field} must be a non-empty string")
    if allowed_input_ids is not None and row["input_id"] not in allowed_input_ids:
        raise ValueError("input_id must be selected by this Run's evaluation contract")
    if not isinstance(row["execution_status"], str) or row["execution_status"] not in EXECUTION_STATUSES:
        raise ValueError("execution_status must be one of completed/error/skipped")
    if not isinstance(row["verdict"], str) or row["verdict"] not in VERDICTS:
        raise ValueError("verdict must be one of passed/failed/inconclusive")
    if row["execution_status"] != "completed" and row["verdict"] != "inconclusive":
        raise ValueError("error/skipped execution must have inconclusive verdict")
    if row["execution_status"] == "error" and not (
        isinstance(row.get("failure_reason"), str) and row["failure_reason"].strip()
    ):
        raise ValueError("error execution must carry failure_reason")
    validate_evidence_ref(run_dir, row["evidence_ref"])


def run_view(repo: Path, run_id: str, case_id: str | None = None) -> dict:
    run_dir, manifest = load_run_manifest(repo, run_id)
    missing = []
    inputs_path = run_dir / "inputs.lock.json"
    if inputs_path.is_symlink():
        raise ValueError("inputs.lock.json 不能是符号链接")
    try:
        inputs = json.loads(inputs_path.read_text(encoding="utf-8"))
        if not isinstance(inputs, dict):
            raise ValueError("inputs.lock.json 必须是对象")
    except (OSError, ValueError):
        inputs = {}
        missing.append("inputs.lock.json 无法读取，冻结来源与用例未知")
    assert_frozen_run_identity(manifest, inputs)
    if manifest.get("recovery_note"):
        missing.append(manifest["recovery_note"])
    locked_cases = inputs.get("evaluation_cases")
    # 历史 Run 只有选择记录时，保留未知合同，不用当前定义补造冻结事实。
    frozen = {case["case_id"]: case for case in locked_cases} if isinstance(locked_cases, list) else {
        selected_id: None for selected_id in inputs.get("evaluation_selection", {}).get("case_ids", [])
    }
    if case_id and case_id not in frozen:
        raise ValueError(f"Run 未选择 Case：{case_id}")
    evaluation_path = Path(inputs.get("evaluation_path", (_evaluation_source.get() or repo) / manifest["evaluation_ref"]))
    try:
        independent = inputs.get("independent_evaluation")
        if independent is not None:
            if not isinstance(independent, dict) or not isinstance(independent.get("manifest_sha256"), str):
                raise ValueError("独立评测资产的冻结身份无效")
            _path, evaluation, _receipt = read_independent_evaluation(
                repo, independent["manifest_sha256"], inputs.get("source_id"), shared_evaluation_store=evaluation_pg_enabled(),
            )
        else:
            evaluation = load_evaluation(evaluation_path)
        current = evaluation["cases"]
    except (OSError, ValueError) as error:
        current = None
        missing.append(f"当前评测无法解析，合同比较未知：{error}")
    rows_path = run_dir / "results.jsonl"
    rows = [json.loads(line) for line in rows_path.read_text(encoding="utf-8").splitlines() if line.strip()] if rows_path.is_file() else []
    analysis_path = run_dir / "analysis.json"
    analysis = json.loads(analysis_path.read_text(encoding="utf-8")) if analysis_path.is_file() else {}
    diagnosis = analysis.get("source_diagnosis")
    if inputs.get("source_diagnosis_mode") == "on-failure" and isinstance(diagnosis, dict) \
            and diagnosis.get("status") == "not_requested" and manifest["status"] in FINAL_STATUSES:
        if analysis_path.is_symlink() or hashlib.sha256(analysis_path.read_bytes()).hexdigest() != manifest.get("analysis_sha256"):
            raise ValueError("按失败诊断 Run 的封存 analysis.json 摘要不匹配")
    reviews = {item["case_id"]: item for scene in analysis.get("scenes", [])
               for item in scene.get("case_reviews", [])}
    findings = (analysis.get("source_diagnosis", {}).get("findings", []) if inputs.get("review_contract") else
                [item for scene in analysis.get("scenes", []) for item in scene.get("findings", [])])
    summary_path = run_dir / "summary.json"
    summary = json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.is_file() else None
    image_path = run_dir / "evidence/dsh-image.json"
    image = json.loads(image_path.read_text(encoding="utf-8")) if image_path.is_file() else None
    if not isinstance(locked_cases, list):
        missing.append("inputs.lock.json 未冻结 Case 定义，无法判断合同是否变化")
    if summary is None:
        missing.append("summary.json")
    if image is None:
        missing.append("evidence/dsh-image.json")
    cases = []
    for selected_id, contract in frozen.items():
        if case_id and selected_id != case_id:
            continue
        selected_rows = [row for row in rows if row["input_id"] == selected_id]
        review = reviews.get(selected_id)
        evidence_dir = run_dir / "evidence" / selected_id
        response_path = evidence_dir / "response.json"
        response = json.loads(response_path.read_text(encoding="utf-8")) if response_path.is_file() else None
        trace_path = evidence_dir / "trace.jsonl"
        session_created_at = None
        if trace_path.is_file():
            with trace_path.open(encoding="utf-8") as trace:
                first_line = trace.readline()
            if first_line.strip():
                created = json.loads(first_line).get("event", {}).get("createdAt")
                if isinstance(created, (int, float)):
                    session_created_at = datetime.fromtimestamp(created / 1000, timezone.utc).isoformat()
        refs = list(dict.fromkeys([
            *(row["evidence_ref"] for row in selected_rows),
            *(review.get("evidence_refs", []) if review else []),
        ]))
        evidence = []
        for ref in refs:
            try:
                validate_evidence_ref(run_dir, ref)
                evidence.append({"path": (run_dir / ref).relative_to(repo).as_posix(), "present": True})
            except ValueError:
                evidence.append({"path": ref, "present": False})
                missing.append(f"{selected_id}: {ref}")
        checks_path = evidence_dir / "checks.json"
        checks = json.loads(checks_path.read_text(encoding="utf-8")) if checks_path.is_file() else None
        calls = {}
        tools_path = evidence_dir / "tools.jsonl"
        if tools_path.is_file():
            for line in tools_path.read_text(encoding="utf-8").splitlines():
                event = json.loads(line).get("event", {})
                data = event.get("data", {})
                if event.get("type") == "tool/call":
                    calls[data.get("callId")] = {"name": data.get("name"), "status": "no_result"}
                elif event.get("type") == "plugin:hep-evaluation/command-tool-result":
                    calls[data["call_id"]] = {"name": data["name"], "origin": "native-command",
                                              "command_id": data["command_id"], "status": "error" if data["is_error"] else "ok"}
                elif event.get("type") == "tool/result":
                    message = data.get("message", {})
                    call_id = message.get("source", {}).get("callId")
                    if call_id in calls:
                        error = data.get("error")
                        calls[call_id]["status"] = "error" if error or message.get("isError") else "ok" if message else "unknown"
                        calls[call_id]["error_code"] = error.get("code") if isinstance(error, dict) else None
        if not selected_rows:
            missing.append(f"{selected_id}: results.jsonl")
        if checks is None:
            missing.append(f"{selected_id}: checks.json")
        cases.append({
            "case_id": selected_id,
            "frozen": contract,
            "current": current.get(selected_id) if current is not None else None,
            "contract_changed": current.get(selected_id) != contract if contract is not None and current is not None else None,
            "trials": selected_rows,
            "output": response.get("assistant_texts") if response else None,
            "actual_routes": [turn.get("route") for turn in response.get("turns", [])] if response else None,
            "registered_tools": [turn.get("tool_names") for turn in response.get("turns", [])] if response else None,
            "tool_calls": list(calls.values()),
            "review": review,
            "findings": [finding for finding in findings if selected_id in finding.get("support_case_ids", [])
                         or selected_id in finding.get("counterexample_case_ids", [])],
            "load_observation": {key: checks.get(key) for key in (
                "session_id", "session_preset", "session_workspace", "preset_matches", "workspace_matches",
                "guard",
            )} if checks else None,
            "session_created_at": session_created_at,
            "raw_evidence": {name: {"path": (evidence_dir / name).relative_to(repo).as_posix(),
                                    "present": (evidence_dir / name).is_file()}
                             for name in ("response.json", "trace.jsonl", "tools.jsonl", "judge.json",
                                          "judge-trace.jsonl", "checks.json")},
            "evidence": evidence,
        })
    return {
        "run_id": run_id,
        "run_path": run_dir.relative_to(repo).as_posix(),
        "manifest": manifest,
        "source": {**{key: inputs.get(key) for key in (
            "source_id", "baseline_ref", "git_version", "evaluation_sha256",
            "executor", "model", "created_at", "compare_to_run_id", "candidate_sha256",
            "review_mode", "configured_capabilities", "dependency_env",
            "program_origin", "asset_origin", "business_origin", "evaluation_implementation", "declared_guard", "business_entry", "source_ref", "source_path", "variant_id", "source_snapshot_root", "evaluation_source", "mcp_fixture",
        )}, **({"review_contract": inputs["review_contract"]} if "review_contract" in inputs else {}),
            **({"independent_evaluation": inputs["independent_evaluation"]} if "independent_evaluation" in inputs else {}),
            **({"required_mcp_tools": inputs["required_mcp_tools"]} if "required_mcp_tools" in inputs else {}),
            "source_diagnosis_mode": inputs.get("source_diagnosis_mode", "always"),
            "candidate_trees": {key: {"tree_sha256": value.get("tree_sha256"),
                                        "file_count": value.get("file_count")}
                                  for key, value in inputs.get("harness_trees", {}).items()},
            "inputs_lock_path": (run_dir / "inputs.lock.json").relative_to(repo).as_posix()},
        "candidate_path": inputs.get("candidate_path", f"business-agents/agents/{manifest['agent_id']}"),
        "image": image,
        "summary": summary,
        **({"source_diagnosis": diagnosis} if "review_contract" in inputs else {}),
        "uncovered_case_ids": [item["case_id"] for item in inputs.get("case_catalog", [])
                               if item["case_id"] not in frozen],
        "cases": cases,
        "missing": missing,
    }


def comparison_run_view(repo: Path, run_id: str, agent_id: str | None = None,
                        case_id: str | None = None) -> dict:
    run_dir, manifest = load_run_manifest(repo, run_id)
    if agent_id and manifest.get("agent_id") != agent_id:
        raise ValueError("只能比较同一 Agent 的 Run")
    if manifest.get("status") not in FINAL_STATUSES:
        raise ValueError("对照 Run 必须已封存")
    for field, name in (("results_sha256", "results.jsonl"), ("summary_sha256", "summary.json"),
                        ("analysis_sha256", "analysis.json"), ("report_sha256", "report.md")):
        expected = manifest.get(field)
        if not expected or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise ValueError(f"对照 Run 缺少有效 {field}")
        path = run_dir / name
        if path.is_symlink() or (not path.is_file() and (name != "results.jsonl" or path.exists())):
            raise ValueError(f"对照 Run 缺少有效 {name}")
        actual = hashlib.sha256(path.read_bytes() if path.is_file() else b"").hexdigest()
        if actual != expected:
            raise ValueError(f"对照 Run {name} 摘要不匹配")
    inputs = read_frozen_inputs(run_dir, manifest)
    if inputs.get("mcp_fixture"):
        fixture = run_dir / "evidence/mcp-fixture.json"
        if fixture.is_symlink() or not fixture.is_file() or hashlib.sha256(fixture.read_bytes()).hexdigest() != inputs["mcp_fixture"].get("sha256"):
            raise ValueError("对照 Run MCP fixture 原始字节缺失或摘要不匹配")
    return run_view(repo, run_id, case_id)


def compare_views(left: dict, right: dict) -> dict:
    completed = subprocess.run(
        [NODE_EXECUTABLE, str(ADAPTER / "run-comparison.ts")],
        input=json.dumps({"left": left, "right": right}, ensure_ascii=False),
        text=True, capture_output=True, check=False, timeout=30,
    )
    if completed.returncode:
        raise ValueError("Run 对照生成失败")
    return json.loads(completed.stdout)


def run_index_facts(run_dir: Path, manifest: dict, *, case_cursor: int | None = None) -> dict:
    """从本 Run 的冻结用例与结果生成列表摘要，不读取当前用例或轨迹。"""
    facts = {"title": None, "case_scope": None, "case_counts": None, "effective_verdict": None}
    page_by_id = {}
    if case_cursor is not None:
        facts.update(cases=[], next_case_cursor=None, frozen_case_contracts=None, uncovered_case_count=None)
    summary_path = run_dir / "summary.json"
    try:
        summary = json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.is_file() and not summary_path.is_symlink() else None
    except (OSError, ValueError):
        summary = None
    if manifest.get("status") == "completed" and isinstance(summary, dict) and summary.get("run_id", manifest.get("run_id")) == manifest.get("run_id"):
        verdict = summary.get("effective_verdict")
        if verdict is None:
            verdict = summary.get("machine_overall_verdict")
        if verdict is None:
            verdict = summary.get("overall_verdict")
        if verdict in VERDICTS:
            facts["effective_verdict"] = verdict

    inputs_path = run_dir / "inputs.lock.json"
    if inputs_path.is_symlink():
        raise ValueError("inputs.lock.json 不能是符号链接")
    try:
        inputs = json.loads(inputs_path.read_text(encoding="utf-8")) if inputs_path.is_file() else None
    except (OSError, ValueError):
        inputs = None
    if not isinstance(inputs, dict):
        return facts
    assert_frozen_run_identity(manifest, inputs)
    if isinstance(inputs.get("source_ref"), str) and re.fullmatch(r"git:[a-f0-9]{40}", inputs["source_ref"]):
        facts["source_ref"] = inputs["source_ref"]
    evaluated_instance = inputs.get("evaluation_instance")
    if isinstance(evaluated_instance, dict):
        digest = evaluated_instance.get("asset_digest")
        if isinstance(digest, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            facts["evaluated_instance_asset_digest"] = digest
    if case_cursor is not None:
        facts["evaluation_sha256"] = inputs.get("evaluation_sha256")
    if "review_contract" in inputs:
        valid_summary = isinstance(summary, dict) and summary.get("schema_version") == "4.0" \
            and summary.get("run_id") == manifest.get("run_id")
        facts.update({"review_contract": inputs["review_contract"],
                      "review_status": summary.get("review_status") if valid_summary else None,
                      "source_diagnosis": summary.get("source_diagnosis") if valid_summary else None})
        if not valid_summary or summary.get("effective_verdict") not in VERDICTS:
            facts["effective_verdict"] = None
    frozen = inputs.get("evaluation_cases")
    if isinstance(frozen, list):
        selected = [item for item in frozen if isinstance(item, dict) and isinstance(item.get("case_id"), str)]
        case_ids = list(dict.fromkeys(item["case_id"] for item in selected))
    else:
        selected = []
        selection = inputs.get("evaluation_selection")
        raw_ids = selection.get("case_ids") if isinstance(selection, dict) else None
        if not isinstance(raw_ids, list):
            return facts
        case_ids = list(dict.fromkeys(item for item in raw_ids if isinstance(item, str)))
    catalog = inputs.get("case_catalog")
    if case_cursor is not None:
        next_cursor = case_cursor + 20
        page_ids = case_ids[case_cursor:next_cursor]
        titles = {item["case_id"]: item.get("title") for item in selected if item["case_id"] in page_ids}
        page_by_id = {case_id: {"case_id": case_id, "verdict": None} for case_id in page_ids}
        for case_id, row in page_by_id.items():
            title = titles.get(case_id)
            if isinstance(title, str):
                row["title"] = title[:60]
        uncovered = ({item["case_id"] for item in catalog
                      if isinstance(item, dict) and isinstance(item.get("case_id"), str)}.difference(case_ids)
                     if isinstance(catalog, list) else None)
        facts.update(cases=list(page_by_id.values()), frozen_case_contracts=isinstance(frozen, list),
                     next_case_cursor=next_cursor if next_cursor < len(case_ids) else None,
                     uncovered_case_count=len(uncovered) if uncovered is not None else None)
    if not case_ids:
        return facts
    facts["case_scope"] = f"{len(case_ids)} 项已选用例"
    scene_by_id = {item["case_id"]: item.get("scene") for item in catalog
                   if isinstance(item, dict) and isinstance(item.get("case_id"), str) and isinstance(item.get("scene"), str)} if isinstance(catalog, list) else {}
    scenes = {scene_by_id.get(case_id) for case_id in case_ids}
    scene = next(iter(scenes)) if len(scenes) == 1 else None
    scene_name = scene.strip() if isinstance(scene, str) else ""
    first_title = selected[0].get("title") if selected else None
    if len(case_ids) == 1 and isinstance(first_title, str) and first_title.strip():
        facts["title"] = first_title.strip()
    elif scene_name and scene_name not in ("未分组", "未分类", "无分组"):
        facts["title"] = scene_name if scene_name.endswith(("评测", "验证")) else f"{scene_name}评测"
    elif isinstance(first_title, str) and first_title.strip():
        facts["title"] = f"{first_title.strip()}等 {len(case_ids)} 项用例"
    else:
        facts["title"] = f"{len(case_ids)} 项用例评测"

    results_path = run_dir / "results.jsonl"
    analysis_path = run_dir / "analysis.json"
    try:
        if results_path.is_symlink() or analysis_path.is_symlink():
            return facts
        rows = [json.loads(line) for line in results_path.read_text(encoding="utf-8").splitlines() if line.strip()] if results_path.is_file() else []
        analysis = json.loads(analysis_path.read_text(encoding="utf-8")) if analysis_path.is_file() else {}
        if not isinstance(analysis, dict) or not isinstance(analysis.get("scenes", []), list) or not all(isinstance(row, dict) for row in rows):
            return facts
    except (OSError, ValueError):
        return facts
    trials = {case_id: [] for case_id in case_ids}
    for row in rows:
        if isinstance(row.get("input_id"), str) and row["input_id"] in trials:
            trials[row["input_id"]].append(row.get("verdict"))
    reviews = {item["case_id"]: item.get("reviewed_verdict") for scene in analysis.get("scenes", []) if isinstance(scene, dict)
               for item in (scene.get("case_reviews") if isinstance(scene.get("case_reviews"), list) else [])
               if isinstance(item, dict) and isinstance(item.get("case_id"), str)}
    counts = {key: 0 for key in (*VERDICTS, "mixed", "pending")}
    for case_id in case_ids:
        reviewed = reviews.get(case_id)
        verdicts = trials[case_id]
        observed = reviewed if reviewed in VERDICTS else ("pending" if not verdicts or any(verdict not in VERDICTS for verdict in verdicts)
                   else verdicts[0] if all(verdict == verdicts[0] for verdict in verdicts) else "mixed")
        counts[observed] += 1
        if case_id in page_by_id:
            page_by_id[case_id]["verdict"] = observed
    facts["case_counts"] = {"total": len(case_ids), **counts}
    return facts


def read_run_index(repo: Path) -> tuple[list[tuple[str, str, dict]], list[dict]]:
    """本次查询只读取一次各 Run 的冻结清单与汇总。"""
    records = []
    errors = []
    for path in sorted(runs_root(repo).glob("run-*/run.yaml")):
        if path.is_symlink() or path.parent.is_symlink():
            continue
        agent = None
        try:
            manifest = read_run_manifest(path)
            agent = manifest["agent_id"]
            source_id = manifest["source_id"]
            row = {**{key: manifest.get(key) for key in ("run_id", "status", "created_at", "finished_at", "source_id")},
                   **run_index_facts(path.parent, manifest)}
            records.append((agent, source_id, row))
        except (OSError, ValueError, TypeError, KeyError) as exc:
            errors.append({"agent_id": agent, "source_id": None, "run_id": path.parent.name,
                           "path": path.relative_to(repo).as_posix(), "error": f"运行记录暂不可读（{type(exc).__name__}）"})
    return records, errors


def grouped_agent_runs(records: list[tuple[str, str, dict]], agent: str) -> list[dict]:
    grouped = {}
    for owner, source_id, row in records:
        if owner == agent:
            grouped.setdefault(source_id, []).append(row)
    return [{"source_id": source_id, "experiment_id": source_id, "runs": runs}
            for source_id, runs in sorted(grouped.items())]


def agent_experiments(repo: Path, agent: str, errors: list[dict] | None = None) -> list[dict]:
    records, failures = read_run_index(repo)
    if errors is not None:
        errors.extend(failures)
    return grouped_agent_runs(records, agent)


def command_index(repo: Path, args: argparse.Namespace) -> None:
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", args.agent):
        raise ValueError("agent 必须是小写 kebab-case")
    errors = []
    with evaluation_view(repo, listing=True) as view:
        experiments = agent_experiments(view, args.agent, errors)
    print(json.dumps({"agent_id": args.agent, "evaluation_path": f"agents/{args.agent}/evaluation.md",
                      "experiments": experiments, "errors": errors}, ensure_ascii=False, indent=2))


def command_overview(repo: Path) -> None:
    """全部 Agent 复用同次冻结事实；坏清单只产生一条读取错误。"""
    with evaluation_view(repo, listing=True) as view:
        records, errors = read_run_index(view)
    agents = [{"agent_id": agent, "evaluation_path": f"agents/{agent}/evaluation.md",
               "experiments": grouped_agent_runs(records, agent)}
              for agent in sorted({agent for agent, _, _ in records})]
    print(json.dumps({"agents": agents, "errors": errors}, ensure_ascii=False, indent=2))


def command_show(repo: Path, args: argparse.Namespace) -> None:
    with evaluation_view(repo, args.run) as view:
        print(json.dumps(run_view(view, args.run, args.case), ensure_ascii=False, indent=2))


def command_summary(repo: Path, args: argparse.Namespace) -> None:
    if args.case_cursor < 0:
        raise ValueError("--case-cursor 必须是非负整数")
    run_dir, manifest = load_run_manifest(repo, args.run)
    facts = run_index_facts(run_dir, manifest, case_cursor=args.case_cursor)
    result = {key: manifest.get(key) for key in ("run_id", "status", "source_id", "agent_id", "created_at", "finished_at")}
    result.update({key: facts.get(key) for key in ("source_ref", "evaluation_sha256", "case_counts", "effective_verdict", "review_status", "cases",
                                                   "next_case_cursor", "frozen_case_contracts", "uncovered_case_count")})
    result["run_path"] = run_dir.relative_to(repo).as_posix()
    result["model_projection"] = "空判定、计数或覆盖信息表示未知。按 run_id 和 case_id 读取冻结口径及原证据。"
    print(json.dumps(result, ensure_ascii=False))


def command_compare(repo: Path, args: argparse.Namespace) -> None:
    with evaluation_view(repo, args.left, args.right) as view:
        left = comparison_run_view(view, args.left, case_id=args.case)
        right = comparison_run_view(view, args.right, left["manifest"]["agent_id"], args.case)
    result = compare_views(left, right)
    result.pop("markdown")
    print(json.dumps(result, ensure_ascii=False, indent=2))


def command_init(repo: Path, args: argparse.Namespace) -> None:
    review_mode = args.review_mode or ("ai" if args.selection_mode == "full" else "none")
    diagnosis_mode = source_diagnosis_mode(getattr(args, "source_diagnosis", "always"),
                                          executor=args.executor, review_mode=review_mode)
    required_mcp_tools = validate_required_mcp_tools(getattr(args, "required_mcp_tools", []), args.executor)
    independent = getattr(args, "independent_evaluation", None)
    if independent is not None:
        if not getattr(args, "source_ref", None) or getattr(args, "evaluation_source", None) or getattr(args, "instance_name", None):
            raise ValueError("独立评测必须固定 Git 提交、使用新实例并单独指定评测资产")
        if not getattr(args, "expected_inputs_sha256", None):
            raise ValueError("独立评测须使用原预览的冻结输入摘要")
        evaluation_path, evaluation, receipt = read_independent_evaluation(
            repo, independent, args.source, shared_evaluation_store=evaluation_pg_enabled(),
        )
    if evaluation_pg_enabled():
        evaluation_store(repo, "verify")
    allocated_id = os.environ.get("HARNESS_EVAL_RUN_ID")
    supplied_id = getattr(args, "run_id", None)
    if supplied_id and allocated_id and supplied_id != allocated_id:
        raise ValueError("--run-id 与 HARNESS_EVAL_RUN_ID 不一致")
    run_id = supplied_id or allocated_id or "run-" + str(uuid.uuid4())
    if not isinstance(run_id, str) or not RUN_ID_RE.fullmatch(run_id) or run_id != run_id.lower():
        raise ValueError("run_id 必须是小写 run-UUIDv4")
    contract = resolve(args.source, repo=repo, source_ref=getattr(args, "source_ref", None),
                       **({"evaluation_source": args.evaluation_source} if getattr(args, "evaluation_source", None) else {}))
    instance_name = getattr(args, "instance_name", None)
    instance_runtime = getattr(args, "instance_runtime", None)
    if instance_name:
        if not instance_runtime:
            raise ValueError("复用既有实例需从评测入口取得实际运行身份")
        contract = evaluation_instance_contract(contract, instance_name, json.loads(instance_runtime))
    elif instance_runtime:
        raise ValueError("实际运行身份必须绑定既有评测实例")
    elif not getattr(args, "mcp_fixture", None):
        contract["image"] = {**contract.get("image", {}), **selected_workspace_image(repo)}
    source_id = contract.get("source_id")
    agent_id = contract.get("agent_id")
    if contract.get("source_kind") != "business" or not isinstance(source_id, str) or not source_id.startswith("business:"):
        raise ValueError("当前评测只接受固定 business:<agent-id>@<commit> 来源")
    if not isinstance(agent_id, str) or not agent_id:
        raise ValueError("business 来源缺少 Agent 身份")
    if contract.get("variant_id") and not contract.get("source_ref"):
        raise ValueError("变体评测须使用已冻结的 Git 提交")
    baseline_ref = args.baseline_ref or "none:first-business-run"
    if not valid_baseline_ref(baseline_ref):
        raise ValueError("baseline_ref must be git:<commit>, release:<id> or none:first-business-run")
    evaluation_relative = Path(contract.get("evaluation_source_path") or f"agents/{agent_id}/evaluation.md")
    if independent is not None:
        evaluation_relative = evaluation_path.relative_to(repo)
        contract["independent_evaluation"] = receipt
    else:
        evaluation_path = Path(contract.get("evaluation_path", Path(contract.get("reference_root", repo)) / "evaluation.md"))
        evaluation = load_evaluation(evaluation_path)
    cases = execution_from(evaluation, args.case)
    catalog = evaluation["catalog"]
    selected = [case["case_id"] for case in cases]
    expected = [item["case_id"] for item in catalog if args.selection_mode == "full"
                or args.selection_mode == "fast" and item["fast"]]
    if args.selection_mode != "explicit" and selected != expected:
        raise ValueError("selection_mode 与所选 Case 不一致")
    evaluation_ref = evaluation_relative.as_posix()
    version = git_version(repo)
    comparison_ref = getattr(args, "compare_to", None)
    if comparison_ref:
        with evaluation_view(repo, comparison_ref) as view:
            comparison_run_view(view, comparison_ref, agent_id)
    candidate = Path(contract["candidate_root"]).parent
    root_exclusions = business_root_exclusions(contract)
    source_digest = candidate_digest(candidate, root_exclusions)
    expected_inputs = getattr(args, "expected_inputs_sha256", None)
    if expected_inputs and expected_inputs != run_input_fingerprint(
        contract, source_digest, cases, getattr(args, "model_policy", None), source_diagnosis=diagnosis_mode,
        required_mcp_tools=required_mcp_tools,
    ):
        raise ValueError("评测来源、用例、模型策略、源码诊断策略、必需 MCP 工具或 Runtime 在预览后已变化，请重新预览")
    run_dir = runs_root(repo) / run_id
    runs = runs_root(repo)
    if independent is not None:
        runs.parent.mkdir(mode=0o700, exist_ok=True)
        runs.mkdir(mode=0o700, exist_ok=True)
    else:
        runs.mkdir(parents=True, exist_ok=True)
    # Run 查询在数据根内按编号唯一定位。
    descriptor = os.open(runs, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        run_dir.mkdir(mode=0o700 if independent is not None else 0o777, exist_ok=False)
    finally:
        os.close(descriptor)
    committed = False
    try:
        try:
            process_stat = Path(f"/proc/{os.getpid()}/stat").read_text(encoding="utf-8")
            process_start = process_stat[process_stat.rfind(")") + 2:].split()[19]
        except (OSError, IndexError):
            process_start = None
        marker = run_dir / ".initialization.json"
        marker.write_text(json.dumps({
            "schema_version": "1.0", "run_id": run_id, "workspace_id": workspace_id(repo),
            "asset_root": str(repo.resolve()), "pid": os.getpid(), "parent_pid": os.getppid(), "process_start": process_start,
            "request_sha256": os.environ.get("HARNESS_EVAL_REQUEST_SHA256"),
        }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        inputs = {
            "schema_version": "2.0",
            "run_id": run_id,
            "source_id": contract["source_id"],
            "source_kind": contract["source_kind"],
            **({key: contract[key] for key in ("source_path", "variant_id")} if contract.get("variant_id") else {}),
            "baseline_ref": baseline_ref,
            "candidate_sha256": source_digest,
            "runtime_image": contract.get("image", {}),
            **({"evaluation_instance": contract["evaluation_instance"]} if instance_name else {}),
            "created_at": utc_now(),
            "harness_trees": {
                "workspace": external_tree_digest(Path(contract["workspace"])),
                "presets": external_tree_digest(Path(contract["presets"])),
                "managed": external_tree_digest(Path(contract["managed"])),
            },
            "reference_tree": external_tree_digest(Path(contract["reference_root"]), root_exclusions) if contract.get("reference_root") else None,
            "evaluation_sha256": cases_digest(cases),
            "evaluation_cases": cases,
            "case_catalog": catalog,
            "selection_mode": args.selection_mode,
            "review_mode": review_mode,
            **({"source_diagnosis_mode": diagnosis_mode} if diagnosis_mode != "always" else {}),
            **({"required_mcp_tools": required_mcp_tools} if required_mcp_tools else {}),
            "configured_capabilities": contract["config_markers"],
            "declared_guard": contract.get("guard"),
            **({"business_entry": contract["business_entry"]} if "business_entry" in contract else {}),
            "evaluation_implementation": evaluation_implementation(),
            "dependency_env": {name: bool(os.environ.get(name)) for name in
                               contract["required_env_names"] + contract["optional_env_names"]},
            "git_version": version,
            "program_origin": {**git_version(PROGRAM_ROOT), "root": str(PROGRAM_ROOT)},
            "asset_origin": {**version, "workspace_id": workspace_id(repo),
                             "candidate_sha256": source_digest},
            "business_origin": ({**git_version(Path(contract["business_root"])), "root": str(Path(contract["business_root"]))}
                                 if contract.get("business_root") else None),
            "evaluation_path": str(evaluation_path),
        }
        model_contract = review_model_contract(args.executor, inputs["review_mode"])
        if model_contract:
            inputs[model_contract] = freeze_review_contract(repo, agent_id, run_dir,
                                                             getattr(args, "model_policy", None), contract=contract)
        if model_contract == "review_contract":
            harness_review = freeze_harness_review(repo, contract["source_id"], candidate, source_digest)
            if harness_review is not None:
                inputs["harness_review"] = harness_review
        if getattr(args, "evaluation_source", None):
            inputs["evaluation_source"] = args.evaluation_source
        if independent is not None:
            inputs["independent_evaluation"] = contract["independent_evaluation"]
        # 运行记录保存声明原字节，供复核与计量共用；摘要只引用已锁 Harness 条目。
        role_path = Path(contract["managed"]) / "role-tool-matrix.yaml"
        role_locks = [item for item in inputs["harness_trees"]["managed"].get("files", [])
                      if item["path"] == "role-tool-matrix.yaml"]
        if role_locks or role_path.exists() or role_path.is_symlink():
            if len(role_locks) != 1 or not role_path.is_file() or role_path.is_symlink():
                raise ValueError("本地能力声明必须与已锁 Harness 中的普通文件一致")
            role_bytes = role_path.read_bytes()
            if len(role_bytes) != role_locks[0]["size"] \
                    or hashlib.sha256(role_bytes).hexdigest() != role_locks[0]["sha256"]:
                raise ValueError("本地能力声明在创建 Run 时变化")
            role_snapshot = "evidence/managed/role-tool-matrix.yaml"
            target = run_dir / role_snapshot
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(role_bytes)
            inputs["managed_role_snapshot"] = role_snapshot
        if contract.get("source_ref"):
            inputs.update({"source_ref": contract["source_ref"], "source_snapshot_root": Path(contract["source_snapshot_root"]).relative_to(repo).as_posix(),
                           "candidate_path": candidate.relative_to(repo).as_posix()})
        inputs["business_origin"] = {"repository": contract["business_repository"], "tag": contract.get("source_tag"),
                                     "commit": contract.get("source_ref") or git_version(Path(contract["business_repository"]))["commit"],
                                     "dirty": False if contract.get("source_tag") else git_version(Path(contract["business_repository"]))["dirty"]}
        if candidate_digest(candidate, root_exclusions) != source_digest:
            raise ValueError("Candidate changed while locking review inputs")
        fixture_path = getattr(args, "mcp_fixture", None)
        if fixture_path:
            frozen_bytes = Path(fixture_path).read_bytes()
            projected = subprocess.run([NODE_EXECUTABLE, str(ADAPTER / "mcp-fixture.mts"), "fixture", str(candidate), fixture_path],
                                       capture_output=True, text=True, timeout=30)
            if projected.returncode:
                raise ValueError(projected.stderr.strip() or "MCP fixture 无法映射到本次来源")
            inputs["mcp_fixture"] = json.loads(projected.stdout)["metadata"]
            if inputs["mcp_fixture"]["sha256"] != hashlib.sha256(frozen_bytes).hexdigest():
                raise ValueError("MCP fixture 在创建 Run 时变化")
            (run_dir / "evidence").mkdir(exist_ok=True)
            (run_dir / "evidence/mcp-fixture.json").write_bytes(frozen_bytes)
        # 固定外部接口边界样本；两侧比较不能仅凭相同用户输入推定工具返回一致。
        fixture = candidate / "dsh/managed/compute-workflow/fixtures.json"
        if fixture.exists():
            if fixture.is_symlink() or not fixture.is_file():
                raise ValueError("外部输入样本必须是 Candidate 内普通文件")
            frozen_fixture = fixture.read_bytes()
            fixture_value = json.loads(frozen_fixture)
            mode = fixture_value.get("mode")
            if mode not in {"mock-replay", "replay"}:
                raise ValueError("外部输入样本必须明确标记 mock-replay 或 replay")
            inputs["external_inputs"] = {"mode": mode,
                                         "fixture_sha256": hashlib.sha256(frozen_fixture).hexdigest()}
            (run_dir / "evidence").mkdir(exist_ok=True)
            (run_dir / "evidence/external-inputs.json").write_bytes(frozen_fixture)
        if args.model:
            inputs["model"] = args.model
        if args.executor:
            inputs["executor"] = args.executor
        concurrency = getattr(args, "case_concurrency", 1)
        parallel_cases = getattr(args, "parallel_case", [])
        if not 1 <= concurrency <= 8 or len(set(parallel_cases)) != len(parallel_cases) or any(case_id not in [item["case_id"] for item in cases] for case_id in parallel_cases):
            raise ValueError("Case 调度参数无效")
        if concurrency != 1 or parallel_cases:
            if args.executor != "api":
                raise ValueError("Case 并发仅支持 API 执行器")
            inputs["case_schedule"] = {"concurrency": concurrency, "parallel_cases": parallel_cases}
        if comparison_ref:
            inputs["compare_to_run_id"] = comparison_ref
        with (run_dir / "inputs.lock.json").open("w", encoding="utf-8") as handle:
            json.dump(inputs, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        manifest = {
            "schema_version": "2.0",
            "run_id": run_id,
            "experiment_id": contract["source_id"],
            "agent_id": agent_id,
            "kind": args.kind,
            "status": "planned",
            "created_at": utc_now(),
            "source_id": contract["source_id"],
            **({key: contract[key] for key in ("source_path", "variant_id", "source_ref")} if contract.get("variant_id") else {}),
            "baseline_ref": baseline_ref,
            "evaluation_ref": evaluation_ref,
        }
        write_flat_yaml(run_dir / "run.yaml", manifest)
        committed = True
        try:
            marker.unlink()
        except OSError:
            # 清单已提交；残留标记不能使成功的 Run 被当作未创建而删除。
            pass
    except BaseException:
        if not committed:
            # 清单可能已经原子提交，而写入函数尚未正常返回；不能据内存标志回滚。
            try:
                observed = read_run_manifest(run_dir / "run.yaml")
                locked = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
                committed = observed.get("run_id") == run_id and locked.get("run_id") == run_id
            except FileNotFoundError:
                if not os.path.lexists(run_dir / "run.yaml"):
                    shutil.rmtree(run_dir)
            except (OSError, ValueError, TypeError, KeyError):
                # 无法确认提交情况时保留现场，交由按归属核对的恢复路径处理。
                pass
        raise
    print(run_id)


def command_record(repo: Path, args: argparse.Namespace) -> None:
    run_dir, manifest = load_run_manifest(repo, args.run)
    if manifest.get("status") not in {"planned", "running"}:
        raise ValueError("finalized Run refuses new results")
    if args.trial_file == "-":
        row = json.loads(sys.stdin.read())
    else:
        row = json.loads(Path(args.trial_file).read_text(encoding="utf-8"))
    if not isinstance(row, dict):
        raise ValueError("trial must be a JSON object")
    validate_trial_row(args.run, row, selected_input_ids(run_dir), run_dir)
    if row["verdict"] == "passed":
        selected = read_frozen_inputs(run_dir, manifest)["evaluation_cases"]
        case = next(item for item in selected if item["case_id"] == row["input_id"])
        if gap := missing_tool_receipt(run_dir, case):
            row.update(verdict="inconclusive", observation=gap)
    results = run_dir / "results.jsonl"
    if results.is_file():
        for line in results.read_text(encoding="utf-8").splitlines():
            if line.strip() and json.loads(line).get("trial_id") == row["trial_id"]:
                raise ValueError("trial_id duplicated inside the Run")
    append_jsonl(results, row)
    if manifest["status"] == "planned":
        manifest["status"] = "running"
        write_flat_yaml(run_dir / "run.yaml", manifest)
    print(args.run)


def load_gaps(run_dir: Path, run_id: str) -> list[dict]:
    path = run_dir / "gaps.jsonl"
    if not path.is_file():
        return []
    rows = []
    seen = set()
    required = {"gap_id", "run_id", "classification", "title", "observed", "next_step"}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict) or set(row) - required - {"evidence_ref"} or not required <= set(row) \
                or not isinstance(row["gap_id"], str) or not row["gap_id"].startswith("gap-") \
                or row["gap_id"] in seen or row["run_id"] != run_id \
                or not isinstance(row["classification"], str) \
                or row["classification"] not in GAP_CLASSIFICATIONS \
                or any(not isinstance(row[key], str) or not row[key].strip()
                       for key in ("title", "observed", "next_step")):
            raise ValueError("gaps.jsonl 包含无效研究缺口")
        if "evidence_ref" in row:
            validate_evidence_ref(run_dir, row["evidence_ref"])
        seen.add(row["gap_id"])
        rows.append(row)
    return rows


def command_gap(repo: Path, args: argparse.Namespace) -> None:
    run_dir, manifest = load_run_manifest(repo, args.run)
    if manifest.get("status") in FINAL_STATUSES:
        raise ValueError("finalized Run refuses new gaps")
    if not args.title.strip() or not args.observed.strip() or not args.next_step.strip():
        raise ValueError("gap 必须提供非空标题、观察和下一步")
    row = {
        "gap_id": "gap-" + str(uuid.uuid4()),
        "run_id": args.run,
        "classification": args.classification,
        "title": args.title.strip(),
        "observed": args.observed.strip(),
        "next_step": args.next_step.strip(),
    }
    if args.evidence:
        validate_evidence_ref(run_dir, args.evidence)
        row["evidence_ref"] = args.evidence.strip()
    append_jsonl(run_dir / "gaps.jsonl", row)
    print(row["gap_id"])


def command_finalize(repo: Path, args: argparse.Namespace) -> None:
    run_dir, manifest = load_run_manifest(repo, args.run)
    if manifest.get("status") not in {"planned", "running"}:
        if manifest.get("status") in FINAL_STATUSES and evaluation_pg_enabled():
            store_sealed_run(repo, args.run)
            print(args.run)
            return
        raise ValueError("Run is already finalized")
    results = run_dir / "results.jsonl"
    execution_counts = {name: 0 for name in EXECUTION_STATUSES}
    verdict_counts = {name: 0 for name in VERDICTS}
    allowed_input_ids = selected_input_ids(run_dir)
    rows = []
    if results.is_file():
        for line in results.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            row = json.loads(line)
            validate_trial_row(args.run, row, allowed_input_ids, run_dir)
            rows.append(row)
            execution_counts[row["execution_status"]] += 1
            verdict_counts[row["verdict"]] += 1
    if verdict_counts["failed"]:
        machine_overall = "failed"
    elif verdict_counts["inconclusive"] or not sum(verdict_counts.values()):
        machine_overall = "inconclusive"
    else:
        machine_overall = "passed"
    if args.status == "completed":
        covered = {
            json.loads(line)["input_id"]
            for line in results.read_text(encoding="utf-8").splitlines()
            if line.strip()
        } if results.is_file() else set()
        if covered != allowed_input_ids:
            raise ValueError("completed Run must record every selected Case")
    inputs = read_frozen_inputs(run_dir, manifest)
    tool_gaps = {case["case_id"] for case in inputs["evaluation_cases"] if missing_tool_receipt(run_dir, case)}
    if any(row["verdict"] == "passed" and row["input_id"] in tool_gaps for row in rows):
        raise ValueError("缺少冻结用例要求的成功工具回执，无法封存通过结论")
    source_verification = verify_run_source(repo, manifest, inputs)
    final_status = "failed" if args.status == "completed" and source_verification["status"] != "matched" else args.status
    analysis_path = run_dir / "analysis.json"
    if analysis_path.is_file():
        analysis = json.loads(analysis_path.read_text(encoding="utf-8"))
    else:
        analysis = analyze(run_dir, rows, inputs, status=final_status)
    validate_analysis(analysis, run_dir, rows, inputs, repo=repo)
    if final_status == "completed" and inputs.get("review_mode", "ai" if inputs.get("selection_mode") == "full" else "none") == "ai" \
            and analysis.get("review_status") != "completed":
        raise ValueError("已请求 AI 复核的 Run 必须完成全部已选 Case 的证据复核后才能标记 completed")
    if not analysis_path.is_file():
        with analysis_path.open("w", encoding="utf-8") as handle:
            json.dump(analysis, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
    review = summarize_review(analysis)
    effective = "inconclusive" if final_status != "completed" else (
        review["overall_verdict"] if review["status"] == "completed"
        else machine_overall if review["status"] == "not_requested"
        else "inconclusive"
    )
    summary = {
        "schema_version": "4.0" if "review_contract" in inputs else "3.0",
        "run_id": args.run,
        "trial_count": sum(execution_counts.values()),
        "execution_status_counts": execution_counts,
        "machine_trial_verdict_counts": verdict_counts,
        "machine_overall_verdict": machine_overall,
        "review_status": review["status"],
        "reviewed_case_count": review["case_count"],
        "reviewed_case_verdict_counts": review["verdict_counts"],
        "reviewed_overall_verdict": review["overall_verdict"],
        "effective_verdict": effective,
        "source_verification": source_verification,
    }
    if "review_contract" in inputs:
        summary["source_diagnosis"] = summarize_source_diagnosis(analysis)
    gaps = load_gaps(run_dir, args.run)
    summary_path = run_dir / "summary.json"
    with summary_path.open("w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    manifest["status"] = final_status
    manifest["finished_at"] = utc_now()
    comparison_markdown = None
    if inputs.get("compare_to_run_id"):
        with evaluation_view(repo, inputs["compare_to_run_id"]) as view:
            left = comparison_run_view(view, inputs["compare_to_run_id"], manifest["agent_id"])
        comparison_markdown = compare_views(left, run_view(repo, args.run))["markdown"]
    report_path = run_dir / "report.md"
    write_report(
        report_path, manifest, summary, rows, inputs.get("executor"),
        case_contracts_for(run_dir),
        analysis,
        inputs.get("selection_mode"),
        gaps,
        comparison_markdown,
        inputs,
    )
    manifest["results_sha256"] = hashlib.sha256(results.read_bytes() if results.is_file() else b"").hexdigest()
    manifest["summary_sha256"] = hashlib.sha256(summary_path.read_bytes()).hexdigest()
    manifest["report_sha256"] = hashlib.sha256(report_path.read_bytes()).hexdigest()
    manifest["analysis_sha256"] = hashlib.sha256(analysis_path.read_bytes()).hexdigest()
    artifact_index = run_dir / "artifacts/index.json"
    if artifact_index.is_file():
        manifest["artifacts_sha256"] = hashlib.sha256(artifact_index.read_bytes()).hexdigest()
    gaps = run_dir / "gaps.jsonl"
    if gaps.is_file():
        manifest["gaps_sha256"] = hashlib.sha256(gaps.read_bytes()).hexdigest()
    write_flat_yaml(run_dir / "run.yaml", manifest)
    store_sealed_run(repo, args.run)
    if source_verification["status"] != "matched":
        print(f"{source_verification['reason']}: Run {args.run} 已按 {final_status} 封存，有效结论 inconclusive", file=sys.stderr)
    print(args.run)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=REPO, help="仓库根目录")
    commands = parser.add_subparsers(dest="command", required=True)
    init_parser = commands.add_parser("init", help="创建 Run 并记录输入身份")
    init_parser.add_argument("--run-id", help="预分配的 run-UUIDv4；省略时生成新的 Run ID")
    init_parser.add_argument("--source", required=True, help="固定 business:<agent-id>@<commit> 来源")
    init_parser.add_argument("--source-ref", help="固定来源 git:<40位提交>")
    init_parser.add_argument("--evaluation-source", choices=("source", "current"), help="明确选择来源用例或当前用例，所选合同封存到 Run")
    init_parser.add_argument("--independent-evaluation", metavar="MANIFEST_SHA256",
                             help="使用专用私有评测工作区中按摘要授权的评测资产")
    init_parser.add_argument("--mcp-fixture", help="本次 Runtime 的明确 Mock 连接映射 JSON，按原字节封存")
    init_parser.add_argument("--required-mcp-tool", dest="required_mcp_tools", action="append", default=[])
    init_parser.add_argument("--case", action="append", default=[], help="必须显式选择的 Case；可重复")
    init_parser.add_argument("--kind", default="research", choices=RUN_KINDS)
    init_parser.add_argument("--baseline-ref", help="业务 Run 基线引用")
    init_parser.add_argument("--model", help="可选的预期模型标识，不改变 Runtime 设置")
    init_parser.add_argument("--model-policy", help="本次明确评测模型策略；省略时读取已配置业务默认模型，AI 复核时冻结独立评审配置")
    init_parser.add_argument("--expected-inputs-sha256", help="预览已解析评测输入的 SHA-256")
    init_parser.add_argument("--instance-name", help="复用既有实例，保留它的镜像绑定")
    init_parser.add_argument("--instance-runtime", help=argparse.SUPPRESS)
    init_parser.add_argument("--case-concurrency", type=int, default=1)
    init_parser.add_argument("--parallel-case", action="append", default=[])
    init_parser.add_argument("--executor", help="可选的执行通道标识")
    init_parser.add_argument("--compare-to", help="已封存的同 Agent Run ID，封存时在报告中加入对照")
    init_parser.add_argument("--selection-mode", choices=("fast", "full", "explicit"), default="explicit")
    init_parser.add_argument("--review-mode", choices=("ai", "none"), help="默认沿用选择档位的历史复核行为")
    init_parser.add_argument("--source-diagnosis", choices=SOURCE_DIAGNOSIS_MODES, default="always")
    record_parser = commands.add_parser("record", help="追加一条观察")
    record_parser.add_argument("--run", required=True)
    record_parser.add_argument("trial_file", help="Trial JSON 文件；- 表示标准输入")
    gap_parser = commands.add_parser("gap", help="追加一个研究缺口")
    gap_parser.add_argument("--run", required=True)
    gap_parser.add_argument("--classification", required=True, choices=GAP_CLASSIFICATIONS)
    gap_parser.add_argument("--title", required=True)
    gap_parser.add_argument("--observed", required=True)
    gap_parser.add_argument("--next-step", required=True)
    gap_parser.add_argument("--evidence", help="可选证据引用")
    finalize_parser = commands.add_parser("finalize", help="生成摘要并封存 Run")
    finalize_parser.add_argument("--run", required=True)
    finalize_parser.add_argument("--status", required=True, choices=FINAL_STATUSES)
    index_parser = commands.add_parser("index", help="按 Agent 列出业务来源和 Run")
    index_parser.add_argument("--agent", required=True)
    commands.add_parser("overview", help="列出全部 Agent 的业务来源和 Run")
    show_parser = commands.add_parser("show", help="查看 Run 的冻结口径、结果和证据")
    show_parser.add_argument("--run", required=True)
    show_parser.add_argument("--case", help="只查看一个已选 Case")
    summary_parser = commands.add_parser("summary", help="分页查看 Run 的冻结用例索引和汇总判定")
    summary_parser.add_argument("--run", required=True)
    summary_parser.add_argument("--case-cursor", type=int, default=0)
    compare_parser = commands.add_parser("compare", help="并列比较两个 Run 的共同 Case")
    compare_parser.add_argument("--left", required=True)
    compare_parser.add_argument("--right", required=True)
    compare_parser.add_argument("--case", help="只比较一个共同 Case")
    args = parser.parse_args()
    try:
        repo = args.repo.resolve()
        if not repo.is_dir():
            raise ValueError("仓库根目录不存在")
        if args.command == "init":
            command_init(repo, args)
        elif args.command == "record":
            command_record(repo, args)
        elif args.command == "gap":
            command_gap(repo, args)
        elif args.command == "finalize":
            command_finalize(repo, args)
        elif args.command == "index":
            command_index(repo, args)
        elif args.command == "overview":
            command_overview(repo)
        elif args.command == "show":
            command_show(repo, args)
        elif args.command == "summary":
            command_summary(repo, args)
        else:
            command_compare(repo, args)
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(f"run record failed: {error}", file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
