"""业务来源的真实 Node 投影、持久项目副本与 Compose 装载合同。"""
import re
import pytest
import yaml

import hashlib
import importlib.util
from importlib.machinery import SourceFileLoader
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile

from unittest import mock


ADAPTER = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_loader("dsh_dev_harness_runtime", SourceFileLoader("dsh_dev_harness_runtime", str(ADAPTER / "dsh-dev")))
dev = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dev)


def project_total(source):
    result = subprocess.run(
        [dev.NODE_EXECUTABLE, "--input-type=module", "-e",
         "console.log((await import(process.argv[1])).total)", source.as_uri()],
        capture_output=True, text=True, check=True,
    )
    return int(result.stdout)


class TestHarnessRuntime:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.previous_instance_registry = os.environ.get("HEP_TEST_INSTANCE_REGISTRY")
        os.environ["HEP_TEST_INSTANCE_REGISTRY"] = "file"
        self.pytest_request.addfinalizer(self.restore_instance_registry)
        self.temporary = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.candidate = self.root / "candidate"
        self.target = self.root / "instance"
        self.target.mkdir()
        self.original_model = {"provider": "source", "model": "original", "reasoningEffort": "high"}
        self.selected_model = {"provider": "replacement", "model": "selected", "reasoningEffort": "off"}
        self.child_model = {"provider": "review", "model": "independent"}
        self.write("dsh/workspace/AGENTS.md", "固定角色正文")
        self.write("dsh/workspace/project/source.ts", "export const total = 1\n")
        self.write("dsh/presets/main/agent.cordis.yml", "[]\n")
        self.write("dsh/presets/reviewer/agent.cordis.yml", "[]\n")
        self.write("harness.yaml", json.dumps({
            "loadable_assets": {"preset_id": "main", "preset_file": "main/agent.cordis.yml"},
            "model_bindings": {"main": self.original_model, "presets": {"reviewer": self.child_model}},
            "role_instructions": {"main": "dsh/workspace/AGENTS.md"},
            "project_workspace": {"path": "dsh/workspace/project"},
        }))
        module = ADAPTER.parents[2] / "platform/plugin/src/models/harness-runtime.ts"
        result = subprocess.run([dev.NODE_EXECUTABLE, "--input-type=module", "-e", "import{readFileSync}from'node:fs';import{parseHarnessRuntime}from" + json.dumps(module.as_uri()) + ";console.log(JSON.stringify(parseHarnessRuntime(readFileSync(process.argv[1],'utf8'))))", str(self.candidate / "harness.yaml")], capture_output=True, text=True)
        assert (result.returncode) == (0), result.stderr
        self.runtime = json.loads(result.stdout)
        self.contract = {"agent_id": "sample", "candidate_source_root": str(self.candidate), "harness_runtime": self.runtime,
                         "model_policy": {"default": self.selected_model}}

    def restore_instance_registry(self):
        if self.previous_instance_registry is None:
            os.environ.pop("HEP_TEST_INSTANCE_REGISTRY", None)
        else:
            os.environ["HEP_TEST_INSTANCE_REGISTRY"] = self.previous_instance_registry

    def write(self, path, content):
        target = self.candidate / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")

    def test_real_node_projection_uses_explicit_main_keeps_child_and_preserves_project_edits(self):
        seed = self.candidate / "dsh/workspace/project/source.ts"
        seed.chmod(0o444)
        projected = dev.prepare_harness_projection(self.contract, self.target)
        config = json.loads((self.target / "harness-runtime.json").read_text())
        assert (config["model_bindings"]["main"]) == (self.selected_model)
        assert (config["model_bindings"]["presets"]["reviewer"]) == (self.child_model)
        assert (self.runtime["model_bindings"]["main"]) == (self.original_model)
        main = (self.target / "runtime-presets/main/agent.cordis.yml").read_text()
        assert ("replacement") in (main)
        assert ("/opt/harness-candidate/dsh/workspace/AGENTS.md") in (main)
        project = Path(projected["project_workspace_host"])
        assert (os.access(project / "source.ts", os.W_OK))
        (project / "source.ts").write_text("export const total = 2\n")
        dev.prepare_harness_projection(self.contract, self.target)
        assert project_total(project / "source.ts") == 2
        assert project_total(seed) == 1

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_standard_runtime_rejects_host_dependencies_and_keeps_project_mounts(self, case_index_1):
        original = {'source': '/prepared/modules', 'target': '/work/harness/workspace/project/node_modules', 'read_only': True}
        dependency = tuple(({'mounts': [original]}, {'environment': {'NODE_PATH': '/prepared/modules'}}))[case_index_1]
        self.contract['asset_dependencies'] = dependency
        with mock.patch.object(dev, 'fail', side_effect=RuntimeError) as rejected:
            with pytest.raises(RuntimeError):
                dev.asset_dependency_mounts(self.contract)
        assert '业务依赖必须由标准 Runtime 镜像提供' in rejected.call_args.args[0]
        assert self.contract['asset_dependencies'] == dependency
        self.contract['asset_dependencies'] = {'mounts': [], 'environment': {}}
        mounts = dev.asset_dependency_mounts(self.contract)
        assert mounts == []
        rendered = dev.render_compose((ADAPTER / 'verification.compose.yaml').read_text(), mode='verification', name='migrated-role', project=dev.project_name('migrated-role'), port=18501, harness_runtime=True, project_workspace=True, dependency_mounts=mounts)
        assert 'working_dir: /work/project' in rendered
        assert 'DSH_PERMISSION_MODE=workspace-write' in rendered
        assert 'DSH_WORKSPACE_PATH=${DSH_WORKSPACE_PATH:?容器工作区路径由所选来源注入}' in rendered
        mounts = {mount['target']: mount for mount in yaml.safe_load(rendered)['services']['dsh']['volumes']}
        assert mounts['/opt/harness-candidate']['read_only']
        assert not mounts['/work/project']['read_only']
        assert '/prepared/modules' not in rendered
        assert '/work/project/node_modules' not in rendered
        legacy = dev.render_compose((ADAPTER / 'verification.compose.yaml').read_text(), mode='verification', name='legacy-role', project=dev.project_name('legacy-role'), port=18502)
        assert 'working_dir: /work/harness/workspace' in legacy
        assert 'DSH_PERMISSION_MODE=read-only' in legacy
        assert 'target: /work/project' not in legacy

    def test_native_catalog_default_effort_projects_without_changing_source_binding(self):
        effective_child = {**self.child_model, "reasoningEffort": "off"}
        self.contract["model_policy"]["resolved_model_bindings"] = {
            "main": self.selected_model, "presets": {"reviewer": effective_child},
        }
        dev.prepare_harness_projection(self.contract, self.target)
        config = json.loads((self.target / "harness-runtime.json").read_text())
        assert (config["model_bindings"]["presets"]["reviewer"]) == (effective_child)
        assert (self.runtime["model_bindings"]["presets"]["reviewer"]) == (self.child_model)
        assert re.search(r"reasoningEffort: ['\"]?off['\"]?", (self.target / "runtime-presets/reviewer/agent.cordis.yml").read_text())

    def test_preserved_project_cannot_be_adopted_by_different_agent_or_project(self):
        projected = dev.prepare_harness_projection(self.contract, self.target)
        project = Path(projected["project_workspace_host"])
        (project / "source.ts").write_text("export const total = 9\n")
        other = {**self.contract, "agent_id": "other-agent", "candidate_source_root": str(self.root / "other-candidate")}
        with pytest.raises(SystemExit):
            dev.assert_project_workspace_origin(other, self.target)
        with pytest.raises(SystemExit):
            dev.assert_project_workspace_origin({}, self.target)
        with pytest.raises(SystemExit):
            dev.assert_project_workspace_origin({**self.contract, "harness_runtime": {
                **self.runtime, "project_workspace": {"path": "different-project"}}}, self.target)
        assert project_total(project / "source.ts") == 9
        (self.target / "project-workspace-source.json").unlink()
        with pytest.raises(SystemExit):
            dev.assert_project_workspace_origin(self.contract, self.target)

    @pytest.mark.parametrize("legacy_receipt", [False, True])
    def test_current_fixed_current_keeps_user_project_files_and_seed_origin(self, legacy_receipt):
        projected = dev.prepare_harness_projection(self.contract, self.target)
        project = Path(projected["project_workspace_host"])
        (project / "source.ts").write_text("export const total = 9\n")
        (project / ".user-data").write_bytes(b"\x00saved user data\xff")
        origin_file = self.target / "project-workspace-source.json"
        origin = json.loads(origin_file.read_text())
        if legacy_receipt:
            origin.pop("agent_id")
            origin_file.write_text(json.dumps(origin))
            (self.target / "instance.json").write_text(json.dumps({
                "agent_id": "sample", "source_id": "business:sample", "candidate_source_root": str(self.candidate),
                "harness_runtime": self.runtime, "home_directory": "/preserved/home", "port": 18501,
            }))
        fixed = self.root / "business-sources/fixed/agents/sample"
        shutil.copytree(self.candidate, fixed)
        fixed_seed = fixed / "dsh/workspace/project/source.ts"
        fixed_seed.write_text("export const total = 3\n")
        fixed_digest = hashlib.sha256(fixed_seed.read_bytes()).hexdigest()
        for candidate in [fixed, self.candidate]:
            dev.prepare_harness_projection({**self.contract, "candidate_source_root": str(candidate)}, self.target)
            assert project_total(project / "source.ts") == 9
            assert (project / ".user-data").read_bytes() == b"\x00saved user data\xff"
            assert json.loads(origin_file.read_text()) == {**origin, "agent_id": "sample"}
        assert hashlib.sha256(fixed_seed.read_bytes()).hexdigest() == fixed_digest

    def test_legacy_project_origin_requires_real_matching_instance_registration(self):
        dev.prepare_harness_projection(self.contract, self.target)
        origin_file = self.target / "project-workspace-source.json"
        origin = json.loads(origin_file.read_text()); origin.pop("agent_id")
        origin_file.write_text(json.dumps(origin))
        for manifest in [{}, {"agent_id": "sample", "candidate_source_root": "/unrelated", "harness_runtime": self.runtime},
                         {"agent_id": "other-agent", "candidate_source_root": str(self.candidate), "harness_runtime": self.runtime}]:
            (self.target / "instance.json").write_text(json.dumps(manifest))
            with pytest.raises(SystemExit):
                dev.assert_project_workspace_origin(self.contract, self.target)
        assert json.loads(origin_file.read_text()) == origin
        assert project_total(self.target / "project-workspace/source.ts") == 1

    def test_rejected_project_copy_does_not_publish_partial_workspace(self, capsys, monkeypatch):
        monkeypatch.setattr(dev, "REPO", self.root)
        link = self.candidate / "dsh/workspace/project/invalid-link"
        link.symlink_to("source.ts")
        with pytest.raises(SystemExit):
            dev.prepare_harness_projection(self.contract, self.target)
        assert "种子不能包含符号链接" in capsys.readouterr().err
        assert not (self.target / "project-workspace").exists()
        assert not list(self.target.glob(".project-workspace-*"))
        assert list((self.root / ".tmp/work").iterdir()) == []
        assert (self.target / "project-workspace-source.json").is_file()
        link.unlink()
        reserved = link.parent / ".tmp"
        reserved.mkdir()
        with pytest.raises(SystemExit):
            dev.prepare_harness_projection(self.contract, self.target)
        assert "种子不能包含根级 .tmp" in capsys.readouterr().err
        assert not (self.target / "project-workspace").exists()
        reserved.rmdir()
        dev.prepare_harness_projection(self.contract, self.target)
        assert project_total(self.target / "project-workspace/source.ts") == 1
        assert list((self.root / ".tmp/work").iterdir()) == []

    def test_node_dependency_probe_runs_without_bundling_or_type_transform(self):
        business = self.root / "business"
        agent = business / "agents/sample"
        agent.mkdir(parents=True)
        (agent / "harness.yaml").write_text(json.dumps({
            "agent": {"id": "sample"}, "loadable_assets": {
                "workspace": "dsh/workspace", "preset_root": "dsh/presets",
                "managed_root": "dsh/managed", "preset_id": "main",
                "profile_patch": "dsh/managed/main.patch.yml",
            },
        }))
        environment = {**os.environ, "HARNESS_BUSINESS_AGENTS_ROOT": str(business)}
        result = subprocess.run([dev.NODE_EXECUTABLE, str(ADAPTER / "harness-runtime.mts"),
                                 "--dependencies", str(self.root), "business:sample"],
                                capture_output=True, text=True, env=environment)
        assert (result.returncode) == (0), result.stderr
        assert (json.loads(result.stdout)["status"]) == ("ready")
        assert (json.loads(result.stdout)["mounts"]) == ([])
        assert ("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") not in (result.stderr)

    def test_private_runtime_files_mount_readonly_without_copying_home_or_exposing_content(self):
        identifier = "VAR-sample-001-r0123456789ab"
        parent = self.root / ".hep/state/verification-private-files"
        folder = parent / identifier
        folder.mkdir(parents=True, mode=0o700)
        parent.chmod(0o700)
        secret = folder / "api-key.secret"
        secret.write_text("private-test-value")
        secret.chmod(0o600)
        contract = {"experiment_id": identifier}
        with mock.patch.object(dev, "REPO", self.root):
            mounts = dev.runtime_mounts(contract)
            assert (mounts) == ([{"source": str(folder), "target": "/var/lib/dsh/private", "read_only": True}])
            rendered = dev.render_compose((ADAPTER / "verification.compose.yaml").read_text(), mode="verification", name="private-role", project=dev.project_name("private-role"), port=18501, dependency_mounts=mounts)
            mount = next(mount for mount in yaml.safe_load(rendered)['services']['dsh']['volumes'] if mount['target'] == '/var/lib/dsh/private')
            assert mount['read_only']
            assert ("private-test-value") not in (rendered)
            assert (dev.runtime_mounts(contract, "analysis")) == ([])
            managed = {**contract, "business_control": {"configured": True}}
            assert (dev.runtime_mounts(managed)) == (mounts)
            assert (dev.runtime_mounts(managed, private_directory=folder)) == ([])
            assert (dev.runtime_mounts({"experiment_id": "EXP-sample-002-r0123456789ab"})) == ([])
            secret.chmod(0o644)
            with pytest.raises(SystemExit):
                dev.runtime_mounts(contract)
            secret.unlink()
            secret.symlink_to(self.root / "outside")
            with pytest.raises(SystemExit):
                dev.runtime_mounts(contract)

    def test_project_only_legacy_instance_uses_volume_home_without_key_error(self):
        manifest = {"name": "legacy", "project_workspace_host": str(self.target / "project-workspace")}
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, stdout="", stderr="")):
            assert (dev.home_volume(manifest)) == ((dev.project_name("legacy") + "-home", False))

    def test_managed_business_without_seed_gets_empty_persistent_project_workspace(self):
        contract = {**self.contract, "source_kind": "business", "profile": "web",
                    "business_control": {"identity_mode": "development"}}
        contract.pop("harness_runtime")
        projected = dev.prepare_harness_projection(contract, self.target)
        project = Path(projected["project_workspace_host"])
        assert project.is_dir()
        assert list(project.iterdir()) == []
        assert projected["project_workspace_origin"]["project_path"] is None
        assert "harness_runtime" not in projected
        assert dev.workspace_to_register("verification", contract=projected) == "/work/project"
        (project / "draft.md").write_text("draft", encoding="utf-8")
        # 同 Agent 的来源开始声明种子，保留已经初始化的目录和来源回执。
        projected = dev.prepare_harness_projection({**contract, "harness_runtime": self.runtime}, self.target)
        assert (project / "draft.md").read_text(encoding="utf-8") == "draft"
        assert not (project / "source.ts").exists()
        assert projected["project_workspace_origin"]["project_path"] is None
        assert (self.target / "project-workspace-source.json").is_file()

    def test_managed_published_workspace_uses_seed_and_preserves_task_files(self):
        contract = {**self.contract, "source_kind": "business", "profile": "web",
                    "business_control": {"identity_mode": "published"}}
        projected = dev.prepare_harness_projection(contract, self.target)
        project = Path(projected["project_workspace_host"])
        assert (project / "source.ts").is_file()
        assert dev.workspace_to_register("verification", contract=projected) == "/work/project"
        (project / "draft.md").write_text("persistent", encoding="utf-8")
        updated = dev.prepare_harness_projection(contract, self.target)
        assert Path(updated["project_workspace_host"]) == project
        assert (project / "draft.md").read_text(encoding="utf-8") == "persistent"
        assert dev.workspace_to_register("verification", "/isolated/run", updated) == "/work/evaluation-run"

    def test_non_managed_web_source_with_seed_is_read_only(self):
        contract = {**self.contract, "profile": "web"}
        projected = dev.prepare_harness_projection(contract, self.target)
        assert "project_workspace_host" not in projected
        assert dev.workspace_to_register("verification", contract=projected) == "/work/harness/workspace"
        assert not (self.target / "project-workspace").exists()
        sdk = {**self.contract, "profile": "sdk"}
        assert dev.uses_project_workspace(sdk)
        assert dev.workspace_to_register("verification", "/isolated/run", sdk) == "/work/evaluation-run"
