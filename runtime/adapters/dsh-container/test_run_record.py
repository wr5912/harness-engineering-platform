"""真实初始化核对预分配身份、独占写入和初始化提交边界，不启动业务实例。"""
import re
import pytest

import argparse
from contextlib import redirect_stderr, redirect_stdout
import hashlib
import importlib.util
from importlib.machinery import SourceFileLoader
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from unittest import mock
import uuid

ADAPTER = Path(__file__).resolve().parent
sys.path.insert(0, str(ADAPTER))
import run_record
from scenario_analysis import _locked_harness

SPEC = importlib.util.spec_from_loader("evaluation_run_identity", SourceFileLoader("evaluation_run_identity", str(ADAPTER / "dsh-eval")))
evaluation = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(evaluation)
AGENT = "alpha"
CASE = "U-BASIC-001"


class TestRunInitialization:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        temporary = tempfile.TemporaryDirectory(prefix="run-identity-test-")
        self.pytest_request.addfinalizer(temporary.cleanup)
        self.root = Path(temporary.name)
        self.business = self.root.parent / (self.root.name + "-business")
        self.business.mkdir()
        self.pytest_request.addfinalizer(lambda: shutil.rmtree(self.business))
        self.write("workspace.json", json.dumps({"schemaVersion": 1, "id": "workspace-run-identity", "legacyRoots": []}))
        self.write(".gitignore", ".hep/state/\n")
        self.write("config/repositories.json", json.dumps({"repositories": [{"id": "business-agents", "path": str(self.business)}]}))
        agent = self.business / "agents/alpha"
        for path, content in {
            "evaluation.md": "# 评测\n\n#### U-BASIC-001 固定输入\n\n**用户输入**\n\n> 原始问题\n\n**预期**\n\n原始回答\n",
            "harness.yaml": "schema_version: '1.0'\nagent:\n  id: alpha\nloadable_assets:\n  workspace: dsh/workspace\n  preset_root: dsh/presets\n  managed_root: dsh/managed\n  preset_id: alpha\n  preset_file: alpha/agent.cordis.yml\n  profile_patch: dsh/managed/alpha.patch.yml\ncredential_environment_keys: []\nrole_instructions:\n  alpha: dsh/workspace/AGENTS.md\n",
            "dsh/workspace/AGENTS.md": "初始化夹具角色。\n",
            "dsh/workspace/.env": "# DSH Bootstrap environment is supplied only by the invoking container environment.\n",
            "dsh/presets/alpha/agent.cordis.yml": "[]\n",
            "dsh/managed/alpha.patch.yml": "[]\n",
        }.items():
            target = agent / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        self.git("init", "-q")
        self.git("add", ".")
        self.git("-c", "user.name=测试", "-c", "user.email=test@example.invalid", "commit", "-qm", "固定初始化夹具")
        self.business_git("init", "-q")
        self.business_git("add", ".")
        self.business_git("-c", "user.name=测试", "-c", "user.email=test@example.invalid", "commit", "-qm", "固定业务来源")
        environment = {key: value for key, value in os.environ.items() if key not in (
            "HARNESS_EVAL_RUN_ID", "HARNESS_EVAL_REQUEST_SHA256", "HARNESS_EVAL_JOB_ID",
            "HEP_DATABASE_URL_FILE",
        )}
        environment["HARNESS_BUSINESS_AGENTS_ROOT"] = str(self.business)
        environment["HARNESS_ASSET_ROOT"] = str(self.root)
        # 子进程复用同一测试程序，但不读取宿主已安装平台的 PostgreSQL 开关。
        program = self.root / ".hep/state/program"
        program.mkdir(parents=True)
        for directory in ("platform", "runtime"):
            (program / directory).symlink_to(run_record.PROGRAM_ROOT / directory, target_is_directory=True)
        environment["HEP_ROOT"] = str(program)
        environment["HARNESS_PLATFORM_SERVICE_ROOT"] = str(program)
        patcher = mock.patch.dict(os.environ, environment, clear=True)
        patcher.start()
        self.pytest_request.addfinalizer(patcher.stop)
        run_record.evaluation_pg_enabled.cache_clear()
        self.pytest_request.addfinalizer(run_record.evaluation_pg_enabled.cache_clear)

    def write(self, path, content):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")

    def git(self, *args):
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-C", str(self.root), *args], check=True, capture_output=True)

    def business_git(self, *args):
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-C", str(self.business), *args], check=True, capture_output=True)

    def args(self, run_id=None, agent=AGENT):
        return argparse.Namespace(source=f"business:{agent}", run_id=run_id,
                                  baseline_ref=None, case=[CASE], selection_mode="explicit", kind="research",
                                  model=None, executor="browser", review_mode="none", compare_to=None,
                                  source_ref=None, timeout_seconds=30)

    def initialize(self, run_id=None, agent=AGENT):
        with redirect_stdout(io.StringIO()) as output:
            run_record.command_init(self.root, self.args(run_id, agent))
        identity = output.getvalue().strip()
        return identity, self.root / "evolution/runs" / identity

    def additional_agent(self):
        identity = "beta"
        directory = self.business / "agents" / identity
        shutil.copytree(self.business / "agents/alpha", directory)
        harness = directory / "harness.yaml"
        harness.write_text(harness.read_text().replace("id: alpha", "id: beta"), encoding="utf-8")
        self.business_git("add", ".")
        self.business_git("-c", "user.name=测试", "-c", "user.email=test@example.invalid", "commit", "-qm", "增加并发业务来源")
        return identity

    def failing_initialization_script(self):
        path = self.root / "committed-init-error.py"
        path.write_text(f"""import sys
sys.path.insert(0, {str(ADAPTER)!r})
import run_record
if 'init' in sys.argv[1:]:
    original=run_record.write_flat_yaml
    def fail(path,values):
        original(path,values)
        if path.name=='run.yaml': raise OSError('fixture-committed-init-return-error')
    run_record.write_flat_yaml=fail
run_record.main()
""", encoding="utf-8")
        return path

    def test_fixed_sibling_variants_freeze_distinct_assets_from_same_git_commit(self):
        main = self.business / "agents/alpha"
        original = run_record.candidate_digest(main, ("variants",))
        for variant in ("VAR-one", "VAR-two"):
            target = main / "variants" / variant
            shutil.copytree(main, target, ignore=shutil.ignore_patterns("variants"))
            (target / "dsh/workspace/AGENTS.md").write_text(variant + "\n")
        self.business_git("add", ".")
        self.business_git("-c", "user.name=测试", "-c", "user.email=test@example.invalid", "commit", "-qm", "固定两个变体")
        commit = subprocess.check_output(["git", "-C", str(self.business), "rev-parse", "HEAD"], text=True).strip()
        assert run_record.candidate_digest(main, ("variants",)) == original
        digests = set()
        for variant in ("VAR-one", "VAR-two"):
            args = self.args()
            args.source = f"business:alpha/variants/{variant}@{commit}"
            args.source_ref = "git:" + commit
            with redirect_stdout(io.StringIO()) as output:
                run_record.command_init(self.root, args)
            directory = self.root / "evolution/runs" / output.getvalue().strip()
            inputs = run_record.read_frozen_inputs(directory)
            assert inputs["variant_id"] == variant
            assert inputs["source_ref"] == args.source_ref
            assert inputs["source_path"] == f"agents/alpha/variants/{variant}"
            assert Path(inputs["evaluation_path"]).read_bytes() == (main / "evaluation.md").read_bytes()
            digests.add(inputs["candidate_sha256"])
        assert len(digests) == 2 and original not in digests

    def test_default_and_explicit_identity_are_frozen_without_initialization_marker(self):
        first, directory = self.initialize()
        assert re.search(r"^run-[0-9a-f-]{36}$", first)
        expected = "run-" + str(uuid.uuid4())
        actual, explicit = self.initialize(expected)
        assert (actual) == (expected)
        for identity, run in ((first, directory), (expected, explicit)):
            assert (json.loads((run / "inputs.lock.json").read_text())["run_id"]) == (identity)
            assert run_record.run_view(self.root, identity)["source"]["source_diagnosis_mode"] == "always"
            assert (run_record.read_run_manifest(run / "run.yaml")["run_id"]) == (identity)
            assert not ((run / ".initialization.json").exists())

    def test_index_projects_frozen_commit_and_the_reused_instances_asset_digest(self):
        commit = subprocess.check_output(["git", "-C", str(self.business), "rev-parse", "HEAD"], text=True).strip()
        args = self.args()
        args.source = f"business:{AGENT}@{commit}"
        args.source_ref = f"git:{commit}"
        args.instance_name = "fixed-instance"
        loaded = "sha256:" + "1" * 64
        args.instance_runtime = json.dumps({
            "name": args.instance_name, "container_id": "2" * 64, "started_at": "2026-11-27T00:00:00Z",
            "asset_digest": loaded, "runtime_generation": "generation-one",
            "image": {"local_image_tag": "dsh:test", "image_id": "sha256:" + "3" * 64,
                      "build_fingerprint": "sha256:" + "4" * 64, "platform": "linux/amd64"},
        })
        with redirect_stdout(io.StringIO()) as initialized:
            run_record.command_init(self.root, args)
        run_id = initialized.getvalue().strip()
        with redirect_stdout(io.StringIO()) as indexed:
            run_record.command_index(self.root, argparse.Namespace(agent=AGENT))
        [row] = json.loads(indexed.getvalue())["experiments"][0]["runs"]
        assert row["run_id"] == run_id
        assert row["source_ref"] == args.source_ref
        assert row["evaluated_instance_asset_digest"] == loaded
        assert "evaluation_instance" not in row

    def test_initialization_rejects_diagnosis_drift_and_freezes_the_preview_policy(self):
        args = self.args("run-" + str(uuid.uuid4()))
        args.executor, args.review_mode = "api", "ai"
        contract = run_record.resolve(args.source, repo=self.root)
        candidate = Path(contract["candidate_root"]).parent
        cases = run_record.execution_from(run_record.load_evaluation(Path(contract["evaluation_path"])), args.case)
        args.expected_inputs_sha256 = run_record.run_input_fingerprint(
            contract, run_record.candidate_digest(candidate), cases, None, source_diagnosis="on-failure",
        )
        run = self.root / "evolution/runs" / args.run_id
        with mock.patch.object(run_record, "selected_workspace_image", return_value={}), \
                mock.patch.object(run_record, "freeze_review_contract", return_value={}), \
                redirect_stdout(io.StringIO()):
            with pytest.raises(ValueError, match="源码诊断策略.*预览后已变化"):
                run_record.command_init(self.root, args)
            assert not run.exists()
            args.source_diagnosis = "on-failure"
            run_record.command_init(self.root, args)
        frozen = json.loads((run / "inputs.lock.json").read_text())
        assert frozen["source_diagnosis_mode"] == "on-failure"
        assert run_record.run_view(self.root, args.run_id)["source"]["source_diagnosis_mode"] == "on-failure"

    def test_initialization_freezes_required_mcp_tools_without_overriding_the_runtime(self):
        args = self.args("run-" + str(uuid.uuid4()))
        args.executor, args.review_mode = "api", "ai"
        contract = run_record.resolve(args.source, repo=self.root)
        source = run_record.candidate_digest(Path(contract["candidate_root"]).parent)
        cases = run_record.execution_from(run_record.load_evaluation(Path(contract["evaluation_path"])), args.case)
        tools = ["mcp__fixture__read_asset"]
        ordinary = run_record.run_input_fingerprint(contract, source, cases, None)
        assert ordinary == run_record.run_input_fingerprint(contract, source, cases, None, required_mcp_tools=[])
        args.expected_inputs_sha256 = run_record.run_input_fingerprint(
            contract, source, cases, None, required_mcp_tools=tools,
        )
        assert args.expected_inputs_sha256 != ordinary
        with pytest.raises(ValueError, match="仅支持 API"):
            run_record.validate_required_mcp_tools(tools, "browser")
        with pytest.raises(ValueError, match="唯一的原生公开工具名"):
            run_record.validate_required_mcp_tools(tools + tools, "api")
        run = self.root / "evolution/runs" / args.run_id
        with mock.patch.object(run_record, "selected_workspace_image", return_value={}), \
                mock.patch.object(run_record, "freeze_review_contract", return_value={}), \
                redirect_stdout(io.StringIO()):
            with pytest.raises(ValueError, match="必需 MCP 工具.*预览后已变化"):
                run_record.command_init(self.root, args)
            assert not run.exists()
            args.required_mcp_tools = tools
            run_record.command_init(self.root, args)
        frozen = json.loads((run / "inputs.lock.json").read_text())
        assert frozen["required_mcp_tools"] == tools
        assert "mcp_fixture" not in frozen
        assert run_record.run_view(self.root, args.run_id)["source"]["required_mcp_tools"] == tools

    def test_ai_init_freezes_verified_build_sources_and_omits_generated_bundle_from_review(self):
        agent = self.business / "agents" / AGENT
        manifest = agent / "harness.yaml"
        manifest.write_text(manifest.read_text() + "asset_builds: {dsh/managed/example.ts: {}}\n")
        source_path, artifact_path = "dsh/managed/example.ts", "dsh/managed/example.mjs"
        source = "export const name = 'example'\n"
        bundle = "compiled-workflow-implementation;" * 4096
        (agent / source_path).write_text(source)
        (agent / artifact_path).write_text(bundle)
        self.business_git("add", ".")
        self.business_git("-c", "user.name=测试", "-c", "user.email=test@example.invalid", "commit", "-qm", "固定构建审读样例")
        revision = subprocess.check_output(["git", "-C", str(self.business), "rev-parse", "HEAD"], text=True).strip()
        selector = f"business:{AGENT}@{revision}"
        args = self.args()
        args.source = selector
        args.review_mode = "ai"
        def material(origin, path, text):
            return {"origin": origin, "path": path, "content": text, "sha256": hashlib.sha256(text.encode()).hexdigest()}
        inputs = [material("candidate", source_path, source), material("platform", "workflows/runtime.ts", "export const sdk = true\n")]
        digest = hashlib.sha256(bundle.encode()).hexdigest()
        build = {"schema_version": 1, "candidate_sha256": run_record.candidate_digest(agent), "sources": inputs,
                 "generated": [{"path": artifact_path, "sha256": digest, "build": {"esm_sha256": digest, "source_inputs_version": 1,
                      "source_files": [{"path": inputs[0]["path"], "sha256": inputs[0]["sha256"]}],
                      "platform_sources": [{"path": inputs[1]["path"], "sha256": inputs[1]["sha256"]}]}}]}
        original = subprocess.run
        def subprocess_with_receipt(command, **kwargs):
            if "--build-evidence" not in command:
                return original(command, **kwargs)
            assert command[-2:] == [str(self.root), selector]
            return subprocess.CompletedProcess(command, 0, json.dumps(build), "")
        with mock.patch.object(run_record, "freeze_review_contract", return_value={}), \
                mock.patch.object(run_record.subprocess, "run", side_effect=subprocess_with_receipt), \
                redirect_stdout(io.StringIO()) as output:
            run_record.command_init(self.root, args)
        run = self.root / "evolution/runs" / output.getvalue().strip()
        frozen = json.loads((run / "inputs.lock.json").read_text())
        assert frozen["harness_review"] == build
        files = _locked_harness(frozen, repo=self.root)
        actual = next(item for item in files if item["path"] == "example.mjs")
        assert actual["classification"] == "generated"
        assert actual["content"] is None and actual["sha256"] == digest
        assert {item["content"] for item in files if item.get("classification") == "source"} >= {source, inputs[1]["content"]}

    @pytest.mark.parametrize("bridge_failed", [False, True])
    def test_ai_init_does_not_dispatch_when_declared_build_cannot_be_verified(self, bridge_failed):
        manifest = self.business / "agents" / AGENT / "harness.yaml"
        manifest.write_text(manifest.read_text() + "asset_builds: {dsh/managed/example.ts: {}}\n")
        expected = 'run-' + str(uuid.uuid4())
        args = self.args(expected)
        args.review_mode = "ai"
        original = subprocess.run
        def unverified_receipt(command, **kwargs):
            if "--build-evidence" not in command:
                return original(command, **kwargs)
            if bridge_failed:
                raise subprocess.CalledProcessError(1, command)
            return subprocess.CompletedProcess(command, 0, '{"schema_version":1,"generated":[],"sources":[]}', "")

        with mock.patch.object(run_record, "freeze_review_contract", return_value={}), \
                mock.patch.object(run_record.subprocess, "run", side_effect=unverified_receipt), \
                pytest.raises(ValueError, match="评审尚未开始"):
            run_record.command_init(self.root, args)
        assert not (self.root / "evolution/runs" / expected).exists()

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_occupied_directory_and_invalid_id_never_change_existing_data(self, case_index_1):
        (identity, directory) = self.initialize()
        before = {path.relative_to(directory): path.read_bytes() for path in directory.rglob('*') if path.is_file()}
        with pytest.raises(FileExistsError):
            self.initialize(identity)
        assert {path.relative_to(directory): path.read_bytes() for path in directory.rglob('*') if path.is_file()} == before
        empty_id = 'run-' + str(uuid.uuid4())
        empty = self.root / 'evolution/runs' / empty_id
        empty.mkdir()
        with pytest.raises(FileExistsError):
            self.initialize(empty_id)
        assert empty.is_dir()
        invalid = tuple(('run-invalid', '../run-' + str(uuid.uuid4()), 'run-' + str(uuid.uuid4()).upper()))[case_index_1]
        with pytest.raises(ValueError, match='run_id'):
            self.initialize(invalid)

    def test_environment_identity_must_match_explicit_id(self):
        identity = "run-" + str(uuid.uuid4())
        with mock.patch.dict(os.environ, {"HARNESS_EVAL_RUN_ID": identity}):
            assert (self.initialize()[0]) == (identity)
            with pytest.raises(ValueError, match="不一致"):
                self.initialize("run-" + str(uuid.uuid4()))

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_other_agent_occupied_identity_including_partial_path_is_rejected(self, case_index_1):
        other = self.additional_agent()
        (identity, directory) = self.initialize()
        original = {path.relative_to(directory): path.read_bytes() for path in directory.rglob('*') if path.is_file()}
        with pytest.raises(FileExistsError):
            self.initialize(identity, other)
        assert (self.root / 'evolution/runs' / identity).exists()
        assert {path.relative_to(directory): path.read_bytes() for path in directory.rglob('*') if path.is_file()} == original
        occupied_kind = tuple(('partial', 'dangling-link'))[case_index_1]
        allocated = 'run-' + str(uuid.uuid4())
        occupied = self.root / 'evolution/runs' / allocated
        if occupied_kind == 'partial':
            occupied.mkdir()
        else:
            occupied.symlink_to('missing-run-directory', target_is_directory=True)
        with pytest.raises(FileExistsError):
            self.initialize(allocated, other)
        assert os.path.lexists(occupied)

    def test_two_cli_processes_cannot_create_same_identity_in_different_agents(self):
        other = self.additional_agent()
        identity = "run-" + str(uuid.uuid4())
        script = """import run_record,sys
print('ready',flush=True)
sys.stdin.buffer.read(1)
sys.argv=['run_record.py','--repo',sys.argv[1],'init','--source',sys.argv[2],'--executor','browser','--review-mode','none','--case',sys.argv[3],'--run-id',sys.argv[4]]
run_record.main()
"""
        processes = [subprocess.Popen([sys.executable, "-c", script, str(self.root), f"business:{source}", CASE, identity],
                                      cwd=ADAPTER, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                     for source in (AGENT, other)]
        for process in processes:
            self.pytest_request.addfinalizer(lambda process=process: process.kill() if process.poll() is None else None)
            assert (process.stdout.readline()) == (b"ready\n")
        for process in processes:
            process.stdin.write(b"1")
            process.stdin.flush()
        results = [process.communicate(timeout=20) for process in processes]
        assert (sorted(process.returncode for process in processes)) == ([0, 1])
        winner = next(index for index, process in enumerate(processes) if process.returncode == 0)
        assert (results[winner][0].decode().strip()) == (identity)
        assert ("File exists") in (results[1 - winner][1].decode())
        path, manifest = run_record.load_run_manifest(self.root, identity)
        assert (manifest["run_id"]) == (identity)
        assert (len(list((self.root / "evolution/runs").glob(identity)))) == (1)
        assert ((path / "inputs.lock.json").is_file())

    def test_initialization_failure_cleans_only_owned_directory(self):
        identity = "run-" + str(uuid.uuid4())
        directory = self.root / "evolution/runs" / identity
        original = run_record.candidate_digest
        def fail(candidate, exclude_root_names=()):
            marker_path = directory / ".initialization.json"
            if not marker_path.exists():
                return original(candidate, exclude_root_names)
            marker = json.loads(marker_path.read_text())
            assert (marker["run_id"]) == (identity)
            assert (marker["workspace_id"]) == ("workspace-run-identity")
            assert (marker["asset_root"]) == (str(self.root))
            assert (marker["pid"]) == (os.getpid())
            assert (marker["process_start"])
            assert (marker["request_sha256"]) == ("a" * 64)
            raise OSError("fixture-lock-write-failed")
        with mock.patch.dict(os.environ, {"HARNESS_EVAL_REQUEST_SHA256": "a" * 64}), mock.patch.object(run_record, "candidate_digest", side_effect=fail):
            with pytest.raises(OSError, match="fixture-lock-write-failed"):
                self.initialize(identity)
        assert not (directory.exists())

    def test_committed_manifest_survives_marker_removal_failure(self):
        original = Path.unlink
        def unlink(path, *args, **kwargs):
            if path.name == ".initialization.json":
                raise PermissionError("fixture-marker-unlink")
            return original(path, *args, **kwargs)
        with mock.patch.object(Path, "unlink", unlink):
            identity, directory = self.initialize()
        assert (run_record.read_run_manifest(directory / "run.yaml")["run_id"]) == (identity)
        assert (json.loads((directory / "inputs.lock.json").read_text())["run_id"]) == (identity)
        assert ((directory / ".initialization.json").exists())

    def test_committed_manifest_survives_write_return_failure(self):
        identity = "run-" + str(uuid.uuid4())
        directory = self.root / "evolution/runs" / identity
        original = run_record.write_flat_yaml
        def fail_after_commit(path, values):
            original(path, values)
            if path.name == "run.yaml":
                raise OSError("fixture-manifest-committed-before-error")
        with mock.patch.object(run_record, "write_flat_yaml", side_effect=fail_after_commit):
            with pytest.raises(OSError, match="fixture-manifest-committed-before-error"):
                self.initialize(identity)
        assert (run_record.read_run_manifest(directory / "run.yaml")["run_id"]) == (identity)
        assert (json.loads((directory / "inputs.lock.json").read_text())["run_id"]) == (identity)

    def test_committed_subprocess_error_is_recovered_as_failed_run(self):
        identity = "run-" + str(uuid.uuid4())
        contract = run_record.resolve(f"business:{AGENT}", repo=self.root)
        cases = run_record.execution_from(run_record.load_evaluation(self.business / "agents/alpha/evaluation.md"), [CASE])
        script = self.failing_initialization_script()
        with mock.patch.dict(os.environ, {"HARNESS_EVAL_REQUEST_SHA256": "d" * 64}), \
                mock.patch.object(evaluation, "REPO", self.root), mock.patch.object(evaluation, "RUN_RECORD", script), \
                mock.patch.object(evaluation, "start_instance", side_effect=AssertionError("提交异常不能启动实例")), \
                redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()) as logs:
            result = evaluation.execute_owned_run(self.args(identity), contract, cases, "explicit", "none")
        directory = self.root / "evolution/runs" / identity
        assert (result) == (2)
        assert (json.loads(output.getvalue())["run_id"]) == (identity)
        assert (run_record.read_run_manifest(directory / "run.yaml")["status"]) == ("failed")
        assert (json.loads((directory / "inputs.lock.json").read_text())["run_id"]) == (identity)
        assert ("Run 已创建，执行准备失败") in (logs.getvalue())
        assert ("Research Run:") not in (logs.getvalue())

    def test_existing_committed_run_is_not_adopted_or_rewritten_after_conflict(self):
        identity, directory = self.initialize()
        marker = {"schema_version": "1.0", "run_id": identity, "asset_root": str(self.root),
                  "workspace_id": "workspace-run-identity", "parent_pid": os.getpid(), "request_sha256": None}
        (directory / ".initialization.json").write_text(json.dumps(marker), encoding="utf-8")
        before = {path.relative_to(directory): path.read_bytes() for path in directory.rglob("*") if path.is_file()}
        contract = run_record.resolve(f"business:{AGENT}", repo=self.root)
        cases = run_record.execution_from(run_record.load_evaluation(self.business / "agents/alpha/evaluation.md"), [CASE])
        with mock.patch.object(evaluation, "REPO", self.root), \
                mock.patch.object(evaluation, "finalize_run", side_effect=AssertionError("不能封存已有 Run")), \
                redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()):
            result = evaluation.execute_owned_run(self.args(identity), contract, cases, "explicit", "none")
        assert (result) == (2)
        assert (json.loads(output.getvalue())["run_id"]) is None
        assert ({path.relative_to(directory): path.read_bytes() for path in directory.rglob("*") if path.is_file()}) == (before)

    def test_concurrent_other_parent_commit_is_not_adopted(self):
        identity = "run-" + str(uuid.uuid4())
        script = self.failing_initialization_script()
        contract = run_record.resolve(f"business:{AGENT}", repo=self.root)
        cases = run_record.execution_from(run_record.load_evaluation(self.business / "agents/alpha/evaluation.md"), [CASE])
        def create_in_other_parent(*_args, **_kwargs):
            command = [sys.executable, str(script), "--repo", str(self.root), "init", "--source", f"business:{AGENT}",
                       "--executor", "browser", "--review-mode", "none", "--case", CASE, "--run-id", identity]
            outer = subprocess.run([sys.executable, "-c", "import subprocess,sys;raise SystemExit(subprocess.run(sys.argv[1:],capture_output=True).returncode)", *command],
                                   capture_output=True, check=False)
            assert (outer.returncode) == (1)
            raise evaluation.EvaluationError("fixture-competing-initialization")
        with mock.patch.object(evaluation, "REPO", self.root), mock.patch.object(evaluation, "initialize_run", side_effect=create_in_other_parent), \
                mock.patch.object(evaluation, "finalize_run", side_effect=AssertionError("不能封存其他调用的 Run")), \
                redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()):
            result = evaluation.execute_owned_run(self.args(identity), contract, cases, "explicit", "none")
        directory = self.root / "evolution/runs" / identity
        assert (result) == (2)
        assert (json.loads(output.getvalue())["run_id"]) is None
        assert (run_record.read_run_manifest(directory / "run.yaml")["status"]) == ("planned")
        assert (json.loads((directory / ".initialization.json").read_text())["parent_pid"]) != (os.getpid())
        assert not ((directory / "execution.json").exists())

    def test_sigkill_keeps_owned_initialization_marker_for_safe_recovery(self):
        identity = "run-" + str(uuid.uuid4())
        directory = self.root / "evolution/runs" / identity
        script = """import run_record,sys,time
from pathlib import Path
marker=Path(sys.argv[1])/'evolution'/'runs'/sys.argv[4]/'.initialization.json'
original=run_record.candidate_digest
def pause(candidate, exclude_root_names=()):
    if marker.exists(): time.sleep(60)
    return original(candidate, exclude_root_names)
run_record.candidate_digest=pause
sys.argv=['run_record.py','--repo',sys.argv[1],'init','--source',sys.argv[2],'--executor','browser','--review-mode','none','--case',sys.argv[3],'--run-id',sys.argv[4]]
run_record.main()
"""
        process = subprocess.Popen([sys.executable, "-c", script, str(self.root), f"business:{AGENT}", CASE, identity], cwd=ADAPTER, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env={**os.environ, "HARNESS_EVAL_REQUEST_SHA256": "b" * 64})
        self.pytest_request.addfinalizer(lambda: process.kill() if process.poll() is None else None)
        deadline = time.monotonic() + 10
        while not (directory / ".initialization.json").exists():
            if process.poll() is not None:
                pytest.fail(process.communicate()[1].decode())
            assert (time.monotonic()) < (deadline)
            time.sleep(.01)
        process.kill()
        process.communicate(timeout=5)
        marker = json.loads((directory / ".initialization.json").read_text())
        assert (marker["pid"]) == (process.pid)
        assert (marker["request_sha256"]) == ("b" * 64)
        assert not ((directory / "run.yaml").exists())

    def test_committed_run_is_preserved_and_failed_when_execution_handoff_cannot_write(self):
        identity = "run-" + str(uuid.uuid4())
        contract = run_record.resolve(f"business:{AGENT}", repo=self.root)
        cases = run_record.execution_from(run_record.load_evaluation(self.business / "agents/alpha/evaluation.md"), [CASE])
        original = evaluation.write_json
        attempts = 0
        def fail_first_execution(path, value):
            nonlocal attempts
            if path.name == "execution.json":
                attempts += 1
                if attempts == 1:
                    raise OSError("fixture-execution-write-failed")
            original(path, value)
        args = self.args(identity)
        with mock.patch.object(evaluation, "REPO", self.root), mock.patch.object(evaluation, "write_json", side_effect=fail_first_execution), \
                mock.patch.object(evaluation, "start_instance", side_effect=AssertionError("不能启动实例")), \
                redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()) as logs:
            result = evaluation.execute_owned_run(args, contract, cases, "explicit", "none")
        directory = self.root / "evolution/runs" / identity
        assert (result) == (2)
        assert (json.loads(output.getvalue())["run_id"]) == (identity)
        assert (run_record.read_run_manifest(directory / "run.yaml")["status"]) == ("failed")
        assert ((directory / "inputs.lock.json").exists())
        assert ("Research Run:") not in (logs.getvalue())
        assert ("job_id") not in (json.loads((directory / "execution.json").read_text()))

    def test_corrupt_committed_inputs_keep_identity_and_failed_manifest(self):
        identity = "run-" + str(uuid.uuid4())
        contract = run_record.resolve(f"business:{AGENT}", repo=self.root)
        cases = run_record.execution_from(run_record.load_evaluation(self.business / "agents/alpha/evaluation.md"), [CASE])
        original = evaluation.initialize_run
        def corrupt_after_commit(*args, **kwargs):
            result = original(*args, **kwargs)
            (self.root / "evolution/runs" / result / "inputs.lock.json").write_text("{broken-lock")
            return result
        with mock.patch.object(evaluation, "REPO", self.root), mock.patch.object(evaluation, "initialize_run", side_effect=corrupt_after_commit), \
                mock.patch.object(evaluation, "start_instance", side_effect=AssertionError("不能启动实例")), \
                redirect_stdout(io.StringIO()) as output, redirect_stderr(io.StringIO()):
            result = evaluation.execute_owned_run(self.args(identity), contract, cases, "explicit", "none")
        directory = self.root / "evolution/runs" / identity
        assert (result) == (2)
        assert (json.loads(output.getvalue())["run_id"]) == (identity)
        assert (run_record.read_run_manifest(directory / "run.yaml")["status"]) == ("failed")
        assert ((directory / "inputs.lock.json").read_text()) == ("{broken-lock")

    def test_creation_progress_follows_persisted_run_only_execution_identity(self):
        identity = "run-" + str(uuid.uuid4())
        contract = run_record.resolve(f"business:{AGENT}", repo=self.root)
        cases = run_record.execution_from(run_record.load_evaluation(self.business / "agents/alpha/evaluation.md"), [CASE])
        directory = self.root / "evolution/runs" / identity
        messages = []
        def progress(message):
            messages.append(message)
            if message.startswith("Research Run:"):
                execution = json.loads((directory / "execution.json").read_text())
                assert (execution["run_id"]) == (identity)
                assert (execution["request_sha256"]) == ("c" * 64)
                assert (execution["workspace_id"]) == ("workspace-run-identity")
                assert ("job_id") not in (execution)
                assert ((directory / "run.yaml").is_file())
                assert ((directory / "inputs.lock.json").is_file())
        with mock.patch.dict(os.environ, {"HARNESS_EVAL_RUN_ID": identity, "HARNESS_EVAL_REQUEST_SHA256": "c" * 64}), \
                mock.patch.object(evaluation, "REPO", self.root), mock.patch.object(evaluation, "progress", side_effect=progress), \
                mock.patch.object(evaluation, "start_instance", side_effect=evaluation.EvaluationError("fixture-instance-unavailable")), \
                mock.patch.object(evaluation, "stop_instance", return_value=True), \
                redirect_stdout(io.StringIO()) as output:
            result = evaluation.execute_owned_run(self.args(identity), contract, cases, "explicit", "none")
        assert (result) == (2)
        assert (f"Research Run: {identity}") in (messages)
        assert (json.loads(output.getvalue())["run_id"]) == (identity)
        assert (run_record.read_run_manifest(directory / "run.yaml")["status"]) == ("failed")
