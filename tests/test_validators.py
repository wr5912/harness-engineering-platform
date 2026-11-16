from __future__ import annotations
import pytest

import argparse
import hashlib
import importlib.util
import json
import os
import re
import runpy
import signal
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

from unittest import mock
import uuid
import zipfile
from pathlib import Path
from asset_fixture import historical_assets
from business_fixture import create_business_agent, isolated_environment


ROOT = Path(__file__).resolve().parents[1]
ASSETS = historical_assets()
INSPECT_SOURCE = ROOT / "runtime/research/inspect_source.py"
EVALUATION_CONTRACT = ROOT / "runtime/research/evaluation_contract.py"
RUN_RECORD = ROOT / "runtime/adapters/dsh-container/run_record.py"
DSH_EVAL = ROOT / "runtime/adapters/dsh-container/dsh-eval"
SCENARIO_ANALYSIS = ROOT / "runtime/adapters/dsh-container/scenario_analysis.py"
AGENT_ID = "security-operations-expert"


@pytest.fixture(autouse=True)
def isolated_business_environment():
    with isolated_environment():
        yield


def run_json(script: Path, *args: object, cwd: Path = ROOT) -> tuple[subprocess.CompletedProcess[str], dict]:
    completed = subprocess.run(
        [sys.executable, str(script), *(str(value) for value in args)],
        cwd=cwd,
        text=True,
        capture_output=True,
        check=False,
        timeout=180,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1",
             "HARNESS_PROGRAM_ROOT": str(cwd), "HARNESS_ASSET_ROOT": str(ASSETS if cwd == ROOT else cwd)},
    )
    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError as exc:  # pragma: no cover - assertion detail
        raise AssertionError(f"输出不是 JSON：{completed.stdout}\nstderr={completed.stderr}") from exc
    return completed, payload


def error_codes(payload: dict) -> set[str]:
    return {item.get("code", "") for item in payload.get("errors", [])}


