from __future__ import annotations
import re
import pytest

import argparse
import contextlib
import importlib.machinery
import importlib.util
import io
import hashlib
import json
import os
import subprocess
import shutil
import tempfile

import uuid
from pathlib import Path
from unittest import mock

import test_validators as fixtures
from business_fixture import create_business_agent, git, isolated_environment


@pytest.fixture(autouse=True)
def isolated_business_environment():
    with isolated_environment():
        yield


def load_module(path: Path, prefix: str):
    loader = importlib.machinery.SourceFileLoader(f"{prefix}_{uuid.uuid4().hex}", str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


@pytest.mark.parametrize("enabled", [True, False])
def test_alternate_executor_keeps_coordinator_evaluation_store(tmp_path, monkeypatch, enabled):
    module = load_module(fixtures.RUN_RECORD, "coordinator_store")
    executor, coordinator = tmp_path / "executor", tmp_path / "coordinator"
    cli = module.PROGRAM_ROOT / "platform/store/evaluation-io-cli.mts"
    for root, setting in [(executor, not enabled), (coordinator, enabled)]:
        (root / "config").mkdir(parents=True)
        (root / "platform/store").mkdir(parents=True)
        (root / "platform/store/evaluation-io-cli.mts").symlink_to(cli)
        (root / "platform/plugin").mkdir()
        (root / "platform/plugin/node_modules").symlink_to(module.PROGRAM_ROOT / "platform/plugin/node_modules")
        (root / "config/hep-platform.env").write_text(
            f"HEP_EVALUATION_PG_ENABLED={str(setting).lower()}\n"
            f"HEP_DATABASE_URL_FILE={tmp_path / 'local-db-url'}\n")
    monkeypatch.setattr(module, "PROGRAM_ROOT", executor)
    monkeypatch.setenv("HEP_ROOT", str(executor))
    monkeypatch.setenv("HARNESS_PROGRAM_ROOT", str(executor))
    monkeypatch.setenv("HARNESS_PLATFORM_SERVICE_ROOT", str(coordinator))
    assert module.evaluation_pg_enabled() is enabled
    assert module.PROGRAM_ROOT == executor


def evaluation_text(case_id: str, stage: str) -> str:
    return f"""# 测试用例

## {stage}场景

#### {case_id} {stage}用例

**评估档位：** `fast`

**用户输入**

> {stage}输入。

**预期**

{stage}预期。
"""


def configure_business_model(repo: Path, route: dict | None = None) -> None:
    (repo / "config").mkdir(exist_ok=True)
    (repo / "config/business-model-default.json").write_text(json.dumps({
        "schema_version": "1.2", "default": TestReviewContractSnapshot.ROUTE if route is None else route}))


def recorded_run(module, repo: Path, external_fixture: bytes | None = None,
                 role_fixture: bytes | None = None) -> tuple[Path, dict]:
    agent = fixtures.write_business_agent(repo)
    configure_business_model(repo)
    if external_fixture is not None:
        fixture = agent / "dsh/managed/compute-workflow/fixtures.json"
        fixture.parent.mkdir(parents=True)
        fixture.write_bytes(external_fixture)
    if role_fixture is not None:
        (agent / "dsh/managed/role-tool-matrix.yaml").write_bytes(role_fixture)
    contract = module.resolve("business:example-agent", repo=repo)
    args = argparse.Namespace(source=contract["source_id"], baseline_ref=None, case=["U-EXAMPLE-001"],
                              selection_mode="explicit", kind="research", model=None,
                              executor="api", review_mode="none", compare_to=None)
    with contextlib.redirect_stdout(io.StringIO()) as output:
        module.command_init(repo, args)
    run_id = output.getvalue().strip()
    run_dir = repo / "evolution/runs" / run_id
    (run_dir / "evidence").mkdir(exist_ok=True)
    (run_dir / "evidence/observation.txt").write_text("基本测试观察。", encoding="utf-8")
    trial = repo / "trial.json"
    trial.write_text(json.dumps({"run_id": run_id, "trial_id": "trial-" + str(uuid.uuid4()),
                                "input_id": "U-EXAMPLE-001", "execution_status": "completed", "verdict": "passed",
                                "observation": "基本测试观察。", "evidence_ref": "evidence/observation.txt"}), encoding="utf-8")
    with contextlib.redirect_stdout(io.StringIO()):
        module.command_record(repo, argparse.Namespace(run=run_id, trial_file=str(trial)))
    return run_dir, contract


@pytest.fixture
def independent_evaluation_fixture(tmp_path):
    tmp_path.chmod(0o700)
    candidate = fixtures.write_business_agent(tmp_path)
    configure_business_model(tmp_path, {"provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "off"})
    commit = git(tmp_path / "business-agents", "rev-parse", "HEAD")
    source = f"business:example-agent@{commit}"
    approval = "a" * 64
    body = evaluation_text("U-PRIVATE-001", "独立留出").encode("utf-8")
    original = (candidate / "evaluation.md").read_bytes()
    metadata = {"schema_version": 1, "workspace_id": "workspace-private-fixture",
                "origin_workspace_id": "workspace-origin-fixture", "source_ids": [source],
                "authorization_sha256": approval, "case_ids": ["U-PRIVATE-001"],
                "evaluation_sha256": hashlib.sha256(body).hexdigest()}
    manifest = json.dumps(metadata).encode("utf-8")
    asset_id = hashlib.sha256(manifest).hexdigest()
    descriptor = {"schemaVersion": 1, "id": "workspace-private-fixture", "privateEvaluation": {
        "origin_workspace_id": "workspace-origin-fixture", "authorized_manifests": {asset_id: approval},
    }}
    (tmp_path / "workspace.json").write_text(json.dumps(descriptor), encoding="utf-8")
    path = tmp_path / ".hep/state/independent-evaluation" / asset_id
    path.mkdir(mode=0o700, parents=True)
    for name, content in [("manifest.json", manifest), ("evaluation.md", body)]:
        file = path / name
        file.write_bytes(content)
        file.chmod(0o600)
    return tmp_path, path, source, commit, original, metadata


def test_independent_evaluation_exact_asset_is_frozen_separately_from_candidate(independent_evaluation_fixture):
    repo, asset, source, commit, original, metadata = independent_evaluation_fixture
    evaluator = load_module(fixtures.DSH_EVAL, "private_eval_preview")
    args = argparse.Namespace(source=source, source_ref=f"git:{commit}", independent_evaluation=asset.name,
                              case=["U-PRIVATE-001"], mode="full", executor="api", review="none",
                              dry_run=True, model=None, compare_to=None, timeout_seconds=10)
    with contextlib.redirect_stdout(io.StringIO()) as output:
        with mock.patch.object(evaluator, "evaluation_pg_enabled", return_value=False):
            assert evaluator.execute(args) == 0
    preview = json.loads(output.getvalue())
    assert preview["case_ids"] == ["U-PRIVATE-001"]
    assert preview["independent_evaluation"]["evaluation_sha256"] == metadata["evaluation_sha256"]
    assert preview["independent_evaluation"]["manifest_sha256"] == asset.name
    module = load_module(fixtures.RUN_RECORD, "private_eval_lock")
    assert not (repo / "evolution/runs").exists()
    args = argparse.Namespace(source=source, source_ref=f"git:{commit}", independent_evaluation=asset.name,
                              expected_inputs_sha256=preview["inputs_sha256"], case=["U-PRIVATE-001"],
                              baseline_ref=None, selection_mode="explicit", kind="research", model=None,
                              executor="api", review_mode="none", compare_to=None)
    with mock.patch.object(module, "evaluation_pg_enabled", return_value=False):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            module.command_init(repo, args)
    directory = repo / "evolution/runs" / output.getvalue().strip()
    locked = json.loads((directory / "inputs.lock.json").read_text(encoding="utf-8"))
    assert directory.stat().st_mode & 0o077 == 0
    fixed = module.resolve(source, repo=repo)
    assert locked["source_ref"] == f"git:{commit}"
    assert locked["candidate_sha256"] == module.candidate_digest(Path(fixed["reference_root"]))
    assert locked["independent_evaluation"] == preview["independent_evaluation"]
    assert list(case["case_id"] for case in locked["evaluation_cases"]) == ["U-PRIVATE-001"]
    assert (repo / "business-agents/agents/example-agent/evaluation.md").read_bytes() == original
    assert not any(run_file.name == "evaluation.md" for run_file in directory.rglob("*"))
    with mock.patch.object(module, "evaluation_pg_enabled", return_value=False):
        verified = module.verify_run_source(repo, {"run_id": directory.name}, locked)
        assert verified["status"] == "matched", verified
        (asset / "evaluation.md").write_bytes(evaluation_text("U-PRIVATE-001", "篡改").encode("utf-8"))
        assert module.verify_run_source(repo, {"run_id": directory.name}, locked)["status"] == "unavailable"


@pytest.mark.parametrize("mutation, reason", [
    ("workspace", "专用私有工作区"), ("approval", "未获当前工作区"),
    ("source", "固定来源的授权"), ("body", "原文字节摘要"),
    ("symlink", "打开独立评测资产"), ("external-run", "打开独立评测资产"),
    ("shared-store", "独立本地 Run 存储"),
])
def test_independent_evaluation_rejects_disallowed_assets(independent_evaluation_fixture, mutation, reason):
    repo, asset, source, _, _, _ = independent_evaluation_fixture
    module = load_module(fixtures.RUN_RECORD, "private_eval_rejection")
    if mutation == "workspace":
        repo.chmod(0o755)
    elif mutation == "approval":
        path = repo / "workspace.json"
        descriptor = json.loads(path.read_text())
        descriptor["privateEvaluation"]["authorized_manifests"] = {asset.name: "b" * 64}
        path.write_text(json.dumps(descriptor))
    elif mutation == "source":
        source = f"business:example-agent@{'b' * 40}"
    elif mutation == "body":
        (asset / "evaluation.md").write_bytes(b"different")
    elif mutation == "symlink":
        target = repo / "outside-evaluation.md"
        (asset / "evaluation.md").rename(target)
        (asset / "evaluation.md").symlink_to(target)
    elif mutation == "external-run":
        (repo / "evolution").symlink_to(repo.parent, target_is_directory=True)
    with pytest.raises(ValueError, match=reason):
        module.read_independent_evaluation(repo, asset.name, source,
                                           shared_evaluation_store=mutation == "shared-store")


class TestReviewContractSnapshot:
    ROUTE = {"provider": "xiaomi-token-plan-cn", "model": "mimo-v2.6-flash", "reasoningEffort": "off"}

    def policy(self, repo: Path) -> Path:
        manifest = repo / "agents/example-agent/manifest.yaml"
        manifest.parent.mkdir(parents=True)
        manifest.write_text("agent_id: example-agent\n", encoding="utf-8")
        business = repo / "config/business-model-default.json"
        business.parent.mkdir()
        business.write_text(json.dumps({"schema_version": "1.2", "default": self.ROUTE}))
        policy = repo / "policy.json"
        policy.write_text(json.dumps({
            "agent_id": "example-agent", "manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
            "business_model_revision": hashlib.sha256(business.read_bytes()).hexdigest(),
            "allowed": [{key: self.ROUTE[key] for key in ("provider", "model")}],
            "default": self.ROUTE, "patch": [{"id": "agent-default-model", "config": self.ROUTE}],
            "credential_refs": [], "harness_runtime": {"execution_mode": "code-only"},
            "asset_dependencies": {"status": "ready"},
        }))
        return policy

    def test_explicit_policy_freezes_independent_review_model_without_business_assets(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, "separated_review_policy")
            source = self.policy(repo)
            run = repo / "run"
            run.mkdir()
            contract = module.freeze_review_contract(repo, "example-agent", run, str(source))
            snapshot = run / contract["model_policy_snapshot"]["path"]
            frozen = json.loads(snapshot.read_bytes())
            assert (contract["model_route"]) == (self.ROUTE)
            assert (contract["effect_scope"]) == ("business-evidence")
            assert (contract["source_scope"]) == ("frozen-harness")
            assert ("harness_runtime") not in (frozen)
            assert ("asset_dependencies") not in (frozen)
            assert (hashlib.sha256(snapshot.read_bytes()).hexdigest()) == (contract["model_policy_snapshot"]["sha256"])
            import scenario_analysis
            assert (scenario_analysis._review_route(run, {"review_contract": contract})) == (self.ROUTE)
            source.write_text("{}")
            assert (scenario_analysis._review_route(run, {"review_contract": contract})) == (self.ROUTE)

    def test_existing_configured_default_is_preserved_without_new_required_cli_flag(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, "configured_review_policy")
            policy = self.policy(repo)
            first, second = repo / "first", repo / "second"
            first.mkdir(); second.mkdir()
            explicit = module.freeze_review_contract(repo, "example-agent", first, str(policy))
            configured = module.freeze_review_contract(repo, "example-agent", second, None)
            assert (configured["model_route"]) == (self.ROUTE)
            assert (configured["model_policy_sha256"]) == (explicit["model_policy_sha256"])

    def test_fixed_workflow_target_keeps_its_binding_while_judge_uses_frozen_business_default(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, "workflow_review_policy")
            source = self.policy(repo)
            policy = json.loads(source.read_bytes())
            workflow = {"provider": "harness-workflow", "model": "hybrid-v1", "reasoningEffort": "off"}
            policy["allowed"].append({key: workflow[key] for key in ("provider", "model")})
            policy["default"] = workflow
            policy["patch"][0]["config"] = workflow
            policy["harness_runtime"] = {"execution_mode": "hybrid", "model_bindings": {"main": workflow}}
            source.write_text(json.dumps(policy))
            original = source.read_bytes()
            manifest = repo / "agents/example-agent/manifest.yaml"
            reference = repo / "fixed-source"
            reference.mkdir()
            (reference / "harness.yaml").write_bytes(manifest.read_bytes())
            manifest.write_text("agent_id: example-agent\nname: 新工作树版本\n")
            run = repo / "run"; run.mkdir()
            contract = module.freeze_review_contract(repo, "example-agent", run, str(source),
                                                     contract={"reference_root": str(reference)})
            frozen = json.loads((run / contract["model_policy_snapshot"]["path"]).read_bytes())
            assert (contract["model_route"]) == (self.ROUTE)
            assert (frozen["patch"][0]["config"]) == (self.ROUTE)
            assert (source.read_bytes()) == (original)
            (repo / "config/business-model-default.json").write_text("{}")
            import scenario_analysis
            assert (scenario_analysis._review_route(run, {"review_contract": contract})) == (self.ROUTE)

    def test_missing_actual_default_does_not_invent_a_review_model(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, "missing_review_policy")
            self.policy(repo)
            (repo / "config/business-model-default.json").write_text(json.dumps({"schema_version": "1.2", "default": None}))
            run = repo / "run"; run.mkdir()
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(ValueError, match="模型策略"):
                module.freeze_review_contract(repo, "example-agent", run, None)
            assert not ((run / "evidence/analysis/model-policy.json").exists())

    def test_policy_change_during_freeze_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, "changing_review_policy")
            policy = self.policy(repo)
            run = repo / "run"; run.mkdir()
            read = Path.read_text

            def changing(path, *args, **kwargs):
                value = read(path, *args, **kwargs)
                if path == policy:
                    policy.write_text(value + "\n")
                return value

            with mock.patch.object(Path, "read_text", changing), pytest.raises(ValueError, match="创建 Run 时变化"):
                module.freeze_review_contract(repo, "example-agent", run, str(policy))

    def test_run_index_keeps_effect_and_source_status_separate_and_unknown_on_bad_summary(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, "review_index_facts")
            policy = self.policy(repo)
            run = repo / "run"; run.mkdir()
            contract = module.freeze_review_contract(repo, "example-agent", run, str(policy))
            (run / "inputs.lock.json").write_text(json.dumps({"review_contract": contract, "evaluation_cases": []}))
            diagnosis = {"status": "incomplete", "conclusion": "inconclusive", "reason": "源码未读完整",
                         "required_parts": 3, "read_parts": 1}
            summary = run / "summary.json"
            summary.write_text(json.dumps({"schema_version": "4.0", "run_id": "run-example",
                "review_status": "completed", "source_diagnosis": diagnosis, "effective_verdict": "passed"}))
            manifest = {"run_id": "run-example", "status": "completed", "agent_id": "example-agent", "source_id": "business:example-agent"}
            facts = module.run_index_facts(run, manifest)
            assert (facts["review_contract"]) == (contract)
            assert (facts["review_status"]) == ("completed")
            assert (facts["source_diagnosis"]) == (diagnosis)
            assert (facts["effective_verdict"]) == ("passed")
            summary.write_text("{")
            facts = module.run_index_facts(run, manifest)
            assert (facts["review_status"]) is None
            assert (facts["source_diagnosis"]) is None
            assert (facts["effective_verdict"]) is None


class TestFrozenRunSnapshot:
    def test_managed_role_snapshot_freezes_original_bytes_and_reuses_harness_digest(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            module = load_module(fixtures.RUN_RECORD, "managed_role_snapshot")
            original = '# 原始本地声明\r\nruntime_capabilities:\r\n  local_tools: []\r\n  local_model_routes: []\r\n'.encode()
            run_dir, contract = recorded_run(module, Path(temporary), role_fixture=original)
            inputs = json.loads((run_dir / "inputs.lock.json").read_bytes())
            assert (inputs["managed_role_snapshot"]) == ("evidence/managed/role-tool-matrix.yaml")
            frozen = run_dir / inputs["managed_role_snapshot"]
            assert (frozen.read_bytes()) == (original)
            entry = next(item for item in inputs["harness_trees"]["managed"]["files"]
                         if item["path"] == "role-tool-matrix.yaml")
            assert ((entry["size"], entry["sha256"])) == ((len(original), hashlib.sha256(original).hexdigest()))
            Path(contract["managed"], "role-tool-matrix.yaml").write_bytes(b"later change\n")
            assert (frozen.read_bytes()) == (original)

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_managed_role_snapshot_rejects_changes_after_tree_lock_without_partial_run(self, case_index_1) -> None:
        mutation = tuple(('content', 'missing', 'symlink', 'added'))[case_index_1]
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, 'managed_role_race')
            original = b'runtime_capabilities: {}\n'
            digest = module.external_tree_digest

            def lock_then_change(path):
                result = digest(path)
                if path.name == 'managed':
                    role = path / 'role-tool-matrix.yaml'
                    if mutation in {'missing', 'symlink'}:
                        role.unlink()
                    if mutation in {'content', 'added'}:
                        role.write_bytes(original.replace(b'{}', b'[]'))
                    elif mutation == 'symlink':
                        external = repo / 'outside.yaml'
                        external.write_bytes(original)
                        role.symlink_to(external)
                return result
            with mock.patch.object(module, 'external_tree_digest', side_effect=lock_then_change), pytest.raises(ValueError, match='unsupported asset type' if mutation == 'symlink' else '本地能力声明'):
                recorded_run(module, repo, role_fixture=None if mutation == 'added' else original)
            assert list((repo / 'evolution/runs').iterdir()) == []

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_run_index_ignores_legacy_residue_and_reports_current_invalid_manifest(self, case_index_1) -> None:
        module = load_module(fixtures.RUN_RECORD, 'canonical_run_index')
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            subprocess.run(['git', 'init', '-q', str(repo)], check=True, capture_output=True)
            legacy = repo / 'evolution/experiments/EXP-example-agent-998'
            visible = legacy / 'notes.md'
            visible.parent.mkdir(parents=True)
            visible.write_text('历史研究资料不作为当前输入')
            stage = ('untracked', 'tracked', 'tracked-deleted')[case_index_1]
            if stage != 'untracked':
                subprocess.run(['git', '-C', str(repo), 'add', '.'], check=True, capture_output=True)
            if stage == 'tracked-deleted':
                visible.unlink()
            errors = []
            assert module.agent_experiments(repo, 'example-agent', errors) == []
            assert errors == []
            run_id = 'run-' + str(uuid.uuid4())
            bad = repo / 'evolution/runs' / run_id
            bad.mkdir(parents=True)
            (bad / 'run.yaml').write_text('run_id: first\nrun_id: second\n')
            assert module.agent_experiments(repo, 'example-agent', errors) == []
            assert len(errors) == 1
            assert errors[0]['run_id'] == run_id
            assert errors[0]['path'] == f'evolution/runs/{run_id}/run.yaml'

    def test_overview_reads_each_run_once_and_isolates_one_invalid_record_across_agents(self) -> None:
        module = load_module(fixtures.RUN_RECORD, 'overview_single_snapshot')
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            run_dir, _ = recorded_run(module, repo)
            other_id = 'run-' + str(uuid.uuid4())
            other = run_dir.parent / other_id
            other.mkdir()
            module.write_flat_yaml(other / 'run.yaml', {'run_id': other_id, 'agent_id': 'another-agent', 'source_id': 'business:another-agent', 'status': 'completed'})
            bad_run = run_dir.parent / ('run-' + str(uuid.uuid4()))
            bad_run.mkdir()
            (bad_run / 'run.yaml').write_text('run_id: first\nrun_id: second\n')
            with mock.patch.object(module, 'read_run_manifest', wraps=module.read_run_manifest) as read, contextlib.redirect_stdout(io.StringIO()) as output:
                module.command_overview(repo)
            result = json.loads(output.getvalue())
            assert read.call_count == 3
            assert len(result['agents']) == 2
            assert len(result['errors']) == 1
            assert result['errors'][0]['run_id'] == bad_run.name
            example = next(agent for agent in result['agents'] if agent['agent_id'] == 'example-agent')
            assert example['experiments'][0]['runs'][0]['run_id'] == run_dir.name

    @pytest.mark.parametrize("mutation", [
        "missing-source", "missing-agent", "other-agent", "legacy-source", "empty-tag", "malformed-tag", "nonutf8-tag",
        "manifest-alias", "manifest-run", "input-source", "input-agent", "input-alias", "input-run", "linked-input", "linked-manifest",
    ])
    def test_frozen_identity_conflicts_are_isolated_to_one_run_without_writes(self, mutation):
        module = load_module(fixtures.RUN_RECORD, "run_identity_conflict")
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            valid, _ = recorded_run(module, repo)
            bad = valid.parent / ("run-" + str(uuid.uuid4()))
            shutil.copytree(valid, bad)
            manifest = module.read_flat_yaml(bad / "run.yaml")
            manifest["run_id"] = bad.name
            inputs = json.loads((bad / "inputs.lock.json").read_bytes())
            inputs["run_id"] = bad.name
            if mutation == "missing-source": manifest.pop("source_id")
            elif mutation == "missing-agent": manifest.pop("agent_id")
            elif mutation == "other-agent": manifest["agent_id"] = "another-agent"
            elif mutation == "legacy-source": manifest["source_id"] = "experiment:EXP-example-agent-001"
            elif mutation in {"empty-tag", "malformed-tag", "nonutf8-tag"}:
                manifest["source_id"] += {"empty-tag": "@", "malformed-tag": "@%GG", "nonutf8-tag": "@%FF"}[mutation]
            elif mutation == "manifest-alias": manifest["experiment_id"] = "business:another-agent"
            elif mutation == "manifest-run": manifest["run_id"] = valid.name
            elif mutation.startswith("input-"):
                key = {"input-source": "source_id", "input-agent": "agent_id", "input-alias": "experiment_id", "input-run": "run_id"}[mutation]
                inputs[key] = "another-agent" if key == "agent_id" else valid.name if key == "run_id" else "business:example-agent@another-version"
            module.write_flat_yaml(bad / "run.yaml", manifest)
            (bad / "inputs.lock.json").write_text(json.dumps(inputs), encoding="utf-8")
            if mutation in {"linked-input", "linked-manifest"}:
                target = bad / ("inputs.lock.json" if mutation == "linked-input" else "run.yaml")
                external = repo / "outside-record"
                external.write_bytes(target.read_bytes())
                target.unlink()
                target.symlink_to(external)
            before = {path.relative_to(bad).as_posix(): path.read_bytes() for path in bad.rglob("*") if path.is_file()}
            with contextlib.redirect_stdout(io.StringIO()) as output:
                module.command_overview(repo)
            result = json.loads(output.getvalue())
            returned = [row["run_id"] for agent in result["agents"] for source in agent["experiments"] for row in source["runs"]]
            assert returned == [valid.name]
            # 链接清单不纳入扫描；其余冲突必须精确报告当前坏 Run 一次。
            assert len(result["errors"]) == (0 if mutation == "linked-manifest" else 1)
            if result["errors"]: assert result["errors"][0]["run_id"] == bad.name
            with pytest.raises(ValueError): module.run_view(repo, bad.name)
            assert {path.relative_to(bad).as_posix(): path.read_bytes() for path in bad.rglob("*") if path.is_file()} == before

    def test_frozen_business_tag_identity_does_not_depend_on_current_harness(self):
        module = load_module(fixtures.RUN_RECORD, "frozen_tag_identity")
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            run, contract = recorded_run(module, repo)
            selector = "business:example-agent@release%2Fv1"
            manifest = module.read_flat_yaml(run / "run.yaml")
            manifest.update(source_id=selector, experiment_id=selector)
            module.write_flat_yaml(run / "run.yaml", manifest)
            inputs = json.loads((run / "inputs.lock.json").read_bytes())
            inputs.update(source_id=selector, experiment_id=selector, agent_id="example-agent")
            (run / "inputs.lock.json").write_text(json.dumps(inputs), encoding="utf-8")
            (Path(contract["reference_root"]) / "harness.yaml").write_text("agent: {id: changed-current-agent}\n", encoding="utf-8")
            view = module.run_view(repo, run.name)
            assert view["manifest"]["source_id"] == selector
            assert view["manifest"]["agent_id"] == "example-agent"
            assert view["source"]["source_id"] == selector
            assert module.agent_experiments(repo, "example-agent")[0]["experiment_id"] == selector

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_incomplete_run_manifest_is_reported_without_hiding_valid_runs(self, case_index_1) -> None:
        module = load_module(fixtures.RUN_RECORD, 'incomplete_run_manifest')
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            (run_dir, contract) = recorded_run(module, repo)
            bad_run = run_dir.parent / ('run-' + str(uuid.uuid4()))
            bad_run.mkdir()
            content = tuple(('', 'status: "running"\n', f'run_id: "{run_dir.name}"\nstatus: "running"\n', f'run_id: "{bad_run.name}"\n'))[case_index_1]
            (bad_run / 'run.yaml').write_text(content, encoding='utf-8')
            with contextlib.redirect_stdout(io.StringIO()) as output:
                module.command_overview(repo)
            result = json.loads(output.getvalue())
            runs = result['agents'][0]['experiments'][0]['runs']
            assert [run['run_id'] for run in runs] == [run_dir.name]
            assert len(result['errors']) == 1
            assert result['errors'][0]['run_id'] == bad_run.name
            assert (bad_run / 'run.yaml').read_text(encoding='utf-8') == content
            with pytest.raises(ValueError):
                module.load_run_manifest(repo, bad_run.name)

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_unreadable_inputs_remain_unknown_in_read_only_run_view(self, case_index_1) -> None:
        module = load_module(fixtures.RUN_RECORD, 'unreadable_run_inputs')
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            (run_dir, contract) = recorded_run(module, repo)
            manifest = module.read_run_manifest(run_dir / 'run.yaml')
            manifest.update(status='failed', recovery_note='仅按任务回执恢复身份，原始证据缺失。')
            module.write_flat_yaml(run_dir / 'run.yaml', manifest)
            inputs = run_dir / 'inputs.lock.json'
            content = tuple((None, b'', b'{', b'[]'))[case_index_1]
            if content is None:
                inputs.unlink()
            else:
                inputs.write_bytes(content)
            view = module.run_view(repo, run_dir.name)
            assert view['manifest']['status'] == 'failed'
            assert view['cases'] == []
            assert view['source']['candidate_sha256'] is None
            assert 'inputs.lock.json 无法读取，冻结来源与用例未知' in view['missing']
            assert manifest['recovery_note'] in view['missing']
            assert (inputs.read_bytes() if inputs.exists() else None) == content
            with pytest.raises(ValueError, match='对照 Run 缺少有效'):
                module.comparison_run_view(repo, run_dir.name)

    def test_invalid_current_evaluation_preserves_frozen_run_and_unknown_comparison(self):
        module = load_module(fixtures.RUN_RECORD, "invalid_current_evaluation")
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            run_dir, contract = recorded_run(module, repo)
            before = (run_dir / "inputs.lock.json").read_bytes()
            frozen = json.loads(before)["evaluation_cases"]
            evaluation = repo / "business-agents/agents/example-agent/evaluation.md"
            evaluation.write_text(evaluation.read_text() + "\n### 不支持的分组\n重要条件。\n")
            view = module.run_view(repo, run_dir.name)
            assert (view["cases"][0]["frozen"]) == (frozen[0])
            assert (view["cases"][0]["contract_changed"]) is None
            assert (any("当前评测无法解析" in item for item in view["missing"]))
            assert ((run_dir / "inputs.lock.json").read_bytes()) == (before)

    def test_manifest_replace_failure_preserves_previous_file(self) -> None:
        module = load_module(fixtures.RUN_RECORD, "atomic_run_manifest")
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "run.yaml"
            module.write_flat_yaml(path, {"status": "running"})
            before = path.read_bytes()
            with mock.patch.object(Path, "replace", side_effect=OSError("写入中断")), \
                    pytest.raises(OSError):
                module.write_flat_yaml(path, {"status": "completed"})
            assert (path.read_bytes()) == (before)
            assert (list(path.parent.iterdir())) == ([path])

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_external_inputs_freeze_original_bytes_and_explicit_mode(self, case_index_1) -> None:
        mode = tuple(('mock-replay', 'replay'))[case_index_1]
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, 'external_inputs_snapshot')
            original = f'{{ "mode" : "{mode}", "observations": ["原始样本"] }}\r\n'.encode('utf-8')
            (run_dir, contract) = recorded_run(module, repo, original)
            locked = json.loads((run_dir / 'inputs.lock.json').read_text(encoding='utf-8'))
            assert locked['external_inputs'] == {'mode': mode, 'fixture_sha256': hashlib.sha256(original).hexdigest()}
            frozen = run_dir / 'evidence/external-inputs.json'
            assert frozen.read_bytes() == original, '封存原始字节，不能重新序列化后冒充原摘要'
            candidate_fixture = Path(contract['managed']) / 'compute-workflow/fixtures.json'
            candidate_fixture.write_text('{"mode":"mock-replay","observations":["后续修改"]}', encoding='utf-8')
            assert frozen.read_bytes() == original, '后续 Candidate 编辑不能改写本次封存输入'
            assert json.loads((run_dir / 'inputs.lock.json').read_text())['external_inputs'] == locked['external_inputs']

    @pytest.mark.parametrize('case_index_1', range(5))
    def test_external_inputs_reject_missing_or_invalid_mode_without_partial_run(self, case_index_1) -> None:
        value = tuple(({}, {'mode': 'live'}, {'mode': 'mock'}, {'mode': None}, {'mode': ''}))[case_index_1]
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, 'external_inputs_mode')
            with pytest.raises(ValueError, match='mock-replay 或 replay'):
                recorded_run(module, repo, json.dumps(value).encode('utf-8'))
            runs = repo / 'evolution/runs'
            assert list(runs.iterdir()) == [], '拒绝无效输入后不留下部分 Run'

    def test_run_without_external_fixture_does_not_claim_frozen_external_inputs(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            module = load_module(fixtures.RUN_RECORD, "external_inputs_absent")
            run_dir, contract = recorded_run(module, Path(temporary))
            locked = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
            assert ("external_inputs") not in (locked)
            assert not ((run_dir / "evidence/external-inputs.json").exists())
            assert ("managed_role_snapshot") not in (locked)
            assert not ((run_dir / "evidence/managed/role-tool-matrix.yaml").exists())

    def test_run_records_program_and_asset_versions_separately(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            (repo / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-fixture"}))
            module = load_module(fixtures.RUN_RECORD, "run_origins")
            run_dir, contract = recorded_run(module, repo)
            inputs = json.loads((run_dir / "inputs.lock.json").read_text())
            assert (inputs["asset_origin"]["workspace_id"]) == ("workspace-fixture")
            assert (inputs["asset_origin"]["commit"]) == (inputs["git_version"]["commit"])
            assert (inputs["asset_origin"]["candidate_sha256"]) == (inputs["candidate_sha256"])
            assert (inputs["program_origin"]["root"]) == (str(module.PROGRAM_ROOT))
            assert (str(repo)) != (inputs["program_origin"]["root"])
            for name in ("harness-runtime.mts", "evaluation-case-scheduler.mts", "platform/plugin/src/agents/asset-build.ts",
                         "platform/plugin/src/agents/asset-build-core.ts", "platform/plugin/src/agents/asset-dependencies.ts",
                         "platform/plugin/src/models/harness-runtime.ts", "business.ts",
                         "platform/plugin/src/evaluation/jobs.ts", "platform/plugin/src/evaluation/model-usage.ts",
                         "platform/plugin/src/evaluation/model-attempts.ts", "platform/plugin/src/business-control/local-capabilities.ts"):
                assert re.search(r"^[a-f0-9]{64}$", inputs["evaluation_implementation"][name])


    @pytest.mark.parametrize('case_index_1', range(4))
    def test_finalize_verifies_frozen_source_and_preserves_real_case_results(self, case_index_1) -> None:
        mutation = tuple(('unchanged', 'content', 'directory_permission', 'unresolvable'))[case_index_1]
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            module = load_module(fixtures.RUN_RECORD, 'run_source_verification')
            (run_dir, contract) = recorded_run(module, repo)
            inputs_before = (run_dir / 'inputs.lock.json').read_bytes()
            results_before = (run_dir / 'results.jsonl').read_bytes()
            candidate = Path(contract['reference_root'])
            if mutation == 'content':
                (candidate / 'harness.yaml').write_text('schema_version: "1.0"\nvalue: changed-during-run\n', encoding='utf-8')
            if mutation == 'directory_permission':
                Path(contract['managed']).chmod(320)
            resolve = mock.patch.object(module, 'resolve', side_effect=ValueError('source missing')) if mutation == 'unresolvable' else mock.patch.object(module, 'resolve', return_value=contract)
            try:
                with resolve, contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as diagnostic:
                    module.command_finalize(repo, argparse.Namespace(run=run_dir.name, status='completed'))
            finally:
                Path(contract['managed']).chmod(493)
            manifest = module.read_flat_yaml(run_dir / 'run.yaml')
            summary = json.loads((run_dir / 'summary.json').read_text(encoding='utf-8'))
            changed = mutation != 'unchanged'
            assert manifest['status'] == ('failed' if changed else 'completed')
            assert summary['effective_verdict'] == ('inconclusive' if changed else 'passed')
            assert summary['machine_overall_verdict'] == 'passed'
            assert (run_dir / 'inputs.lock.json').read_bytes() == inputs_before
            assert (run_dir / 'results.jsonl').read_bytes() == results_before
            verification = summary['source_verification']
            assert verification['status'] == ('unavailable' if mutation == 'unresolvable' else 'changed' if changed else 'matched')
            if changed:
                assert verification['reason'] in diagnostic.getvalue()
                assert verification['reason'] in (run_dir / 'report.md').read_text(encoding='utf-8')
            if mutation == 'directory_permission':
                checks = {item['component']: item['status'] for item in verification['checks']}
                assert checks == {'candidate': 'matched', 'workspace': 'matched', 'presets': 'matched', 'managed': 'changed', 'evaluation_implementation': 'matched'}
            view = module.comparison_run_view(repo, run_dir.name)
            assert view['summary']['source_verification'] == verification
            if mutation == 'content':
                verification['status'] = 'matched'
                (run_dir / 'summary.json').write_text(json.dumps(summary), encoding='utf-8')
                with pytest.raises(ValueError, match="summary.json 摘要不匹配"):
                    module.comparison_run_view(repo, run_dir.name)

    def test_cancelled_run_keeps_cancelled_status_when_source_has_changed(self) -> None:
        module = load_module(fixtures.RUN_RECORD, "cancelled_run_source")
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            run_dir, contract = recorded_run(module, repo)
            (Path(contract["reference_root"]) / "harness.yaml").write_text("value: changed-during-run\n", encoding="utf-8")
            with mock.patch.object(module, "resolve", return_value=contract), contextlib.redirect_stdout(io.StringIO()), \
                    contextlib.redirect_stderr(io.StringIO()):
                module.command_finalize(repo, argparse.Namespace(run=run_dir.name, status="cancelled"))
            assert (module.read_flat_yaml(run_dir / "run.yaml")["status"]) == ("cancelled")
            summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
            assert (summary["source_verification"]["reason"]) == ("source-changed")
            assert (summary["effective_verdict"]) == ("inconclusive")

    def test_init_uses_one_authoritative_read_when_evaluation_changes_during_initialization(self) -> None:
        module = load_module(fixtures.RUN_RECORD, "run_snapshot")
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            experiment = fixtures.write_business_agent(repo)
            configure_business_model(repo)
            evaluation = repo / "business-agents/agents/example-agent/evaluation.md"
            case_id = "U-EXAMPLE-001"
            evaluation.write_text(evaluation_text(case_id, "初始化读取"), encoding="utf-8")
            original_load = module.load_evaluation
            before = original_load(evaluation)
            frozen_cases = module.execution_from(before, [case_id])

            def read_then_change(path: Path) -> dict:
                value = original_load(path)
                evaluation.write_text(evaluation_text(case_id, "并发保存"), encoding="utf-8")
                return value

            contract = module.resolve("business:example-agent", repo=repo)
            args = argparse.Namespace(source=contract["source_id"], baseline_ref=None, case=[case_id],
                                      selection_mode="fast", kind="research", model=None,
                                      executor="api", review_mode="none", compare_to=None,
                                      case_concurrency=3, parallel_case=[case_id])
            with mock.patch.object(module, "load_evaluation", side_effect=read_then_change) as read, \
                    contextlib.redirect_stdout(io.StringIO()) as output:
                module.command_init(repo, args)
            assert (read.call_count) == (1)
            run_dir = repo / "evolution/runs" / output.getvalue().strip()
            locked = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
            assert (locked["judge_contract"]["model_route"]) == (TestReviewContractSnapshot.ROUTE)
            assert (locked["case_schedule"]) == ({"concurrency": 3, "parallel_cases": [case_id]})
            assert ("review_contract") not in (locked)
            assert (locked["evaluation_cases"]) == (frozen_cases)
            assert (locked["case_catalog"]) == (before["catalog"])
            assert (locked["evaluation_sha256"]) == (module.cases_digest(frozen_cases))
            assert (locked["evaluation_sha256"]) != (module.cases_digest(module.execution_from(original_load(evaluation), [case_id])))
            assert module.read_run_manifest(run_dir / "run.yaml")["source_id"] == "business:example-agent"

    def test_runtime_driver_executes_init_snapshot_instead_of_earlier_plan_or_later_definition(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            helper = fixtures.TestDshEval()
            repo, env, _ = helper.runtime_fixture(root)
            with mock.patch.dict(os.environ, env, clear=True):
                module = load_module(repo / "runtime/adapters/dsh-container/dsh-eval", "dsh_eval_snapshot")
            evaluation = repo / "business-agents/agents/security-operations-expert/evaluation.md"
            case_id = "U-INS-001"
            planning_cases = module.execution_from(module.load_evaluation(evaluation), [case_id])
            captured = root / "actual-driver-payload.json"
            fixture_driver = env["DSH_EVAL_API_DRIVER"]
            tee_driver = root / "capture-driver"
            tee_driver.write_text(
                "#!/usr/bin/env python3\n"
                "import json, os, subprocess, sys\n"
                "from pathlib import Path\n"
                "payload = json.load(sys.stdin)\n"
                "Path(os.environ['TEST_FROZEN_PAYLOAD']).write_text(json.dumps(payload), encoding='utf-8')\n"
                "completed = subprocess.run([os.environ['TEST_ORIGINAL_DRIVER']], input=json.dumps(payload), text=True, capture_output=True)\n"
                "sys.stdout.write(completed.stdout)\n"
                "sys.stderr.write(completed.stderr)\n"
                "raise SystemExit(completed.returncode)\n",
                encoding="utf-8",
            )
            tee_driver.chmod(0o755)
            env.update({"DSH_EVAL_API_DRIVER": str(tee_driver), "TEST_FROZEN_PAYLOAD": str(captured),
                        "TEST_ORIGINAL_DRIVER": fixture_driver})
            initialize = module.initialize_run
            initialized = {}

            def initialize_after_concurrent_save(source, cases, *args, **kwargs):
                assert (cases) == (planning_cases)
                evaluation.write_text(evaluation_text(case_id, "真正初始化"), encoding="utf-8")
                run_id = initialize(source, cases, *args, **kwargs)
                run_dir = repo / "evolution/runs" / run_id
                initialized["locked"] = json.loads((run_dir / "inputs.lock.json").read_text(encoding="utf-8"))
                # Run 创建后继续保存用例，执行器仍必须使用自身冻结输入。
                evaluation.write_text(evaluation_text(case_id, "运行期间再次保存"), encoding="utf-8")
                return run_id

            args = argparse.Namespace(source="business:security-operations-expert", case=[case_id],
                                      mode="fast", executor="api", review="none", dry_run=False,
                                      model=None, compare_to=None, timeout_seconds=10, export_response_markdown=None)
            with mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(module, "initialize_run", side_effect=initialize_after_concurrent_save), \
                    contextlib.redirect_stdout(io.StringIO()) as output, \
                    contextlib.redirect_stderr(io.StringIO()) as diagnostics:
                exit_code = module.execute(args)
            assert (exit_code) == (1), diagnostics.getvalue()
            result = json.loads(output.getvalue())
            assert result["verdict"] == "inconclusive"
            actual_payload = json.loads(captured.read_text(encoding="utf-8"))
            locked = initialized["locked"]
            assert (actual_payload["cases"]) == (locked["evaluation_cases"])
            assert (actual_payload["cases"]) != (planning_cases)
            assert (actual_payload["cases"]) != (module.execution_from(module.load_evaluation(evaluation), [case_id]))
            assert (actual_payload["cases"][0]["inputs"]) == (["真正初始化输入。"])
            run_dir = (repo / result["summary"]).parent
            summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
            assert summary["machine_overall_verdict"] == "passed"
            assert summary["source_verification"]["reason"] == "source-changed"
            recorded_response = json.loads((run_dir / "evidence" / case_id / "response.json").read_text(encoding="utf-8"))
            assert (recorded_response["inputs"]) == (locked["evaluation_cases"][0]["inputs"])
            report = (repo / result["report"]).read_text(encoding="utf-8")
            assert ("真正初始化输入。") in (report)
            assert ("运行期间再次保存输入。") not in (report)