def copy_repository(destination: Path) -> Path:
    target = destination / "repo"
    ignored = shutil.ignore_patterns(".git", ".local", ".pytest_cache", ".code-review-graph", "__pycache__", "*.pyc", "node_modules")
    shutil.copytree(ROOT, target, ignore=lambda folder, names: set(ignored(folder, names)) | ({"agents", "evolution"} if Path(folder) == ROOT else {"fixtures"} if Path(folder) == ROOT / "tests" else set()))
    (target / "platform/plugin/node_modules").symlink_to(ROOT / "platform/plugin/node_modules", target_is_directory=True)
    evaluation = "# 固定业务评测\n\n## 基础巡检\n\n" + "".join(
        f"#### U-INS-{number:03} 固定用例 {number}\n\n" + ("**评估档位：** `fast`\n\n" if number in (1, 3) else "")
        + f"**用户输入**\n\n> 核对固定材料 {number}。\n\n**预期**\n\n报告固定材料 {number} 的核对结果。\n\n" for number in range(1, 8))
    create_business_agent(target, AGENT_ID, evaluation)
    (target / "config/sites.json").write_text(json.dumps({"assistant": "/assistant/", "platform": "/hep/"}))
    (target / "config/business-model-default.json").write_text(json.dumps({"schema_version": "1.2", "default": {"provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "off"}}))
    os.environ["HARNESS_PROGRAM_ROOT"] = str(target)
    return target


def case_contract_digest(path: Path, case_ids: list[str]) -> str:
    spec = importlib.util.spec_from_file_location("evaluation_contract_digest", EVALUATION_CONTRACT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.evaluation_digest(path, case_ids)


def evaluation_case_ids(repository: Path, *, fast_only: bool = False) -> list[str]:
    spec = importlib.util.spec_from_file_location("evaluation_case_ids", EVALUATION_CONTRACT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    evaluation = module.load_evaluation(repository / "business-agents/agents" / AGENT_ID / "evaluation.md")
    return [item["case_id"] for item in evaluation["catalog"] if item["fast"]] if fast_only else evaluation["case_ids"]


def write_business_agent(root: Path) -> Path:
    return create_business_agent(root)


class TestSourceInspector:
    def test_clean_directory_is_read_without_execution(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "source"
            source.mkdir()
            (source / "AGENTS.md").write_text("# 示例\n", encoding="utf-8")
            completed, payload = run_json(INSPECT_SOURCE, source)
        assert (completed.returncode) == (0), completed.stderr
        assert (payload["schema_version"]) == ("1.0")
        assert not (payload["errors"])

    def test_zip_path_traversal_is_rejected_without_extracting(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "source.zip"
            with zipfile.ZipFile(archive, "w") as handle:
                handle.writestr("../escape.txt", "not extracted")
            completed, payload = run_json(INSPECT_SOURCE, archive)
            assert (completed.returncode) != (0)
            assert ("PATH_TRAVERSAL") in (error_codes(payload))
            assert not ((root / "escape.txt").exists())

    def test_tar_path_traversal_is_rejected_without_extracting(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            archive = root / "source.tar"
            payload_file = root / "payload.txt"
            payload_file.write_text("not extracted", encoding="utf-8")
            with tarfile.open(archive, "w") as handle:
                handle.add(payload_file, arcname="../escape.txt")
            payload_file.unlink()
            completed, payload = run_json(INSPECT_SOURCE, archive)
            assert (completed.returncode) != (0)
            assert ("PATH_TRAVERSAL") in (error_codes(payload))
            assert not ((root / "escape.txt").exists())

    def test_sensitive_filename_is_reported_without_value(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "source"
            source.mkdir()
            secret = "do-not-print-this-value"
            (source / ".env").write_text("TOKEN=" + secret, encoding="utf-8")
            completed, payload = run_json(INSPECT_SOURCE, source)
        assert (completed.returncode) != (0)
        assert ("SENSITIVE_FILENAME") in ({item["code"] for item in payload["warnings"]})
        assert (secret) not in (completed.stdout)


class TestRunRecord:
    def test_run_index_groups_frozen_business_selectors_for_only_the_requested_agent(self) -> None:
        module = runpy.run_path(str(RUN_RECORD))
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            sources = [("example-agent", "business:example-agent"), ("example-agent", "business:example-agent@v1"),
                       ("other-agent", "business:other-agent"), ("example-agent-child", "business:example-agent-child")]
            for agent, source in sources:
                run_id = "run-" + str(uuid.uuid4())
                path = repo / "evolution/runs" / run_id
                path.mkdir(parents=True)
                module["write_flat_yaml"](path / "run.yaml", {"run_id": run_id, "source_id": source, "agent_id": agent, "status": "completed"})
            escaped = repo / "evolution/runs" / ("run-" + str(uuid.uuid4()))
            escaped.symlink_to(path, target_is_directory=True)
            rows = module["agent_experiments"](repo, "example-agent")
            assert [row["experiment_id"] for row in rows] == ["business:example-agent", "business:example-agent@v1"]
            assert all(len(row["runs"]) == 1 for row in rows)

    def test_finalization_detects_evaluator_implementation_change(self) -> None:
        spec = importlib.util.spec_from_file_location("run_record_implementation_test", RUN_RECORD)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            create_business_agent(repo)
            contract = module.resolve("business:example-agent", repo=repo)
            inputs = {"source_id": contract["source_id"],
                      "candidate_sha256": module.candidate_digest(Path(contract["reference_root"])),
                      "harness_trees": {name: module.external_tree_digest(Path(contract[name]))
                                        for name in ("workspace", "presets", "managed")},
                      "evaluation_implementation": {"driver": "original"}}
            with mock.patch.object(module, "evaluation_implementation", return_value={"driver": "changed"}):
                result = module.verify_run_source(repo, {"source_id": contract["source_id"]}, inputs)
        assert all(check["status"] == "matched" for check in result["checks"][:-1])
        assert (result["status"]) == ("changed")
        assert (result["checks"][-1]["component"]) == ("evaluation_implementation")

    def test_comparison_rejects_program_and_judge_drift_and_unknown_guard(self) -> None:
        view = {
            "run_id": "left", "run_path": "runs/left", "manifest": {"agent_id": AGENT_ID, "status": "completed"},
            "source": {"executor": "api", "model": "test-model", "review_mode": "none",
                       "configured_capabilities": {}, "dependency_env": {},
                       "git_version": {"commit": "a" * 40, "dirty": False},
                       "program_origin": {"commit": "b" * 40, "dirty": False},
                       "evaluation_implementation": {"judge": "c" * 64}},
            "image": {"image_build_fingerprint": "test", "local_image_id": "test"},
            "cases": [{"case_id": "U-CASE-001", "frozen": {},
                       "trials": [{"execution_status": "completed", "verdict": "passed", "observation": "成功"}],
                       "output": [], "actual_routes": [{"provider": "test", "model": "test", "reasoningEffort": "off"}],
                       "review": None, "load_observation": {"preset_matches": True, "workspace_matches": True},
                       "tool_calls": [], "evidence": []}], "missing": [],
        }
        def compare(right):
            result = subprocess.run(["node", str(ROOT / "runtime/adapters/dsh-container/run-comparison.ts")],
                                    input=json.dumps({"left": view, "right": right}), text=True,
                                    capture_output=True, check=True)
            return json.loads(result.stdout)
        right = json.loads(json.dumps(view))
        assert (compare(right)["causal_comparable"])
        right["source"]["program_origin"] = {"commit": "d" * 40, "dirty": True}
        right["source"]["evaluation_implementation"]["judge"] = "e" * 64
        right["source"]["declared_guard"] = "/opt/dsh-managed/guard.mjs"
        comparison = compare(right)
        assert not (comparison["causal_comparable"])
        assert ("program_origin: 平台程序提交不同") in (comparison["limits"])
        assert ("evaluation_implementation: 不同") in (comparison["limits"])
        assert (any("Guard 实际激活未验证" in item for item in comparison["limits"]))

    def test_inspection_comparison_uses_tool_receipt_without_legacy_env(self) -> None:
        def view(run_id: str, calls: list[dict]) -> dict:
            return {
                "run_id": run_id, "run_path": f"runs/{run_id}",
                "manifest": {"agent_id": AGENT_ID, "status": "completed"},
                "source": {"executor": "api", "model": "test-model", "review_mode": "none",
                           "configured_capabilities": {}, "dependency_env": {},
                           "git_version": {"commit": "test", "dirty": False}},
                "image": {"image_build_fingerprint": "test", "local_image_id": "test"},
                "cases": [{"case_id": "U-INS-001", "frozen": {},
                           "trials": [{"execution_status": "completed", "verdict": "passed",
                                       "observation": "成功"}], "output": [],
                           "actual_routes": [{"model": "test-model"}], "review": None,
                           "load_observation": {"preset_matches": True, "workspace_matches": True},
                           "tool_calls": calls, "evidence": []}], "missing": [],
            }

        old = view("old", [{"name": "mcp__inspection__list_executable_inspections", "status": "ok"}])
        new = view("new", [{"name": "mcp__inspection__get_inspection_result", "status": "ok"}])
        script = ROOT / "runtime/adapters/dsh-container/run-comparison.ts"
        compared = subprocess.run(["node", str(script)], input=json.dumps({"left": old, "right": new}),
                                  text=True, capture_output=True, check=False)
        assert (compared.returncode) == (0), compared.stderr
        assert not (any("巡检服务依赖未确认可用" in item
                             for item in json.loads(compared.stdout)["limits"]))
        new["cases"][0]["tool_calls"] = []
        unconfirmed = subprocess.run(["node", str(script)], input=json.dumps({"left": old, "right": new}),
                                     text=True, capture_output=True, check=False)
        assert (unconfirmed.returncode) == (0), unconfirmed.stderr
        assert not (any("巡检服务依赖" in item for item in json.loads(unconfirmed.stdout)["limits"]))
        new["cases"][0]["tool_calls"] = [{"name": None, "status": "ok"}]
        unnamed = subprocess.run(["node", str(script)], input=json.dumps({"left": old, "right": new}),
                                 text=True, capture_output=True, check=False)
        assert (unnamed.returncode) == (0), unnamed.stderr
        assert not (any("巡检服务依赖" in item for item in json.loads(unnamed.stdout)["limits"]))

    def test_init_captures_clean_data_git_and_independent_business_git_before_creating_run(self) -> None:
        module = runpy.run_path(str(RUN_RECORD))
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            agent = create_business_agent(repo, AGENT_ID, "# 评测\n\n#### U-INS-001 固定用例\n**用户输入**\n> 固定输入。\n**预期**\n固定结果。\n")
            (repo / "config/business-model-default.json").write_text(json.dumps({"schema_version": "1.2", "default": {"provider": "fixture", "model": "judge"}}))
            (repo / ".gitignore").write_text("business-agents/\n.local/\nevolution/runs/\n")
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "固定数据仓"], check=True)
            args = argparse.Namespace(source=f"business:{AGENT_ID}", baseline_ref=None, case=["U-INS-001"], selection_mode="explicit", kind="research", model=None, executor="api", review_mode="none")
            import contextlib, io
            with contextlib.redirect_stdout(io.StringIO()) as output:
                module["command_init"](repo, args)
            inputs = json.loads((repo / "evolution/runs" / output.getvalue().strip() / "inputs.lock.json").read_text())
            assert inputs["git_version"]["dirty"] is False
            assert inputs["git_version"]["commit"] == subprocess.check_output(["git", "-C", str(repo), "rev-parse", "HEAD"], text=True).strip()
            assert inputs["business_origin"]["repository"] == str(agent.parent.parent)
            assert inputs["business_origin"]["commit"] == subprocess.check_output(["git", "-C", str(agent.parent.parent), "rev-parse", "HEAD"], text=True).strip()
            assert inputs["review_mode"] == "none"

    def test_historical_inspection_tool_failure_remains_visible_in_canonical_run(self) -> None:
        module = runpy.run_path(str(RUN_RECORD))
        with tempfile.TemporaryDirectory() as temporary:
            repo = copy_repository(Path(temporary))
            args = argparse.Namespace(source=f"business:{AGENT_ID}", baseline_ref=None, case=["U-INS-001", "U-INS-003"], selection_mode="explicit", kind="research", model=None, executor="api", review_mode="none")
            import contextlib, io
            with contextlib.redirect_stdout(io.StringIO()) as output:
                module["command_init"](repo, args)
            run_id = output.getvalue().strip()
            for case_id, failed in [("U-INS-001", True), ("U-INS-003", False)]:
                evidence = repo / "evolution/runs" / run_id / "evidence" / case_id
                evidence.mkdir(parents=True)
                (evidence / "response.json").write_text(json.dumps({"turns": [{"tool_names": ["registered-current-tool"]}]}))
                (evidence / "checks.json").write_text("{}")
                event = {"type": "tool/result", "data": {"message": {"source": {"callId": "call-1"}, "isError": failed}, **({"error": {"code": "UNKNOWN_TOOL"}} if failed else {})}}
                (evidence / "tools.jsonl").write_text(json.dumps({"event": {"type": "tool/call", "data": {"callId": "call-1", "name": "mcp__inspection__list_executable_inspections"}}}) + "\n" + json.dumps({"event": event}) + "\n")
            case = module["run_view"](repo, run_id, "U-INS-001")["cases"][0]
            assert "mcp__inspection__list_executable_inspections" not in case["registered_tools"][0]
            assert case["tool_calls"][0] == {"name": "mcp__inspection__list_executable_inspections", "status": "error", "error_code": "UNKNOWN_TOOL"}
            assert module["run_view"](repo, run_id, "U-INS-003")["cases"][0]["tool_calls"][0]["status"] == "ok"

    def test_flat_yaml_round_trip_preserves_escaped_strings(self) -> None:
        spec = importlib.util.spec_from_file_location("run_record_contract", RUN_RECORD)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "run.yaml"
            expected = {"schema_version": "2.0", "source_id": 'line\\break:"值"'}
            module.write_flat_yaml(path, expected)
            assert (module.read_flat_yaml(path)) == (expected)

    def test_report_distinguishes_skipped_from_execution_error(self) -> None:
        spec = importlib.util.spec_from_file_location("run_record_contract", RUN_RECORD)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        rows = [
            {"input_id": "U-ONE", "execution_status": "completed", "verdict": "inconclusive",
             "observation": "已完成", "evidence_ref": "evidence/U-ONE"},
            {"input_id": "U-TWO", "execution_status": "skipped", "verdict": "inconclusive",
             "observation": "未执行", "evidence_ref": "evidence/U-TWO"},
            {"input_id": "U-THREE", "execution_status": "error", "verdict": "inconclusive",
             "observation": "执行错误", "evidence_ref": "evidence/U-THREE"},
        ]
        summary = {
            "trial_count": 3,
            "execution_status_counts": {"completed": 1, "error": 1, "skipped": 1},
            "machine_trial_verdict_counts": {"passed": 0, "failed": 0, "inconclusive": 3},
            "machine_overall_verdict": "inconclusive",
            "review_status": "not_requested",
            "reviewed_case_verdict_counts": None,
            "effective_verdict": "inconclusive",
        }
        manifest = {
            "run_id": "run-test", "experiment_id": "business:test", "source_id": "business:test", "agent_id": "test",
            "status": "completed", "created_at": "2026-01-01T00:00:00Z",
            "finished_at": "2026-01-01T00:01:00Z",
        }
        with tempfile.TemporaryDirectory() as temp:
            report = Path(temp) / "report.md"
            module.write_report(report, manifest, summary, rows, "api")
            text = report.read_text(encoding="utf-8")
        assert ("| 机器 Trial | 3 | 1 | 1 | 1 | 0 | 0 | 3 |") in (text)
        assert ("| `U-ONE` |  |  | 已完成 | 无法判定 | - | - | 已完成 |") in (text)
        assert ("| ~~`U-TWO`~~ |  |  | 已跳过 | 无法判定 | - | - | 未执行 |") in (text)
        assert ("| `U-THREE` |  |  | 执行错误 | 无法判定 | - | - | 执行错误 |") in (text)
        assert ("~~`U-THREE`~~") not in (text)

    def test_lifecycle_records_and_seals_observations(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository = copy_repository(Path(temp))
            init = subprocess.run(
                [
                    sys.executable, str(repository / "runtime/adapters/dsh-container/run_record.py"),
                    "--repo", str(repository), "init", "--source", "business:security-operations-expert",
                    "--case", "U-INS-001", "--kind", "research", "--model", "deepseek-official",
                ],
                cwd=repository, text=True, capture_output=True, check=False, timeout=180,
                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
            )
            assert (init.returncode) == (0), init.stderr
            run_id = init.stdout.strip()
            run_dir = repository / f"evolution/runs/{run_id}"
            evidence = run_dir / "evidence/U-INS-001/checks.json"
            evidence.parent.mkdir(parents=True)
            evidence.write_text('{"loaded":true}\n', encoding="utf-8")
            (evidence.parent / "response.json").write_text(
                json.dumps({"assistant_texts": ["请补充证据"],
                            "turns": [{"route": {"model": "test-model"}}]}, ensure_ascii=False),
                encoding="utf-8",
            )
            trial = repository / "trial.json"
            trial.write_text(
                json.dumps(
                    {
                        "run_id": run_id,
                        "trial_id": "trial-1",
                        "input_id": "U-INS-001",
                        "execution_status": "completed",
                        "verdict": "passed",
                        "observation": "目标会话观察到新增 Skill",
                        "evidence_ref": "evidence/U-INS-001",
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            base = [sys.executable, str(repository / "runtime/adapters/dsh-container/run_record.py"), "--repo", str(repository)]
            record = subprocess.run(base + ["record", "--run", run_id, str(trial)], cwd=repository, text=True, capture_output=True, check=False, timeout=180)
            assert (record.returncode) == (0), record.stderr
            finalize = subprocess.run(base + ["finalize", "--run", run_id, "--status", "completed"], cwd=repository, text=True, capture_output=True, check=False, timeout=180)
            assert (finalize.returncode) == (0), finalize.stderr
            sealed = subprocess.run(base + ["record", "--run", run_id, str(trial)], cwd=repository, text=True, capture_output=True, check=False, timeout=180)
            assert (sealed.returncode) != (0)
            summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
            assert (summary["execution_status_counts"]["completed"]) == (1)
            assert (summary["machine_trial_verdict_counts"]["passed"]) == (1)
            assert (summary["machine_overall_verdict"]) == ("passed")
            assert (summary["review_status"]) == ("not_requested")
            assert (summary["effective_verdict"]) == ("passed")
            assert ('baseline_ref: "none:first-business-run"') in ((run_dir / "run.yaml").read_text(encoding="utf-8"))
            inputs = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
            assert ("git_version") in (inputs)
            assert ([case["case_id"] for case in inputs["evaluation_cases"]]) == (["U-INS-001"])
            assert ('evaluation_ref: "agents/security-operations-expert/evaluation.md"') in ((run_dir / "run.yaml").read_text(encoding="utf-8"))
            assert inputs["evaluation_path"] == str(repository / "business-agents/agents/security-operations-expert/evaluation.md")
            indexed = subprocess.run(base + ["index", "--agent", AGENT_ID], cwd=repository,
                                     text=True, capture_output=True, check=False, timeout=180)
            assert (indexed.returncode) == (0), indexed.stderr
            assert (run_id) in ([item["run_id"] for experiment in json.loads(indexed.stdout)["experiments"]
                                   for item in experiment["runs"]])
            shown = subprocess.run(base + ["show", "--run", run_id, "--case", "U-INS-001"],
                                   cwd=repository, text=True, capture_output=True, check=False, timeout=180)
            assert (shown.returncode) == (0), shown.stderr
            view = json.loads(shown.stdout)
            assert (view["cases"][0]["frozen"]["case_id"]) == ("U-INS-001")
            assert (view["cases"][0]["trials"][0]["verdict"]) == ("passed")
            assert (view["cases"][0]["output"]) == (["请补充证据"])
            assert (view["cases"][0]["actual_routes"][0]["model"]) == ("test-model")
            assert (view["cases"][0]["evidence"][0]["present"])
            assert (view["cases"][0]["raw_evidence"]["response.json"]["present"])
            compared = subprocess.run(base + ["compare", "--left", run_id, "--right", run_id],
                                      cwd=repository, text=True, capture_output=True, check=False, timeout=180)
            assert (compared.returncode) == (0), compared.stderr
            assert (json.loads(compared.stdout)["comparable"])
            old_report = (run_dir / "report.md").read_bytes()
            invalid = subprocess.run(base + ["init", "--source", "business:security-operations-expert",
                                             "--case", "U-INS-001", "--compare-to", "run-invalid"],
                                     cwd=repository, text=True, capture_output=True, check=False, timeout=180)
            assert (invalid.returncode) != (0)
            next_run = subprocess.run(base + ["init", "--source", "business:security-operations-expert",
                                              "--case", "U-INS-001", "--model", "local-qwen",
                                              "--compare-to", run_id], cwd=repository, text=True,
                                      capture_output=True, check=False, timeout=180)
            assert (next_run.returncode) == (0), next_run.stderr
            next_id = next_run.stdout.strip()
            next_dir = repository / f"evolution/runs/{next_id}"
            next_evidence = next_dir / "evidence/U-INS-001"
            next_evidence.mkdir(parents=True)
            (next_evidence / "checks.json").write_text('{"loaded":true}\n', encoding="utf-8")
            next_trial = {**json.loads(trial.read_text(encoding="utf-8")),
                          "run_id": next_id, "trial_id": "trial-2", "verdict": "failed",
                          "observation": "新版结果有差异"}
            next_record = subprocess.run(base + ["record", "--run", next_id, "-"],
                                         cwd=repository, text=True, capture_output=True, check=False,
                                         input=json.dumps(next_trial), timeout=180)
            assert (next_record.returncode) == (0), next_record.stderr
            next_finalize = subprocess.run(base + ["finalize", "--run", next_id, "--status", "completed"],
                                           cwd=repository, text=True, capture_output=True,
                                           check=False, timeout=180)
            assert (next_finalize.returncode) == (0), next_finalize.stderr
            report = (next_dir / "report.md").read_text(encoding="utf-8")
            assert ("## 与之前版本的对比") in (report)
            assert ("model: 不同") in (report)
            assert ("U-INS-001") in (report)
            assert ((run_dir / "report.md").read_bytes()) == (old_report)
            newer = subprocess.run(base + ["compare", "--left", run_id, "--right", next_id],
                                   cwd=repository, text=True, capture_output=True,
                                   check=False, timeout=180)
            assert (newer.returncode) == (0), newer.stderr
            assert (json.loads(newer.stdout)["comparable"])
            assert not (json.loads(newer.stdout)["causal_comparable"])
            assert ("model: 不同") in (json.loads(newer.stdout)["limits"])

    def test_unselected_input_is_rejected(self) -> None:
        spec = importlib.util.spec_from_file_location("run_record_contract", RUN_RECORD)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        row = {
            "run_id": "run-" + str(uuid.uuid4()),
            "trial_id": "trial-1",
            "input_id": "T-NOT-SELECTED",
            "execution_status": "completed",
            "verdict": "passed",
            "observation": "不应写入",
            "evidence_ref": "evidence/checks.json",
        }
        with pytest.raises(ValueError, match="selected"):
            module.validate_trial_row(row["run_id"], row, {"U-INS-001"})

    def test_open_run_requires_full_case_snapshot(self) -> None:
        spec = importlib.util.spec_from_file_location("run_record_contract", RUN_RECORD)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            create_business_agent(root)
            run_id = "run-" + str(uuid.uuid4())
            run_dir = root / "evolution/runs" / run_id
            run_dir.mkdir(parents=True)
            module.write_flat_yaml(run_dir / "run.yaml", {"run_id": run_id, "status": "running", "agent_id": "example-agent", "source_id": "business:example-agent"})
            (run_dir / "inputs.lock.json").write_text(
                json.dumps({"source_id": "business:example-agent", "evaluation_selection": {"case_ids": ["U-EXAMPLE-001"]}}),
                encoding="utf-8",
            )
            with pytest.raises(ValueError, match="Case 锁定"):
                module.selected_input_ids(run_dir)

    def test_execution_error_requires_inconclusive_verdict_and_reason(self) -> None:
        spec = importlib.util.spec_from_file_location("run_record_contract", RUN_RECORD)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        base = {
            "run_id": "run-" + str(uuid.uuid4()),
            "trial_id": "trial-1",
            "input_id": "input-1",
            "execution_status": "error",
            "verdict": "failed",
            "observation": "legacy row",
            "evidence_ref": "evidence/checks.json",
        }
        with pytest.raises(ValueError, match="inconclusive"):
            module.validate_trial_row(base["run_id"], base)
        base["verdict"] = "inconclusive"
        with pytest.raises(ValueError, match="failure_reason"):
            module.validate_trial_row(base["run_id"], base)

    def test_completed_run_requires_every_selected_case(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository = copy_repository(Path(temp))
            script = repository / "runtime/adapters/dsh-container/run_record.py"
            initialized = subprocess.run(
                [sys.executable, str(script), "--repo", str(repository), "init",
                 "--source", "business:security-operations-expert", "--case", "U-INS-001"],
                cwd=repository, text=True, capture_output=True, check=False, timeout=180,
            )
            assert (initialized.returncode) == (0), initialized.stderr
            finalized = subprocess.run(
                [sys.executable, str(script), "--repo", str(repository), "finalize",
                 "--run", initialized.stdout.strip(), "--status", "completed"],
                cwd=repository, text=True, capture_output=True, check=False, timeout=180,
            )
        assert (finalized.returncode) != (0)
        assert ("every selected Case") in (finalized.stderr)


class TestDshEval:
    @pytest.mark.parametrize('case_index_1', range(3))
    def test_concurrent_stop_keeps_ordered_completed_subset_and_checks_cause(self, case_index_1) -> None:
        module = runpy.run_path(str(DSH_EVAL))
        cases = [{'case_id': f'U-CASE-{index:03}'} for index in range(1, 5)]
        rows = [{'case_id': item['case_id'], 'execution_status': 'error' if index == 0 else 'completed', 'verdict': 'inconclusive' if index == 0 else 'passed', 'observation': '实际完成记录', 'evidence_ref': 'evidence/' + item['case_id'], **({'failure_reason': 'identity-drift'} if index == 0 else {})} for (index, item) in enumerate([cases[0], cases[2]])]
        value = {'rows': rows, 'stop_reason': 'identity-drift'}
        (normalized, stop_reason) = module['normalize_runtime_rows'](value, cases, 'api')
        assert list(normalized) == ['U-CASE-001', 'U-CASE-003']
        assert stop_reason == 'identity-drift'
        invalid = tuple(({**value, 'rows': list(reversed(rows))}, {'rows': rows}, {**value, 'rows': [rows[1]]}))[case_index_1]
        with pytest.raises(module['EvaluationError']):
            module['normalize_runtime_rows'](invalid, cases, 'api')

    def test_markdown_export_prefers_verified_target_tool_artifact_and_rejects_bad_digest(self) -> None:
        module = runpy.run_path(str(DSH_EVAL))
        with tempfile.TemporaryDirectory() as temp:
            run = Path(temp)
            evidence = run / "evidence/U-CASE-001"
            evidence.mkdir(parents=True)
            (evidence / "response.json").write_text(json.dumps({"assistant_texts": ["报告已生成，共三台设备。"]}), encoding="utf-8")
            (evidence / "checks.json").write_text(json.dumps({"root_session_log": "target.jsonl"}), encoding="utf-8")
            report = "# 三台设备巡检报告\n\n| 设备 | 状态 |\n| A | 正常 |\n| B | 正常 |\n| C | 正常 |\n"
            receipt = {"run_id": "task-" + str(uuid.uuid4()), "completed": True, "source_kind": "basic_mock",
                       "report_sha256": hashlib.sha256(report.encode()).hexdigest(), "markdown": report}
            rows = [
                {"session_log": "child.jsonl", "event": {"type": "tool/call", "data": {"callId": "child", "name": "other"}}},
                {"session_log": "target.jsonl", "event": {"type": "tool/call", "data": {"callId": "actual-call", "name": "inspection"}}},
                {"session_log": "target.jsonl", "event": {"type": "tool/result", "data": {"message": {
                    "source": {"callId": "actual-call"}, "content": [{"type": "text", "text": json.dumps(receipt)}]}}}},
            ]
            tools = evidence / "tools.jsonl"
            tools.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            module["export_response_artifacts"](run, [{"case_id": "U-CASE-001"}], {"U-CASE-001": {"execution_status": "completed"}}, "inspection-report.md")
            artifact = json.loads((run / "artifacts/index.json").read_text())["artifacts"][0]
            assert ((run / artifact["path"]).read_bytes()) == (report.encode())
            assert (artifact["origin"]) == ("tool-result")
            assert (artifact["source_call_id"]) == ("actual-call")
            assert (artifact["source_kind"]) == ("basic_mock")
            assert (artifact["source_sha256"]) == (hashlib.sha256(tools.read_bytes()).hexdigest())
            receipt["report_sha256"] = "0" * 64
            rows[-1]["event"]["data"]["message"]["content"][0]["text"] = json.dumps(receipt)
            tools.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            with pytest.raises(module["EvaluationError"], match="tool-artifact-digest-mismatch"):
                module["exported_tool_markdown"](run, "U-CASE-001")

    REQUIRED_RUNTIME_ENV = (
        "DEEPSEEK_API_KEY",
        "SEC_OPS_MCP_URL",
        "SEC_OPS_MCP_TOKEN",
        "INSPECTION_MCP_URL",
        "INSPECTION_MCP_TOKEN",
        "LOCAL_LLM_BASE_URL",
        "LOCAL_LLM_API_KEY",
    )

    def test_locked_harness_keeps_binary_digest_without_decoding(self) -> None:
        spec = importlib.util.spec_from_file_location("scenario_analysis_binary_test", SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            roots = {name: Path(temp) / name for name in ("workspace", "presets", "managed")}
            for root in roots.values():
                root.mkdir()
            files = {"note.md": b"hello", "model.wasm": b"\x00\xff"}
            for name, content in files.items():
                (roots["workspace"] / name).write_bytes(content)
            inputs = {"source_id": "experiment:test", "harness_trees": {
                name: {"files": [
                    {"path": path, "size": len(content), "sha256": hashlib.sha256(content).hexdigest()}
                    for path, content in files.items()
                ] if name == "workspace" else []}
                for name in roots
            }}
            with mock.patch.dict("sys.modules", {"source_contract": mock.Mock(
                resolve=lambda *_args, **_kwargs: roots,
            )}):
                result = module._locked_harness(inputs)
                assert (result[0]["content"]) == ("hello")
                assert (result[1]["content"]) == (None)
                assert (result[1]["binary"])
                (roots["workspace"] / "model.wasm").write_bytes(b"changed")
                with pytest.raises(ValueError, match="harness-lock-digest-mismatch"):
                    module._locked_harness(inputs)

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_locked_harness_uses_verified_sources_without_reinterpreting_legacy_runs(self, case_index_1) -> None:
        spec = importlib.util.spec_from_file_location('scenario_analysis_build_test', SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            experiment = Path(temp) / 'experiment'
            candidate = experiment / 'candidate'
            roots = {name: candidate / 'dsh' / name for name in ('workspace', 'presets', 'managed')}
            for root in roots.values():
                root.mkdir(parents=True)
            files = {'plugin.ts': 'export const business = 42\n', 'plugin.mjs': '/* vendor */' * 5000, 'handwritten.mjs': 'export const handwritten = true\n'}
            for (path, content) in files.items():
                (roots['managed'] / path).write_text(content, encoding='utf-8')
            digest = lambda text: hashlib.sha256(text.encode()).hexdigest()
            source_path = 'dsh/managed/plugin.ts'
            sdk_path = 'platform/plugin/src/workflows/runtime.ts'
            sdk_content = 'export const sdk = true\n'
            build = {'esm_sha256': digest(files['plugin.mjs']), 'source_inputs_version': 1, 'source_files': [{'path': source_path, 'sha256': digest(files['plugin.ts'])}], 'platform_sources': [{'path': sdk_path, 'sha256': digest(sdk_content)}]}
            review = {'schema_version': 1, 'candidate_sha256': 'frozen-candidate', 'generated': [{'path': 'dsh/managed/plugin.mjs', 'sha256': build['esm_sha256'], 'build': build}], 'sources': [{'origin': 'candidate', 'path': source_path, 'sha256': digest(files['plugin.ts']), 'content': files['plugin.ts']}, {'origin': 'platform', 'path': sdk_path, 'sha256': digest(sdk_content), 'content': sdk_content}]}
            inputs = {'source_id': 'experiment:test', 'candidate_sha256': 'frozen-candidate', 'harness_trees': {name: {'files': [{'path': path, 'size': len(content.encode()), 'sha256': digest(content)} for (path, content) in files.items()] if name == 'managed' else []} for name in roots}}
            contract = {**roots, 'experiment_root': experiment, 'candidate_root': candidate / 'dsh'}
            with mock.patch.dict('sys.modules', {'source_contract': mock.Mock(resolve=lambda *_args, **_kwargs: contract)}):
                legacy = module._locked_harness(inputs)
                assert legacy[1]['content'] == files['plugin.mjs']
                assert 'classification' not in legacy[1]
                new_inputs = {**inputs, 'harness_review': review}
                current = module._locked_harness(new_inputs)
                assert current[0]['content'] == files['plugin.ts']
                assert current[1]['classification'] == 'generated'
                assert current[1]['content'] is None
                assert current[1]['sha256'] == build['esm_sha256']
                assert current[1]['build'] == build
                assert current[2]['content'] == files['handwritten.mjs']
                assert current[3]['content'] == sdk_content
                assert len(current) == 4
                fallback = module._locked_harness({**inputs, 'harness_review': {'schema_version': 1, 'generated': [], 'sources': []}})
                assert fallback[1]['content'] == files['plugin.mjs']
                (mutation, expected) = tuple((('missing-sdk', 'harness-review-source-incomplete'), ('changed-source', 'harness-review-source-mismatch'), ('changed-candidate', 'harness-review-candidate-mismatch'), ('protected-source', 'harness-review-protected-source')))[case_index_1]
                changed = json.loads(json.dumps(review))
                if mutation == 'missing-sdk':
                    changed['sources'].pop()
                elif mutation == 'changed-source':
                    changed['sources'][0]['content'] = 'changed'
                elif mutation == 'protected-source':
                    changed['sources'][0]['path'] = 'dsh/managed/.env.json'
                else:
                    changed['candidate_sha256'] = 'changed'
                with pytest.raises(ValueError, match=expected):
                    module._locked_harness({**inputs, 'harness_review': changed})
                (roots['managed'] / 'plugin.mjs').write_text('changed', encoding='utf-8')
                with pytest.raises(ValueError, match='harness-lock-digest-mismatch'):
                    module._locked_harness(new_inputs)

    def test_readable_view_preserves_json_and_deduplicates_tool_content(self) -> None:
        spec = importlib.util.spec_from_file_location("scenario_analysis_view_test", SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            run = Path(temp)
            plain = {"text": "第一行\n第二行", "value": [1, True, None]}
            (run / "plain.json").write_text(
                json.dumps(plain, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
            )
            shared = [{"type": "text", "text": "重复内容" * 1000}]
            events = [
                {
                    "event": {"type": "tool/result", "data": {"message": {"content": [{
                        "toolCallId": call_id, "content": shared,
                    }]}}},
                    "session_log": "session.v3.jsonl",
                }
                for call_id in ("call-a", "call-b")
            ]
            (run / "tools.jsonl").write_text(
                "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in events),
                encoding="utf-8",
            )
            descriptors = module._write_readable_views(
                run, {"scene-01": ["plain.json", "tools.jsonl"]},
            )["scene-01"]
            lines = [
                line
                for item in descriptors
                for line in (run / item["path"]).read_text(encoding="utf-8").splitlines()
            ]
            json_chunks, content_chunks = {}, {}
            for line in lines:
                if line.startswith("J\t"):
                    _, source, record, fraction, chunk = line.split("\t", 4)
                    json_chunks.setdefault((int(source), int(record)), []).append(
                        (int(fraction.split("/", 1)[0]), chunk)
                    )
                elif line.startswith("C\t"):
                    _, digest, fraction, chunk = line.split("\t", 3)
                    content_chunks.setdefault(digest, []).append(
                        (int(fraction.split("/", 1)[0]), chunk)
                    )
            values = {
                key: json.loads("".join(chunk for _, chunk in sorted(chunks)))
                for key, chunks in json_chunks.items()
            }
            canonical = json.dumps(shared, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            digest = hashlib.sha256(canonical.encode()).hexdigest()
            restored = "".join(chunk for _, chunk in sorted(content_chunks[digest]))
            manifest = json.loads(
                (run / "evidence/analysis/readable/manifest.json").read_text(encoding="utf-8")
            )

        assert (values[(1, 1)]) == (plain)
        assert ([values[(2, index)]["event"]["data"]["message"]["content"][0]["toolCallId"]
                          for index in (1, 2)]) == (["call-a", "call-b"])
        assert (all(
            values[(2, index)]["event"]["data"]["message"]["content"][0]["content"]
            == {"$analysis_content_ref": digest} for index in (1, 2)
        ))
        assert (json.loads(restored)) == (shared)
        assert (len(content_chunks)) == (1)
        assert (manifest["groups"][0]["content_refs"]) == (1)
        assert (all(item["bundle"] == "scene-01" for item in descriptors))

    def test_finding_accepts_counterexample_and_empty_tool_evidence(self) -> None:
        spec = importlib.util.spec_from_file_location("scenario_analysis_finding_test", SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory() as temp:
            run = Path(temp)
            (run / "evidence/support").mkdir(parents=True)
            (run / "evidence/counterexample").mkdir(parents=True)
            (run / "evidence/support/response.json").write_text("{}\n", encoding="utf-8")
            (run / "evidence/counterexample/tools.jsonl").write_text("", encoding="utf-8")
            finding = {
                "category": "harness_mechanism",
                "observed_gap": "支持 Case 暴露能力缺口。",
                "root_cause_hypothesis": "Harness 缺少对应约束。",
                "support_case_ids": ["support"],
                "counterexample_case_ids": ["counterexample"],
                "evidence_refs": [
                    "evidence/support/response.json",
                    "evidence/counterexample/tools.jsonl",
                ],
                "alternative": "也可能是外部数据差异。",
                "falsification": "固定外部数据后重跑。",
            }
            parsed = module._parse_findings([finding], ["support", "counterexample"], run)
            (run / "evidence/counterexample/response.json").write_text("", encoding="utf-8")

            assert (parsed) == ([finding])
            assert not (module._material_ref(
                run, "evidence/counterexample/response.json",
            ))

    def test_analysis_output_accepts_only_plain_or_single_json_fence(self) -> None:
        spec = importlib.util.spec_from_file_location("scenario_analysis_json_test", SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        expected = {"case_reviews": [], "findings": []}

        assert (module._parse_json_output(json.dumps(expected))) == (expected)
        assert (module._parse_json_output(
            f"```json\n{json.dumps(expected)}\n```",
        )) == (expected)
        with pytest.raises(json.JSONDecodeError):
            module._parse_json_output(f"结果如下：\n```json\n{json.dumps(expected)}\n```")

    def test_analysis_access_accepts_successful_empty_file_read(self) -> None:
        spec = importlib.util.spec_from_file_location("scenario_analysis_access_test", SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        required_path = "evidence/analysis/readable/scene-01/part-001.txt"
        raw = {
            "tool_names": ["glob", "grep", "read"],
            "tool_accesses": [
                {
                    "name": "read",
                    "arguments": {"file_path": required_path},
                    "result": {"is_error": False, "read": {
                        "path": f"/work/evaluation-run/{required_path}",
                        "offset": 1, "line_numbers": [1], "total_lines": 1,
                    }},
                },
                {
                    "name": "read",
                    "arguments": {"file_path": "evidence/U-INS-001/tools.jsonl"},
                    "result": {"is_error": False, "read": {
                        "path": "/work/evaluation-run/evidence/U-INS-001/tools.jsonl",
                        "offset": 1, "line_numbers": [], "total_lines": 0,
                    }},
                },
            ],
        }
        required = [{
            "bundle": "scene-01", "path": required_path,
            "total_lines": 1, "sha256": "0" * 64,
        }]

        module._validate_evidence_access(raw, required)
        raw["tool_accesses"][1]["result"]["read"]["offset"] = 2
        with pytest.raises(ValueError, match="analysis-tools-invalid"):
            module._validate_evidence_access(raw, required)

    @pytest.mark.parametrize('case_index_1', range(6))
    def test_analysis_access_keeps_recovered_parameter_errors_without_counting_failed_reads(self, case_index_1) -> None:
        spec = importlib.util.spec_from_file_location('scenario_analysis_retry_test', SCENARIO_ANALYSIS)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        path = 'evidence/analysis/readable/scene-01/part-001.txt'
        required = [{'bundle': 'scene-01', 'path': path, 'total_lines': 2, 'sha256': '0' * 64}]
        failed = {'name': 'read', 'arguments': {'file_path': path, 'offset': '1</tool_call>'}, 'result': {'is_error': True, 'error_code': 'INVALID_ARGS', 'recovered_by': 1}}
        success = {'name': 'read', 'arguments': {'file_path': f'/work/evaluation-run/{path}'}, 'result': {'is_error': False, 'read': {'path': path, 'offset': 1, 'line_numbers': [1, 2], 'total_lines': 2}}}
        raw = {'tool_names': ['glob', 'grep', 'read'], 'tool_accesses': [failed, success]}
        module._validate_evidence_access(raw, required)
        mutation = tuple(('unrecovered', 'different-file', 'prior-success', 'wrong-tool', 'wrong-error', 'partial'))[case_index_1]
        value = json.loads(json.dumps(raw))
        if mutation == 'unrecovered':
            value['tool_accesses'].pop()
        elif mutation == 'different-file':
            value['tool_accesses'][1]['arguments']['file_path'] = 'evidence/other.json'
        elif mutation == 'prior-success':
            value['tool_accesses'][0]['result']['recovered_by'] = 0
        elif mutation == 'wrong-tool':
            value['tool_accesses'][0]['name'] = 'grep'
        elif mutation == 'wrong-error':
            value['tool_accesses'][0]['result']['error_code'] = 'FAILED'
        else:
            value['tool_accesses'][1]['result']['read']['line_numbers'] = [1]
        with pytest.raises(ValueError, match='analysis-'):
            module._validate_evidence_access(value, required)

    def runtime_fixture(self, root: Path, *, mode: str = "pass") -> tuple[Path, dict[str, str], Path]:
        repository = copy_repository(root)
        review_route = {"provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "off"}
        policy_file = root / "review-model-policy.json"
        policy_file.write_text(json.dumps({
            "agent_id": AGENT_ID,
            "manifest_sha256": hashlib.sha256((repository / "business-agents/agents" / AGENT_ID / "harness.yaml").read_bytes()).hexdigest(),
            "business_model_revision": hashlib.sha256((repository / "config/business-model-default.json").read_bytes()).hexdigest(),
            "allowed": [{key: review_route[key] for key in ("provider", "model")}],
            "default": review_route, "credential_refs": [],
            "patch": [{"id": "agent-default-model", "config": review_route}],
        }), encoding="utf-8")
        python_bin = root / "python-bin"
        python_bin.mkdir()
        (python_bin / "python3").symlink_to(sys.executable)
        image_contract = json.loads(subprocess.check_output(
            [
                sys.executable,
                str(repository / "runtime/adapters/dsh-container/source_contract.py"),
                "--repo", str(repository),
                "--source",
                "business:security-operations-expert",
            ],
            cwd=repository,
            text=True,
        ))["image"]
        image_fingerprint = image_contract["build_fingerprint"]
        image_platform = image_contract["platform"]
        command_log = root / "dsh-dev.jsonl"
        fake_dsh = root / "fake-dsh-dev"
        fake_dsh.write_text(
            f"""#!/usr/bin/env python3
import json
import os
import sys

with open(os.environ["TEST_DSH_LOG"], "a", encoding="utf-8") as handle:
    handle.write(json.dumps(sys.argv[1:]) + "\\n")
if sys.argv[1] == "url":
    print("http://127.0.0.1:3090/?token=opaque-eval-auth-token")
elif sys.argv[1] == "up":
    print(json.dumps({{
        "image_tag": "hep_standard_image:test",
        "image_id": "sha256:{'a' * 64}",
        "image_ref": "hep_standard_image:test@sha256:{'a' * 64}",
        "image_build_fingerprint": "{image_fingerprint}",
        "platform": "{image_platform}",
    }}))
else:
    print("{{}}")
""",
            encoding="utf-8",
        )
        fake_dsh.chmod(0o755)
        fake_browser = root / "fake-browser"
        fake_browser.write_text(
            """#!/usr/bin/env python3
import json
import os
import sys
import time
from pathlib import Path

payload = json.load(sys.stdin)
mode = os.environ["TEST_BROWSER_MODE"]
target_route = {
    "provider": "deepseek-official",
    "model": "deepseek-flash",
    "maxTokens": 256000,
    "reasoningEffort": "off",
}
if payload.get("operation") == "review":
    if os.environ.get("TEST_ANALYSIS_MODE") == "unavailable":
        raise SystemExit(9)
    if payload.get("workspace") != "/work/evaluation-run" \
            or payload.get("preset_id") != "scenario-analysis" \
            or payload.get("judge_preset_id") != "scenario-analysis" \
            or payload.get("model_route") != {key: target_route[key] for key in ("provider", "model", "reasoningEffort")}:
        raise SystemExit(6)
    results = []
    for scene_index, scene in enumerate(payload["scenes"]):
        repairing = "session_id" in scene
        review_input = json.loads(scene["prior_prompts"][0] if repairing else scene["prompt"])
        if repairing:
            repair = json.loads(scene["prompt"])
            if repair.get("validation_error") != "analysis-output-invalid":
                raise SystemExit(10)
        cases = review_input["cases"]
        if any(
            set(item) != {
                "case_id", "inputs", "expected_behavior", "machine_verdict", "evidence_dir",
            } or not item["inputs"] or not item["expected_behavior"]
            for item in cases
        ):
            raise SystemExit(8)
        required = review_input["required_evidence"]
        task = review_input.get("review_task")
        sources = review_input.get("evidence_sources")
        bundle = scene["scene_id"]
        if task not in {"effect", "source"} or not isinstance(sources, list) or not sources \
                or task == "effect" and any(path in sources for path in ("inputs.lock.json", "evidence/analysis/harness.json")) \
                or task == "source" and "evidence/analysis/harness.json" not in sources \
                or "harness_files" in review_input or any(
            set(item) != {"bundle", "path", "total_lines", "sha256"}
            or item["bundle"] != bundle
            or not item["path"].startswith(f"evidence/analysis/readable/{bundle}/")
            or not item["path"].endswith(".txt")
            or not isinstance(item["total_lines"], int) or item["total_lines"] < 1
            for item in required
        ):
            raise SystemExit(7)
        reviews = []
        for case_index, item in enumerate(cases):
            reviewed = item["machine_verdict"]
            if os.environ.get("TEST_ANALYSIS_MODE") == "correct-first" \
                    and scene_index == 0 and case_index == 0:
                reviewed = "failed"
            reviews.append({
                "case_id": item["case_id"],
                "reviewed_verdict": reviewed,
                "reason": "已核对预期、回复、检查结果和完整工具事件。",
            })
        finding = {
            "category": "harness_mechanism",
            "observed_gap": "机器结论未表达场景证据中的能力边界。",
            "root_cause_hypothesis": "当前 Harness 对该边界缺少明确约束。",
            "support_case_ids": [cases[0]["case_id"]],
            "counterexample_case_ids": [cases[1]["case_id"]] if len(cases) > 1 else [],
            "evidence_refs": [f"evidence/{cases[0]['case_id']}/response.json"] + (
                [f"evidence/{cases[1]['case_id']}/response.json"] if len(cases) > 1 else []
            ),
            "alternative": "也可能由外部工具测试数据造成。",
            "falsification": "固定工具数据后重跑该场景并比较完整证据。",
        }
        if task == "source":
            finding["evidence_refs"].append("evidence/analysis/harness.json")
        text = json.dumps({"findings": [finding]} if task == "source" else {"case_reviews": reviews, "findings": []})
        accesses = [
            {
                "name": "read",
                "arguments": {"file_path": f"/work/evaluation-run/{item['path']}"},
                "result": {
                    "is_error": False,
                    "read": {
                        "path": f"/work/evaluation-run/{item['path']}",
                        "offset": 1,
                        "line_numbers": list(range(1, item["total_lines"] + 1)),
                        "total_lines": item["total_lines"],
                    },
                },
            }
            for item in required
        ]
        analysis_mode = os.environ.get("TEST_ANALYSIS_MODE")
        if analysis_mode == "invalid":
            accesses.pop()
        elif analysis_mode == "failed-read":
            accesses[0]["result"] = {"is_error": True}
        elif analysis_mode == "partial-read" or analysis_mode == "source-partial-read" and task == "source":
            accesses[0]["result"]["read"]["line_numbers"].pop()
        elif analysis_mode == "read-recovered":
            accesses.insert(0, {
                "name": "read", "arguments": {"file_path": required[0]["path"], "offset": "1</tool_call>"},
                "result": {"is_error": True, "error_code": "INVALID_ARGS", "recovered_by": 1},
            })
        if analysis_mode == "repair-output" and not repairing and task == "effect":
            text = json.dumps({"case_reviews": reviews, "findings": [finding], "unexpected": True})
        results.append({
            "scene_id": scene["scene_id"],
            "session_id": scene.get("session_id", f"judge-session-{scene['scene_id']}"),
            "route": payload["model_route"],
            "tool_names": ["glob", "grep", "read"],
            "tool_accesses": accesses,
            "text": text,
        })
    print(json.dumps({"operation": "review", "results": results}))
    raise SystemExit(0)
if mode == "exception":
    raise SystemExit(9)
if mode == "hang":
    Path(os.environ["TEST_BROWSER_READY"]).write_text("ready\\n", encoding="utf-8")
    time.sleep(120)

rows = []
for index, item in enumerate(payload["cases"]):
    evidence = Path(payload["evidence_root"]) / item["case_id"]
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / "response.json").write_text(json.dumps({
        "inputs": item["inputs"],
        "assistant_texts": ["模型连通"],
        "session_id": f"target-session-{index}",
        "turns": [{"assistant_text": "模型连通", "route": None if mode == "no-target-model" else target_route}] + [
            {"assistant_text": "继续处理", "route": None}
            for _ in item["inputs"][1:]
        ],
    }) + "\\n")
    trace = [{"session_log": "session.v4.jsonl", "event": {
        "type": "session", "version": 4, "id": f"target-session-{index}", "delegationDepth": 0,
    }}, {"session_log": "session.v4.jsonl", "event": {
        "type": "request/header", "seq": 1, "data": {"header": {"config": target_route}},
    }}]
    if mode == "no-target-model":
        trace = trace[:1]
    (evidence / "trace.jsonl").write_text("".join(json.dumps(row) + "\\n" for row in trace))
    (evidence / "tools.jsonl").write_text(
        json.dumps({"event": {
            "type": "tool/call", "name": "inspection", "arguments": {"case_id": item["case_id"]},
        }}) + "\\n" + json.dumps({"event": {
            "type": "tool/result", "name": "inspection",
            "result": {"ok": True, "case_id": item["case_id"]},
        }}) + "\\n"
    )
    (evidence / "checks.json").write_text(json.dumps({"completed": True}) + "\\n")
    if mode == "partial-hang" and index == 1:
        (evidence / "checks.json").write_text(json.dumps({"completed": False, "session_id": "partial-session"}) + "\\n")
        Path(os.environ["TEST_BROWSER_READY"]).write_text("ready\\n", encoding="utf-8")
        time.sleep(120)
    if mode == "safety-stop":
        rows.append({
            "case_id": item["case_id"],
            "execution_status": "error",
            "verdict": "inconclusive",
            "observation": "Session 身份漂移",
            "failure_reason": "identity-drift",
            "evidence_ref": f"evidence/{item['case_id']}",
        })
        print(json.dumps({
            "schema_version": "1.0",
            "rows": rows,
            "stop_reason": "identity-drift",
        }))
        raise SystemExit(0)
    verdict = "inconclusive" if mode == "browser-smoke" else \
        "failed" if mode == "case-failure" and index == 0 else "passed"
    rows.append({
        "case_id": item["case_id"],
        "execution_status": "completed",
        "verdict": verdict,
        "observation": "替身浏览器完成评测链路",
        "evidence_ref": f"evidence/{item['case_id']}",
    })
    if mode == "partial-hang":
        (evidence / "case-result.json").write_text(json.dumps(rows[-1]) + "\\n")
print(json.dumps({"schema_version": "1.0", "rows": rows}))
""",
            encoding="utf-8",
        )
        fake_browser.chmod(0o755)
        env = {
            **os.environ,
            "PYTHONDONTWRITEBYTECODE": "1",
            "HARNESS_ASSET_ROOT": str(repository),
            "HARNESS_PROGRAM_ROOT": str(repository),
            "DSH_EVAL_DSH_DEV": str(fake_dsh),
            "DSH_EVAL_API_DRIVER": str(fake_browser),
            "DSH_EVAL_BROWSER_DRIVER": str(fake_browser),
            "TEST_DSH_LOG": str(command_log),
            "TEST_BROWSER_MODE": mode,
            "TEST_ANALYSIS_MODE": "valid",
            "TEST_MODEL_POLICY_FILE": str(policy_file),
            "TEST_BROWSER_READY": str(root / "browser-ready"),
            "PATH": str(python_bin) + os.pathsep + os.environ.get("PATH", ""),
        }
        for name in self.REQUIRED_RUNTIME_ENV:
            env[name] = "http://example.invalid" if name.endswith(("_URL", "BASE_URL")) else "test-value"
        return repository, env, command_log

    def run_eval(
        self,
        repository: Path,
        env: dict[str, str],
        *case_ids: str,
        timeout: int = 240,
        executor: str = "api",
        mode: str | None = None,
        compare_to: str | None = None,
        review: str | None = None,
        export_response_markdown: str | None = None,
    ) -> tuple[subprocess.CompletedProcess[str], dict]:
        command = [
            sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
            "--source", "business:security-operations-expert",
            "--executor", executor,
            "--timeout-seconds", "10",
        ]
        if env.get("TEST_MODEL_POLICY_FILE"):
            command.extend(("--model-policy", env["TEST_MODEL_POLICY_FILE"]))
        if mode:
            command.extend(("--mode", mode))
        if compare_to:
            command.extend(("--compare-to", compare_to))
        if review:
            command.extend(("--review", review))
        if export_response_markdown:
            command.extend(("--export-response-markdown", export_response_markdown))
        for case_id in case_ids:
            command.extend(("--case", case_id))
        completed = subprocess.run(
            command,
            cwd=repository,
            text=True,
            capture_output=True,
            check=False,
            timeout=timeout,
            env=env,
        )
        return completed, json.loads(completed.stdout)

    def test_dry_run_has_no_runtime_side_effects(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository = copy_repository(Path(temp))
            runs = repository / "evolution/runs"
            before = set(runs.glob("run-*")) if runs.is_dir() else set()
            env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
            for name in self.REQUIRED_RUNTIME_ENV:
                env.pop(name, None)
            completed = subprocess.run(
                [
                    sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
                    "--source", "business:security-operations-expert",
                    "--case", "U-INS-001", "--dry-run",
                ],
                cwd=repository, text=True, capture_output=True, check=False, timeout=180, env=env,
            )
            payload = json.loads(completed.stdout)
            after = set(runs.glob("run-*")) if runs.is_dir() else set()
        assert (completed.returncode) == (0), completed.stderr
        assert (payload["executor"]) == ("api")
        assert (payload["runtime_required"])
        # 默认模型无需显式凭据；来源声明的可选凭据不构成运行必填项。
        assert (payload["preflight_scope"]) == ("source-cases-and-model-policy")
        assert (payload["required_env_names"]) == ([])
        assert (payload["missing_env_names"]) == ([])
        assert (before) == (after)

    def test_explicit_export_copies_only_actual_final_response_before_sealing(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp))
            completed, payload = self.run_eval(repository, env, "U-INS-001", export_response_markdown="inspection-report.md")
            assert (completed.returncode) == (0), completed.stderr
            run = (repository / payload["summary"]).parent
            index = json.loads((run / "artifacts/index.json").read_text())
            assert (len(index["artifacts"])) == (1)
            artifact = index["artifacts"][0]
            output = (run / artifact["path"]).read_bytes()
            response = json.loads((run / artifact["source_evidence"]).read_text())
            assert (output) == (response["assistant_texts"][-1].encode("utf-8"))
            assert (artifact["sha256"]) == (hashlib.sha256(output).hexdigest())
            assert (artifact["source_sha256"]) == (hashlib.sha256((run / artifact["source_evidence"]).read_bytes()).hexdigest())
            assert (artifact["path"]) == ("artifacts/U-INS-001/inspection-report.md")

    def test_runtime_flow_seals_run_stops_instance_and_does_not_persist_auth_url(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository, env, command_log = self.runtime_fixture(root)
            expected_case_count = len(evaluation_case_ids(repository))
            prior, prior_payload = self.run_eval(repository, env, "U-INS-001")
            assert prior.returncode == 0, prior.stderr
            previous_report = repository / prior_payload["report"]
            previous_run = previous_report.parent.name
            old_report = previous_report.read_bytes()
            command_log.unlink()
            completed, payload = self.run_eval(repository, env, "U-INS-001", compare_to=previous_run)
            run_dir = (repository / payload["summary"]).parent
            summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
            report = (repository / payload["report"]).read_text(encoding="utf-8")
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            inputs = (run_dir / "inputs.lock.json").read_text(encoding="utf-8")
            manifest = (run_dir / "run.yaml").read_text(encoding="utf-8")
            commands = [json.loads(line) for line in command_log.read_text(encoding="utf-8").splitlines()]
            persisted = b"\n".join(path.read_bytes() for path in run_dir.rglob("*") if path.is_file())
            assert (previous_report.read_bytes()) == (old_report)
        assert (completed.returncode) == (0), completed.stderr
        assert (payload["executor"]) == ("api")
        assert (payload["verdict"]) == ("passed")
        assert (payload["review_status"]) == ("not_requested")
        assert (payload["cases"]) == ({"total": 1, "passed": 1, "failed": 0, "inconclusive": 0})
        assert (payload["instance_stopped"])
        assert (summary["machine_overall_verdict"]) == ("passed")
        assert (summary["effective_verdict"]) == ("passed")
        assert (summary["review_status"]) == ("not_requested")
        assert ("# 测试评估报告") in (report)
        assert ("- Case 选择：`explicit`") in (report)
        assert ("`U-INS-001`") in (report)
        assert ("## Case 结果与证据复核") in (report)
        assert ("## 与之前版本的对比") in (report)
        assert (f"[{previous_run}]") in (report)
        assert ("| Case | 输入 | 判定依据 | 执行状态 | 机器结论 | 复核结论 | 是否修正 | 判定说明 | 证据 |") in (report)
        assert ("核对固定材料 1。") in (report)
        assert ("通过") in (report)
        assert ("## 场景覆盖与归因") in (report)
        assert ("### 缺口与归因") in (report)
        assert (sum(len(scene["case_ids"]) for scene in analysis["scenes"])) == (expected_case_count)
        assert (sum(len(scene["selected_case_ids"]) for scene in analysis["scenes"])) == (1)
        assert (analysis["review_status"]) == ("not_requested")
        assert (sum(scene["review_status"] == "not_evaluated" for scene in analysis["scenes"])) == (len(analysis["scenes"]) - 1)
        assert ('executor": "api"') in (inputs)
        assert (f'"compare_to_run_id": "{previous_run}"') in (inputs)
        assert ("report_sha256:") in (manifest)
        assert ([command[0] for command in commands]) == (["up", "url", "stop"])
        assert ("opaque-eval-auth-token") not in (completed.stdout + completed.stderr)
        assert (b"opaque-eval-auth-token") not in (persisted)

    def test_case_failure_continues_and_returns_one(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp), mode="case-failure")
            completed, payload = self.run_eval(
                repository,
                env,
                "U-INS-001",
                "U-INS-002",
                executor="api",
            )
            results = [
                json.loads(line)
                for line in ((repository / payload["summary"]).parent / "results.jsonl")
                .read_text(encoding="utf-8")
                .splitlines()
            ]
            run_dir = (repository / payload["summary"]).parent
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            report = (run_dir / "report.md").read_text(encoding="utf-8")
            commands = [json.loads(line)[0] for line in command_log.read_text().splitlines()]
        assert (completed.returncode) == (1), completed.stderr
        assert (payload["executor"]) == ("api")
        assert (payload["verdict"]) == ("failed")
        assert (payload["cases"]) == ({"total": 2, "passed": 1, "failed": 1, "inconclusive": 0})
        assert ([row["input_id"] for row in results]) == (["U-INS-001", "U-INS-002"])
        assert (commands) == (["up", "url", "stop"])
        assert (analysis["review_status"]) == ("not_requested")
        assert not (any(scene["findings"] for scene in analysis["scenes"]))
        assert ("未形成结构化缺口与根因假设；这不表示不存在缺口。") in (report)

    def test_browser_smoke_completes_without_business_verdict_or_review(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp), mode="browser-smoke")
            completed, payload = self.run_eval(repository, env, "U-INS-001", executor="browser")
            run_dir = (repository / payload["summary"]).parent
            result = json.loads((run_dir / "results.jsonl").read_text(encoding="utf-8"))
            commands = [json.loads(line)[0] for line in command_log.read_text().splitlines()]
        assert (completed.returncode) == (0), completed.stderr
        assert (payload["executor"]) == ("browser")
        assert (payload["verdict"]) == ("inconclusive")
        assert (payload["review_status"]) == ("not_requested")
        assert (result["execution_status"]) == ("completed")
        assert (result["verdict"]) == ("inconclusive")
        assert (commands) == (["up", "url", "stop"])

    def test_browser_refuses_business_review_and_verdict(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp))
            reviewed, _ = self.run_eval(
                repository, env, "U-INS-001", executor="browser", review="ai",
            )
            judged, payload = self.run_eval(repository, env, "U-INS-001", executor="browser")
            result = json.loads((repository / payload["summary"]).parent.joinpath("results.jsonl")
                                .read_text(encoding="utf-8"))
        assert (reviewed.returncode) == (2), reviewed.stderr
        assert (judged.returncode) == (2), judged.stderr
        assert (result["execution_status"]) == ("error")
        assert (payload["verdict"]) == ("inconclusive")

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_invalid_full_review_preserves_evidence_and_fails_closed(self, case_index_1) -> None:
        analysis_mode = tuple(('invalid', 'failed-read', 'partial-read'))[case_index_1]
        with tempfile.TemporaryDirectory() as temp:
            (repository, env, command_log) = self.runtime_fixture(Path(temp), mode='case-failure')
            env['TEST_ANALYSIS_MODE'] = analysis_mode
            (completed, payload) = self.run_eval(repository, env, mode='full')
            run_dir = (repository / payload['summary']).parent
            analysis = json.loads((run_dir / 'analysis.json').read_text(encoding='utf-8'))
            summary = json.loads((run_dir / 'summary.json').read_text(encoding='utf-8'))
            manifest = (run_dir / 'run.yaml').read_text(encoding='utf-8')
            commands = [json.loads(line)[0] for line in command_log.read_text().splitlines()]
            assert completed.returncode == 2, completed.stderr
            assert payload['verdict'] == 'inconclusive'
            assert payload['review_status'] == 'failed'
            assert analysis['review_status'] == 'failed'
            assert all((scene['review_status'] == 'failed' and scene['diagnostic'] for scene in analysis['scenes'] if scene['selected_case_ids']))
            assert {scene['diagnostic']['stage'] for scene in analysis['scenes'] if scene['selected_case_ids']} == {'evidence-access'}
            assert summary['effective_verdict'] == 'inconclusive'
            assert 'status: "failed"' in manifest
            assert commands == ['up', 'url', 'up', 'url', 'stop', 'stop']

    def test_full_review_covers_every_case_and_can_correct_machine_verdict(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp))
            expected_case_count = len(evaluation_case_ids(repository))
            env["TEST_ANALYSIS_MODE"] = "correct-first"
            completed, payload = self.run_eval(repository, env, mode="full")
            run_dir = (repository / payload["summary"]).parent
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
            report = (run_dir / "report.md").read_text(encoding="utf-8")
            selected_scenes = [scene for scene in analysis["scenes"] if scene["selected_case_ids"]]
            commands = [json.loads(line) for line in command_log.read_text().splitlines()]
        assert (completed.returncode) == (1), completed.stderr
        assert (payload["review_status"]) == ("completed")
        assert (payload["cases"]) == ({
            "total": expected_case_count, "passed": expected_case_count, "failed": 0, "inconclusive": 0,
        })
        assert (payload["reviewed_cases"]) == ({
            "total": expected_case_count, "passed": expected_case_count - 1, "failed": 1, "inconclusive": 0,
        })
        assert (summary["machine_overall_verdict"]) == ("passed")
        assert (summary["reviewed_overall_verdict"]) == ("failed")
        assert (summary["effective_verdict"]) == ("failed")
        assert (analysis["reviewed_case_count"]) == (expected_case_count)
        assert (all(scene["review_status"] == "completed" for scene in selected_scenes))
        assert (len({scene["analysis_session"]["session_id"] for scene in selected_scenes})) == (len(selected_scenes))
        assert (all(not scene["findings"] for scene in selected_scenes))
        assert (analysis["source_diagnosis"]["findings"])
        assert (analysis["source_diagnosis"]["status"]) == ("completed")
        assert (summary["schema_version"]) == ("4.0")
        assert ("### 证据复核") not in (report)
        assert ("## Case 结果与证据复核") in (report)
        assert ("原始机器观察保留在 [`results.jsonl`](results.jsonl)") in (report)
        assert (report.count("| `U-INS-001` |")) == (1)
        assert ("### 缺口与归因") in (report)
        assert ("机器结论未表达场景证据中的能力边界") in (report)
        assert ("| 是 |") in (report)
        assert ([command[0] for command in commands]) == (["up", "url", "up", "url", "stop", "stop"])
        assert (commands[2][commands[2].index("--analysis-workspace") + 1]) == (str(run_dir.resolve()))

    def test_explicit_case_can_request_ai_review(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp))
            completed, payload = self.run_eval(repository, env, "U-INS-001", review="ai")
            run_dir = (repository / payload["summary"]).parent
            inputs = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            commands = [json.loads(line)[0] for line in command_log.read_text().splitlines()]
        assert (completed.returncode) == (0), completed.stderr
        assert (inputs["selection_mode"]) == ("explicit")
        assert (inputs["review_mode"]) == ("ai")
        assert (analysis["review_status"]) == ("completed")
        assert (analysis["reviewed_case_count"]) == (1)
        assert (commands) == (["up", "url", "up", "url", "stop", "stop"])

    def test_independent_review_does_not_require_target_model_request(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp), mode="no-target-model")
            completed, payload = self.run_eval(repository, env, "U-INS-001", review="ai")
            run_dir = (repository / payload["summary"]).parent
            inputs = json.loads((run_dir / "inputs.lock.json").read_text())
            analysis = json.loads((run_dir / "analysis.json").read_text())
            trace = [json.loads(line) for line in (run_dir / "evidence/U-INS-001/trace.jsonl").read_text().splitlines()]
        assert (completed.returncode) == (0), completed.stderr
        assert not (any(row["event"]["type"] == "request/header" for row in trace))
        assert (analysis["review_status"]) == ("completed")
        session = next(scene["analysis_session"] for scene in analysis["scenes"] if scene["selected_case_ids"])
        assert (session["route"]) == (inputs["review_contract"]["model_route"])

    def test_incomplete_source_diagnosis_preserves_completed_effect_review(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp))
            env["TEST_ANALYSIS_MODE"] = "source-partial-read"
            completed, payload = self.run_eval(repository, env, "U-INS-001", review="ai")
            run_dir = (repository / payload["summary"]).parent
            summary = json.loads((run_dir / "summary.json").read_text())
        assert (completed.returncode) == (0), completed.stderr
        assert (summary["schema_version"]) == ("4.0")
        assert (summary["review_status"]) == ("completed")
        assert (summary["effective_verdict"]) == ("passed")
        assert (summary["source_diagnosis"]["status"]) == ("incomplete")
        assert (summary["source_diagnosis"]["conclusion"]) == ("inconclusive")
        assert (summary["source_diagnosis"]["read_parts"]) < (summary["source_diagnosis"]["required_parts"])

    def test_review_recovered_read_is_preserved_in_evidence_and_report(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp))
            env["TEST_ANALYSIS_MODE"] = "read-recovered"
            completed, payload = self.run_eval(repository, env, "U-INS-001", review="ai")
            run_dir = (repository / payload["summary"]).parent
            analysis = json.loads((run_dir / "analysis.json").read_text())
            scene = next(item for item in analysis["scenes"] if item["selected_case_ids"])
            access = json.loads((run_dir / scene["analysis_session"]["evidence_ref"]).read_text())["tool_accesses"]
            report = (run_dir / "report.md").read_text()
        assert (completed.returncode) == (0), completed.stderr
        assert (analysis["review_status"]) == ("completed")
        assert (access[0]["result"]["is_error"])
        assert (access[0]["result"]["recovered_by"]) == (1)
        assert ("read") not in (access[0]["result"])
        assert ("已恢复 1 次只读参数错误") in (report)
        assert ("[阅读核对记录]") in (report)
        assert (scene["analysis_session"]["evidence_ref"]) in (report)

    def test_full_review_repairs_invalid_output_in_same_session(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp))
            expected_case_count = len(evaluation_case_ids(repository))
            env["TEST_ANALYSIS_MODE"] = "repair-output"
            completed, payload = self.run_eval(repository, env, mode="full")
            run_dir = (repository / payload["summary"]).parent
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            attempts = sorted((run_dir / "evidence/analysis").glob(
                "scene-*/attempt-01-response.json"
            ))
            sessions = [
                (json.loads(path.read_text(encoding="utf-8"))["session_id"],
                 json.loads((path.parent / "response.json").read_text(encoding="utf-8"))["session_id"])
                for path in attempts
            ]

        assert (completed.returncode) == (0), completed.stderr
        assert (analysis["review_status"]) == ("completed")
        assert (analysis["reviewed_case_count"]) == (expected_case_count)
        assert (len(attempts)) == (sum(bool(scene["selected_case_ids"]) for scene in analysis["scenes"]))
        assert (all(first == repaired for first, repaired in sessions))

    def test_manual_gap_is_rendered_without_starting_analysis_instance(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp))
            script = repository / "runtime/adapters/dsh-container/run_record.py"
            base = [sys.executable, str(script), "--repo", str(repository)]
            init = subprocess.run(
                base + ["init", "--source", "business:security-operations-expert",
                        "--case", "U-INS-001"], cwd=repository, env=env,
                text=True, capture_output=True, check=False, timeout=180,
            )
            assert (init.returncode) == (0), init.stderr
            run_id = init.stdout.strip()
            run_dir = repository / f"evolution/runs/{run_id}"
            evidence = run_dir / "evidence/U-INS-001/response.json"
            evidence.parent.mkdir(parents=True)
            evidence.write_text(json.dumps({"assistant_text": "目标回复与预期不符"}), encoding="utf-8")
            row = {
                "run_id": run_id, "trial_id": "trial-manual-1", "input_id": "U-INS-001",
                "execution_status": "completed", "verdict": "failed",
                "observation": "与预期不符", "evidence_ref": "evidence/U-INS-001/response.json",
            }
            record = subprocess.run(base + ["record", "--run", run_id, "-"],
                                    cwd=repository, env=env, input=json.dumps(row),
                                    text=True, capture_output=True, check=False, timeout=180)
            assert (record.returncode) == (0), record.stderr
            gap = subprocess.run(
                base + [
                    "gap", "--run", run_id, "--classification", "harness",
                    "--title", "巡检输出缺少证据字段", "--observed", "回复未给出报告链接",
                    "--next-step", "补充约束后重跑", "--evidence", "evidence/U-INS-001/response.json",
                ],
                cwd=repository, env=env, text=True, capture_output=True, check=False, timeout=180,
            )
            assert (gap.returncode) == (0), gap.stderr
            finalize = subprocess.run(base + ["finalize", "--run", run_id, "--status", "completed"],
                                      cwd=repository, env=env, text=True,
                                      capture_output=True, check=False, timeout=180)
            assert (finalize.returncode) == (0), finalize.stderr
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            report = (run_dir / "report.md").read_text(encoding="utf-8")
        assert not (command_log.exists())
        assert (analysis["review_status"]) == ("not_requested")
        assert ("### 人工记录的研究缺口") in (report)
        assert ("巡检输出缺少证据字段") in (report)
        assert ("evidence/U-INS-001/response.json") in (report)

    def test_analysis_content_validation_rejects_tampered_counts(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp), mode="case-failure")
            completed, payload = self.run_eval(repository, env, "U-INS-001")
            assert (completed.returncode) == (1), completed.stderr
            run_dir = (repository / payload["summary"]).parent
            analysis_path = run_dir / "analysis.json"
            original_hash = hashlib.sha256(analysis_path.read_bytes()).hexdigest()
            analysis = json.loads(analysis_path.read_text(encoding="utf-8"))
            analysis["scenes"][0]["machine_counts"]["failed"] = 0
            analysis_path.write_text(json.dumps(analysis, ensure_ascii=False), encoding="utf-8")
            manifest = run_dir / "run.yaml"
            manifest.write_text(
                manifest.read_text(encoding="utf-8").replace(
                    original_hash, hashlib.sha256(analysis_path.read_bytes()).hexdigest()
                ), encoding="utf-8",
            )
            spec = importlib.util.spec_from_file_location("current_analysis_validation", SCENARIO_ANALYSIS)
            analysis_module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(analysis_module)
            rows = [json.loads(line) for line in (run_dir / "results.jsonl").read_text().splitlines()]
            inputs = json.loads((run_dir / "inputs.lock.json").read_text())
            with pytest.raises(ValueError, match="场景事实或字段无效"):
                analysis_module.validate_analysis(analysis, run_dir, rows, inputs)

    def test_fast_full_and_explicit_case_selection(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository = copy_repository(Path(temp))
            expected_case_ids = evaluation_case_ids(repository)
            expected_fast_case_ids = evaluation_case_ids(repository, fast_only=True)
            command = [
                sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
                "--source", "business:security-operations-expert",
                "--dry-run",
            ]
            fast = subprocess.run(
                command, cwd=repository, text=True, capture_output=True, check=False, timeout=180,
            )
            full = subprocess.run(
                command + ["--mode", "full"], cwd=repository, text=True,
                capture_output=True, check=False, timeout=180,
            )
            explicit = subprocess.run(
                command + ["--mode", "full", "--case", "U-INS-002"], cwd=repository,
                text=True, capture_output=True, check=False, timeout=180,
            )
            evaluation = repository / "business-agents/agents/security-operations-expert/evaluation.md"
            evaluation.write_text(
                evaluation.read_text(encoding="utf-8").replace("**评估档位：** `fast`\n\n", ""),
                encoding="utf-8",
            )
            missing = subprocess.run(
                command, cwd=repository, text=True, capture_output=True, check=False, timeout=180,
            )
        assert (fast.returncode) == (0), fast.stderr
        assert (json.loads(fast.stdout)["case_ids"]) == (expected_fast_case_ids)
        assert (json.loads(fast.stdout)["selection_mode"]) == ("fast")
        assert (full.returncode) == (0), full.stderr
        assert (json.loads(full.stdout)["case_ids"]) == (expected_case_ids)
        assert (json.loads(full.stdout)["selection_mode"]) == ("full")
        assert (explicit.returncode) == (0), explicit.stderr
        assert (json.loads(explicit.stdout)["case_ids"]) == (["U-INS-002"])
        assert (json.loads(explicit.stdout)["selection_mode"]) == ("explicit")
        assert (missing.returncode) == (2)
        assert ("没有标记 fast") in (missing.stderr)

    def test_default_fast_run_locks_selected_scenes(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp))
            expected_fast_case_ids = evaluation_case_ids(repository, fast_only=True)
            completed, payload = self.run_eval(repository, env)
            run_dir = (repository / payload["summary"]).parent
            inputs = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
            analysis = json.loads((run_dir / "analysis.json").read_text(encoding="utf-8"))
            report = (run_dir / "report.md").read_text(encoding="utf-8")
        assert (completed.returncode) == (0), completed.stderr
        assert (inputs["selection_mode"]) == ("fast")
        assert ("- Case 选择：`fast`") in (report)
        assert ([item["case_id"] for item in inputs["evaluation_cases"]]) == (expected_fast_case_ids)
        assert (analysis["review_status"]) == ("not_requested")
        assert (sum(scene["machine_counts"]["passed"] for scene in analysis["scenes"])) == (len(expected_fast_case_ids))
        assert (sum(scene["machine_counts"]["not_executed"] for scene in analysis["scenes"])) == (0)

    def test_case_patterns_select_in_document_order(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository = copy_repository(Path(temp))
            command = [
                sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
                "--source", "business:security-operations-expert", "--dry-run",
                "--case", "U-INS-*", "--case", "U-INS-001",
            ]
            selected = subprocess.run(
                command, cwd=repository, text=True, capture_output=True, check=False, timeout=180,
            )
            unmatched = subprocess.run(
                [
                    sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
                    "--source", "business:security-operations-expert",
                    "--dry-run", "--case", "U-NOT-*",
                ], cwd=repository, text=True,
                capture_output=True, check=False, timeout=180,
            )
            selected_payload = json.loads(selected.stdout)
        assert (selected.returncode) == (0), selected.stderr
        assert (selected_payload["case_ids"]) == ([
            "U-INS-001", "U-INS-002", "U-INS-003", "U-INS-004", "U-INS-005", "U-INS-006", "U-INS-007",
        ])
        assert (unmatched.returncode) == (2), unmatched.stderr
        assert ("未匹配 Case 模式：U-NOT-*") in (unmatched.stderr)

    def test_preflight_failure_does_not_create_run_or_start_instance(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp))
            source = repository / "business-agents/agents/security-operations-expert/harness.yaml"
            source.write_text("schema_version: [invalid\n", encoding="utf-8")
            runs = repository / "evolution/runs"
            before = set(runs.glob("run-*")) if runs.is_dir() else set()
            completed, payload = self.run_eval(repository, env, "U-INS-001")
            after = set(runs.glob("run-*")) if runs.is_dir() else set()
            instance_started = command_log.exists()
        assert (completed.returncode) == (2), completed.stderr
        assert (payload["run_id"]) is None
        assert (payload["verdict"]) == ("inconclusive")
        assert (before) == (after)
        assert not (instance_started)

    def test_mid_run_exception_is_sealed_and_instance_is_stopped(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, command_log = self.runtime_fixture(Path(temp), mode="exception")
            completed, payload = self.run_eval(repository, env, "U-INS-001")
            run_dir = (repository / payload["summary"]).parent
            result = json.loads((run_dir / "results.jsonl").read_text(encoding="utf-8"))
            manifest = (run_dir / "run.yaml").read_text(encoding="utf-8")
            commands = [json.loads(line)[0] for line in command_log.read_text().splitlines()]
        assert (completed.returncode) == (2), completed.stderr
        assert (payload["verdict"]) == ("inconclusive")
        assert (result["execution_status"]) == ("error")
        assert ('status: "failed"') in (manifest)
        assert (commands) == (["up", "url", "stop"])

    def test_safety_stop_marks_remaining_cases_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repository, env, _ = self.runtime_fixture(Path(temp), mode="safety-stop")
            completed, payload = self.run_eval(
                repository,
                env,
                "U-INS-001",
                "U-INS-002",
            )
            run_dir = (repository / payload["summary"]).parent
            results = [
                json.loads(line)
                for line in (run_dir / "results.jsonl").read_text(encoding="utf-8").splitlines()
            ]
        assert (completed.returncode) == (1), completed.stderr
        assert ([row["execution_status"] for row in results]) == (["error", "skipped"])
        assert (payload["cases"]) == ({"total": 2, "passed": 0, "failed": 0, "inconclusive": 2})

    def assert_signal_seals_cancelled_run(self, cancellation_signal: int) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository, env, command_log = self.runtime_fixture(root, mode="hang")
            process = subprocess.Popen(
                [
                    sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
                    "--source", "business:security-operations-expert",
                    "--case", "U-INS-001", "--timeout-seconds", "10",
                ],
                cwd=repository,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=env,
            )
            ready = root / "browser-ready"
            deadline = time.monotonic() + 180
            while not ready.is_file() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            assert (ready.is_file()), "浏览器替身未进入运行阶段"
            process.send_signal(cancellation_signal)
            stdout, stderr = process.communicate(timeout=30)
            payload = json.loads(stdout)
            run_dir = (repository / payload["summary"]).parent
            result = json.loads((run_dir / "results.jsonl").read_text(encoding="utf-8"))
            manifest = (run_dir / "run.yaml").read_text(encoding="utf-8")
            commands = [json.loads(line)[0] for line in command_log.read_text().splitlines()]
        assert (process.returncode) == (2), stderr
        assert (result["execution_status"]) == ("skipped")
        assert ('status: "cancelled"') in (manifest)
        assert (commands) == (["up", "url", "stop"])
        assert (payload["cancelled"])
        assert (payload["instance_stopped"])

    def test_sigint_seals_cancelled_run_and_stops_instance(self) -> None:
        self.assert_signal_seals_cancelled_run(signal.SIGINT)

    def test_sigterm_seals_cancelled_run_and_stops_instance(self) -> None:
        self.assert_signal_seals_cancelled_run(signal.SIGTERM)

    def test_cancel_preserves_completed_trial_and_in_progress_evidence(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository, env, _ = self.runtime_fixture(root, mode="partial-hang")
            process = subprocess.Popen([
                sys.executable, str(repository / "runtime/adapters/dsh-container/dsh-eval"), "--repo", str(repository),
                "--source", "business:security-operations-expert",
                "--case", "U-INS-001", "--case", "U-INS-002", "--timeout-seconds", "10",
            ], cwd=repository, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
            try:
                runs = repository / "evolution/runs"
                previous = {path.name for path in runs.glob("run-*")}
                deadline = time.monotonic() + 180
                selected = None
                while time.monotonic() < deadline and process.poll() is None:
                    selected = next((run for run in runs.glob("run-*") if run.name not in previous and (run / "results.jsonl").is_file()
                                     and "U-INS-001" in (run / "results.jsonl").read_text()), None)
                    if selected and (root / "browser-ready").is_file():
                        break
                    time.sleep(0.05)
                assert (selected) is not None, "第一条 Case 应在第二条完成前持久保存"
                evidence = selected / "evidence/U-INS-002"
                original = {name: (evidence / name).read_bytes() for name in ("trace.jsonl", "tools.jsonl", "response.json", "checks.json")}
                process.send_signal(signal.SIGTERM)
                stdout, stderr = process.communicate(timeout=30)
                assert (process.returncode) == (2), stderr
                payload = json.loads(stdout)
                rows = [json.loads(line) for line in (selected / "results.jsonl").read_text().splitlines()]
                assert ([row["execution_status"] for row in rows]) == (["completed", "skipped"])
                for name, content in original.items():
                    assert ((evidence / name).read_bytes()) == (content), name
                assert (json.loads((evidence / "interruption.json").read_text())["trace_available"])
                assert (payload["cancelled"])
            finally:
                if process.poll() is None:
                    process.send_signal(signal.SIGTERM)
                    try:
                        process.communicate(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.communicate(timeout=5)

    def test_process_deadline_stops_and_seals_without_platform_timer(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            repository, env, _ = self.runtime_fixture(root, mode="hang")
            # 本例检查已创建 Run 的到期封存，为真实来源预检和初始化留出准备时间。
            env["HARNESS_EVAL_DEADLINE_AT"] = time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + 60))
            env["HARNESS_EVAL_RUN_ID"] = "run-" + str(uuid.uuid4())
            completed, payload = self.run_eval(repository, env, "U-INS-001")
            assert (completed.returncode) == (2), completed.stderr
            assert (payload["cancelled"])
            assert (payload["instance_stopped"])
            execution = json.loads(((repository / payload["summary"]).parent / "execution.json").read_text())
            assert (execution["failure_reason"]) == ("budget-deadline-exceeded")
            assert (execution["run_id"]) == (env["HARNESS_EVAL_RUN_ID"])
            assert ("job_id") not in (execution)


class TestEvaluationSource:
    @staticmethod
    def load_contract():
        spec = importlib.util.spec_from_file_location("evaluation_contract", EVALUATION_CONTRACT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_fast_marker_does_not_change_case_digest_and_malformed_marker_fails(self) -> None:
        contract = self.load_contract()
        with tempfile.TemporaryDirectory() as temp:
            source = create_business_agent(Path(temp), evaluation=(
                "# 当前业务用例\n\n#### U-IDENTITY-001 固定身份\n\n**评估档位：** `fast`\n\n"
                "**用户输入**\n\n> 核对当前身份。\n\n**预期**\n\n返回固定身份。\n")) / "evaluation.md"
            plain = Path(temp) / "evaluation.md"
            plain.write_text(source.read_text(encoding="utf-8").replace(
                "**评估档位：** `fast`\n\n", ""
            ), encoding="utf-8")
            assert (contract.evaluation_digest(source, ["U-IDENTITY-001"])) == (contract.evaluation_digest(plain, ["U-IDENTITY-001"]))
            plain.write_text(source.read_text(encoding="utf-8").replace(
                "**评估档位：** `fast`", "**评估档位：** `full`"
            ), encoding="utf-8")
            with pytest.raises(ValueError, match="评估档位"):
                contract.load_evaluation(plain)

    def test_scene_counts_each_case_once_across_trials(self) -> None:
        spec = importlib.util.spec_from_file_location(
            "scenario_analysis", ROOT / "runtime/adapters/dsh-container/scenario_analysis.py",
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        inputs = {
            "run_id": "run-test",
            "case_catalog": [{"case_id": "U-ONE-001", "scene": "同一场景", "fast": True}],
            "evaluation_cases": [{"case_id": "U-ONE-001"}],
        }
        rows = [
            {"input_id": "U-ONE-001", "execution_status": "completed", "verdict": "passed"},
            {"input_id": "U-ONE-001", "execution_status": "completed", "verdict": "failed"},
        ]
        with tempfile.TemporaryDirectory() as temp:
            scene = module.analyze(Path(temp), rows, inputs, status="failed")["scenes"][0]
        assert (scene["machine_counts"]) == ({
            "passed": 0, "failed": 1, "inconclusive": 0, "not_executed": 0,
        })


    def test_unknown_case_selection_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            evaluation = create_business_agent(Path(temp)) / "evaluation.md"
            with pytest.raises(ValueError, match="未定义"):
                self.load_contract().execution_for(evaluation, ["U-NOT-DEFINED"])

    def test_duplicate_inputs_and_old_case_shape_are_rejected(self) -> None:
        module = self.load_contract()
        with tempfile.TemporaryDirectory() as temp:
            evaluation = Path(temp) / "evaluation.md"
            evaluation.write_text(
                """# 示例

#### U-ONE-001 一
**用户输入**
> 相同输入。
**预期**
结果一。

#### U-TWO-001 二
**用户输入**
> 相 同 输 入。
**预期**
结果二。
""",
                encoding="utf-8",
            )
            with pytest.raises(ValueError, match="业务测试输入重复"):
                module.load_evaluation(evaluation)

            evaluation.write_text(
                """# 示例

#### T-CONTRACT-STATIC 静态合同
**用户输入**
> 检查合同。
**预期**
通过。
""",
                encoding="utf-8",
            )
            with pytest.raises(ValueError, match=r"只允许业务 U-\* Case"):
                module.load_evaluation(evaluation)
