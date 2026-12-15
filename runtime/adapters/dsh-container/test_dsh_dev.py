"""dsh-dev 启动器的纯函数与状态文件契约测试；不启动容器。"""
import re
import pytest
import yaml

import contextlib
import hashlib
from functools import partial
import http.server
import importlib.util
import io
import json
from importlib.machinery import SourceFileLoader
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import types

from pathlib import Path
from unittest import mock


ADAPTER = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_loader(
    "dsh_dev", SourceFileLoader("dsh_dev", str(ADAPTER / "dsh-dev"))
)
assert SPEC is not None and SPEC.loader is not None
dev = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dev)
_resolve_source = dev.resolve

TOKEN = "dsh web: http://127.0.0.1:3081/?token=secret-token-value\n"
from source_contract import _read_source_lock, image_build_fingerprint
_IMAGE_LOCK = _read_source_lock(ADAPTER / "source.lock.json")
IMAGE_TAG = f"{_IMAGE_LOCK['local_image_tag']}-amd64-{image_build_fingerprint(_IMAGE_LOCK, image_platform_name='linux/amd64')[7:19]}"


@pytest.mark.parametrize("rejected", [set(), {"updated"}, {"updated", "original"}])
def test_provider_rebind_publishes_only_verified_generation_or_restores_previous(monkeypatch, tmp_path, capsys, rejected):
    target = tmp_path / "zz-test-rebind"
    target.mkdir()
    (target / "compose.yaml").write_text("first compose\n")
    (target / "business.patch.yml").write_text("first patch\n")
    old = {"name": target.name, "profile": "web", "instance_id": "stable", "workspace_id": "workspace-fixture", "agent_id": "fixture",
           "route_ready": True, "status": "running", "port": 19382, "image_id": "sha256:fixed", "business_control": {
               "runtime_generation": "original", "source_digest": "sha256:source", "access_mode": "anonymous", "identity_mode": "development"}}
    calls = []
    monkeypatch.setattr(dev, "load_instance", lambda name: (target, old))
    monkeypatch.setattr(dev, "require_not_deleting", lambda name: None)
    monkeypatch.setattr(dev, "require_docker_registration", lambda *args: None)
    monkeypatch.setattr(dev, "assert_runtime_dsh_version", lambda image_id: None)
    monkeypatch.setattr(dev, "observe_generation", lambda *args: {"id": "old-test-container", "running": True})
    monkeypatch.setattr(dev, "running_dsh_image_id", lambda name: (old["image_id"], False))
    monkeypatch.setattr(dev, "wait_for_instance_listener", lambda *args: True)
    monkeypatch.setattr(dev, "image_switch_activity", lambda manifest: {})
    monkeypatch.setattr(dev, "image_switch_home_snapshot", lambda manifest: {"path": str(target / "home")})
    monkeypatch.setattr(dev, "verify_image_switch_home", lambda manifest, home: None)
    monkeypatch.setattr(dev, "asset_contract", lambda manifest: {})
    monkeypatch.setattr(dev, "prepare_load_expectation", lambda name, contract: {})
    monkeypatch.setattr(dev, "verify_load_receipt", lambda *args: {"status": "current", "current_digest": "sha256:assets"})
    monkeypatch.setattr(dev, "write_instance_registration", lambda path, manifest, **kwargs: calls.append(("hide", manifest["business_control"]["runtime_generation"], manifest["route_ready"])))
    monkeypatch.setattr(dev, "instance_compose_env", lambda manifest: {})
    monkeypatch.setattr(dev, "managed_web_command", lambda *args, **kwargs: ["recreate"])
    monkeypatch.setattr(dev, "run", lambda *args, **kwargs: types.SimpleNamespace(returncode=0))
    monkeypatch.setattr(dev, "business_command", lambda args, value=None: {"ready": True, "httpStatus": 200} if value is None else {
        "compose": "next compose\n", "patch": "next patch\n", "previousRevision": "original", "configurationDigest": "fixed",
        "providerConfigSha256": "sha256:provider"})

    rejection = rejected.copy()

    def verify(manifest, revision):
        calls.append(("verify", revision))
        if ("original" if revision == "original" else "updated") in rejection:
            raise RuntimeError("fixture rejected Runtime")

    monkeypatch.setattr(dev, "provider_runtime_receipt", verify)
    registry = types.SimpleNamespace(confirm=lambda path, status, revision: calls.append(("publish", revision)))
    args = types.SimpleNamespace(name=target.name, preview=True, recover=False, expected=None, bindings='{"riskAssessment":"mock-risk"}')
    dev._command_provider_rebind(args, registry)
    preview = json.loads(capsys.readouterr().out)
    assert not calls and preview["changed"]
    args.preview, args.expected = False, "wrong"
    with pytest.raises(SystemExit):
        dev._command_provider_rebind(args, registry)
    assert not calls
    args.expected = preview["digest"]
    if rejected:
        with pytest.raises(SystemExit):
            dev._command_provider_rebind(args, registry)
    else:
        dev._command_provider_rebind(args, registry)
    persisted = json.loads((target / "provider-rebind.json").read_text())
    next_revision = calls[0][1]
    assert calls[:2] == [("hide", next_revision, False), ("verify", next_revision)]
    if "original" in rejected:
        assert persisted["status"] == "recovery_required"
        assert calls[2:] == [("hide", "original", False), ("verify", "original")]
        assert (target / ".provider-rebind-rollback.json").is_file()
        rejection.clear()
        args.recover = True
        dev._command_provider_rebind(args, registry)
        persisted = json.loads((target / "provider-rebind.json").read_text())
        assert calls[-3:] == [("hide", "original", False), ("verify", "original"), ("publish", "original")]
    else:
        assert calls[2:] == ([("hide", "original", False), ("verify", "original"), ("publish", "original")]
                             if rejected else [("publish", next_revision)])
    assert persisted["status"] == ("rolled_back" if rejected else "updated")
    assert persisted["assetDigest"] == "sha256:assets"
    assert persisted["revision"] == ("original" if rejected else next_revision)
    assert (target / "compose.yaml").read_text() == ("first compose\n" if rejected else "next compose\n")
    assert (target / "business.patch.yml").read_text() == ("first patch\n" if rejected else "next patch\n")
    assert not (target / ".provider-rebind-rollback.json").exists()


def test_instance_entry_projects_only_a_recorded_fixed_commit(tmp_path):
    manifest = {"name": "fixed-instance", "source_id": "business:fixture@release%2Fv1"}
    observed = {"projects": {}, "homes": {}}
    assert "source_ref" not in dev.instance_entry(tmp_path, manifest, observed)
    manifest["source_ref"] = "git:" + "a" * 40
    assert dev.instance_entry(tmp_path, manifest, observed)["source_ref"] == manifest["source_ref"]
    manifest["source_ref"] = "git:unknown"
    assert "source_ref" not in dev.instance_entry(tmp_path, manifest, observed)


def test_instance_list_batches_asset_observations_and_a_targeted_lifecycle_read_skips_them(monkeypatch, tmp_path, capsys):
    names = ("fixture-one", "fixture-two")
    entries = {name: {"name": name, "container_name": name, "asset_load": {"verification": "runtime-observer"}} for name in names}
    calls = []
    monkeypatch.setattr(dev, "instance_dir", lambda name: tmp_path / name)
    monkeypatch.setattr(dev, "instance_registry", lambda: types.SimpleNamespace(postgres=True, read=lambda path: entries[path.name]))
    monkeypatch.setattr(dev, "instance_registration_entries", lambda: [(tmp_path / name, entries[name]) for name in names])
    monkeypatch.setattr(dev, "instance_belongs_to_workspace", lambda root, manifest: True)
    monkeypatch.setattr(dev, "docker_instance_observation", lambda: {"generations": {name: {"id": name} for name in names}})
    monkeypatch.setattr(dev, "instance_entry", lambda target, manifest, observed: {"name": target.name, "state": "running"})
    monkeypatch.setattr(dev, "asset_contract", lambda manifest: {"name": manifest["name"]})

    def inspect(operation, payload):
        calls.append((operation, [row["generation"]["id"] for row in payload]))
        return [{"status": "current", "current_digest": "fixture-digest"}, None]

    monkeypatch.setattr(dev, "inspect_instance_assets", inspect)
    dev.command_ps(types.SimpleNamespace(all=True))
    all_rows = json.loads(capsys.readouterr().out)["instances"]
    assert calls == [("statuses", list(names))]
    assert [row["asset_status"]["status"] for row in all_rows] == ["current", "unknown"]
    dev.command_ps(types.SimpleNamespace(all=True, name=names[1], lifecycle_only=True))
    assert json.loads(capsys.readouterr().out)["instances"] == [{"name": names[1], "state": "running"}]
    assert len(calls) == 1


@pytest.fixture(autouse=True)
def isolated_workspace(tmp_path, monkeypatch):
    """每个用例使用独立业务仓和数据根，隔离统一入口继承的现场配置与凭据。"""
    for name in list(os.environ):
        if name.startswith(("HARNESS_", "HEP_", "DSH_", "XDG_")) or name.endswith(("_API_KEY", "_TOKEN")):
            monkeypatch.delenv(name, raising=False)
    root = tmp_path / "data"
    business = tmp_path / "business-agents"
    agent = business / "agents/security-operations-expert"
    for directory in ("dsh/workspace", "dsh/presets/security-operations-expert", "dsh/managed"):
        (agent / directory).mkdir(parents=True)
    (agent / "dsh/workspace/AGENTS.md").write_text("固定测试身份\n", encoding="utf-8")
    (agent / "dsh/presets/security-operations-expert/agent.cordis.yml").write_text("[]\n", encoding="utf-8")
    (agent / "dsh/managed/security-operations-expert.patch.yml").write_text("[]\n", encoding="utf-8")
    (agent / "evaluation.md").write_text("# 固定测试评测\n", encoding="utf-8")
    (agent / "harness.yaml").write_text(yaml.safe_dump({
        "schema_version": "1.0", "agent": {"id": "security-operations-expert", "name": "固定测试智能体"},
        "loadable_assets": {"workspace": "dsh/workspace", "preset_root": "dsh/presets",
            "managed_root": "dsh/managed", "preset_id": "security-operations-expert",
            "preset_file": "security-operations-expert/agent.cordis.yml",
            "profile_patch": "dsh/managed/security-operations-expert.patch.yml"},
        "credential_environment_keys": ["INSPECTION_MCP_TOKEN"],
    }, sort_keys=False, allow_unicode=True), encoding="utf-8")
    (business / "manifest.yaml").write_text(yaml.safe_dump({"schema_version": 1, "agents": [
        {"agent_id": "security-operations-expert", "path": "agents/security-operations-expert", "status": "active"}
    ]}), encoding="utf-8")
    for arguments in (["init", "--quiet", str(business)],
            ["-C", str(business), "add", "."],
            ["-C", str(business), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "固定测试业务来源"]):
        subprocess.run(["git", *arguments], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    (root / "config").mkdir(parents=True)
    (root / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-fixture", "legacyRoots": []}))
    (root / "config/repositories.json").write_text(json.dumps({"schemaVersion": 1,
        "repositories": [{"id": "business-agents", "path": "../business-agents"}]}))
    (root / "config/sites.json").write_text(json.dumps({"assistant": "/assistant/"}))
    home = tmp_path / "home"
    home.mkdir()
    for name, value in {"HOME": str(home), "HARNESS_ASSET_ROOT": str(root),
            "HARNESS_PROGRAM_ROOT": str(ADAPTER.parents[2]), "HARNESS_BUSINESS_AGENTS_ROOT": str(business),
            "HARNESS_MANAGER_DSH_HOME": str(home / "manager"), "HEP_NODE": dev.NODE_EXECUTABLE,
            "HEP_TEST_INSTANCE_REGISTRY": "file",
            "HARNESS_NODE": dev.NODE_EXECUTABLE, "HEP_PYTHON": sys.executable,
            "HARNESS_PYTHON": sys.executable, "XDG_CONFIG_HOME": str(tmp_path / "xdg-config")}.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(dev, "REPO", root)
    monkeypatch.setattr(dev, "STATE_ROOT", root / ".hep/state/instances")
    monkeypatch.setattr(dev, "STARTUP_LOCK", tmp_path / "startup.lock")
    # 纯文件夹具也覆盖清空环境的分支，不能在清空后访问现场 PostgreSQL。
    monkeypatch.setattr(dev.InstanceRegistry, "postgres", False)
    monkeypatch.setattr(dev, "resolve", partial(_resolve_source, repo=root))
    monkeypatch.setattr(dev, "docker_reserved_instance_ports", lambda _name: set())
    return root, business


def isolate_registration_guard(test):
    """非归属用例隔离新增前置检查；专项测试保留真实检查并仅模拟 Docker 查询。"""
    patch = mock.patch.object(dev, "require_docker_registration")
    patch.start()
    test.pytest_request.addfinalizer(patch.stop)


def test_adopt_stopped_legacy_instance_keeps_home_and_snapshots_metadata(capsys):
    name = "adopt-probe"
    target = dev.instance_dir(name)
    home = target / "dsh-home"
    home.mkdir(parents=True)
    (home / "saved-session").write_text("原会话")
    manifest = {"name": name, "source_id": "business:security-operations-expert",
                "asset_root": str(dev.REPO), "project": "dsh-dev-adopt-probe",
                "container_name": name, "home_directory": str(home), "mounts": {}}
    recorded = target / "instance.json"
    compose = target / "compose.yaml"
    recorded.write_text(json.dumps(manifest))
    compose.write_text("name: dsh-dev-adopt-probe\nservices:\n  dsh:\n    image: fixture\n")
    original = compose.read_bytes()
    with mock.patch.object(dev, "require_docker_registration"), \
            mock.patch.object(dev, "project_containers", return_value=[]), \
            mock.patch.object(dev, "instance_compose_env", return_value={}), \
            mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, stdout="")) as run:
        dev.command_adopt(types.SimpleNamespace(name=name, apply=False))
        assert json.loads(capsys.readouterr().out)["status"] == "planned"
        assert compose.read_bytes() == original
        run.assert_not_called()
        dev.command_adopt(types.SimpleNamespace(name=name, apply=True))
    result = json.loads(capsys.readouterr().out)
    assert result["status"] == "adopted"
    assert (Path(result["backup"]) / "compose.yaml").read_bytes() == original
    assert (home / "saved-session").read_text() == "原会话"
    assert dev.project_name(name) == "hep-workspace-fixture-adopt-probe"
    assert json.loads(compose.read_text())["services"]["dsh"]["labels"]["io.hep.workspace"] == "workspace-fixture"


class TestRetiredCommands:
    @pytest.mark.parametrize("command", ["init", "mcp-promote"])
    def test_retired_cli_refuses_without_reading_runtime_or_writing_assets(self, command, capsys):
        before = {str(path.relative_to(dev.REPO)): path.read_bytes() for path in dev.REPO.rglob("*") if path.is_file()}
        with mock.patch.object(dev, "run") as runner, mock.patch.object(dev, "resolve") as resolver:
            handler = dev.command_init if command == "init" else dev.command_mcp_promote
            with pytest.raises(SystemExit) as failure:
                handler(types.SimpleNamespace(agent_id="test01", name="example"))
        assert failure.value.code == 1
        assert "已停用" in capsys.readouterr().err
        assert before == {str(path.relative_to(dev.REPO)): path.read_bytes() for path in dev.REPO.rglob("*") if path.is_file()}
        runner.assert_not_called()
        resolver.assert_not_called()

    @pytest.mark.parametrize("agent_id", ["test01", "Test01", "../outside"])
    def test_retired_python_creation_never_creates_experiment_assets(self, agent_id):
        with pytest.raises(ValueError, match="init 已停用"):
            dev.create_harness(agent_id, repo=dev.REPO)
        assert not (dev.REPO / "evolution/experiments").exists()
        assert not (dev.REPO / "agents").exists()

    def test_retired_promote_preserves_existing_managed_seed(self, isolated_workspace, capsys):
        _, business = isolated_workspace
        seed = business / "agents/security-operations-expert/dsh/managed/security-operations-expert.patch.yml"
        original = seed.read_bytes()
        with pytest.raises(SystemExit) as failure:
            dev.command_mcp_promote(types.SimpleNamespace(name="example"))
        assert failure.value.code == 1
        assert "已停用" in capsys.readouterr().err
        assert seed.read_bytes() == original

    def test_retired_promote_never_reads_an_untrusted_registration(self, capsys):
        with mock.patch.object(dev, "load_instance", side_effect=ValueError("invalid registration")) as loader:
            with pytest.raises(SystemExit) as failure:
                dev.command_mcp_promote(types.SimpleNamespace(name="../outside"))
        assert failure.value.code == 1
        assert "已停用" in capsys.readouterr().err
        loader.assert_not_called()

    def test_retired_creation_preserves_existing_agent(self, isolated_workspace):
        _, business = isolated_workspace
        existing = business / "agents/security-operations-expert"
        before = {path.relative_to(existing): path.read_bytes() for path in existing.rglob("*") if path.is_file()}
        with pytest.raises(ValueError, match="init 已停用"):
            dev.create_harness("security-operations-expert", repo=dev.REPO)
        assert before == {path.relative_to(existing): path.read_bytes() for path in existing.rglob("*") if path.is_file()}

    def test_retired_creation_does_not_initialize_a_missing_repository(self, tmp_path):
        missing = tmp_path / "missing-data"
        with pytest.raises(ValueError, match="init 已停用"):
            dev.create_harness("test01", repo=missing)
        assert not missing.exists()

    def test_retired_creation_preserves_catalog_and_existing_lock(self):
        catalog = dev.REPO / "config/sources.json"
        lock = dev.REPO / ".hep/state/version-governance/test01.lock"
        lock.parent.mkdir(parents=True)
        catalog.write_text('{"schema_version":"1.1","sources":{}}\n', encoding="utf-8")
        lock.write_text(str(os.getpid()), encoding="utf-8")
        before = catalog.read_bytes(), lock.read_bytes()
        with pytest.raises(ValueError, match="init 已停用"):
            dev.create_harness("test01", repo=dev.REPO, sources=catalog, lock_path=lock)
        assert (catalog.read_bytes(), lock.read_bytes()) == before

    def test_retired_creation_never_resolves_or_allocates_source_identity(self):
        with mock.patch.object(dev, "resolve") as resolver, mock.patch.object(dev.secrets, "token_hex") as identifier:
            with pytest.raises(ValueError, match="init 已停用"):
                dev.create_harness("test01", repo=dev.REPO)
        resolver.assert_not_called()
        identifier.assert_not_called()


class TestRenderCompose:
    @pytest.mark.parametrize('case_index_1', range(2))
    def test_runtime_model_policy_follows_candidate_and_optional_patches(self, case_index_1):
        template = (ADAPTER / 'verification.compose.yaml').read_text(encoding='utf-8')
        analysis_workspace = tuple((False, True))[case_index_1]
        rendered = dev.render_compose(template, mode='verification', name='probe', project='dsh-dev-probe', port=3081, analysis_workspace=analysis_workspace, lan_access=not analysis_workspace, unsafe_no_auth=not analysis_workspace, skip_testing_notice=True)
        runtime = yaml.safe_load(rendered)['services']['dsh']
        command = runtime['command']
        policy = '/opt/dsh-adapter/runtime-model.patch.yml'
        index = command.index(policy)
        assert command.count(policy) == 1
        assert command[index:index + 4] == [policy, '--patch', dev.MODEL_PATCH_CONTAINER, '--no-open']
        mounts = {mount['target']: mount for mount in runtime['volumes']}
        assert mounts[dev.MODEL_RUNTIME_CONTAINER]['read_only']
        assert mounts[dev.MODEL_PATCH_CONTAINER]['read_only']
        assert command.index(dev.SKIP_TESTING_NOTICE_PATCH) < index
        if not analysis_workspace:
            assert next(i for i, arg in enumerate(command) if arg.startswith('${DSH_MANAGED_PATCH')) < index
            assert command.index(dev.LAN_LISTEN_PATCH) < index

    def test_verification_template_gets_host_network_and_port(self):
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        rendered = dev.render_compose(
            template, mode="verification", name="probe", project="dsh-dev-probe", port=3081)
        compose = yaml.safe_load(rendered)
        initializer, runtime = (compose['services'][service] for service in ('home-init', 'dsh'))
        assert compose['name'] == 'dsh-dev-probe'
        assert runtime['container_name'] == 'probe'
        assert 'restart' not in initializer
        assert runtime['restart'] == 'unless-stopped'
        assert runtime['network_mode'] == 'host'
        assert runtime['command'][-4:] == ['--host', '127.0.0.1', '--port', '3081']
        assert set(compose['volumes']) == {'dsh-dev-probe-home', 'dsh-dev-probe-fallback'}
        assert initializer['volumes'][1]['source'] == str(ADAPTER / 'verification-home-controls')
        assert '/opt/dsh-adapter/verification-home-controls/web-base-path.patch.yml' in runtime['command']
        mounts = {mount['target']: mount for mount in runtime['volumes']}
        assert mounts['/opt/dsh-web']['source'].startswith('${DSH_WEB_ADAPTER_HOST:?')
        assert mounts['/opt/dsh-web']['read_only']
        assert runtime['logging']['options'] == {'max-size': '10m', 'max-file': '3'}
        assert runtime['healthcheck']['test'][-3:] == ['3081', '/', '127.0.0.1']

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_host_network_instances_map_the_standard_host_alias(self, case_index_1):
        template = (ADAPTER / 'verification.compose.yaml').read_text(encoding='utf-8')
        analysis_workspace = tuple((False, True))[case_index_1]
        rendered = dev.render_compose(template, mode='verification', name='probe', project='dsh-dev-probe', port=3081, analysis_workspace=analysis_workspace)
        runtime = yaml.safe_load(rendered)['services']['dsh']
        assert runtime['network_mode'] == 'host'
        assert runtime['extra_hosts'] == ['host.docker.internal:host-gateway']

    def test_lan_template_enables_authenticated_remote_settings(self):
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        rendered = dev.render_compose(
            template, mode="verification", name="lan", project="dsh-dev-lan", port=3154,
            lan_access=True,
        )
        command = yaml.safe_load(rendered)['services']['dsh']['command']
        assert command[:2] == ['--profile', 'web']
        assert '--host' not in command
        assert command[command.index(dev.LAN_LISTEN_PATCH) - 1] == '--patch'
        assert ("web-lan.patch.yml") not in (rendered)
        assert ("web-unsafe-no-auth.patch.yml") not in (rendered)
        listener_patch = (ADAPTER / "verification-home-controls/lan-listen.patch.yml").read_text()
        assert ("- id: webserver\n") in (listener_patch)
        assert ("host: 0.0.0.0\n") in (listener_patch)
        assert ("web-remote-settings") not in (listener_patch)
        assert ("auth-gate") not in (listener_patch)
        assert command[-2:] == ['--port', '3154']

    def test_runtime_upgrade_uses_new_derived_fallback_volume_without_changing_home(self):
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        rendered = dev.render_compose(
            template, mode="verification", name="probe", project="dsh-dev-probe", port=3081,
            image_fingerprint="sha256:" + "a" * 64,
        )
        assert ("dsh-dev-probe-fallback-aaaaaaaaaaaa") in (rendered)
        assert ("dsh-dev-probe-home") in (rendered)

    def test_no_auth_and_notice_patches_are_independent_of_lan_access(self):
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        for lan_access in (False, True):
            for unsafe_no_auth in (False, True):
                for skip_testing_notice in (False, True):
                    rendered = dev.render_compose(
                        template, mode="verification", name="probe", project="dsh-dev-probe",
                        port=3081, lan_access=lan_access, unsafe_no_auth=unsafe_no_auth,
                        skip_testing_notice=skip_testing_notice,
                    )
                    assert (dev.UNSAFE_NO_AUTH_PATCH in rendered) == (unsafe_no_auth)
                    assert (dev.SKIP_TESTING_NOTICE_PATCH in rendered) == (skip_testing_notice)
                    assert ("lan-listen.patch.yml" in rendered) == (lan_access)

    def test_trusted_proxy_host_is_explicit_and_validated(self):
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        rendered = dev.render_compose(
            template, mode="verification", name="portal", project="dsh-dev-portal",
            port=13181, trusted_host="172.16.138.232:18120",
        )
        command = yaml.safe_load(rendered)['services']['dsh']['command']
        assert command[-6:] == ['--host', '127.0.0.1', '--port', '13181', '--trusted-host', '172.16.138.232:18120']
        assert ("--trusted-host") not in (dev.render_compose(
            template, mode="verification", name="portal", project="dsh-dev-portal", port=13181,
        ))
        for invalid in ("", "https://172.16.138.232:18120", "*.example.com", "host:65536"):
            with pytest.raises(SystemExit):
                dev.render_compose(
                    template, mode="verification", name="portal", project="dsh-dev-portal",
                    port=13181, trusted_host=invalid,
                )

    def test_source_runtime_environment_names_are_rendered_once(self):
        business_names = (
            "DEEPSEEK_API_KEY", "SEC_OPS_MCP_URL", "SEC_OPS_MCP_TOKEN",
            "INSPECTION_MCP_URL", "INSPECTION_MCP_TOKEN",
            "THREAT_ANALYSIS_MCP_URL", "THREAT_ANALYSIS_MCP_TOKEN",
        )
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        for business_name in business_names:
            assert (business_name) not in (template)
        rendered = dev.render_compose(
            template,
            mode="verification",
            name="models",
            project="dsh-dev-models",
            port=3082,
            runtime_env_names=["DEEPSEEK_API_KEY", "LOCAL_LLM_BASE_URL", "LOCAL_LLM_BASE_URL"],
        )
        environment = yaml.safe_load(rendered)['services']['dsh']['environment']
        assert environment.count('DEEPSEEK_API_KEY') == 1
        assert environment.count('LOCAL_LLM_BASE_URL') == 1

    def test_host_plugin_dependencies_cannot_replace_standard_runtime(self):
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.render_compose(
                template, mode="verification", name="voice", project="dsh-dev-voice", port=3081,
                plugin_node_modules=True,
            )
        assert ("标准 Runtime") in (error.getvalue())
        assert ("DSH_PLUGIN_NODE_MODULES_HOST") not in (dev.render_compose(
            template, mode="verification", name="plain", project="dsh-dev-plain", port=3081,
        ))
        with pytest.raises(SystemExit):
            dev.render_compose(
                template, mode="verification", name="analysis", project="dsh-dev-analysis",
                port=3081, analysis_workspace=True, plugin_node_modules=True,
            )

    def test_missing_anchor_fails_closed(self):
        with pytest.raises(SystemExit):
            dev.render_compose("services:\n  dsh:\n    working_dir: /tmp\n", mode="verification",
                               name="probe", project="dsh-dev-probe", port=3081)


class TestModelPolicy:
    def test_alternate_executor_uses_coordinator_model_and_instance_registry(self, tmp_path, monkeypatch):
        coordinator = tmp_path / "coordinator"
        data = tmp_path / "data"
        executor = tmp_path / "executor"
        (coordinator / "config").mkdir(parents=True)
        (coordinator / "config/hep-platform.env").touch()
        monkeypatch.setenv("HARNESS_PLATFORM_SERVICE_ROOT", str(coordinator))
        monkeypatch.setenv("HEP_ROOT", str(executor))
        monkeypatch.setenv("HARNESS_PROGRAM_ROOT", str(executor))
        monkeypatch.setenv("HEP_DATA_ROOT", str(data))
        monkeypatch.delenv("HEP_TEST_INSTANCE_REGISTRY", raising=False)
        executor_environment = dict(os.environ)
        policy = {"default": {"provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "off"},
                  "revision": "a" * 64, "migration_required": False}
        responses = [subprocess.CompletedProcess([], 0, json.dumps(policy)),
                     subprocess.CompletedProcess([], 0, '{"enabled":true}')]
        with mock.patch.object(subprocess, "run", side_effect=responses) as run:
            assert dev.read_business_model_policy(data) == policy
            registry = dev.InstanceRegistry(dev.ADAPTER.parents[2], data, dev.NODE_EXECUTABLE)
            assert registry.program == coordinator
            assert registry._call("authority") == {"enabled": True}
        assert run.call_args_list[0].args[0][1:] == [
            str(coordinator / "platform/env/cli.mts"), "business-default", "--program-root", str(coordinator), "--json",
        ]
        assert run.call_args_list[1].args[0][1:] == [
            str(coordinator / "platform/store/instance-io-cli.mts"), "authority", str(coordinator), str(data),
        ]
        assert run.call_args_list[1].kwargs["env"] == {
            **executor_environment, "HEP_ROOT": str(coordinator), "HARNESS_PROGRAM_ROOT": str(coordinator),
        }
        assert dict(os.environ) == executor_environment

    def test_model_policy_lock_is_released_when_owner_is_killed(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            script = """import importlib.machinery, sys
from pathlib import Path
dev = importlib.machinery.SourceFileLoader('lock_dev', sys.argv[1]).load_module()
with dev.model_policy_start_lock(Path(sys.argv[2])):
 print('locked', flush=True)
 sys.stdin.read()
"""
            process = subprocess.Popen([sys.executable, "-c", script, str(ADAPTER / "dsh-dev"), str(repo)],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            try:
                assert (process.stdout.readline().strip()) == ("locked")
                process.kill()
                process.wait(timeout=5)
                with dev.model_policy_start_lock(repo, timeout=0.01):
                    assert ((repo / "config/.business-model-policy.lock").is_file())
            finally:
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=5)
                process.stdin.close()
                process.stdout.close()

    def test_model_policy_start_lock_serializes_instance_startup_with_authorization_save(self):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            lock = repo / "config/.business-model-policy.lock"
            with dev.model_policy_start_lock(repo):
                assert (lock.is_file())
                with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                    with dev.model_policy_start_lock(repo, timeout=0.01):
                        pytest.fail("第二次启动不应越过模型策略锁")
                assert ("业务模型设置") in (error.getvalue())
            assert (lock.is_file())

            args = types.SimpleNamespace(source="business:example-agent", mode="eval", dry_run=False,
                                         analysis_workspace=None)
            observed = []
            with mock.patch.object(dev, "REPO", repo), \
                    mock.patch.object(dev, "resolve", return_value={"agent_id": "example-agent"}), \
                    mock.patch.object(dev, "instance_startup_lock", return_value=contextlib.nullcontext()), \
                    mock.patch.object(dev, "prepare_up", return_value=({"agent_id": "example-agent"}, None)), \
                    mock.patch.object(dev, "existing_runtime_environment", return_value={}), \
                    mock.patch.object(dev, "_command_up", side_effect=lambda *_: observed.append(lock.is_file())):
                dev.command_up(args)
            assert (observed) == ([True])
            assert (lock.is_file())

    def policy(self, **changes):
        value = {
            "agent_id": "example-agent",
            "allowed": [{"provider": "deepseek-official", "model": "deepseek-flash"}],
            "default": {"provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "off"},
            "patch": [
                {"id": "agent-default-model", "config": {"provider": "deepseek-official", "model": "deepseek-flash", "reasoningEffort": "off"}},
                {"id": "llm-deepseek", "config": {"apiKeyEnv": "DEEPSEEK_API_KEY", "models": [{"id": "deepseek-flash"}]}},
                {"id": "llm-pi-ai", "config": {"providers": {}}},
                {"id": "llm-deepseek-account", "disabled": True},
            ],
            "credential_refs": ["DEEPSEEK_API_KEY"],
            "business_model_revision": "a" * 64,
        }
        value.update(changes)
        return value

    def test_platform_projection_replaces_source_model_env_but_keeps_tool_env(self):
        selected = {"provider": "xiaomi-token-plan-cn", "model": "mimo-v2.5"}
        policy = dev._model_policy({
            "agent_id": "example-agent", "allowed": [selected], "default": selected,
            "patch": [
                {"id": "agent-default-model", "config": selected},
                {"id": "llm-deepseek", "disabled": True},
                {"id": "llm-deepseek-account", "disabled": True},
                {"id": "llm-pi-ai", "config": {"providers": {"xiaomi-token-plan-cn": {
                    "apiKeyEnv": "XIAOMI_TOKEN_PLAN_CN_API_KEY", "models": [{"id": "mimo-v2.5"}]
                }}}},
            ],
            "credential_refs": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
            "manifest_sha256": "0" * 64,
            "business_model_revision": "a" * 64,
        }, "example-agent", source="platform", manifest_sha256="0" * 64)
        contract = TestEvaluationModeContract().contract(
            model_policy=policy,
            required_env_names=["DEEPSEEK_API_KEY", "SEC_OPS_MCP_URL", "LOCAL_LLM_BASE_URL",
                                "SEC_OPS_MCP_TOKEN"],
            optional_env_names=["LOCAL_LLM_API_KEY", "INSPECTION_MCP_TOKEN"],
        )
        expected = ["SEC_OPS_MCP_URL", "SEC_OPS_MCP_TOKEN", "XIAOMI_TOKEN_PLAN_CN_API_KEY"]
        assert (dev.required_env_names(contract)) == (expected)
        environment = {"SEC_OPS_MCP_URL": "http://tools", "SEC_OPS_MCP_TOKEN": "tool-fixture",
                       "XIAOMI_TOKEN_PLAN_CN_API_KEY": "model-fixture", "INSPECTION_MCP_TOKEN": "other-tool-fixture",
                       "LOCAL_LLM_API_KEY": "old-model-fixture"}
        with mock.patch.dict(os.environ, environment, clear=True):
            dev.check_environment(contract)
            assert (dev.runtime_env_names(contract)) == (expected + ["INSPECTION_MCP_TOKEN"])
            with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary)), \
                    mock.patch.object(dev, "assert_model_policy_current"):
                target = dev.write_instance("mimo-probe", mode="verification", contract=contract, port=3082)
                state = json.loads((target / "instance.json").read_text(encoding="utf-8"))
                compose = (target / "compose.yaml").read_text(encoding="utf-8")
            assert (state["required_env_names"]) == (expected)
            assert "XIAOMI_TOKEN_PLAN_CN_API_KEY" in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            assert "SEC_OPS_MCP_TOKEN" in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            for name in dev.SOURCE_MODEL_ENV_NAMES:
                assert name not in yaml.safe_load(compose)["services"]["dsh"]["environment"]
        with mock.patch.dict(os.environ, {"XIAOMI_TOKEN_PLAN_CN_API_KEY": "model-fixture"}, clear=True), \
                contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.check_environment(contract)
        assert ("SEC_OPS_MCP_URL") in (error.getvalue())
        assert ("DEEPSEEK_API_KEY") not in (error.getvalue())

    def test_source_model_env_remains_for_direct_and_analysis(self):
        direct_policy = dev._model_policy({"agent_id": "example-agent", "allowed": [
            {"provider": "local-qwen", "model": "Qwen3.8-27B"}],
            "default": {"provider": "local-qwen", "model": "Qwen3.8-27B"}},
            "example-agent", source="business-config", manifest_sha256="0" * 64)
        contract = TestEvaluationModeContract().contract(
            model_policy=direct_policy,
            required_env_names=["DEEPSEEK_API_KEY", "LOCAL_LLM_BASE_URL", "LOCAL_LLM_API_KEY", "SEC_OPS_MCP_URL"],
        )
        assert (dev.required_env_names(contract)) == (contract["required_env_names"])
        contract["model_policy"] = dev.analysis_model_policy("example-agent")
        assert (dev.required_env_names(contract, "/tmp/analysis-run")) == (["DEEPSEEK_API_KEY"])
        assert (dev.runtime_env_names(contract, "/tmp/analysis-run")) == (["DEEPSEEK_API_KEY"])

    @pytest.mark.parametrize("key", [
        "DEEPSEEK_API_KEY", "LOCAL_LLM_API_KEY", "XIAOMI_TOKEN_PLAN_CN_API_KEY",
    ])
    def test_direct_runtime_env_excludes_only_tagged_platform_values(self, monkeypatch, key):
        marker = "HEP_PLATFORM_INJECTED_LLM_API_KEY_REF"
        contract = {"optional_env_names": [key, marker]}
        monkeypatch.setenv("HEP_LLM_API_KEY_PROVIDER", "other-fixture-provider")
        monkeypatch.setenv(marker, key)
        monkeypatch.setenv(key, "fixed-platform-value")

        assert dev.declared_runtime_environment(contract) == {}
        assert dev.runtime_env_names(contract) == []
        assert os.environ[key] == "fixed-platform-value" and os.environ[marker] == key
        assert dev.declared_runtime_environment(contract, source={key: "fixed-instance-value"}) == {key: "fixed-instance-value"}
        assert dev.declared_runtime_environment({**contract, "environment_defaults": {key: "fixed-local-value"}}) == {
            key: "fixed-local-value",
        }
        assert dev.declared_runtime_environment({**contract, "asset_dependencies": {"environment": {key: "fixed-asset-value"}}}) == {
            key: "fixed-asset-value",
        }

        monkeypatch.delenv(marker)
        monkeypatch.setenv(key, "fixed-explicit-value")
        assert dev.declared_runtime_environment(contract) == {key: "fixed-explicit-value"}
        unrelated = "UNRELATED_FIXTURE_REF"
        monkeypatch.setenv(marker, unrelated)
        monkeypatch.setenv(unrelated, "fixed-unrelated-value")
        other_contract = {"optional_env_names": [key, marker, unrelated]}
        assert dev.declared_runtime_environment(other_contract) == {
            key: "fixed-explicit-value", unrelated: "fixed-unrelated-value",
        }
        assert dev.runtime_env_names(other_contract) == [key, unrelated]

        monkeypatch.setenv(marker, key)
        (dev.REPO / "config/deployment.yaml").write_text(json.dumps({"runtimeEnvironment": {key: "fixed-deployment-value"}}))
        assert dev.declared_runtime_environment(contract) == {key: "fixed-deployment-value"}
        assert dev.runtime_env_names(contract) == [key]

    def test_direct_default_requires_source_or_adapter_model_connection(self):
        with tempfile.TemporaryDirectory() as temporary:
            managed = Path(temporary)
            source_patch = managed / "example-agent.patch.yml"
            source_patch.write_text("- id: agent-default-model\n  config:\n    provider: local-qwen\n"
                                    "    model: Qwen3.8-27B\n- id: llm-pi-ai\n  config:\n"
                                    "    providers:\n      local-qwen:\n        models:\n"
                                    "          - id: Qwen3.8-27B\n", encoding="utf-8")
            contract = {"managed": str(managed), "patch": "/opt/dsh-managed/example-agent.patch.yml"}
            local = dev._model_policy({"agent_id": "example-agent", "allowed": [
                {"provider": "local-qwen", "model": "Qwen3.8-27B"}],
                "default": {"provider": "local-qwen", "model": "Qwen3.8-27B"}},
                "example-agent", source="business-config", manifest_sha256=None)
            dev.assert_direct_model_available(contract, local)
            native = {"native_home": {"patch_host": str(source_patch)}}
            dev.assert_direct_model_available(native, local)
            deepseek = dev._model_policy({"agent_id": "example-agent", "allowed": [
                {"provider": "deepseek-official", "model": "deepseek-flash"}],
                "default": {"provider": "deepseek-official", "model": "deepseek-flash"}},
                "example-agent", source="business-config", manifest_sha256=None)
            dev.assert_direct_model_available(contract, deepseek)
            mimo = dev._model_policy({"agent_id": "example-agent", "allowed": [
                {"provider": "xiaomi-token-plan-cn", "model": "MiMo-V2.6-Flash"}],
                "default": {"provider": "xiaomi-token-plan-cn", "model": "MiMo-V2.6-Flash"}},
                "example-agent", source="business-config", manifest_sha256=None)
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.assert_direct_model_available(contract, mimo)
            assert ("--model-policy") in (error.getvalue())
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.assert_direct_model_available(native, mimo)
            source_patch.write_text("- id: agent-default-model\n  config:\n"
                                    "    provider: xiaomi-token-plan-cn\n    model: MiMo-V2.6-Flash\n", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.assert_direct_model_available(contract, mimo)
            source_patch.write_text("- id: agent-default-model\n  config:\n"
                                    "    provider: xiaomi-token-plan-cn\n    model: MiMo-V2.6-Flash\n"
                                    "- id: llm-pi-ai\n  config:\n    providers:\n"
                                    "      xiaomi-token-plan-cn:\n        models:\n"
                                    "          - id: MiMo-V2.6-Flash\n", encoding="utf-8")
            dev.assert_direct_model_available(contract, mimo)
            source_patch.write_text("- id: agent-default-model\n  config:\n"
                                    "    provider: xiaomi-token-plan-cn\n    model: MiMo-V2.6-Flash\n"
                                    "- id: agent-default-model\n  config:\n"
                                    "    provider: xiaomi-token-plan-cn\n    model: MiMo-V2.6-Flash\n"
                                    "- id: llm-pi-ai\n  config:\n    providers:\n"
                                    "      xiaomi-token-plan-cn:\n        models:\n"
                                    "          - id: MiMo-V2.6-Flash\n", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.assert_direct_model_available(contract, mimo)

    def test_platform_projection_retains_selected_legacy_model_ref(self):
        policy = dev._model_policy(self.policy(manifest_sha256="0" * 64), "example-agent",
                                   source="platform", manifest_sha256="0" * 64)
        contract = TestEvaluationModeContract().contract(
            model_policy=policy,
            required_env_names=["DEEPSEEK_API_KEY", "LOCAL_LLM_BASE_URL", "SEC_OPS_MCP_URL"],
        )
        assert (dev.required_env_names(contract)) == (["SEC_OPS_MCP_URL", "DEEPSEEK_API_KEY"])

    @pytest.fixture
    def legacy_install(self, tmp_path, monkeypatch):
        adapter = tmp_path / "program/runtime/adapters/dsh-container"
        read_policy = dev.read_business_model_policy

        def read_fixture_policy(repo):
            with mock.patch.object(dev, "ADAPTER", adapter):
                return read_policy(repo)

        monkeypatch.setattr(dev, "read_business_model_policy", read_fixture_policy)

    def test_platform_projection_is_read_only_and_only_refs_enter_compose(self, legacy_install):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary) / "instances"):
            repo = Path(temporary) / "data"
            manifest = repo / "agents/example-agent/manifest.yaml"
            manifest.parent.mkdir(parents=True)
            manifest.write_text("agent_id: example-agent\nmodel_access:\n  allowed:\n"
                                "    - provider: deepseek-official\n      model: deepseek-flash\n", encoding="utf-8")
            manifest_digest = hashlib.sha256(manifest.read_bytes()).hexdigest()
            config = repo / "config"
            config.mkdir()
            default_file = config / "business-model-default.json"
            default_file.write_text(json.dumps({
                "schema_version": "1.2", "default": {"provider": "deepseek-official", "model": "deepseek-flash"}
            }), encoding="utf-8")
            source = Path(temporary) / "model-policy.json"
            source.write_text(json.dumps(self.policy(manifest_sha256=manifest_digest,
                business_model_revision=hashlib.sha256(default_file.read_bytes()).hexdigest())), encoding="utf-8")
            policy = dev.read_model_policy(str(source), "example-agent", repo=repo)
            assert (policy["source"]) == ("platform")
            assert (policy["credential_refs"]) == (["DEEPSEEK_API_KEY"])
            assert (policy["manifest_sha256"]) == (manifest_digest)
            dev.assert_model_policy_current(policy, repo=repo)
            patch = json.loads(dev.model_policy_patch(policy))
            assert (patch[-1]["insert"][0]["name"]) == ("file:///opt/harness-model-runtime/model-runtime.mjs")
            assert (patch[-1]["insert"][0]["config"]["allowed"]) == (policy["allowed"])
            assert (patch[-1]["insert"][0]["config"]) == ({"agentId": "example-agent", "allowed": policy["allowed"]})
            local = [{"provider": "threat-analysis-delivery", "model": "fixed-summary"}]
            with_local = json.loads(dev.model_policy_patch(policy, local))[-1]["insert"][0]["config"]
            assert (with_local["allowed"]) == (policy["allowed"])
            assert (with_local["localRoutes"]) == (local)
            contract = TestEvaluationModeContract().contract(model_policy=policy)
            contract["agent_id"] = "example-agent"
            with mock.patch.object(dev, "assert_model_policy_current"):
                target = dev.write_instance("model-probe", mode="verification", contract=contract, port=3082)
            state = json.loads((target / "instance.json").read_text())
            assert (state["model_policy"]["sha256"]) == (policy["sha256"])
            assert ("patch") not in (state["model_policy"])
            assert (dev.instance_compose_env(state)["DSH_MODEL_PATCH_HOST"]) == (str(target / "model.patch.yml"))
            assert (dev.required_env_names(contract)) == (["DEEPSEEK_API_KEY"])
            assert "DEEPSEEK_API_KEY" in yaml.safe_load((target / "compose.yaml").read_text())["services"]["dsh"]["environment"]
            default_file.write_text(json.dumps({"schema_version": "1.2", "default": None}), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.assert_model_policy_current(policy, repo=repo)
            assert ("业务默认模型配置已在启动过程中变化") in (error.getvalue())
            default_file.write_text(json.dumps({"schema_version": "1.2",
                "default": {"provider": "deepseek-official", "model": "deepseek-flash"}}), encoding="utf-8")
            manifest.write_text(manifest.read_text() + "# newer\n", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.assert_model_policy_current(policy, repo=repo)

    def test_fixed_business_model_identity_uses_resolved_snapshot(self, tmp_path, legacy_install):
        repo = tmp_path / "data"
        origin = tmp_path / "business-agents"
        current = origin / "agents/example-agent/harness.yaml"
        snapshot = repo / ".hep/state/business-sources" / ("1" * 40) / "example-agent/agents/example-agent"
        snapshot.mkdir(parents=True)
        fixed = snapshot / "harness.yaml"
        fixed.write_text("agent: {id: example-agent}\n", encoding="utf8")
        current.parent.mkdir(parents=True)
        current.write_text(fixed.read_text() + "# current worktree only\n", encoding="utf8")
        config = repo / "config/business-model-default.json"
        config.parent.mkdir(exist_ok=True)
        config.write_text(json.dumps({"schema_version": "1.2",
                                     "default": {"provider": "deepseek-official", "model": "deepseek-flash"}}))
        fixed_hash = hashlib.sha256(fixed.read_bytes()).hexdigest()
        projection = tmp_path / "model-policy.json"
        projection.write_text(json.dumps(self.policy(manifest_sha256=fixed_hash,
            business_model_revision=hashlib.sha256(config.read_bytes()).hexdigest())))
        contract = {"source_kind": "business", "source_ref": "git:" + ("1" * 40), "reference_root": str(snapshot)}
        policy = dev.read_model_policy(str(projection), "example-agent", repo=repo, contract=contract)
        assert policy["manifest_sha256"] == fixed_hash
        current.unlink()
        dev.assert_model_policy_current(policy, repo=repo, contract=contract)
        fixed.write_text(fixed.read_text() + "# unexpected change\n", encoding="utf8")
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.assert_model_policy_current(policy, repo=repo, contract=contract)

    def test_tagged_launch_checks_the_selected_harness_identity(self, isolated_workspace, tmp_path, capsys, monkeypatch):
        repo, business = isolated_workspace
        monkeypatch.setenv("HARNESS_PLATFORM_SERVICE_ROOT", str(tmp_path / "coordinator"))
        agent_id = "security-operations-expert"
        working_manifest = business / "agents" / agent_id / "harness.yaml"
        tagged_digest = hashlib.sha256(working_manifest.read_bytes()).hexdigest()
        subprocess.run(["git", "-C", str(business), "tag", "0.1.0"], check=True, capture_output=True)
        with working_manifest.open("a", encoding="utf-8") as manifest:
            manifest.write("# worktree changed after the tag\n")
        default_file = repo / "config/business-model-default.json"
        default_file.write_text(json.dumps({"schema_version": "1.2",
            "default": {"provider": "deepseek-official", "model": "deepseek-flash"}}), encoding="utf-8")
        policy_file = tmp_path / "tagged-model-policy.json"
        policy_file.write_text(json.dumps(self.policy(agent_id=agent_id, manifest_sha256=tagged_digest,
            business_model_revision=hashlib.sha256(default_file.read_bytes()).hexdigest())), encoding="utf-8")
        args = types.SimpleNamespace(source=f"business:{agent_id}@0.1.0", mode="verification",
                                     name="tagged-probe", port=3082, model_policy=str(policy_file))

        contract, current = dev.prepare_up(args)

        assert current is None
        assert contract["source_tag"] == "0.1.0"
        policy = contract["model_policy"]
        assert policy["manifest_sha256"] == tagged_digest
        dev.assert_model_policy_current(policy, repo=repo, contract=contract)

        tagged_manifest = Path(contract["candidate_source_root"]) / "harness.yaml"
        with tagged_manifest.open("a", encoding="utf-8") as manifest:
            manifest.write("# selected identity changed during startup\n")
        with pytest.raises(SystemExit):
            dev.assert_model_policy_current(policy, repo=repo, contract=contract)
        assert "来源身份声明已在启动过程中变化" in capsys.readouterr().err

    def test_unmarked_default_and_arbitrary_plugin_are_rejected(self):
        outside = self.policy(manifest_sha256="0" * 64,
                              default={"provider": "deepseek-official", "model": "deepseek-pro"})
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev._model_policy(outside, "example-agent", source="platform", manifest_sha256="0" * 64)
        injected = self.policy(manifest_sha256="0" * 64,
                               patch=[{"insert": [{"id": "other", "name": "file:///tmp/other.mjs"}]}])
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev._model_policy(injected, "example-agent", source="platform", manifest_sha256="0" * 64)
        secret = self.policy(manifest_sha256="0" * 64,
                             patch=[{"id": "llm-pi-ai", "config": {"providers": {"other": {"headers": {"Authorization": "Bearer secret"}}}}}])
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev._model_policy(secret, "example-agent", source="platform", manifest_sha256="0" * 64)

    def test_direct_launcher_uses_only_confirmed_unified_default(self, legacy_install):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary)
            manifest = repo / "agents/example-agent/manifest.yaml"
            manifest.parent.mkdir(parents=True)
            manifest.write_text("agent_id: example-agent\n", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(None, "example-agent", repo=repo)
            assert ("尚未确认业务智能体统一默认模型") in (error.getvalue())
            # 旧 Agent manifest 授权不再影响直连实例。
            manifest.write_text("agent_id: example-agent\nmodel_access:\n  allowed:\n"
                                "    - provider: local-qwen\n      model: Qwen3.8-27B\n"
                                "    - provider: deepseek-official\n      model: deepseek-flash\n"
                                "  default:\n    provider: local-qwen\n    model: Qwen3.8-27B\n", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(None, "example-agent", repo=repo)
            assert ("尚未确认业务智能体统一默认模型") in (error.getvalue())
            config = repo / "config"
            config.mkdir()
            (config / "business-model-default.json").write_text(json.dumps({
                "schema_version": "1.0", "default": {"provider": "local-qwen", "model": "Qwen3.8-27B"}
            }), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(None, "example-agent", repo=repo)
            assert ("尚未确认业务智能体统一默认模型") in (error.getvalue())
            allowed = [{"provider": "local-qwen", "model": "Qwen3.8-27B"},
                       {"provider": "deepseek-official", "model": "deepseek-flash"}]
            (config / "business-model-default.json").write_text(json.dumps({
                "schema_version": "1.1", "allowed": allowed, "default": allowed[0]
            }), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(None, "example-agent", repo=repo)
            assert ("尚未确认业务智能体统一默认模型") in (error.getvalue())
            (config / "business-model-default.json").write_text(json.dumps({
                "schema_version": "1.2", "default": allowed[0]
            }), encoding="utf-8")
            selected = dev.read_model_policy(None, "example-agent", repo=repo)
            assert (selected["default"]["model"]) == ("Qwen3.8-27B")
            assert (selected["allowed"]) == ([allowed[0]])
            assert (selected["source"]) == ("business-config")
            assert not (dev.model_policy_summary(selected)["platform_sync"])
            assert (selected["patch"][0]["id"]) == ("agent-default-model")
            (config / "business-model-default.json").write_text(json.dumps({
                "schema_version": "1.2", "default": {**allowed[0], "reasoningEffort": "off"}
            }), encoding="utf-8")
            selected_with_effort = dev.read_model_policy(None, "example-agent", repo=repo)
            assert (selected_with_effort["default"]["reasoningEffort"]) == ("off")
            assert (selected_with_effort["allowed"]) == ([allowed[0]])
            assert (selected_with_effort["patch"][0]["config"]["reasoningEffort"]) == ("off")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(None, "example-agent", repo=repo, selected=allowed[1])
            assert ("直连启动只能使用业务统一默认模型") in (error.getvalue())
            (config / "business-model-default.json").write_text(json.dumps({
                "schema_version": "1.0", "default": None
            }), encoding="utf-8")
            assert (dev.read_business_model_policy(repo)["migration_required"]) == (True)

    def test_analysis_instance_keeps_its_own_model_route(self):
        policy = dev.analysis_model_policy("example-agent")
        observer = {"insert": [{"id": "harness-model-runtime", "name": "file:///opt/harness-model-runtime/model-runtime.mjs",
                                "config": {"agentId": "example-agent", "allowed": [], "observationOnly": True}}]}
        assert json.loads(dev.model_policy_patch(policy)) == [observer]
        with pytest.raises(ValueError, match="不能与业务模型授权合并"):
            dev.model_policy_patch(policy, business=True)
        assert not (dev.model_policy_summary(policy)["enforced"])
        dev.assert_model_policy_current(policy)
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary)):
            contract = TestEvaluationModeContract().contract(model_policy=policy)
            target = dev.write_instance("analysis-probe", mode="verification", contract=contract, port=3082,
                                        analysis_workspace="/tmp/analysis-run")
            state = json.loads((target / "instance.json").read_text())
            assert (state["model_policy"]["source"]) == ("analysis-runtime")
            assert json.loads((target / "model.patch.yml").read_text()) == [observer]
            entry = dev.instance_entry(target, state, {"projects": {}, "homes": {}})
            assert (entry["model_policy"]["sha256"]) == (state["model_policy"]["sha256"])

    def test_analysis_reuses_projected_model_connections_without_business_runtime(self):
        selected = {"provider": "xiaomi-token-plan-cn", "model": "mimo-v2.6-flash", "reasoningEffort": "off"}
        projected = {
            "allowed": [{"provider": selected["provider"], "model": selected["model"]}],
            "default": selected, "credential_refs": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
            "patch": [
                {"id": "agent-default-model", "config": selected},
                {"id": "llm-pi-ai", "config": {"providers": {selected["provider"]: {
                    "apiKeyEnv": "XIAOMI_TOKEN_PLAN_CN_API_KEY", "models": [{"id": selected["model"]}],
                }}}},
            ],
            "harness_runtime": {"role_instructions": {"main": "dsh/workspace/AGENTS.md"}},
            "asset_dependencies": {"status": "ready"},
        }
        policy = dev.analysis_model_policy("example-agent", projected)
        assert (policy["default"]) == (selected)
        assert ("harness_runtime") not in (policy)
        assert ("asset_dependencies") not in (policy)
        patch = json.loads(dev.model_policy_patch(policy))
        assert patch[:-1] == projected["patch"]
        observer = patch[-1]["insert"][0]
        assert observer["id"] == "harness-model-runtime"
        assert observer["config"] == {"agentId": "example-agent", "allowed": [], "observationOnly": True}
        contract = TestEvaluationModeContract().contract(model_policy=policy,
                                                       required_env_names=["DEEPSEEK_API_KEY", "OPS_MCP_URL"])
        assert (dev.required_env_names(contract, "/fixture/analysis")) == (["XIAOMI_TOKEN_PLAN_CN_API_KEY"])
        assert (dev.runtime_env_names(contract, "/fixture/analysis")) == (["XIAOMI_TOKEN_PLAN_CN_API_KEY"])
        args = types.SimpleNamespace(source="business:example-agent", mode="verification",
                                     name="analysis-mimo", port=3082, model_policy="/fixture/model-policy.json",
                                     analysis_workspace="/fixture/analysis")
        with mock.patch.object(dev, "resolve", return_value=contract), \
                mock.patch.object(dev, "existing_instance", return_value=None), \
                mock.patch.object(dev, "validate_analysis_workspace", return_value="/fixture/analysis"), \
                mock.patch.object(dev, "read_model_policy", return_value=projected) as reader, \
                mock.patch.object(dev, "assert_asset_dependencies") as dependencies:
            prepared, current = dev.prepare_up(args)
            reader.assert_called_once_with("/fixture/model-policy.json", contract["agent_id"], repo=dev.REPO, contract=contract)
            dependencies.assert_not_called()
            assert (current) is None
            assert (prepared["model_policy"]["source"]) == ("analysis-runtime")
            assert (prepared["model_policy"]["default"]) == (selected)
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary)):
            target = dev.write_instance("analysis-mimo", mode="verification", contract=contract, port=3082,
                                        analysis_workspace="/fixture/analysis")
            compose = (target / "compose.yaml").read_text()
            assert "XIAOMI_TOKEN_PLAN_CN_API_KEY" in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            assert "DEEPSEEK_API_KEY" not in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            assert "OPS_MCP_URL" not in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            live_patch = json.loads((target / "model.patch.yml").read_text())
            assert live_patch[:-1] == projected["patch"]
            assert live_patch[-1]["insert"][0]["config"] == {**observer["config"], "agentId": contract["agent_id"]}

    def test_eval_source_reads_candidate_local_routes_without_expanding_external_catalog(self):
        with tempfile.TemporaryDirectory() as temporary:
            managed = Path(temporary) / "managed"
            managed.mkdir()
            (managed / "role-tool-matrix.yaml").write_text(
                "runtime_capabilities:\n"
                "  local_tools: [skill]\n"
                "  local_model_routes:\n"
                "    - provider: threat-analysis-delivery\n"
                "      model: fixed-summary\n", encoding="utf-8")
            routes = dev.source_local_model_routes({"managed": str(managed)})
            policy = dev._model_policy({"agent_id": "example-agent", "allowed": [
                {"provider": "catalog-model", "model": "catalog-route"}],
                "default": {"provider": "catalog-model", "model": "catalog-route"}},
                "example-agent", source="business-config", manifest_sha256=None)
            config = json.loads(dev.model_policy_patch(policy, routes))[-1]["insert"][0]["config"]
            assert (config["allowed"]) == ([{"provider": "catalog-model", "model": "catalog-route"}])
            assert (config["localRoutes"]) == (routes)
            business_config = json.loads(dev.model_policy_patch(policy, routes, business=True))[-1]["insert"][0]["config"]
            assert (business_config["assetRoot"]) == ("/opt/harness-business-assets")

    def test_policy_file_must_be_regular_absolute_and_match_source(self, legacy_install):
        with tempfile.TemporaryDirectory() as temporary:
            repo = Path(temporary) / "data"
            manifest = repo / "agents/example-agent/manifest.yaml"
            manifest.parent.mkdir(parents=True)
            manifest.write_text("agent_id: example-agent\nmodel_access:\n  allowed:\n"
                                "    - provider: deepseek-official\n      model: deepseek-flash\n"
                                "  default:\n    provider: deepseek-official\n    model: deepseek-flash\n"
                                "    reasoningEffort: off\n", encoding="utf-8")
            config = repo / "config"
            config.mkdir()
            default_file = config / "business-model-default.json"
            default_file.write_text(json.dumps({
                "schema_version": "1.2", "default": {"provider": "deepseek-official", "model": "deepseek-flash"}
            }), encoding="utf-8")
            source = Path(temporary) / "model-policy.json"
            source.write_text(json.dumps(self.policy(manifest_sha256=hashlib.sha256(manifest.read_bytes()).hexdigest(),
                business_model_revision=hashlib.sha256(default_file.read_bytes()).hexdigest())), encoding="utf-8")
            default_file.write_text(json.dumps({"schema_version": "1.2", "default": None}), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(str(source), "example-agent", repo=repo)
            assert ("尚未确认业务智能体统一默认模型") in (error.getvalue())
            default_file.write_text(json.dumps({"schema_version": "1.2", "default": {
                "provider": "other", "model": "different"}}), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.read_model_policy(str(source), "example-agent", repo=repo)
            assert ("配置修订不一致") in (error.getvalue())
            default_file.write_text(json.dumps({"schema_version": "1.2", "default": {
                "provider": "deepseek-official", "model": "deepseek-flash"}}), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.read_model_policy(str(source), "other-agent", repo=repo)
            alias = Path(temporary) / "alias.json"
            alias.symlink_to(source)
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.read_model_policy(str(alias), "example-agent", repo=repo)
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.read_model_policy("relative.json", "example-agent", repo=repo)
            stale = self.policy(manifest_sha256="0" * 64)
            source.write_text(json.dumps(stale), encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.read_model_policy(str(source), "example-agent", repo=repo)

class TestEvaluationModeContract:
    """新实例只有 eval 模式，且 Candidate 始终只读。"""

    def contract(self, **overrides):
        contract = {
            "source_id": "business:security-operations-expert",
            "source_kind": "business",
            "agent_id": "security-operations-expert",
            "workspace": "/tmp/ws",
            "presets": "/tmp/presets",
            "managed": "/tmp/managed",
            "preset_id": "security-operations-expert",
            "patch": "/opt/dsh-managed/security-operations-expert.patch.yml",
            "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml",
            "required_env_names": [],
            "image": {"local_image_tag": IMAGE_TAG},
        }
        contract.update(overrides)
        return contract

    def test_managed_plugin_dependencies_are_present_before_start(self):
        with tempfile.TemporaryDirectory() as temp, mock.patch.object(
            dev, "run", return_value=subprocess.CompletedProcess([], 0, stdout='{"voice":["ws（要求 ^8，实际 缺失）"]}', stderr="")
        ) as probe:
            managed = Path(temp)
            plugin = managed / "voice"
            plugin.mkdir()
            (plugin / "package.json").write_text(
                '{"dependencies":{"@deepseek-ai/schemastery":"^3","ws":"^8"}}', encoding="utf-8"
            )
            contract = self.contract(managed=str(managed))
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.check_managed_plugin_dependencies(contract)
            for name in ("@deepseek-ai/schemastery", "ws"):
                (plugin / "node_modules" / name).mkdir(parents=True)
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.check_managed_plugin_dependencies(contract)
            assert ("宿主 node_modules") in (error.getvalue())
            shutil.rmtree(plugin / "node_modules")
            external = managed / "external"
            (external / "ws").mkdir(parents=True)
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.check_managed_plugin_dependencies(contract, str(external))
            probe.return_value.stdout = '{"voice":[]}'
            dev.check_managed_plugin_dependencies(contract)
            assert ("--network") in (probe.call_args.args[0])
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.check_managed_plugin_dependencies(contract, str(external))

    def test_candidate_without_node_modules_uses_standard_runtime_extensions(self):
        with tempfile.TemporaryDirectory() as temp, mock.patch.object(
            dev, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout='{"dsh-voice-hub":[]}', stderr=""
            )
        ) as probe:
            managed = Path(temp)
            plugin = managed / "dsh-voice-hub"
            plugin.mkdir()
            (plugin / "package.json").write_text(
                '{"dependencies":{"pinyin-pro":"^3.29.4","sherpa-onnx-node":"^1.13.6"}}', encoding="utf-8"
            )
            contract = self.contract(managed=str(managed))
            dev.check_managed_plugin_dependencies(contract)
            assert (probe.call_count) == (1)
            command = probe.call_args.args[0]
            assert (contract["image"]["local_image_tag"]) in (command)
            assert "runtimeInstallationClosure()" in command[-2]
            assert not ((plugin / "node_modules").exists())
            probe.return_value.stdout = '{"dsh-voice-hub":["pinyin-pro（要求 ^3.29.4，实际 3.0.0）"]}'
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.check_managed_plugin_dependencies(contract)
            assert ("标准 Runtime") in (error.getvalue())
            assert (str(plugin / "package.json")) in (error.getvalue())
            assert "pinyin-pro（要求 ^3.29.4，实际 3.0.0）" in error.getvalue()
            assert (contract["image"]["local_image_tag"]) in (error.getvalue())

    def test_optional_managed_plugin_missing_dependency_is_disabled_in_runtime_patch(self):
        with tempfile.TemporaryDirectory() as temp:
            managed = Path(temp) / "managed"
            package = managed / "extra-display" / "package.json"
            package.parent.mkdir(parents=True)
            package.write_text('{"hep":{"required":false},"dependencies":{"hep-fixture-missing":"^1"}}', encoding="utf-8")
            source = managed / "main.patch.yml"
            original = """- insert:
    - {id: extra-display, name: ./extra-display/index.js}
    - {id: required-display, name: /opt/dsh-managed/required.js}
"""
            source.write_text(original, encoding="utf-8")
            contract = self.contract(managed=str(managed), patch="/opt/dsh-managed/main.patch.yml")
            probe = subprocess.CompletedProcess([], 0, stdout='{"extra-display":["hep-fixture-missing（要求 ^1，实际 缺失）"]}', stderr="")
            with mock.patch.object(dev, "run", return_value=probe):
                dev.check_managed_plugin_dependencies(contract)
            optional = contract["optional_managed_plugins"]
            assert len(optional) == 1 and optional[0]["id"] == "extra-display"
            assert "hep-fixture-missing" in optional[0]["reason"]
            dev.project_managed_plugin_availability(contract, Path(temp) / "instance")
            projected = yaml.safe_load(Path(contract["runtime_managed_patch"]).read_text(encoding="utf-8"))
            assert projected[0]["insert"] == [
                {"id": "extra-display", "name": "/opt/dsh-managed/extra-display/index.js", "disabled": True},
                {"id": "required-display", "name": "/opt/dsh-managed/required.js"},
            ]
            assert source.read_text(encoding="utf-8") == original
            package.write_text('{"dependencies":{"hep-fixture-missing":"^1"}}', encoding="utf-8")
            with mock.patch.object(dev, "run", return_value=probe), \
                    contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.check_managed_plugin_dependencies(contract)
            assert "hep-fixture-missing" in error.getvalue()

    def test_only_eval_mode_is_supported(self):
        assert (dev.normalize_mode("eval")) == ("verification")
        assert (dev.normalize_mode("verification")) == ("verification")
        for unsupported in ("dev", "authoring", "development"):
            with pytest.raises(SystemExit):
                dev.normalize_mode(unsupported)

    def test_verification_template_exposes_no_grading_material(self):
        """被测目标会话不得挂载验收阈值、评估方法、测试预置或预期答案。"""
        template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        rendered = dev.render_compose(
            template, mode="verification", name="probe", project="dsh-dev-probe", port=3081)
        assert ("/work/reference\n") not in (rendered)
        assert ("/work/eval-input\n") not in (rendered)
        assert ("DSH_REFERENCE_HOST") not in (rendered)
        assert ("DSH_MANAGED_PATCH_OVERLAY") not in (rendered)

    def test_analysis_workspace_is_a_read_only_run_without_symlinks(self):
        with tempfile.TemporaryDirectory() as temp:
            repository = Path(temp)
            run = repository / (
                "evolution/runs/"
                "run-00000000-0000-4000-8000-000000000000"
            )
            run.mkdir(parents=True)
            validated = dev.validate_analysis_workspace(str(run), repo=repository)
            rendered = dev.render_compose(
                (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8"),
                mode="verification", name="analysis", project="dsh-dev-analysis", port=3081,
                analysis_workspace=True,
            )
            assert (validated) == (str(run))
            assert ("    working_dir: /work/evaluation-run\n") in (rendered)
            assert any(mount["target"] == "/work/evaluation-run" and mount["read_only"]
                       for mount in yaml.safe_load(rendered)["services"]["dsh"]["volumes"])
            assert ("${DSH_EVALUATION_PATCH") in (rendered)
            assert "/opt/dsh-adapter/verification-home-controls/web-base-path.patch.yml" not in rendered
            assert dev.instance_web_base_path(self.contract(), "analysis", validated) == "/"
            analysis_patch = (ADAPTER / "evaluation-registry.patch.yml").read_text(encoding="utf-8")
            assert ("- id: tool-fs\n  disabled: false") in (analysis_patch)
            assert ("- id: tool-fs-search\n  disabled: false") in (analysis_patch)
            assert ("- id: preset-evaluation-judge") in (analysis_patch)
            assert ("- id: preset-scenario-analysis") in (analysis_patch)
            for value in (
                "${DSH_WORKSPACE_HOST", "${DSH_PRESETS_HOST", "${DSH_MANAGED_HOST",
                "${DSH_MANAGED_PATCH", "/work/harness/workspace", "/opt/dsh-presets",
                "/opt/dsh-managed",
            ):
                assert (value) not in (rendered)
            with mock.patch.dict(os.environ, {}, clear=True):
                environment = dev.compose_env(
                    self.contract(), "verification", 3081, "analysis",
                    analysis_workspace=validated,
                )
            assert (environment["DSH_ANALYSIS_WORKSPACE_HOST"]) == (str(run))
            assert (environment["DSH_EVAL_TARGET_PRESET"]) == ("scenario-analysis")
            assert (environment["DSH_EVALUATION_PATCH"]) == ("/opt/dsh-adapter/evaluation-registry.patch.yml")
            registry = dev.resolve("business:security-operations-expert")
            assert (registry["evaluation_patch"]) == (environment["DSH_EVALUATION_PATCH"])
            assert (dev.required_env_names(self.contract(), validated)) == (["DEEPSEEK_API_KEY"])
            for key in (
                "DSH_WORKSPACE_HOST", "DSH_PRESETS_HOST", "DSH_MANAGED_HOST", "DSH_MANAGED_PATCH",
            ):
                assert (key) not in (environment)
            (run / "escape").symlink_to("/tmp")
            with pytest.raises(SystemExit):
                dev.validate_analysis_workspace(str(run), repo=repository)

    def test_current_run_analysis_and_retired_layout_have_distinct_boundaries(self, tmp_path):
        run = dev.REPO / "evolution/runs/run-00000000-0000-4000-8000-000000000000"
        run.mkdir(parents=True)
        assert dev.validate_analysis_workspace(str(run), repo=dev.REPO) == str(run)
        legacy = dev.REPO / "evolution/experiments/EXP-probe-001/runs/run-00000000-0000-4000-8000-000000000000"
        legacy.mkdir(parents=True)
        staging = dev.workspace_local_path(dev.REPO, "evaluation-staging") / run.name
        staging.mkdir(parents=True)
        assert dev.validate_analysis_workspace(str(staging), repo=dev.REPO) == str(staging)
        alias = tmp_path / "data-alias"
        alias.symlink_to(dev.REPO, target_is_directory=True)
        assert dev.validate_analysis_workspace(str(staging), repo=alias) == str(staging)
        previous = tmp_path / "previous-data"
        before_move = previous / "evolution/runs" / run.name
        descriptor = dev.REPO / "workspace.json"
        identity = json.loads(descriptor.read_text())
        identity["legacyRoots"] = [str(previous)]
        descriptor.write_text(json.dumps(identity))
        nested = run / "nested" / run.name
        invalid_id = run.with_name("run-invalid")
        for denied in (before_move, nested, invalid_id):
            denied.mkdir(parents=True)
        for denied in (legacy, before_move, nested, invalid_id, alias / run.relative_to(dev.REPO)):
            with pytest.raises(SystemExit):
                dev.validate_analysis_workspace(str(denied), repo=dev.REPO)
        output = io.StringIO()
        with contextlib.redirect_stderr(output), pytest.raises(SystemExit):
            dev.require_up_arguments(types.SimpleNamespace(source=None, mode="eval"))
        assert "business:<agent-id>" in output.getvalue()
        assert "experiment:" not in output.getvalue()

    def test_templates_declare_no_business_agent_identity(self):
        """通用启动器模板不得内联某个业务 Agent 的路径、preset 或 patch 名。"""
        text = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
        assert ("security-operations-expert") not in (text)
        assert ("EXP-security-operations-expert-001") not in (text)

    def test_adapter_scripts_are_mounted_not_baked_into_the_image(self):
        """回归：脚本改动只需重启实例，不必重建镜像。"""
        dockerfile = (ADAPTER / "Dockerfile").read_text(encoding="utf-8")
        for name in ("verify-load.mjs", "tree-digest.mjs", "prepare-verification-home.mjs", "runtime-packages.mjs"):
            assert (f"/opt/dsh-adapter/{name}") not in (dockerfile)
        assert ("RUN mkdir -p /opt/dsh-adapter") in (dockerfile)
        rendered = dev.render_compose(
            (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8"),
            mode="verification", name="verification", project="dsh-dev-verification", port=3081)
        assert all(any(mount["target"] == "/opt/dsh-adapter" for mount in service["volumes"])
                   for service in yaml.safe_load(rendered)["services"].values())
        assert ("COPY --chown=node:node verify-load.mjs") not in (rendered)

    def test_dsh_command_preserves_required_node_flag(self, tmp_path):
        """会话内 dsh 命令保留 Loader 参数、调用参数和子进程退出状态。"""
        dockerfile = (ADAPTER / "Dockerfile").read_text(encoding="utf-8")
        assert "COPY --chmod=0755 dsh-cli.sh /usr/local/bin/dsh" in dockerfile
        node = tmp_path / "node"
        node.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\nexit 7\n', encoding="utf-8")
        node.chmod(0o755)
        args = ["web", "--profile", "固定 测试配置"]
        result = subprocess.run(
            ["/bin/sh", str(ADAPTER / "dsh-cli.sh"), *args],
            env={**os.environ, "PATH": str(tmp_path)}, capture_output=True, text=True,
        )
        assert result.returncode == 7, result.stderr
        assert result.stdout.splitlines() == ["--expose-internals", "/opt/dsh/apps/cli/lib/bin.js", *args]

    def test_verification_instance_has_no_development_fields(self):
        with tempfile.TemporaryDirectory() as temp:
            dev.STATE_ROOT = Path(temp)
            target = dev.write_instance("secops-eval", mode="verification", contract=self.contract(),
                                        port=3085)
            manifest = json.loads((target / "instance.json").read_text(encoding="utf-8"))
            assert manifest["container_name"] == "hep-workspace-fixture-secops-eval-dsh"
            compose = yaml.safe_load((target / "compose.yaml").read_text())
            assert compose["name"] == "hep-workspace-fixture-secops-eval"
            labels = {"io.hep.workspace": "workspace-fixture", "io.hep.instance": "secops-eval"}
            assert all(service["labels"] == labels for service in compose["services"].values())
            assert all(volume["labels"] == labels for volume in compose["volumes"].values())
            assert compose["networks"]["default"]["labels"] == labels
            assert (manifest["web_base_path"]) == ("/assistant/")
            assert (manifest["web_adapter_root"]) == (str(ADAPTER.parent / "dsh-web"))
            assert (dev.instance_base_url(manifest)) == ("http://127.0.0.1:3085/assistant/")
            assert (dev.instance_compose_env(manifest)["DSH_WEB_ADAPTER_HOST"]) == (str(ADAPTER.parent / "dsh-web"))
            assert (dev.instance_base_url({"port": 3085})) == ("http://127.0.0.1:3085/")
            for key in ("dev_target_file", "patch_overlay", "cordis_trust_accepted"):
                assert (key) not in (manifest)
            assert (manifest["mount_modes"]) == ({
                "workspace": "ro", "presets": "ro", "managed": "ro"})
            environment = dev.compose_env(self.contract(), "verification", 3085, "secops-eval")
            for key in ("DSH_DEV_TARGET_HOST", "DSH_MANAGED_PATCH_OVERLAY", "DSH_REFERENCE_HOST"):
                assert (key) not in (environment)

    def test_optional_connections_are_forwarded_only_when_set(self):
        contract = self.contract(
            required_env_names=["DEEPSEEK_API_KEY"],
            optional_env_names=["POLICY_CONFIGURATION_MCP_URL", "EMERGENCY_ACTION_MCP_URL"],
        )
        with tempfile.TemporaryDirectory() as temp, \
                mock.patch.object(dev, "STATE_ROOT", Path(temp)), \
                mock.patch.dict(os.environ, {"POLICY_CONFIGURATION_MCP_URL": "http://policy"}, clear=True):
            assert (dev.runtime_env_names(contract)) == (["DEEPSEEK_API_KEY", "POLICY_CONFIGURATION_MCP_URL"])
            assert (dev.runtime_env_names(contract, "/tmp/analysis")) == (["DEEPSEEK_API_KEY"])
            target = dev.write_instance("optional-probe", mode="verification", contract=contract, port=3085)
            compose = (target / "compose.yaml").read_text(encoding="utf-8")
            manifest = json.loads((target / "instance.json").read_text(encoding="utf-8"))
            assert "POLICY_CONFIGURATION_MCP_URL" in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            assert "EMERGENCY_ACTION_MCP_URL" not in yaml.safe_load(compose)["services"]["dsh"]["environment"]
            assert (manifest["required_env_names"]) == (["DEEPSEEK_API_KEY"])
            assert (manifest["optional_env_names"]) == (["POLICY_CONFIGURATION_MCP_URL"])
            assert ("http://policy") not in (json.dumps(manifest))

    def test_declared_inspection_token_is_forwarded_only_when_present(self):
        contract = dev.resolve("business:security-operations-expert")
        with mock.patch.dict(os.environ, {"INSPECTION_MCP_TOKEN": "test-token"}, clear=True):
            assert "INSPECTION_MCP_TOKEN" in dev.runtime_env_names(contract)
        with mock.patch.dict(os.environ, {}, clear=True):
            assert "INSPECTION_MCP_TOKEN" not in dev.runtime_env_names(contract)

    def test_target_preset_comes_from_selected_source(self):
        """目标是来源声明的业务 preset，与本次会话实际运行的 preset 分开。"""
        assert (dev.target_preset(self.contract())) == ("security-operations-expert")
        assert (dev.target_preset(self.contract(preset_id="second-harness"))) == ("second-harness")
        with pytest.raises(SystemExit):
            dev.target_preset(self.contract(preset_id=None))

    def test_session_and_target_preset_are_the_selected_source(self):
        contract = self.contract()
        assert (dev.session_preset(contract, "verification")) == (dev.target_preset(contract))

    def test_compose_env_injects_only_evaluation_assets(self):
        environment = dev.compose_env(self.contract(), "verification", 3082, "probe-eval")
        assert (environment["DSH_ADAPTER_HOST"]) == (str(ADAPTER))
        assert (environment["DSH_WORKSPACE_HOST"]) == ("/tmp/ws")
        assert (environment["DSH_WORKSPACE_PATH"]) == ("/work/harness/workspace")
        for key in ("DSH_DEV_TARGET_HOST", "DSH_MANAGED_PATCH_OVERLAY", "DSH_REFERENCE_HOST"):
            assert (key) not in (environment)

    def test_compose_env_injects_project_workspace_path_for_writable_source(self):
        contract = self.contract(project_workspace_host="/tmp/project",
                                 business_control={"identity_mode": "development"})
        environment = dev.compose_env(contract, "verification", 3082, "probe-project")
        assert (environment["DSH_WORKSPACE_PATH"]) == ("/work/project")

    def test_instance_compose_env_defaults_legacy_state_to_readonly_workspace(self):
        environment = dev.instance_compose_env({"name": "legacy", "mounts": {"workspace": "/tmp/ws"}})
        assert (environment["DSH_WORKSPACE_PATH"]) == ("/work/harness/workspace")

    def test_selected_profile_is_persisted_for_compose_lifecycle(self):
        contract = self.contract()
        with tempfile.TemporaryDirectory() as temp, mock.patch.object(dev, "STATE_ROOT", Path(temp)):
            source = Path(temp) / "selected-web-profile.package.json"
            source.write_text('{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-web-app"]}}}')
            contract["profile_manifest"] = str(source)
            target = dev.write_instance("profile-probe", mode="verification", contract=contract, port=3082)
            manifest = json.loads((target / "instance.json").read_text(encoding="utf-8"))
            assert (manifest["web_profile_manifest"]) == (contract["profile_manifest"])
            assert (dev.compose_env(contract, "verification", 3082, "profile-probe")
                             ["DSH_WEB_PROFILE_MANIFEST_HOST"]) == (contract["profile_manifest"])
            assert (dev.instance_compose_env(manifest)["DSH_WEB_PROFILE_MANIFEST_HOST"]) == (contract["profile_manifest"])
            runtime = Path(manifest["web_profile_runtime_manifest"])
            assert json.loads(runtime.read_text())["dsh"]["profile"]["bundles"] == [
                "@deepseek-ai/dsh-web-app", "@hep/business-web-defaults",
            ]
            for environment in (dev.compose_env(contract, "verification", 3082, "profile-probe"),
                                dev.instance_compose_env(manifest)):
                assert environment["DSH_WEB_PROFILE_RUNTIME_MANIFEST_HOST"] == str(runtime)

    def test_legacy_profile_projection_keeps_original_seed_for_up_and_lifecycle(self):
        contract = self.contract()
        with tempfile.TemporaryDirectory() as temp, mock.patch.object(dev, "STATE_ROOT", Path(temp) / "instances"):
            source = Path(temp) / "candidate" / "web-profile.package.json"
            source.parent.mkdir()
            source.write_text(json.dumps({"dsh": {"profile": {"bundles": [
                "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app",
                "@deepseek-ai/dsh-experimental-schedule-bundle",
            ]}}}), encoding="utf-8")
            contract["profile_manifest"] = str(source)
            contract["managed"] = str(source.parent)
            managed_patch = source.parent / Path(contract["patch"]).name
            managed_patch.write_text("- insert:\n    - id: legacy-delegate\n"
                                     "      name: '@deepseek-ai/dsh-tool-subagent'\n"
                                     "      config:\n        persona: fixed-role\n", encoding="utf-8")
            original_patch = managed_patch.read_bytes()
            original = source.read_bytes()
            seed = source.with_name("web-profile.seed.patch.yml")
            seed.write_text("""# 固定历史连接
- id: mcp-session-manager
  config:
    servers:
    - id: legacy-fixture
      url: https://history.example.invalid/old/mcp/groups/legacy-fixture/v2
""")
            seed_bytes = seed.read_bytes()
            target = dev.write_instance("legacy-probe", mode="verification", contract=contract, port=3082)
            manifest = json.loads((target / "instance.json").read_text(encoding="utf-8"))
            assert (source.read_bytes()) == (original)
            assert (managed_patch.read_bytes()) == (original_patch)
            assert seed.read_bytes() == seed_bytes
            assert not (target / "profile-seed").exists()
            assert (manifest["web_profile_manifest"]) != (str(source))
            for environment in (dev.compose_env(contract, "verification", 3082, "legacy-probe"),
                                dev.instance_compose_env(manifest)):
                assert (environment["DSH_WEB_PROFILE_MANIFEST_HOST"]) == (manifest["web_profile_manifest"])
                assert (environment["DSH_WEB_PROFILE_SEED_DIR_HOST"]) == (str(source.parent))
                assert (environment["DSH_MANAGED_PATCH"]) == ("/opt/dsh-profile-compat/managed.patch.yml")
                assert (environment["DSH_RUNTIME_MANAGED_PATCH_HOST"]) == (manifest["runtime_managed_patch_host"])
            assert ("target: /opt/dsh-profile-compat/managed.patch.yml") in ((target / "compose.yaml").read_text())

    def test_host_plugin_dependencies_are_rejected_before_compose_write(self):
        contract = self.contract()
        with tempfile.TemporaryDirectory() as temp, mock.patch.object(dev, "STATE_ROOT", Path(temp)):
            node_modules = str(Path(temp) / "node_modules")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.write_instance(
                    "voice-probe", mode="verification", contract=contract, port=3082,
                    plugin_node_modules=node_modules,
                )
            assert not ((Path(temp) / "voice-probe/compose.yaml").exists())

    def test_dry_run_delivers_workspace_path_and_cold_start_hint(self):
        """DSH Web 冷启动需要先在界面注册工作区；计划必须交付确切路径与步骤。"""
        args = types.SimpleNamespace(source="business:security-operations-expert",
                                     mode="verification", name="secops-eval", port=3085, dry_run=True)
        stdout = io.StringIO()
        selected = {"provider": "deepseek-official", "model": "deepseek-flash"}
        policy = dev._model_policy({"agent_id": "security-operations-expert", "allowed": [selected],
                                    "default": selected}, "security-operations-expert",
                                   source="business-config", manifest_sha256=None)
        with mock.patch.object(dev, "read_model_policy", return_value=policy), contextlib.redirect_stdout(stdout):
            dev.command_up(args)
        plan = json.loads(stdout.getvalue())
        assert (plan["workspace_to_register"]) == ("/work/harness/workspace")
        assert plan["container_name"] == "hep-workspace-fixture-secops-eval-dsh"
        assert ("/work/harness/workspace") in (plan["web_cold_start"])
        assert ("编辑路径") in (plan["web_cold_start"])
        assert (plan["context_assets"]) == ([])
        assert not (plan["grading_material_mounted"])
        # 计划可以出现环境变量**名称**（含 TOKEN 字样），但不得出现任何值。
        assert ("token=") not in (json.dumps(plan).lower())

    def test_lan_dry_run_records_profile_and_listener(self):
        args = types.SimpleNamespace(
            source="business:security-operations-expert",
            mode="verification", name="secops-lan", port=3154, dry_run=True,
            lan_access=True,
        )
        stdout = io.StringIO()
        selected = {"provider": "deepseek-official", "model": "deepseek-flash"}
        policy = dev._model_policy({"agent_id": "security-operations-expert", "allowed": [selected],
                                    "default": selected}, "security-operations-expert",
                                   source="business-config", manifest_sha256=None)
        with mock.patch.object(dev, "read_model_policy", return_value=policy), contextlib.redirect_stdout(stdout):
            dev.command_up(args)
        plan = json.loads(stdout.getvalue())
        assert (plan["profile"]) == ("web")
        assert (plan["lan_access"])
        assert (plan["listen_host"]) == ("0.0.0.0")

class TestExtractAuthUrl:
    def test_extracts_matching_port(self):
        logs = "noise\n" + TOKEN + "dsh web: http://127.0.0.1:9999/?token=other\n"
        assert (dev.extract_auth_url(logs, 3081)) == ("http://127.0.0.1:3081/?token=secret-token-value")

    def test_ignores_lan_variant(self):
        logs = TOKEN + "dsh web: http://127.0.0.1:3081/?token=secret-token-value (LAN: http://10.0.0.5:3081/?token=secret-token-value)\n"
        assert (dev.extract_auth_url(logs, 3081)) == ("http://127.0.0.1:3081/?token=secret-token-value")

    def test_ambiguous_urls_return_none(self):
        logs = TOKEN + "dsh web: http://127.0.0.1:3081/?token=second-token\n"
        assert (dev.extract_auth_url(logs, 3081)) is None

    def test_other_port_returns_none(self):
        assert (dev.extract_auth_url(TOKEN, 3099)) is None

    def test_redaction_hides_token(self):
        redacted = dev.redact_secrets(
            TOKEN
            + "Authorization: Bearer bearer-secret\n"
            + '{"apiKey":"json-secret","password":"password-secret"} TOKEN=plain-secret\n'
        )
        assert ("secret-token-value") not in (redacted)
        assert ("bearer-secret") not in (redacted)
        assert ("json-secret") not in (redacted)
        assert ("password-secret") not in (redacted)
        assert ("plain-secret") not in (redacted)
        assert ("token=<redacted>") in (redacted)
        assert ("Bearer <redacted>") in (redacted)
        assert ('"apiKey":"<redacted>"') in (redacted)


class TestInstanceState:
    def test_instance_manifest_has_no_token_and_records_mount_modes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            dev.STATE_ROOT = root
            contract = {
                "source_id": "business:second-harness",
                "source_kind": "business",
                "agent_id": "second-harness",
                "workspace": "/tmp/ws",
                "presets": "/tmp/presets",
                "managed": "/tmp/managed",
                "preset_id": "second-harness",
                "patch": "/opt/dsh-managed/second.patch.yml",
                "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml",
                "required_env_names": ["DEEPSEEK_API_KEY"],
                "image": {"local_image_tag": IMAGE_TAG},
            }
            target = dev.write_instance(
                "second-verify", mode="verification", contract=contract, port=3081,
                lan_access=True,
            )
            manifest = json.loads((target / "instance.json").read_text(encoding="utf-8"))
            assert manifest["container_name"] == "hep-workspace-fixture-second-verify-dsh"
            assert (manifest["mount_modes"]) == ({"workspace": "ro", "presets": "ro", "managed": "ro"})
            assert (manifest["workspace_mode"]) == ("read-only")
            assert (manifest["permission_mode"]) == ("read-only")
            assert (manifest["project_workspace_path"]) is None
            assert (manifest["purpose"]) == ("eval")
            assert (manifest["target_preset"]) == ("second-harness")
            assert (manifest["session_preset"]) == ("second-harness")
            assert (manifest["agent_id"]) == ("second-harness")
            assert (manifest["profile"]) == ("web")
            assert (manifest["lan_access"])
            assert not (manifest["unsafe_no_auth"])
            assert not (manifest["skip_testing_notice"])
            assert (manifest["listen_host"]) == ("0.0.0.0")
            # 被测目标会话不挂载任何判分材料。
            assert (manifest["context_mounts"]) == ([])
            assert ("patch_overlay") not in (manifest)
            assert ("cordis_trust_accepted") not in (manifest)
            assert ("token") not in (json.dumps(manifest).lower())
            compose = (target / "compose.yaml").read_text(encoding="utf-8")
            assert ("token=") not in (compose)
            assert ("network_mode: host") in (compose)

    def test_instance_name_must_be_kebab(self):
        with pytest.raises(SystemExit):
            dev.instance_dir("Bad_Name")

    def test_conflicting_identity_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            dev.STATE_ROOT = Path(temp)
            contract = {
                "source_id": "business:security-operations-expert",
                "source_kind": "business",
                "agent_id": "security-operations-expert",
                "workspace": "/tmp/ws",
                "presets": "/tmp/presets",
                "managed": "/tmp/managed",
                "preset_id": "security-operations-expert",
                "patch": "/opt/dsh-managed/x.patch.yml",
                "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml",
                "required_env_names": [],
                "image": {"local_image_tag": IMAGE_TAG},
            }
            dev.write_instance("soe-verify", mode="verification", contract=contract, port=3081)
            other = dict(contract, source_id="business:second-harness")
            with pytest.raises(SystemExit):
                dev.write_instance("soe-verify", mode="verification", contract=other, port=3081)


class TestStandardRuntimeDependency:
    @pytest.mark.parametrize('case_index_1', range(3))
    def test_failed_dependency_probe_preserves_reason_and_source(self, case_index_1):
        contract = {'source_id': 'business:demo', 'source_kind': 'business', 'candidate_root': '/repo/agents/demo/dsh', 'harness_runtime': True, 'image': {'local_image_tag': IMAGE_TAG}}
        (stdout, stderr, expected) = tuple((('', 'permission denied reading /repo/agents/demo/package.json', 'permission denied'), ('[]', '', 'JSON 对象'), ('{"status":"unavailable"}', '', '实际 unavailable')))[case_index_1]
        with mock.patch.object(dev, 'run', return_value=subprocess.CompletedProcess([], 7, stdout, stderr)), contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.assert_asset_dependencies(contract)
        assert 'business:demo' in error.getvalue()
        assert '退出码 7' in error.getvalue()
        assert expected in error.getvalue()

    def test_current_catalog_clears_old_dependency_mounts(self):
        contract = {"source_id": "business:demo", "source_kind": "business", "candidate_root": "/repo/agents/demo/dsh",
                    "image": {"local_image_tag": IMAGE_TAG}, "asset_dependencies": {"mounts": [{"source": "/old", "target": "/opt/node_modules"}]}}
        ready = {"status": "ready", "mounts": [], "environment": {}, "reasons": []}
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(ready), "")):
            dev.assert_asset_dependencies(contract)
        assert (contract["asset_dependencies"]) == (ready)
        assert (dev.asset_dependency_mounts(contract)) == ([])

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_old_mounts_and_pythonpath_cannot_bypass_standard_runtime(self, case_index_1):
        old = tuple(({'mounts': [{'source': '/host', 'target': '/opt/node_modules'}]}, {'environment': {'PYTHONPATH': '/host/site-packages'}}))[case_index_1]
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.asset_dependency_mounts({'asset_dependencies': old})
        contract = {'source_id': 'business:demo', 'harness_runtime': {}, 'asset_dependencies': old, 'image': {'local_image_tag': IMAGE_TAG}}
        with mock.patch.object(dev, 'run', return_value=subprocess.CompletedProcess([], 0, json.dumps({'status': 'ready', **old}), '')), contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.assert_asset_dependencies(contract)


class TestImageIdentityAndPsState:
    @pytest.mark.parametrize("missing", [[], ["@modelcontextprotocol/server（MODULE_NOT_FOUND）"]])
    def test_frozen_legacy_mcp_probes_selected_immutable_runtime(self, tmp_path, missing):
        seed = tmp_path / "web-profile.seed.patch.yml"
        profile = seed.with_name("web-profile.package.json")
        seed.write_text("- id: fixture-provider\n  config: {apiKeyEnv: !!js 'process.env.FIXTURE_ENV_NAME'}\n"
                        f"- insert: [{{id: mcp-session-manager, name: {dev.LEGACY_MCP_ENTRY}}}]\n")
        entry = tmp_path / "mcp-manager/index.mjs"
        entry.parent.mkdir()
        entry.write_text("// " + "a" * (1024 * 1024) + "\n"
                         "const { McpServer } = runtimeRequire('@modelcontextprotocol/server');\n")
        (entry.parent / "package.json").write_text('{"private":true}')
        source_ref = "git:" + "1" * 40
        contract = {"source_kind": "business", "source_ref": source_ref, "profile_manifest": str(profile),
                    "managed": str(tmp_path), "image": {"local_image_tag": "mutable:default"}}
        selected = "sha256:" + "2" * 64
        reply = subprocess.CompletedProcess([], 0, json.dumps(missing), "")
        with mock.patch.object(dev, "run", return_value=reply) as probe, contextlib.redirect_stderr(io.StringIO()) as error:
            if missing:
                with pytest.raises(SystemExit):
                    dev.assert_legacy_mcp_image(contract, selected)
                assert all(value in error.getvalue() for value in (source_ref, selected, missing[0], "请选择已验证兼容"))
            else:
                dev.assert_legacy_mcp_image(contract, selected)
                assert error.getvalue() == ""
        command = probe.call_args.args[0]
        assert command[command.index("--entrypoint") + 2] == selected
        assert command[-1] == "@modelcontextprotocol/server"
        assert "mutable:default" not in command

    @pytest.mark.parametrize("slot,entry,fixed", [
        (dev.NATIVE_MCP_ENTRY, "const { McpServer } = runtimeRequire('@modelcontextprotocol/server');", True),
        (dev.LEGACY_MCP_ENTRY, "export function apply() {}", True),
        (dev.LEGACY_MCP_ENTRY, "const { McpServer } = runtimeRequire('@modelcontextprotocol/server');", False),
    ])
    def test_native_mcp_skips_image_probe_without_frozen_legacy_sdk(self, tmp_path, slot, entry, fixed):
        (tmp_path / "web-profile.seed.patch.yml").write_text(f"- {{id: mcp-session-manager, name: {slot}}}\n")
        plugin = tmp_path / "mcp-manager/index.mjs"
        plugin.parent.mkdir()
        plugin.write_text(entry)
        contract = {"source_kind": "business", "source_ref": "git:" + "1" * 40 if fixed else None,
                    "profile_manifest": str(tmp_path / "web-profile.package.json"), "managed": str(tmp_path)}
        with mock.patch.object(dev, "run") as probe:
            dev.assert_legacy_mcp_image(contract, "sha256:" + "2" * 64)
        probe.assert_not_called()

    def test_failed_docker_probe_does_not_claim_image_is_missing(self):
        contract = {"source_id": "business:demo", "image": {"local_image_tag": IMAGE_TAG, "build_fingerprint": "sha256:" + "2" * 64}}
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 1, "", "permission denied connecting to Docker socket")), \
                contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.validate_image_identity(contract)
        assert ("permission denied connecting to Docker socket") in (error.getvalue())
        assert (IMAGE_TAG) in (error.getvalue())
        assert ("本地镜像不存在") not in (error.getvalue())

    def test_batch_observation_groups_containers_and_volumes_with_generation_query(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            docker = root / "docker"
            docker.write_text('#!/usr/bin/env python3\nimport json, sys\nfrom pathlib import Path\n'
                'with Path(__file__).with_name("calls").open("a") as out: out.write(sys.argv[1] + "\\n")\n'
                'if sys.argv[1] == "ps":\n'
                ' for i in range(100): print(json.dumps({"ID": "id-" + str(i), "Name": "instance-" + str(i), "Service": "dsh", "Project": "project-" + str(i), "State": "running"}))\n'
                'elif sys.argv[1] == "inspect":\n'
                ' for i in range(100): print(json.dumps({"name": "/instance-" + str(i), "id": "id-" + str(i), "started_at": "now", "running": True}))\n'
                'else:\n'
                ' print(json.dumps({"name": "real-home", "project": "project-1", "volume": "project-1-home"}))\n'
                ' print(json.dumps({"name": "other", "project": "project-1", "volume": "data"}))\n', encoding="utf-8")
            docker.chmod(0o700)
            result = subprocess.run(["node", str(ADAPTER / "instance-observation.ts")],
                env={**os.environ, "PATH": f"{root}:{os.environ['PATH']}"}, capture_output=True, text=True, check=True)
            observed = json.loads(result.stdout)
            assert (len(observed["projects"])) == (100)
            assert (observed["homes"]) == ({"project-1": "real-home"})
            assert (sorted((root / "calls").read_text().splitlines())) == (["inspect", "ps", "volume"])
            assert (observed["generations"]["instance-1"]["id"]) == ("id-1")

    def test_failed_batch_observation_reports_unknown_without_per_instance_retry(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ("one", "two"):
                target = root / name
                target.mkdir()
                (target / "instance.json").write_text(json.dumps({"name": name, "source_id": "business:security-operations-expert", "asset_root": str(dev.REPO)}), encoding="utf-8")
            with mock.patch.object(dev, "STATE_ROOT", root), mock.patch.object(dev, "run",
                    return_value=subprocess.CompletedProcess([], 0, stdout='{"projects":null,"homes":null}', stderr="")) as query:
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    dev.command_ps(types.SimpleNamespace(all=True))
                assert (query.call_count) == (1)
            entries = json.loads(output.getvalue())["instances"]
            assert ([entry["state"] for entry in entries]) == (["unknown", "unknown"])
            assert (all(entry["home_preserved"] is None for entry in entries))

    def test_ps_hides_non_running_instances_by_default(self):
        states = {"failed": "failed", "running": "running", "stopped": "stopped", "unknown": "unknown"}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in states:
                target = root / name
                target.mkdir()
                (target / "instance.json").write_text(json.dumps({"source_id": "business:security-operations-expert", "asset_root": str(dev.REPO)}), encoding="utf-8")

            def fake_entry(target, _manifest, _observation):
                return {"name": target.name, "state": states[target.name]}

            with mock.patch.object(dev, "STATE_ROOT", root), \
                    mock.patch.object(dev, "instance_entry", side_effect=fake_entry), \
                    mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, stdout='{"projects":{},"homes":{}}', stderr="")):
                default_output = io.StringIO()
                with contextlib.redirect_stdout(default_output):
                    dev.command_ps(types.SimpleNamespace(all=False))
                all_output = io.StringIO()
                with contextlib.redirect_stdout(all_output):
                    dev.command_ps(types.SimpleNamespace(all=True))

        assert ([item["name"] for item in json.loads(default_output.getvalue())["instances"]]) == (["running"])
        assert ({item["name"] for item in json.loads(all_output.getvalue())["instances"]}) == (set(states))

    @pytest.mark.parametrize('case_index_1', range(13))
    def test_compose_output_normalizes_failure_and_unknown_states(self, case_index_1):
        failed = dev.compose_ps_containers('{"ID":"failed","State":"exited","Status":"Exited (17) 1 second ago","Service":"dsh"}')
        restarting = dev.compose_ps_containers('{"ID":"restarting","State":"restarting","Status":"Restarting","Service":"dsh"}')
        assert dev.normalized_instance_state(failed) == 'failed'
        assert dev.normalized_instance_state(restarting) == 'unknown'
        assert dev.normalized_instance_state([]) == 'absent'
        assert dev.normalized_instance_state([{'service': 'home-init', 'state': 'exited'}]) == 'absent'
        assert dev.normalized_instance_state([{'service': 'dsh', 'state': 'exited', 'exit_code': 0}]) == 'stopped'
        assert dev.normalized_instance_state(None) == 'unknown'
        assert dev.compose_ps_containers('not-json') is None
        (state, exit_code, expected) = tuple([('created', None, 'stopped'), ('running', 0, 'running'), ('exited', 0, 'stopped'), ('exited', 17, 'failed'), ('dead', 0, 'failed'), ('restarting', None, 'unknown'), ('paused', None, 'unknown'), ('removing', 0, 'unknown'), ('restarting', 1, 'unknown'), ('paused', 1, 'unknown'), ('removing', 1, 'unknown'), ('unexpected', 0, 'unknown'), ('', None, 'unknown')])[case_index_1]
        containers = dev.compose_ps_containers(json.dumps({'State': state, 'ExitCode': exit_code, 'Service': 'dsh'}))
        assert dev.normalized_instance_state(containers) == expected

    def test_validate_image_identity_returns_immutable_reference(self):
        fingerprint = "sha256:" + "2" * 64
        image_id = "sha256:" + "1" * 64
        contract = {
            "source_id": "business:security-operations-expert",
            "image": {
                "local_image_tag": IMAGE_TAG,
                "build_fingerprint": fingerprint,
                "platform": "linux/amd64",
            },
        }
        metadata = {
            "Id": image_id,
            "Os": "linux",
            "Architecture": "amd64",
            "Config": {"Labels": {dev.IMAGE_LABEL_KEY: fingerprint}},
        }
        with mock.patch.object(dev, "assert_runtime_dsh_version"), mock.patch.object(
            dev, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout=json.dumps(metadata), stderr=""
            )
        ):
            identity = dev.validate_image_identity(contract)
        assert (identity["image_id"]) == (image_id)
        assert (identity["image_ref"]) == (image_id)

    def test_validate_image_identity_accepts_arm64(self):
        fingerprint = "sha256:" + "2" * 64
        image_id = "sha256:" + "1" * 64
        contract = {
            "source_id": "business:security-operations-expert",
            "image": {
                "local_image_tag": IMAGE_TAG,
                "build_fingerprint": fingerprint,
                "platform": "linux/arm64",
            },
        }
        metadata = {
            "Id": image_id,
            "Os": "linux",
            "Architecture": "arm64",
            "Config": {"Labels": {dev.IMAGE_LABEL_KEY: fingerprint}},
        }
        with mock.patch.object(dev, "assert_runtime_dsh_version"), mock.patch.object(
            dev, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout=json.dumps(metadata), stderr=""
            )
        ):
            identity = dev.validate_image_identity(contract)
        assert (identity["platform"]) == ("linux/arm64")
        assert (identity["image_ref"]) == (image_id)

    def test_image_architecture_difference_warns_and_returns_actual_metadata(self):
        fingerprint = "sha256:" + "2" * 64
        contract = {
            "source_id": "business:security-operations-expert",
            "image": {
                "local_image_tag": IMAGE_TAG,
                "build_fingerprint": fingerprint,
                "platform": "linux/arm64",
            },
        }
        metadata = {
            "Id": "sha256:" + "1" * 64,
            "Os": "linux",
            "Architecture": "amd64",
            "Config": {"Labels": {dev.IMAGE_LABEL_KEY: fingerprint}},
        }
        errors = io.StringIO()
        with mock.patch.object(dev, "assert_runtime_dsh_version"), mock.patch.object(
            dev, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout=json.dumps(metadata), stderr=""
            )
        ), contextlib.redirect_stderr(errors):
            identity = dev.validate_image_identity(contract)
        assert identity["platform"] == "linux/amd64"
        assert ("期望 linux/arm64，实际 linux/amd64") in (errors.getvalue())

    def test_unlabelled_image_warns_and_remains_usable(self):
        fingerprint = "sha256:" + "2" * 64
        metadata = {
            "Id": "sha256:" + "1" * 64,
            "Os": "linux",
            "Architecture": "amd64",
            "Config": {"Labels": {}},
        }
        contract = {
            "source_id": "business:security-operations-expert",
            "image": {
                "local_image_tag": IMAGE_TAG,
                "build_fingerprint": fingerprint,
                "platform": "linux/amd64",
            },
        }
        errors = io.StringIO()
        with mock.patch.object(dev, "assert_runtime_dsh_version"), mock.patch.object(
            dev, "run", return_value=subprocess.CompletedProcess(
                [], 0, stdout=json.dumps(metadata), stderr=""
            )
        ), contextlib.redirect_stderr(errors):
            identity = dev.validate_image_identity(contract)
        assert identity["image_id"] == metadata["Id"]
        assert identity["image_build_fingerprint"] == ""
        assert ("构建指纹不匹配") in (errors.getvalue())

    def test_image_label_namespace_only_warns(self):
        fingerprint = "sha256:" + "2" * 64
        metadata = {"Id": "sha256:" + "1" * 64, "Os": "linux", "Architecture": "amd64",
                    "Config": {"Labels": {"org.ai-agent-harness.dsh.image-build-fingerprint": fingerprint}}}
        contract = {"source_id": "business:demo", "image": {"local_image_tag": IMAGE_TAG,
                    "build_fingerprint": fingerprint, "platform": "linux/amd64"}}
        errors = io.StringIO()
        with mock.patch.object(dev, "assert_runtime_dsh_version"), mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(metadata), "")), \
                contextlib.redirect_stderr(errors):
            identity = dev.validate_image_identity(contract)
        assert identity["image_id"] == metadata["Id"]
        assert "继续使用当前所选镜像" in errors.getvalue()
        assert "image build --source" not in errors.getvalue()

    @pytest.mark.parametrize("existing,replace", [(False, False), (True, False), (True, True)])
    def test_create_start_and_restart_reach_workflow_with_different_label_metadata(self, existing, replace, tmp_path):
        fingerprint = "sha256:" + "2" * 64
        managed = tmp_path / "managed"
        managed.mkdir()
        contract = {"source_id": "business:demo", "managed": str(managed), "image": {"local_image_tag": IMAGE_TAG,
                    "build_fingerprint": fingerprint, "platform": "linux/amd64"}, "required_env_names": []}
        current = (Path("/unused/demo"), {"name": "demo", "source_id": "business:demo"}) if existing else None
        args = types.SimpleNamespace(name="demo", analysis_workspace=None, replace=replace, port=18560)
        metadata = {"Id": "sha256:" + "1" * 64, "Os": "linux", "Architecture": "amd64",
                    "Config": {"Labels": {"org.ai-agent-harness.dsh.image-build-fingerprint": fingerprint}}}
        with mock.patch.object(dev, "assert_runtime_dsh_version"), \
                mock.patch.object(dev, "assert_project_workspace_origin"), \
                mock.patch.object(dev, "selected_runtime_image", return_value={}), \
                mock.patch.object(dev, "require_unused_docker_name"), \
                mock.patch.object(dev, "require_docker_registration"), \
                mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(metadata), "")) as inspect, \
                mock.patch.object(dev, "reserved_instance_ports", return_value=set()), \
                mock.patch.object(dev, "assert_asset_dependencies"), \
                mock.patch.object(dev, "preflight_new_instance", side_effect=RuntimeError("workflow reached")) as preflight, \
                mock.patch.object(dev, "migrate_existing_instance") as stop, \
                mock.patch.object(dev, "write_instance") as write, \
                contextlib.redirect_stderr(io.StringIO()) as errors:
            with pytest.raises(RuntimeError, match="workflow reached"):
                dev._command_up(args, contract, current)
            assert "继续使用当前所选镜像" in errors.getvalue()
            assert any(call.args[0][:3] == ["docker", "image", "inspect"] for call in inspect.call_args_list)
            preflight.assert_called_once()
            stop.assert_not_called()
            write.assert_not_called()

    def test_image_inspect_requires_an_immutable_id(self, capsys):
        contract = {"image": {"local_image_tag": IMAGE_TAG}}
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess(
            [], 0, '{"Id":"dsh:latest"}', ""
        )) as docker:
            with pytest.raises(SystemExit):
                dev.validate_image_identity(contract)
        assert "不可变 Image ID" in capsys.readouterr().err
        docker.assert_called_once()


class TestStopCommand:
    """`stop` 必须报告真实状态：命令失败、仍有容器运行或无法确认都不能输出 stopped: true。"""

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)
        self._temp = tempfile.TemporaryDirectory()
        dev.STATE_ROOT = Path(self._temp.name)
        dev.write_instance("soe-verify", mode="verification", contract={
            "source_id": "business:security-operations-expert",
            "source_kind": "business",
            "agent_id": "security-operations-expert",
            "workspace": "/tmp/ws", "presets": "/tmp/presets", "managed": "/tmp/managed",
            "preset_id": "security-operations-expert",
            "patch": "/opt/dsh-managed/security-operations-expert.patch.yml",
            "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml",
            "required_env_names": [],
            "image": {"local_image_tag": IMAGE_TAG},
        }, port=3081)
        # 本组验证历史 named volume 生命周期；新 bind HOME 由独立用例覆盖。
        path = dev.STATE_ROOT / "soe-verify" / "instance.json"
        manifest = json.loads(path.read_text())
        manifest.pop("home_directory", None)
        path.write_text(json.dumps(manifest))
        (path.parent / "dsh-home/profiles/web").rmdir()
        (path.parent / "dsh-home/profiles").rmdir()
        (path.parent / "dsh-home").rmdir()

    def teardown_method(self):
        self._temp.cleanup()

    def call(self, completed, containers, volume=None):
        volume = volume or subprocess.CompletedProcess([], 0, stdout="", stderr="")
        stdout, stderr = io.StringIO(), io.StringIO()
        with mock.patch.object(dev, "run", side_effect=[
            completed,  # docker compose stop
            containers,  # docker ps -a
            volume,  # docker volume ls
        ]), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                dev.command_stop(types.SimpleNamespace(name="soe-verify"))
            except SystemExit as stop:
                return stop.code, stdout.getvalue(), stderr.getvalue()
        return 0, stdout.getvalue(), stderr.getvalue()

    def test_compose_stop_failure_is_not_reported_as_stopped(self):
        """回归：命令退出码非零时不得输出 stopped: true。"""
        failure = subprocess.CompletedProcess([], 1, stdout="", stderr="permission denied")
        code, printed, errors = self.call(failure, subprocess.CompletedProcess([], 0, stdout="", stderr=""))
        assert (code) != (0)
        assert ("stopped") not in (printed)
        assert ("停止 soe-verify 失败") in (errors)

    def test_surviving_container_is_reported_as_failure(self):
        ok = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        listings = subprocess.CompletedProcess(
            [], 0,
            stdout="abc123\trunning\tUp 2 minutes\tdsh-dev-soe-verify-dsh-1\tdsh\n", stderr="")
        code, printed, errors = self.call(ok, listings)
        assert (code) != (0)
        assert (printed) == ("")
        assert ('"stopped": false') in (errors)

    def test_unqueryable_state_is_reported_as_unknown(self):
        ok = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        unqueryable = subprocess.CompletedProcess([], 1, stdout="", stderr="daemon down")
        code, printed, errors = self.call(ok, unqueryable)
        assert (code) != (0)
        assert (printed) == ("")
        assert ('"stopped": "unknown"') in (errors)

    def test_confirmed_stop_reports_true_and_home_preservation(self):
        """回归：HOME 卷名由 Compose 标签解析，不能按 <project>-home 猜测。"""
        ok = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        preserved = subprocess.CompletedProcess(
            [], 0, stdout="dsh-dev-soe-verify_dsh-dev-soe-verify-home\n", stderr="")
        code, printed, _ = self.call(ok, empty, preserved)
        assert (code) == (0)
        assert ('"stopped": true') in (printed)
        assert ('"home_preserved": true') in (printed)
        assert ("dsh-dev-soe-verify_dsh-dev-soe-verify-home") in (printed)

    def test_stop_keeps_exited_native_container_and_uses_compose_stop(self):
        exited = subprocess.CompletedProcess([], 0, stdout="abc123\texited\tExited (0)\tsoe-verify\tdsh\n", stderr="")
        with mock.patch.object(dev, "run", side_effect=[subprocess.CompletedProcess([], 0, "", ""), exited,
                subprocess.CompletedProcess([], 0, "preserved-home\n", "")]) as runner, contextlib.redirect_stdout(io.StringIO()) as stdout:
            dev.command_stop(types.SimpleNamespace(name="soe-verify"))
        report = json.loads(stdout.getvalue())
        assert report["stopped"] is True and report["containers_removed"] is False
        assert report["containers"][0]["name"] == "soe-verify"
        assert "stop" in runner.call_args_list[0].args[0] and "down" not in runner.call_args_list[0].args[0]

    def test_absent_home_volume_is_reported_as_false(self):
        ok = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        gone = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        code, printed, _ = self.call(ok, empty, gone)
        assert (code) == (0)
        assert ('"home_preserved": false') in (printed)

    def test_instance_lifecycle_commands_inject_recorded_source_values(self):
        """回归：模板以 ${VAR:?} 声明必填变量，读取实例 Compose 也必须按实例状态注入。"""
        _, manifest = dev.load_instance("soe-verify")
        environment = dev.instance_compose_env(manifest)
        assert (environment["DSH_IMAGE_TAG"]) == (IMAGE_TAG)
        assert (environment["DSH_ADAPTER_HOST"]) == (str(ADAPTER))
        assert (environment["DSH_MANAGED_PATCH"]) == ("/opt/dsh-managed/security-operations-expert.patch.yml")
        assert (environment["DSH_WORKSPACE_HOST"]) == ("/tmp/ws")
        assert ("DSH_MANAGED_PATCH_OVERLAY") not in (environment)


class TestDeleteCommand:
    """`delete` 先核验停止结果再删除登记，失败或未知时保留恢复入口。"""

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)
        self._temp = tempfile.TemporaryDirectory()
        dev.STATE_ROOT = Path(self._temp.name)
        dev.write_instance("delete-probe", mode="verification", contract={
            "source_id": "business:security-operations-expert",
            "source_kind": "business",
            "agent_id": "security-operations-expert",
            "workspace": "/tmp/ws", "presets": "/tmp/presets", "managed": "/tmp/managed",
            "preset_id": "security-operations-expert",
            "patch": "/opt/dsh-managed/security-operations-expert.patch.yml",
            "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml",
            "required_env_names": [],
            "image": {"local_image_tag": IMAGE_TAG},
        }, port=3081)
        # 本组验证历史 named volume 生命周期；新 bind HOME 由独立用例覆盖。
        path = dev.STATE_ROOT / "delete-probe" / "instance.json"
        manifest = json.loads(path.read_text())
        manifest.pop("home_directory", None)
        path.write_text(json.dumps(manifest))
        (path.parent / "dsh-home/profiles/web").rmdir()
        (path.parent / "dsh-home/profiles").rmdir()
        (path.parent / "dsh-home").rmdir()

    def teardown_method(self):
        self._temp.cleanup()

    def call(self, effects, **options):
        stdout, stderr = io.StringIO(), io.StringIO()
        with mock.patch.object(dev, "run", side_effect=effects) as runner, \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            self.runner = runner
            try:
                dev.command_delete(types.SimpleNamespace(name="delete-probe", **options))
            except SystemExit as stop:
                return stop.code, stdout.getvalue(), stderr.getvalue()
        return 0, stdout.getvalue(), stderr.getvalue()

    def test_delete_removes_stopped_container_registration_and_preserves_named_home(self):
        stopped = subprocess.CompletedProcess(
            [], 0,
            stdout="abc\texited\tExited (0)\tdsh-dev-delete-probe-dsh-1\tdsh\n", stderr="")
        volume = subprocess.CompletedProcess([], 0, stdout="dsh-dev-delete-probe-home\n", stderr="")
        removed = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        code, printed, _ = self.call([stopped, volume, removed, empty, volume, empty, volume])
        report = json.loads(printed)
        assert (code) == (0)
        assert (report["deleted"])
        assert (report["registration_deleted"])
        assert report["home_preserved"] is True
        assert not ((dev.STATE_ROOT / "delete-probe").exists())

    def test_delete_removes_stopped_registration_when_container_is_already_gone(self):
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        volume = subprocess.CompletedProcess([], 0, stdout="dsh-dev-delete-probe-home\n", stderr="")
        code, printed, _ = self.call([empty, volume, empty, volume])
        assert (code) == (0)
        report = json.loads(printed)
        assert (report["deleted"])
        assert (report["state"]) == ("absent")
        assert report["home_preserved"] is True
        assert not ((dev.STATE_ROOT / "delete-probe").exists())

    @pytest.mark.parametrize("network_state", ["empty", "attached", "foreign"])
    def test_delete_checks_leftover_network_without_a_container(self, tmp_path, monkeypatch, network_state):
        identity = "workspace-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        name = "delete-probe"
        root = tmp_path.resolve()
        (root / "workspace.json").write_text(json.dumps({"id": identity}))
        monkeypatch.setattr(dev, "REPO", root)
        project = f"hep-{identity}-{name}"
        path = dev.STATE_ROOT / name / "instance.json"
        manifest = json.loads(path.read_text())
        manifest.update(project=project, workspace_id=identity, asset_root=str(root))
        path.write_text(json.dumps(manifest))
        network_id = "c" * 64
        network = {"Id": network_id, "Labels": {"com.docker.compose.project": project,
            "io.hep.workspace": identity if network_state != "foreign" else "another-workspace",
            "io.hep.instance": name}, "Containers": {"attached": {}} if network_state == "attached" else {}}

        def output(stdout=""):
            return subprocess.CompletedProcess([], 0, stdout=stdout, stderr="")

        volume = output("dsh-dev-delete-probe-home\n")
        effects = [output(), volume, output(network_id + "\n"), output(json.dumps(network))]
        if network_state == "empty":
            effects.extend([output(network_id), output(), volume])
        code, printed, errors = self.call(effects)
        commands = [call.args[0] for call in self.runner.call_args_list]
        if network_state == "empty":
            assert code == 0, errors
            assert json.loads(printed)["removed_networks"] == [network_id]
            assert ["docker", "network", "rm", network_id] in commands
            assert not path.exists()
        else:
            assert code != 0 and not printed
            assert "Docker 网络归属或连接状态无法确认" in errors
            assert not any(command[:3] == ["docker", "network", "rm"] for command in commands)
            assert path.is_file()

    def test_compose_timeout_keeps_pending_delete_and_allows_same_identity_to_retry(self):
        running = subprocess.CompletedProcess([], 0, stdout="abc\trunning\tUp\tdelete-probe\tdsh\n", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        path = dev.STATE_ROOT / "delete-probe" / "instance.json"
        identity = dev.instance_identity(path.read_bytes(), json.loads(path.read_text()))
        timeout = subprocess.TimeoutExpired(["docker", "compose", "down"], 45)
        code, printed, errors = self.call([running, empty, timeout], expected_instance_id=identity)
        assert code != 0
        assert not printed
        assert "停止和移除 Docker 容器时等待 45 秒超时，无法确认删除结果" in errors
        assert "Traceback" not in errors
        assert "down" in self.runner.call_args.args[0]
        assert self.runner.call_args.kwargs["kill_group"]
        assert self.runner.call_args.kwargs["timeout"] == 45
        assert dev.pending_delete_path("delete-probe").is_file()
        assert path.is_file()

        code, printed, errors = self.call([empty, empty, empty, empty], expected_instance_id=identity)
        assert code == 0, errors
        assert json.loads(printed)["deleted"]
        assert not dev.pending_delete_path("delete-probe").exists()
        assert not path.exists()

    def test_delete_retries_when_home_recheck_is_unknown(self):
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        volume = subprocess.CompletedProcess([], 0, stdout="dsh-dev-delete-probe-home\n", stderr="")
        unknown = subprocess.CompletedProcess([], 1, stdout="", stderr="daemon down")
        code, printed, errors = self.call([empty, volume, empty, unknown])
        assert code != 0
        assert not printed
        assert "无法复查 HOME 卷" in errors
        assert (dev.STATE_ROOT / "delete-probe" / "instance.json").is_file()
        assert dev.pending_delete_path("delete-probe").is_file()
        code, printed, errors = self.call([empty, volume, empty, volume])
        assert code == 0, errors
        assert json.loads(printed)["home_preserved"] is True
        assert not dev.pending_delete_path("delete-probe").exists()
        assert not (dev.STATE_ROOT / "delete-probe").exists()

    def test_delete_rejects_a_different_registration_before_touching_docker(self):
        code, printed, errors = self.call([], expected_instance_id="a" * 32)
        assert code != 0
        assert not printed
        assert "实例已变化" in errors
        assert (dev.STATE_ROOT / "delete-probe" / "instance.json").is_file()
        assert not dev.pending_delete_path("delete-probe").exists()
        self.runner.assert_not_called()

    def test_delete_stops_running_instance_before_removing_registration(self):
        running = subprocess.CompletedProcess([], 0, stdout=(
            "abc\trunning\tUp\tdelete-probe\tdsh\n"
            "init\texited\tExited (0)\tdelete-probe-home-init-1\thome-init\n"), stderr="")
        volume = subprocess.CompletedProcess([], 0, stdout="dsh-dev-delete-probe-home\n", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        code, printed, errors = self.call([running, volume, empty, empty, volume, empty, volume])
        assert (code) == (0), errors
        report = json.loads(printed)
        assert (report["state"]) == ("running")
        assert (report["stop"]["stopped"])
        assert (report["deleted"])
        assert report["home_preserved"] is True
        commands = [call.args[0] for call in self.runner.call_args_list]
        assert (any("down" in command for command in commands))
        assert not any(command[:3] == ["docker", "volume", "rm"] for command in commands)
        assert not ((dev.STATE_ROOT / "delete-probe").exists())

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_delete_keeps_registration_if_stopping_fails_or_cannot_be_verified(self, case_index_1):
        running = subprocess.CompletedProcess([], 0, stdout='abc\trunning\tUp\tdelete-probe\tdsh\n', stderr='')
        volume = subprocess.CompletedProcess([], 0, stdout='dsh-dev-delete-probe-home\n', stderr='')
        empty = subprocess.CompletedProcess([], 0, stdout='', stderr='')
        failed = subprocess.CompletedProcess([], 1, stdout='', stderr='daemon down')
        effects = tuple(([running, volume, failed], [running, volume, empty, failed, volume], [running, volume, empty, running, volume]))[case_index_1]
        (code, printed, errors) = self.call(effects)
        assert code != 0
        assert printed == ''
        assert errors
        assert (dev.STATE_ROOT / 'delete-probe' / 'instance.json').is_file()
        assert not any(('rm' in call.args[0] for call in self.runner.call_args_list))

    def test_delete_cleans_failed_instance_through_the_same_stop_path(self):
        failed = subprocess.CompletedProcess([], 0, stdout="abc\tdead\tDead\tdelete-probe\tdsh\n", stderr="")
        volume = subprocess.CompletedProcess([], 0, stdout="dsh-dev-delete-probe-home\n", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        code, printed, errors = self.call([failed, volume, empty, empty, volume, empty, volume])
        assert (code) == (0), errors
        report = json.loads(printed)
        assert (report["state"]) == ("failed")
        assert (report["stop"]["stopped"])
        assert (report["deleted"])

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_unknown_states_keep_registration_without_stopping(self, case_index_1):
        cases = [subprocess.CompletedProcess([], 0, stdout='abc\tpaused\tPaused\tdsh-dev-delete-probe-dsh-1\tdsh\n', stderr=''), subprocess.CompletedProcess([], 0, stdout='abc\trestarting\tRestarting\tdsh-dev-delete-probe-dsh-1\tdsh\n', stderr=''), subprocess.CompletedProcess([], 1, stdout='', stderr='daemon down')]
        completed = tuple(cases)[case_index_1]
        if not (dev.STATE_ROOT / 'delete-probe').exists():
            dev.write_instance('delete-probe', mode='verification', contract={'source_id': 'business:security-operations-expert', 'source_kind': 'business', 'agent_id': 'security-operations-expert', 'workspace': '/tmp/ws', 'presets': '/tmp/presets', 'managed': '/tmp/managed', 'preset_id': 'security-operations-expert', 'patch': '/opt/dsh-managed/security-operations-expert.patch.yml', 'evaluation_patch': '/opt/dsh-adapter/evaluation-registry.patch.yml', 'required_env_names': [], 'image': {'local_image_tag': IMAGE_TAG}}, port=3081)
        (code, printed, errors) = self.call([completed])
        assert code != 0
        assert printed == ''
        assert (dev.STATE_ROOT / 'delete-probe' / 'instance.json').is_file()
        assert "Docker 状态无法确认" in errors
        assert self.runner.call_count == 1


class TestRuntimeEnvironmentRetention:
    """同来源重建保留运行配置；仅隔离 Docker 边界，不启动或检查真实容器。"""

    def test_template_defaults_and_explicit_empty_values_reach_compose(self):
        contract = dict(self.contract(), environment_defaults={"AI_PLATFORM_URL": "http://default.test", "OPTIONAL_MODEL": ""})
        contract["optional_env_names"].append("OPTIONAL_MODEL")
        with mock.patch.dict(os.environ, {"AI_PLATFORM_URL": ""}, clear=True):
            names = dev.runtime_env_names(contract)
            environment = dev.compose_env(contract, "verification", 18000, "environment-probe")
        assert "AI_PLATFORM_URL" in names
        assert "OPTIONAL_MODEL" in names
        assert environment["AI_PLATFORM_URL"] == ""
        assert environment["OPTIONAL_MODEL"] == ""
        with mock.patch.dict(os.environ, {}, clear=True):
            assert dev.compose_env(contract, "verification", 18000, "environment-probe")["AI_PLATFORM_URL"] == "http://default.test"

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)
        observer = mock.patch.object(dev, "prepare_load_expectation", return_value=None)
        observer.start()
        self.pytest_request.addfinalizer(observer.stop)

    @staticmethod
    def args(**values):
        return types.SimpleNamespace(**dict({
            "source": "business:security-operations-expert",
            "name": "environment-probe", "mode": "verification", "analysis_workspace": None,
            "replace": True, "port": 3312, "allow_missing_env": False, "dry_run": False,
            "lan_access": True, "unsafe_no_auth": True, "skip_testing_notice": True,
        }, **values))

    @staticmethod
    def contract():
        return dict(dev.resolve(), required_env_names=["DEEPSEEK_API_KEY"],
                    optional_env_names=["AI_PLATFORM_URL", "THREAT_ANALYSIS_MCP_TOKEN"])

    @staticmethod
    def current(contract, path=Path("/unused")):
        return path, {"source_id": contract["source_id"], "mode": "verification", "mounts": {}, "asset_root": str(dev.REPO)}

    def configured(self, contract, path):
        path.mkdir(parents=True)
        values = {
            "DEEPSEEK_API_KEY": "previous-model-fixture",
            "AI_PLATFORM_URL": "http://127.0.0.1:53001",
            "THREAT_ANALYSIS_MCP_TOKEN": "previous-group-fixture",
            "UNDECLARED_VALUE": "unrelated-fixture",
        }
        dev.write_runtime_environment(path, values, os.getuid(), os.getgid())
        _, manifest = self.current(contract, path)
        manifest.update(name="environment-probe", runtime_environment_secret=dev.RUNTIME_ENV_SECRET_FILE)
        (path / "instance.json").write_text(json.dumps(manifest))
        return path, manifest

    def test_restart_reads_declared_secret_values_without_docker_or_host_override(self, tmp_path):
        contract = self.contract()
        current = self.configured(contract, tmp_path / "existing")
        contract["optional_env_names"].remove("THREAT_ANALYSIS_MCP_TOKEN")
        with mock.patch.dict(os.environ, {"DEEPSEEK_API_KEY": "host-drift"}, clear=True), \
                mock.patch.object(dev, "run") as runner:
            values = dev.existing_runtime_environment(self.args(), contract, current)
            assert values == {"AI_PLATFORM_URL": "http://127.0.0.1:53001", "DEEPSEEK_API_KEY": "previous-model-fixture"}
            assert os.environ["DEEPSEEK_API_KEY"] == "host-drift"
            runner.assert_not_called()

    def test_empty_explicit_value_refuses_first_launch_when_required(self):
        contract = self.contract()
        with mock.patch.dict(os.environ, {"DEEPSEEK_API_KEY": ""}, clear=True), contextlib.redirect_stderr(io.StringIO()):
            assert dev.existing_runtime_environment(self.args(), contract, self.current(contract)) is None
            with pytest.raises(SystemExit):
                dev.check_environment(contract)

    def test_new_instance_and_different_source_never_borrow_existing_values(self):
        contract = self.contract()
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(dev, "run") as runner, \
                contextlib.redirect_stderr(io.StringIO()):
            assert dev.existing_runtime_environment(self.args(), contract, None) is None
            other = dict(contract, source_id="business:another-agent")
            with pytest.raises(SystemExit):
                dev.existing_runtime_environment(self.args(), other, self.current(contract))
            runner.assert_not_called()

    @pytest.mark.parametrize("problem", ["permissions", "missing", "format"])
    def test_invalid_runtime_secret_fails_without_printing_values(self, tmp_path, problem):
        contract = self.contract()
        current = self.configured(contract, tmp_path / "existing")
        secret = current[0] / dev.RUNTIME_ENV_SECRET_FILE
        if problem == "permissions":
            secret.chmod(0o644)
        elif problem == "missing":
            secret.unlink()
        else:
            secret.write_text("fixture-sensitive-detail")
        stderr = io.StringIO()
        with mock.patch.object(dev, "run") as runner, contextlib.redirect_stderr(stderr), pytest.raises(SystemExit):
            dev.existing_runtime_environment(self.args(), contract, current)
        assert "fixture-sensitive-detail" not in stderr.getvalue()
        runner.assert_not_called()

    def test_replace_restores_before_preflight_and_only_keeps_names_in_state(self):
        contract = self.contract()
        image = {"image_tag": IMAGE_TAG, "image_id": "sha256:" + "1" * 64,
                 "image_ref": "sha256:" + "1" * 64,
                 "image_build_fingerprint": "sha256:" + "2" * 64, "platform": "linux/amd64"}
        order, passed_environments = [], []

        def run(command, **options):
            if command[:2] == ["docker", "image"]:
                return subprocess.CompletedProcess(command, 0, "", "")
            if "--dependencies" in command:
                return subprocess.CompletedProcess(command, 0, '{"status":"ready"}', "")
            if command[:3] == [dev.NODE_EXECUTABLE, str(ADAPTER / "harness-runtime.mts"), "--private-files"]:
                return subprocess.CompletedProcess(command, 0, "[]", "")
            if "--managed-web" in command:
                passed_environments.append(options["env"])
            if command[0] in {"node", dev.NODE_EXECUTABLE}:
                return subprocess.CompletedProcess(command, 0, command[-1] + "\n", "")
            passed_environments.append(options["env"])
            return subprocess.CompletedProcess(command, 0, "", "")

        def preflight(_args, prepared):
            order.append("preflight")
            assert prepared["runtime_environment_values"]["DEEPSEEK_API_KEY"] == "previous-model-fixture"
            assert prepared["runtime_environment_values"]["THREAT_ANALYSIS_MCP_TOKEN"] == "previous-group-fixture"
            assert "UNDECLARED_VALUE" not in prepared["runtime_environment_values"]

        stdout, stderr = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(dev, "STATE_ROOT", Path(directory)), \
                mock.patch.dict(os.environ, {"DEEPSEEK_API_KEY": "explicit-model-fixture"}, clear=True), \
                mock.patch.object(dev, "prepare_up", return_value=(contract, self.configured(contract, Path(directory) / "environment-probe"))), \
                mock.patch.object(dev, "validate_image_identity", return_value=image), \
                mock.patch.object(dev, "preflight_new_instance", side_effect=preflight), \
                mock.patch.object(dev, "migrate_existing_instance", side_effect=lambda *_: order.append("stop")), \
                mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "run", side_effect=run), \
                mock.patch.object(dev, "wait_for_instance_listener", return_value=True), \
                mock.patch.object(dev, "wait_for_service", return_value=[{"name": "environment-probe", "service": "dsh", "state": "running"}]), \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            dev.command_up(self.args())
            assert (order) == (["preflight", "stop"])
            assert (len(passed_environments)) == (1)
            assert all("DEEPSEEK_API_KEY" not in value and "THREAT_ANALYSIS_MCP_TOKEN" not in value
                       for value in passed_environments)
            saved = Path(directory) / "environment-probe"
            secret = saved / dev.RUNTIME_ENV_SECRET_FILE
            assert secret.stat().st_mode & 0o777 == 0o600
            assert json.loads(secret.read_text())["DEEPSEEK_API_KEY"] == "previous-model-fixture"
            assert json.loads(secret.read_text())["THREAT_ANALYSIS_MCP_TOKEN"] == "previous-group-fixture"
            persisted = "\n".join(path.read_text() for path in saved.iterdir() if path.is_file() and path != secret)
            assert ("THREAT_ANALYSIS_MCP_TOKEN") in (persisted)
            for marker in ["previous-model-fixture", "explicit-model-fixture", "previous-group-fixture", "unrelated-fixture"]:
                assert (marker) not in (persisted + stdout.getvalue() + stderr.getvalue())
            assert ("THREAT_ANALYSIS_MCP_TOKEN") not in (os.environ)
            assert (os.environ["DEEPSEEK_API_KEY"]) == ("explicit-model-fixture")

    def test_missing_required_environment_does_not_reach_stop_or_state_write(self):
        contract = self.contract()
        with mock.patch.dict(os.environ, {}, clear=True), \
                mock.patch.object(dev, "prepare_up", return_value=(contract, self.current(contract))), \
                mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 1, "", "")), \
                mock.patch.object(dev, "preflight_new_instance") as preflight, \
                mock.patch.object(dev, "migrate_existing_instance") as stop, \
                mock.patch.object(dev, "write_instance") as write, contextlib.redirect_stderr(io.StringIO()):
            with pytest.raises(SystemExit):
                dev.command_up(self.args())
            preflight.assert_not_called()
            stop.assert_not_called()
            write.assert_not_called()


class TestUpCommandState:
    """`up` 必须核对服务真的在运行，而不是只看 `docker compose up -d` 的退出码。"""

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)
        observer = mock.patch.object(dev, "prepare_load_expectation", return_value=None)
        observer.start()
        self.pytest_request.addfinalizer(observer.stop)
        self._temp = tempfile.TemporaryDirectory()
        dev.STATE_ROOT = Path(self._temp.name)
        selected = {"provider": "deepseek-official", "model": "deepseek-flash"}
        policy = dev._model_policy({"agent_id": "security-operations-expert", "allowed": [selected],
                                    "default": selected}, "security-operations-expert",
                                   source="business-config", manifest_sha256=None)
        self._policy_reader = mock.patch.object(dev, "read_model_policy", return_value=policy)
        self._policy_reader.start()
        self._policy_check = mock.patch.object(dev, "assert_model_policy_current")
        self._policy_check.start()
        self._image_identity = mock.patch.object(dev, "validate_image_identity", return_value={
            "image_tag": IMAGE_TAG,
            "image_id": "sha256:" + "1" * 64,
            "image_ref": "sha256:" + "1" * 64,
            "image_build_fingerprint": "sha256:" + "2" * 64,
            "platform": "linux/amd64",
        })
        self._image_identity.start()

    def teardown_method(self):
        self._image_identity.stop()
        self._policy_check.stop()
        self._policy_reader.stop()
        self._temp.cleanup()

    def args(self, **overrides):
        base = dict(source="business:security-operations-expert",
                    mode="verification", name="up-probe", port=3212,
                    allow_missing_env=False, replace=False)
        base.update(overrides)
        return types.SimpleNamespace(**base)

    def runtime_command(self, command, **_options):
        if "--dependencies" in command:
            return subprocess.CompletedProcess(command, 0, '{"status":"ready"}', "")
        private_files = command[:3] == [dev.NODE_EXECUTABLE, str(ADAPTER / "harness-runtime.mts"), "--private-files"]
        return subprocess.CompletedProcess(command, 0, "[]" if private_files else "", "")

    def test_up_reports_failure_when_dsh_service_is_not_running(self):
        exited = subprocess.CompletedProcess(
            [], 0,
            stdout="abc123\texited\tExited (1) 2 seconds ago\tdsh-dev-up-probe-dsh-1\tdsh\n", stderr="")
        stdout, stderr = io.StringIO(), io.StringIO()
        with mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "check_environment"), \
                mock.patch.object(dev, "compose_env", return_value={}), \
                mock.patch.object(dev, "run", side_effect=self.runtime_command), \
                mock.patch.object(dev, "wait_for_instance_listener", return_value=True), \
                mock.patch.object(dev, "wait_for_service", return_value=[{
                    "id": "abc123", "state": "exited", "status": "Exited (1)",
                    "name": "up-probe", "service": "dsh"}]), \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args())
        assert (stdout.getvalue()) == ("")
        assert ('"dsh_running": false') in (stderr.getvalue())
        assert ("没有进入运行状态") in (stderr.getvalue())

    def test_up_reports_running_service(self):
        running = subprocess.CompletedProcess(
            [], 0,
            stdout="abc123\trunning\tUp 3 seconds\tdsh-dev-up-probe-dsh-1\tdsh\n"
                   "def456\texited\tExited (0) 3 seconds ago\tdsh-dev-up-probe-home-init-1\thome-init\n",
            stderr="")
        stdout = io.StringIO()
        with mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "check_environment"), \
                mock.patch.object(dev, "compose_env", return_value={}), \
                mock.patch.object(dev, "run", side_effect=self.runtime_command), \
                mock.patch.object(dev, "wait_for_instance_listener", return_value=True), \
                mock.patch.object(dev, "wait_for_service", return_value=[
                    {"id": "abc123", "state": "running", "status": "Up 3 seconds",
                     "name": "up-probe", "service": "dsh"},
                    {"id": "def456", "state": "exited", "status": "Exited (0)",
                     "name": "dsh-dev-up-probe-home-init-1", "service": "home-init"}]), \
                contextlib.redirect_stdout(stdout):
            dev.command_up(self.args())
        report = json.loads(stdout.getvalue())
        assert (report["dsh_running"]) is (True)
        assert report["container_name"] == "hep-workspace-fixture-up-probe-dsh"
        assert (report["containers"][0]["name"]) == ("up-probe")
        assert ([item["service"] for item in report["containers"]]) == (["dsh", "home-init"])

    @pytest.mark.parametrize("entry, existing_home", [
        ("https://platform.example.invalid/tenant/", False),
        (None, False),
        ("https://platform.example.invalid/tenant/", True),
    ])
    def test_up_projects_platform_group_seed_and_keeps_home(self, isolated_workspace, capsys, entry, existing_home):
        root, business = isolated_workspace
        agent, = yaml.safe_load((business / "manifest.yaml").read_text())["agents"]
        candidate = business / agent["path"]
        harness = candidate / "harness.yaml"
        declaration = yaml.safe_load(harness.read_text())
        declaration["loadable_assets"]["profile_manifest"] = "dsh/managed/web-profile.package.json"
        harness.write_text(yaml.safe_dump(declaration))
        managed = candidate / "dsh/managed"
        source_profile = managed / "web-profile.package.json"
        legacy_bundles = ["@deepseek-ai/dsh-experimental-schedule-bundle"] if existing_home else []
        source_profile.write_text(json.dumps({"dsh": {"profile": {"bundles": legacy_bundles}}}))
        seed = managed / "web-profile.seed.patch.yml"
        seed.write_text("""- insert:
  - id: mcp-session-manager
    name: file:///opt/dsh-managed/mcp-manager/index.mjs
    config:
      servers:
      - id: readonly-fixture
        enabled: true
        url: /mcp/groups/readonly-fixture/v2
        tools: {mode: selected, names: [lookup]}
      - id: historical-fixture
        enabled: true
        url: https://history.example.invalid/old/mcp/groups/historical-fixture/v2
""")
        original = seed.read_bytes()
        (root / "config/sites.json").write_text(json.dumps({"assistant": "/assistant/", "platform": "/tenant/"}))
        if entry:
            service = root / ".hep/state/platform-service"
            service.mkdir(parents=True, exist_ok=True)
            pid = os.getpid()
            birth = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()[19]
            (service / "state.json").write_text(json.dumps({"pid": pid, "birth": birth,
                "programRoot": os.environ.get("HEP_ROOT") or str(ADAPTER.parents[2]), "dataRoot": str(root),
                "phase": "running", "publicUrl": entry}))
        name = "zz-test-platform-group"
        target = dev.instance_dir(name)
        home_patch = target / "dsh-home/profiles/web/cordis.patch.yml"
        home_patch.parent.mkdir(parents=True)
        saved_home = b"# Existing operator configuration\n[]\n"
        home_profile = home_patch.with_name("package.json")
        if existing_home:
            home_patch.write_bytes(saved_home)
            home_profile.write_bytes(source_profile.read_bytes())
        calls = []
        native_run = dev.run

        def run(command, **options):
            if command[0] == dev.NODE_EXECUTABLE and "--managed-web" not in command:
                return native_run(command, **options)
            if "--managed-web" in command:
                calls.append(options["env"])
                chosen = Path(options["env"]["DSH_WEB_PROFILE_SEED_DIR_HOST"]) / seed.name
                subprocess.run([dev.NODE_EXECUTABLE, "--input-type=module", "-e",
                                "const { ensureTarget } = await import(process.argv[1]); "
                                "ensureTarget(process.argv[2], process.argv[3], false, true); "
                                "ensureTarget(process.argv[4], process.argv[5], false, false, process.argv[6]);",
                                (ADAPTER / "prepare-verification-home.mjs").as_uri(), str(home_patch), str(chosen),
                                str(home_profile), options["env"]["DSH_WEB_PROFILE_MANIFEST_HOST"],
                                str(chosen.with_name(source_profile.name))], check=True, capture_output=True, text=True)
                return subprocess.CompletedProcess(command, 0, "", "")
            return self.runtime_command(command, **options)

        with mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "check_environment"), \
                mock.patch.object(dev, "run", side_effect=run), \
                mock.patch.object(dev, "wait_for_instance_listener", return_value=True), \
                mock.patch.object(dev, "wait_for_service", return_value=[{
                    "id": "fixture", "state": "running", "name": name, "service": "dsh"}]):
            dev.command_up(self.args(name=name))
        assert json.loads(capsys.readouterr().out)["dsh_running"] is True
        manifest = json.loads((target / "instance.json").read_text())
        projection = Path(calls[0]["DSH_WEB_PROFILE_SEED_DIR_HOST"])
        assert projection == Path(manifest["web_profile_seed_directory"])
        assert projection == Path(dev.instance_compose_env(manifest)["DSH_WEB_PROFILE_SEED_DIR_HOST"])
        assert projection.is_relative_to(target)
        assert seed.read_bytes() == original
        assert (projection / source_profile.name).read_bytes() == source_profile.read_bytes()
        assert json.loads(home_profile.read_text())["dsh"]["profile"]["bundles"] == []
        assert json.loads(source_profile.read_text())["dsh"]["profile"]["bundles"] == legacy_bundles
        servers = yaml.safe_load((projection / seed.name).read_text())[0]["insert"][0]["config"]["servers"]
        assert servers[0]["tools"]["names"] == ["lookup"]
        if entry:
            assert servers[0]["url"] == entry + "mcp/groups/readonly-fixture/v2"
        else:
            assert "url" not in servers[0] and servers[0]["enabled"] is False
        assert servers[1]["url"] == "https://history.example.invalid/old/mcp/groups/historical-fixture/v2"
        assert home_patch.read_bytes() == (saved_home if existing_home else (projection / seed.name).read_bytes())

    def test_up_reports_unknown_when_state_cannot_be_queried(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "check_environment"), \
                mock.patch.object(dev, "compose_env", return_value={}), \
                mock.patch.object(dev, "run", side_effect=self.runtime_command), \
                mock.patch.object(dev, "wait_for_service", return_value=None), \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args())
        assert (stdout.getvalue()) == ("")
        assert ('"dsh_running": "unknown"') in (stderr.getvalue())


class TestBusinessLifecycleEntry:
    def test_private_runtime_files_use_instance_home_or_shared_preparation(self):
        dependency = {"source": "/dependency", "target": "/opt/dependency", "read_only": True}
        private = {"source": "/private", "target": "/var/lib/dsh/private", "read_only": True}
        contract = {"experiment_id": "VAR-example-001", "business_control": {"identity_mode": "development"}}
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(dev, "asset_dependency_mounts", return_value=[dependency]), \
                mock.patch.object(dev, "run", return_value=types.SimpleNamespace(stdout=json.dumps([private]))) as prepare:
            home_private = Path(directory) / "private"
            assert (dev.runtime_mounts(contract, private_directory=home_private)) == ([dependency, private])
            prepare.assert_called_once_with([dev.NODE_EXECUTABLE, str(dev.ADAPTER / "harness-runtime.mts"),
                                             "--private-files", str(dev.REPO), contract["experiment_id"]])
            home_private.mkdir()
            prepare.reset_mock()
            assert (dev.runtime_mounts(contract, private_directory=home_private)) == ([dependency])
            assert (dev.runtime_mounts(contract, analysis_workspace="/analysis")) == ([dependency])
            prepare.assert_not_called()

    def test_delete_checks_gateway_before_running_the_shared_business_transaction(self):
        name = "business-probe"
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(dev, "STATE_ROOT", Path(directory)):
            target = dev.instance_dir(name)
            target.mkdir()
            manifest = {"name": name, "source_id": "business:example-agent", "asset_root": str(dev.REPO),
                        "business_control": {"source_digest": "sha256:current"}}
            (target / "instance.json").write_text(json.dumps(manifest))

            def gateway(command, payload=None, **options):
                assert (target / "instance.json").is_file()
                if command[0] == "--preflight-unregister":
                    assert payload["manifest"] == manifest
                    return {}
                assert dev.pending_delete_path(name).is_file()
                return dev.delete_instance(name, manifest)

            with mock.patch.object(dev, "require_docker_registration"), \
                    mock.patch.object(dev, "project_containers", return_value=[]), \
                    mock.patch.object(dev, "home_volume", return_value=(None, False)), \
                    mock.patch.object(dev, "business_command", side_effect=gateway) as business, \
                    contextlib.redirect_stdout(io.StringIO()):
                dev.command_delete(types.SimpleNamespace(name=name))
            assert [call.args[0][0] for call in business.call_args_list] == ["--preflight-unregister", "--delete"]
            assert not target.exists()
            assert not dev.pending_delete_path(name).exists()

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_failed_restart_registers_only_the_source_actually_written(self, case_index_1):
        contract = {'agent_id': 'agent', 'source_id': 'business:source', 'business_control': {'source_digest': 'sha256:new'}}
        previous = {'business_control': {'source_digest': 'sha256:old'}}
        args = types.SimpleNamespace(name='business-probe', source='business:source', mode='eval', dry_run=False, analysis_workspace=None)
        (current, actual, registered) = tuple([((Path('/fixture'), previous), contract, True), ((Path('/fixture'), previous), {**contract, 'source_id': 'business:other'}, False), ((Path('/fixture'), previous), {**contract, 'business_control': previous['business_control']}, False), (None, contract, False)])[case_index_1]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            (path / 'instance.json').write_text(json.dumps(actual), encoding='utf-8')
            with mock.patch.object(dev, 'model_policy_start_lock', return_value=contextlib.nullcontext()), mock.patch.object(dev, 'instance_startup_lock', return_value=contextlib.nullcontext()), mock.patch.object(dev, 'prepare_up', return_value=(contract, current)), mock.patch.object(dev, 'existing_runtime_environment', return_value={}), mock.patch.object(dev, '_command_up', side_effect=SystemExit(1)), mock.patch.object(dev, 'instance_dir', return_value=path), mock.patch.object(dev, 'business_command') as business:
                with pytest.raises(SystemExit) as failed:
                    dev.command_up(args)
            assert failed.value.code == 1
            if registered:
                business.assert_called_once_with(['--register', str(dev.REPO), args.name, 'sha256:old'])
            else:
                business.assert_not_called()


class TestLegacyInstanceState:
    """旧版状态文件必须仍能停止、查询与迁移，不能把新版升级变成死循环。"""

    LEGACY_1_0 = {
        "schema_version": "1.0",
        "name": "legacy",
        "project": "dsh-dev-legacy",
        "source_id": "business:security-operations-expert",
        "source_kind": "business",
        "mode": "authoring",
        "purpose": "dev",
        "preset_default": "cordis",
        "port": 3301,
        "image_tag": IMAGE_TAG,
        "agent_id": "security-operations-expert",
        "mounts": {"workspace": "/tmp/ws", "presets": "/tmp/presets", "managed": "/tmp/managed"},
        "context_mounts": [{"key": "reference", "host": "/tmp/reference", "container": "/work/reference", "mode": "ro"}],
        "mount_modes": {"workspace": "rw", "presets": "ro", "managed": "ro"},
        "patch_overlay": "/opt/dsh-managed/x.development.patch.yml",
        "cordis_trust_accepted": True,
        "required_env_names": [],
    }

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)
        self._temp = tempfile.TemporaryDirectory()
        dev.STATE_ROOT = Path(self._temp.name)
        self._repo = mock.patch.object(dev, "REPO", Path(self._temp.name))
        self._repo.start()
        target = dev.STATE_ROOT / "legacy"
        target.mkdir(parents=True)
        (target / "compose.yaml").write_text("services: {}\n", encoding="utf-8")
        (target / "instance.json").write_text(
            json.dumps(dict(self.LEGACY_1_0, asset_root=str(dev.REPO)), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    def teardown_method(self):
        self._repo.stop()
        self._temp.cleanup()

    def test_legacy_state_builds_compose_env_without_guessing(self):
        """回归：旧状态缺少 adapter_root/managed_patch 时不报错，缺的字段交给 Compose 报。"""
        environment = dev.instance_compose_env(self.LEGACY_1_0)
        assert (environment["DSH_IMAGE_TAG"]) == (IMAGE_TAG)
        assert (environment["DSH_ADAPTER_HOST"]) == (str(ADAPTER))
        assert (environment["DSH_WORKSPACE_HOST"]) == ("/tmp/ws")
        assert (environment["DSH_REFERENCE_HOST"]) == ("/tmp/reference")
        # 记录里没有 managed_patch，就不猜一个路径出来。
        assert ("DSH_MANAGED_PATCH") not in (environment)

    def test_legacy_instance_can_be_stopped(self):
        """回归：旧状态实例必须能被 stop 停掉，否则用户会卡在"拒绝旧状态 + 端口被占"。"""
        stopped = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        empty = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        volume = subprocess.CompletedProcess([], 0, stdout="dsh-dev-legacy-home\n", stderr="")
        stdout = io.StringIO()
        with mock.patch.object(dev, "run", side_effect=[stopped, empty, volume]), \
                contextlib.redirect_stdout(stdout):
            dev.command_stop(types.SimpleNamespace(name="legacy"))
        report = json.loads(stdout.getvalue())
        assert (report["stopped"])
        assert (report["home_preserved"])

    def test_ps_marks_legacy_state_for_migration_and_keeps_listing(self):
        listed = subprocess.CompletedProcess([], 0, stdout=json.dumps({
            "projects": {"dsh-dev-legacy": [{"Name": "dsh-dev-legacy-dsh-1", "Service": "dsh", "State": "exited", "Status": "Exited (0)",
                "ConfigFiles": str(dev.STATE_ROOT / "legacy/compose.yaml"), "WorkingDir": str(dev.STATE_ROOT / "legacy")}]}, "homes": {},
        }), stderr="")
        stdout = io.StringIO()
        with mock.patch.object(dev, "run", return_value=listed), \
                contextlib.redirect_stdout(stdout):
            dev.command_ps(types.SimpleNamespace(all=True))
        instances = json.loads(stdout.getvalue())["instances"]
        assert (len(instances)) == (1)
        assert (instances[0]["state_schema"]) == ("1.0")
        assert (instances[0]["needs_migration"])
        assert (instances[0]["container_name"]) == ("dsh-dev-legacy-dsh-1")

    def test_ps_reports_broken_record_without_aborting_the_list(self):
        (dev.STATE_ROOT / "broken").mkdir()
        (dev.STATE_ROOT / "broken" / "instance.json").write_text("{not json", encoding="utf-8")
        (dev.STATE_ROOT / "wrong-root").mkdir()
        (dev.STATE_ROOT / "wrong-root" / "instance.json").write_text("[]\n", encoding="utf-8")
        stopped = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        listed = subprocess.CompletedProcess([], 0, stdout="not running", stderr="")
        stdout = io.StringIO()
        with mock.patch.object(dev, "run", return_value=listed), \
                contextlib.redirect_stdout(stdout):
            dev.command_ps(types.SimpleNamespace(all=True))
        instances = {item["name"]: item for item in json.loads(stdout.getvalue())["instances"]}
        assert ("broken") not in (instances)
        assert ("wrong-root") not in (instances)
        assert (json.loads(stdout.getvalue())["unowned_record_count"]) == (2)
        assert ("legacy") in (instances)


@pytest.fixture
def prepared_web_adapter(tmp_path, monkeypatch):
    adapter = tmp_path / "dsh-web"
    output = adapter / "lib"
    output.mkdir(parents=True)
    files = ["container-webserver.mjs", "container-web-app.mjs", "chunk-PREPARED.mjs"]
    manifest = output / "build.outputs.json"
    manifest.write_text(json.dumps({"schemaVersion": 1, "files": files}), encoding="utf-8")
    for name in files:
        (output / name).write_text("// 已准备的测试制品\n", encoding="utf-8")
    monkeypatch.setattr(dev, "WEB_ADAPTER", adapter)
    return output, manifest, files


@pytest.mark.parametrize("mutation, diagnostic", [
    ("manifest", "无法读取"),
    ("entry", "缺少容器入口"),
    ("duplicated", "构建清单无效"),
    ("invalid-name", "构建清单无效"),
    ("missing-chunk", "缺少构建产物 chunk-PREPARED.mjs"),
])
def test_web_preflight_refuses_incomplete_prepared_outputs(prepared_web_adapter, mutation, diagnostic,
                                                           monkeypatch, capsys):
    output, manifest, files = prepared_web_adapter
    if mutation == "manifest":
        manifest.unlink()
    elif mutation == "missing-chunk":
        (output / files[-1]).unlink()
    else:
        changed = {"entry": files[1:], "duplicated": files + files[:1], "invalid-name": files + ["chunk.json"]}
        manifest.write_text(json.dumps({"schemaVersion": 1, "files": changed[mutation]}), encoding="utf-8")
    commands = mock.Mock()
    monkeypatch.setattr(dev, "run", commands)

    with pytest.raises(SystemExit):
        dev.preflight_new_instance(types.SimpleNamespace(), {})

    commands.assert_not_called()
    message = capsys.readouterr().err
    assert diagnostic in message
    assert "platform/hep platform prepare" in message


def test_analysis_preflight_checks_prepared_web_without_building(prepared_web_adapter, tmp_path, monkeypatch):
    output, _, _ = prepared_web_adapter
    original = {file.name: file.read_bytes() for file in output.iterdir()}
    model = tmp_path / "model-runtime.js"
    model.write_text("// 测试模型插件\n", encoding="utf-8")
    monkeypatch.setattr(dev, "MODEL_RUNTIME_HOST", model)
    monkeypatch.setattr(dev, "existing_instance", lambda _name: None)
    monkeypatch.setattr(dev, "selected_home_directory", lambda *args, **kwargs: None)
    monkeypatch.setattr(dev, "current_web_base_path", lambda: "/assistant/")
    monkeypatch.setattr(dev, "workspace_id", lambda _root: None)
    monkeypatch.setattr(dev, "project_name", dev.legacy_project_name)
    monkeypatch.setattr(dev, "instance_dir", lambda name: tmp_path / name)
    monkeypatch.setattr(dev, "runtime_env_names", lambda *args: [])
    monkeypatch.setattr(dev, "runtime_mounts", lambda *args: [])
    monkeypatch.setattr(dev, "compose_env", lambda *args, **kwargs: {})
    monkeypatch.setattr(dev, "model_policy_patch", lambda *args, **kwargs: "[]")
    commands = mock.Mock()
    monkeypatch.setattr(dev, "run", commands)

    args = types.SimpleNamespace(name="zz-test-web-preflight", mode="verification", port=18501, analysis_workspace=str(tmp_path))
    dev.preflight_new_instance(args, {"image": {}, "agent_id": "fixture", "model_policy": {}})

    commands.assert_called_once()
    command, = commands.call_args.args
    assert command[-2:] == ["config", "--quiet"]
    assert {file.name: file.read_bytes() for file in output.iterdir()} == original


class TestUpPortOwnership:
    """端口归属决定出路：本实例自身占用可重载，其他占用者只能换端口。"""

    @pytest.fixture(autouse=True)
    def setup(self, request, monkeypatch):
        self.pytest_request = request
        isolate_registration_guard(self)
        # 端口归属用例预置 Docker 名称检查通过，隔离启动后的镜像引用维护。
        monkeypatch.setattr(dev, "require_unused_docker_name", mock.Mock())
        monkeypatch.setattr(dev, "warn_runtime_image_references", mock.Mock())
        observer = mock.patch.object(dev, "prepare_load_expectation", return_value=None)
        observer.start()
        self.pytest_request.addfinalizer(observer.stop)
        self._temp = tempfile.TemporaryDirectory()
        dev.STATE_ROOT = Path(self._temp.name)
        self._managed = Path(self._temp.name) / "managed"
        self._managed.mkdir()
        (self._managed / "security-operations-expert.patch.yml").write_text(
            "- id: agent-default-model\n  config:\n    provider: local-qwen\n    model: Qwen3.8-27B\n"
            "- id: llm-pi-ai\n  config:\n    providers:\n      local-qwen:\n"
            "        models:\n          - id: Qwen3.8-27B\n",
            encoding="utf-8",
        )
        # 本组只验证端口与重载顺序，使用已登记的实例模型，避免依赖数据根的模型设置。
        self._model_policy = dev._model_policy({
            "agent_id": "security-operations-expert",
            "allowed": [{"provider": "local-qwen", "model": "Qwen3.8-27B"}],
            "default": {"provider": "local-qwen", "model": "Qwen3.8-27B"},
        }, "security-operations-expert", source="business-config", manifest_sha256=None)
        self._policy_reader = mock.patch.object(dev, "read_model_policy", return_value=self._model_policy)
        self._policy_reader.start()
        self._policy_check = mock.patch.object(dev, "assert_model_policy_current")
        self._policy_check.start()
        self._image_identity = mock.patch.object(dev, "validate_image_identity", return_value={
            "image_tag": IMAGE_TAG,
            "image_id": "sha256:" + "1" * 64,
            "image_ref": "sha256:" + "1" * 64,
            "image_build_fingerprint": "sha256:" + "2" * 64,
            "platform": "linux/amd64",
        })
        self._image_identity.start()

    def teardown_method(self):
        self._image_identity.stop()
        self._policy_check.stop()
        self._policy_reader.stop()
        self._temp.cleanup()

    def contract(self):
        return {
            "source_id": "business:security-operations-expert",
            "source_kind": "business",
            "agent_id": "security-operations-expert",
            "preset_id": "security-operations-expert",
            "workspace": "/tmp/ws", "presets": "/tmp/presets", "managed": str(self._managed),
            "patch": "/opt/dsh-managed/security-operations-expert.patch.yml",
            "required_env_names": [],
            "image": {"local_image_tag": IMAGE_TAG},
        }

    def args(self, **overrides):
        base = dict(source="business:security-operations-expert", mode="verification",
                    name="probe", port=3302, allow_missing_env=True,
                    replace=False)
        base.update(overrides)
        return types.SimpleNamespace(**base)

    def write_existing(self, name="probe", **overrides):
        dev.STATE_ROOT.mkdir(parents=True, exist_ok=True)
        target = dev.STATE_ROOT / name
        target.mkdir(exist_ok=True)
        manifest = dict(self.contract(), schema_version="1.2", name=name, asset_root=str(dev.REPO),
                        project=dev.project_name(name), mode="verification", purpose="eval",
                        target_preset="security-operations-expert", port=3302,
                        image_tag=IMAGE_TAG,
                        adapter_root=str(ADAPTER),
                        managed_patch="/opt/dsh-managed/security-operations-expert.patch.yml",
                        model_policy={"default": {"provider": "local-qwen", "model": "Qwen3.8-27B"}},
                        mounts={"workspace": "/tmp/ws", "presets": "/tmp/presets", "managed": "/tmp/managed"},
                        context_mounts=[], patch_overlay=None)
        manifest.update(overrides)
        (target / "instance.json").write_text(json.dumps(manifest), encoding="utf-8")

    def test_dry_run_generates_name_and_port_without_starting(self):
        args = self.args(name=None, port=None, dry_run=True)
        stdout = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "preflight_new_instance") as preflight, \
                mock.patch.object(dev, "write_instance") as writer, \
                mock.patch.object(dev, "run") as runner, \
                contextlib.redirect_stdout(stdout):
            dev.command_up(args)
        plan = json.loads(stdout.getvalue())
        assert (plan["name"]) == ("security-operations-expert-eval")
        assert plan["container_name"] == "hep-workspace-fixture-security-operations-expert-eval-dsh"
        assert (plan["port"]) == (18500)
        assert (plan["listen_host"]) == ("0.0.0.0")
        for flag in ("lan_access", "unsafe_no_auth", "skip_testing_notice"):
            assert (plan[flag])
        preflight.assert_not_called()
        writer.assert_not_called()
        runner.assert_not_called()

    def test_auto_port_skips_instance_records_and_listeners(self):
        self.write_existing(port=18500)
        with mock.patch.object(dev, "port_in_use", side_effect=lambda port: port == 18501):
            assert (dev.first_available_port("new-probe")) == (18502)

    def test_auto_port_stays_within_business_instance_range(self):
        with mock.patch.object(dev, "instance_port_range", return_value=(28998, 28999)), \
             mock.patch.object(dev, "reserved_instance_ports", return_value={28998}), \
             mock.patch.object(dev, "port_in_use", return_value=True):
            with pytest.raises(SystemExit):
                dev.first_available_port("new-probe")

    def test_existing_default_name_reuses_recorded_port(self):
        name = "security-operations-expert-eval"
        self.write_existing(name=name, port=3090)
        args = self.args(name=None, port=None)
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "port_in_use") as probe:
            _, current = dev.prepare_up(args)
        assert (current) is not None
        assert (args.name) == (name)
        assert (args.port) == (3090)
        probe.assert_not_called()

    def test_pending_business_start_restores_recorded_modes_and_preserves_session_home(self):
        home = dev.STATE_ROOT / "probe/dsh-home"
        home.mkdir(parents=True)
        session = home / "session.v4.jsonl"
        session.write_text("retained-session-bytes", encoding="utf-8")
        self.write_existing(business_control={"runtime_generation": "generation", "access_mode": "anonymous", "identity_mode": "development"}, home_directory=str(home))
        helper = mock.Mock(return_value={"assetRoot": str(dev.REPO), "sourceDigest": "sha256:fixed", "development": True, "accessMode": "anonymous", "registered": False})
        with mock.patch.object(dev, "resolve", return_value=self.contract()), mock.patch.object(dev, "business_helper", helper):
            contract, current = dev.prepare_up(self.args(business_control="/fixture/launch.json"))
        assert (current) is not None
        assert (helper.call_args.args[1]["startupModes"]) == ({"access_mode": "anonymous", "identity_mode": "development"})
        assert (contract["business_control"]["access_mode"]) == ("anonymous")
        assert (contract["business_control"]["identity_mode"]) == ("development")
        assert (session.read_text(encoding="utf-8")) == ("retained-session-bytes")

    @pytest.mark.parametrize("binding", [{}, {"provider_bindings": {}}, {"provider_bindings": {"riskAssessment": "fixture-risk"}}])
    def test_stopped_postgres_business_instance_preserves_recorded_provider_bindings(self, binding):
        target = dev.STATE_ROOT / "probe"
        manifest = {
            **self.contract(), "name": "probe", "asset_root": str(dev.REPO), "workspace_id": dev.workspace_id(dev.REPO),
            "mode": "verification", "port": 3302, "status": "stopped", "route_ready": False, "model_policy": self._model_policy,
            "business_control": {
                "runtime_generation": "generation", "source_digest": "sha256:fixed", "access_mode": "anonymous",
                "identity_mode": "development", **binding,
            },
        }
        registry = types.SimpleNamespace(postgres=True, read=mock.Mock(return_value=manifest))

        def launch(_file, payload):
            assert payload.get("providerBindings") == binding.get("provider_bindings")
            assert ("providerBindings" in payload) == ("provider_bindings" in binding)
            return {"assetRoot": str(dev.REPO), "sourceDigest": "sha256:fixed", "development": True,
                    "accessMode": "anonymous", "registered": False,
                    **({"providerBindings": payload["providerBindings"]} if "providerBindings" in payload else {})}

        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "instance_registry", return_value=registry), \
                mock.patch.object(dev, "business_helper", side_effect=launch) as helper:
            contract, current = dev.prepare_up(self.args(business_control="/fixture/launch.json"))
            dev.render_business_instance(contract, "probe", 3302, "fixture compose")
            with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                dev.prepare_up(self.args(business_control="/fixture/launch.json", business_provider_bindings="{}"))
            assert "不能通过启动参数覆盖" in error.getvalue()
        assert current == (target, manifest)
        assert helper.call_count == 2

    def test_legacy_unregistered_business_requires_explicit_modes_and_no_home_files(self):
        home = dev.STATE_ROOT / "probe/dsh-home/profiles/web"
        home.mkdir(parents=True)
        self.write_existing(business_control={"runtime_generation": "generation"}, home_directory=str(home.parents[1]))
        helper = mock.Mock(return_value={"assetRoot": str(dev.REPO), "sourceDigest": "sha256:fixed", "development": True, "accessMode": "anonymous", "registered": False})
        with mock.patch.object(dev, "resolve", return_value=self.contract()), mock.patch.object(dev, "business_helper", helper):
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.prepare_up(self.args(business_control="/fixture/launch.json"))
            contract, _ = dev.prepare_up(self.args(business_control="/fixture/launch.json", business_access_mode="anonymous", business_identity_mode="development"))
            assert (contract["business_control"]["access_mode"]) == ("anonymous")
            retained = home / "retained-session.json"
            retained.write_text("do-not-expose-or-replace", encoding="utf-8")
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.prepare_up(self.args(business_control="/fixture/launch.json", business_access_mode="anonymous", business_identity_mode="development"))
            assert (retained.read_text(encoding="utf-8")) == ("do-not-expose-or-replace")
            for kind in ("file", "symlink"):
                name = "invalid-home-" + kind
                invalid = dev.STATE_ROOT / name / "dsh-home"
                self.write_existing(name=name, business_control={"runtime_generation": "generation"}, home_directory=str(invalid))
                if kind == "file":
                    invalid.write_text("retained-home-file", encoding="utf-8")
                else:
                    invalid.symlink_to(self._managed, target_is_directory=True)
                with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                    dev.prepare_up(self.args(name=name, business_control="/fixture/launch.json", business_access_mode="anonymous", business_identity_mode="development"))
                assert (invalid.is_symlink() if kind == "symlink" else invalid.read_text(encoding="utf-8") == "retained-home-file")

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_anonymous_home_and_source_updates_do_not_depend_on_publication(self, case_index_1):
        phase = tuple(('development', 'published'))[case_index_1]
        name = 'anonymous-' + phase
        home = dev.STATE_ROOT / name / 'dsh-home'
        home.mkdir(parents=True)
        session = home / 'session.v4.jsonl'
        session.write_text('retained-session', encoding='utf-8')
        launch = {'assetRoot': str(dev.REPO), 'sourceDigest': 'sha256:new', 'development': phase == 'development', 'accessMode': 'anonymous', 'registered': True}
        args = self.args(name=name, business_control='/fixture/launch.json')
        with mock.patch.object(dev, 'resolve', side_effect=lambda *a, **kw: self.contract()), mock.patch.object(dev, 'business_helper', return_value=launch):
            (contract, _) = dev.prepare_up(args)
            assert contract['business_control']['identity_mode'] == phase
            self.write_existing(name=name, business_control={'source_digest': 'sha256:old', 'runtime_generation': 'generation'})
            (contract, _) = dev.prepare_up(args)
            assert contract['business_control']['source_digest'] == 'sha256:new'
            assert session.read_text(encoding='utf-8') == 'retained-session'
            if phase == 'published':
                launch['accessMode'] = 'authenticated'
                with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                    dev.prepare_up(args)

    def test_direct_start_rejects_unprojected_business_default_before_port_selection(self):
        selected = {"provider": "xiaomi-token-plan-cn", "model": "MiMo-V2.6-Flash"}
        policy = dev._model_policy({"agent_id": "security-operations-expert", "allowed": [selected],
                                    "default": selected}, "security-operations-expert",
                                   source="business-config", manifest_sha256=None)
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "read_model_policy", return_value=policy), \
                mock.patch.object(dev, "port_in_use") as probe, \
                contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.prepare_up(self.args(port=None))
        assert ("--model-policy") in (error.getvalue())
        probe.assert_not_called()

    def test_existing_instance_without_registered_default_requires_explicit_selection(self):
        self.write_existing(model_policy=None)
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.prepare_up(self.args())
        assert ("未登记默认模型") in (error.getvalue())
        with mock.patch.object(dev, "resolve", return_value=self.contract()):
            contract, _ = dev.prepare_up(self.args(model_policy="/tmp/explicit-policy.json"))
        assert (contract["model_policy"]["default"]["model"]) == ("Qwen3.8-27B")
        without_default = dict(self._model_policy, default=None)
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "read_model_policy", return_value=without_default), \
                contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.prepare_up(self.args(model_policy="/tmp/empty-policy.json"))
        assert ("必须包含显式选择") in (error.getvalue())

    def test_platform_managed_instance_requires_current_policy_for_direct_restart(self):
        self.write_existing(model_policy={
            "source": "platform", "default": {"provider": "local-qwen", "model": "Qwen3.8-27B"}
        })
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.prepare_up(self.args(replace=True))
        assert ("请从平台实例管理启动") in (error.getvalue())
        with mock.patch.object(dev, "resolve", return_value=self.contract()):
            contract, _ = dev.prepare_up(self.args(replace=True, model_policy="/tmp/current-policy.json"))
        assert (contract["model_policy"]["default"]["model"]) == ("Qwen3.8-27B")

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_old_business_instances_apply_uniform_access_without_replace(self, case_index_1):
        for replace in (False, True):
            old_flags = tuple(({}, dict(lan_access=False, unsafe_no_auth=False, skip_testing_notice=False)))[case_index_1]
            self.write_existing(**old_flags)
            args = self.args(port=None, replace=replace, lan_access=False, unsafe_no_auth=False, skip_testing_notice=False)
            with mock.patch.object(dev, 'resolve', return_value=self.contract()):
                (_, current) = dev.prepare_up(args)
            assert current is not None
            assert args.port == 3302
            for flag in ('lan_access', 'unsafe_no_auth', 'skip_testing_notice'):
                assert getattr(args, flag)
            assert json.loads((current[0] / 'instance.json').read_text()) == current[1]

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_analysis_worker_keeps_internal_access_and_rejects_public_flags(self, case_index_1):
        workspace = '/tmp/analysis-run'
        with mock.patch.object(dev, 'validate_analysis_workspace', return_value=workspace), mock.patch.object(dev, 'resolve', return_value=self.contract()):
            args = self.args(name='new-analysis', analysis_workspace=workspace)
            dev.prepare_up(args)
            for flag in ('lan_access', 'unsafe_no_auth', 'skip_testing_notice'):
                assert not getattr(args, flag)
            flag = tuple(('lan_access', 'unsafe_no_auth'))[case_index_1]
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.prepare_up(self.args(analysis_workspace=workspace, **{flag: True}))

    @pytest.mark.parametrize("staged", (False, True))
    def test_registered_analysis_restarts_with_its_current_run_mount(self, staged, tmp_path):
        run_root = dev.workspace_local_path(dev.REPO, "evaluation-staging") if staged else dev.REPO / "evolution/runs"
        workspace = run_root / "run-00000000-0000-4000-8000-000000000000"
        workspace.mkdir(parents=True)
        previous = tmp_path / "recorded-data-root"
        previous.symlink_to(dev.REPO, target_is_directory=True)
        descriptor = dev.REPO / "workspace.json"
        identity = json.loads(descriptor.read_text())
        identity["legacyRoots"] = [str(previous)]
        descriptor.write_text(json.dumps(identity))
        for mount in (workspace, previous / workspace.relative_to(dev.REPO)):
            self.write_existing(mounts={"analysis_workspace": str(mount)})
            with mock.patch.object(dev, "resolve", return_value=self.contract()):
                args = self.args(analysis_workspace=str(mount), replace=True)
                contract, current = dev.prepare_up(args)
            assert current[1]["mounts"]["analysis_workspace"] == args.analysis_workspace == str(mount)
            assert contract["model_policy"]["source"] == "analysis-runtime"
            assert not args.lan_access and not args.unsafe_no_auth
        (workspace / "alias").symlink_to("missing")
        with pytest.raises(SystemExit):
            dev.validate_analysis_workspace(str(previous / workspace.relative_to(dev.REPO)), repo=dev.REPO)

    def test_auto_port_race_fails_without_silent_reselection(self):
        args = self.args(name="new-probe", port=None)
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "port_in_use", side_effect=[False, True]), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "running_instance_service", return_value=None), \
                mock.patch.object(dev, "write_instance") as writer, \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(args)
        assert "端口 18500 已被占用" in stderr.getvalue()
        assert (args.port) == (18500)
        assert (stdout.getvalue()) == ("")
        writer.assert_not_called()

    def test_own_instance_holding_the_port_gets_an_actionable_error(self):
        self.write_existing()
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "port_in_use", return_value=True), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "running_instance_service", return_value="dsh"), \
                mock.patch.object(dev, "write_instance") as writer, \
                contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args())
        message = stderr.getvalue()
        assert ("--replace") in (message)
        assert ("stop") in (message)
        writer.assert_not_called()

    def test_other_holder_keeps_the_plain_port_error(self):
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "port_in_use", return_value=True), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "running_instance_service", return_value=None), \
                contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args())
        assert ("已被占用") in (stderr.getvalue())

    def test_explicit_port_reserved_by_stopped_dsh_fails_before_stopping_or_writing(self):
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "docker_reserved_instance_ports", return_value={3302}), \
                mock.patch.object(dev, "preflight_new_instance") as preflight, \
                mock.patch.object(dev, "stop_instance") as stopper, \
                mock.patch.object(dev, "write_instance") as writer, contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args())
        assert "其它 DSH 实例保留" in stderr.getvalue()
        preflight.assert_not_called(); stopper.assert_not_called(); writer.assert_not_called()

    def test_replace_rejects_mode_conflict_before_stopping(self):
        self.write_existing(mode="verification")
        stopper = mock.Mock()
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "stop_instance", stopper), \
                mock.patch.object(dev, "preflight_new_instance") as preflight, \
                contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args(replace=True, mode="unsupported"))
        assert ("来源/模式不同") in (stderr.getvalue())
        stopper.assert_not_called()
        preflight.assert_not_called()

    def test_replace_rejects_source_conflict_before_stopping(self):
        self.write_existing()
        other = dict(self.contract(), source_id="business:other-agent")
        stopper = mock.Mock()
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=other), \
                mock.patch.object(dev, "stop_instance", stopper), \
                mock.patch.object(dev, "preflight_new_instance") as preflight, \
                contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args(replace=True, source="business:other-agent"))
        assert ("来源/模式不同") in (stderr.getvalue())
        stopper.assert_not_called()
        preflight.assert_not_called()

    def test_replace_preflights_new_config_before_stopping(self):
        self.write_existing()
        order = []
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "preflight_new_instance", side_effect=lambda *_: order.append("preflight")), \
                mock.patch.object(dev, "migrate_existing_instance",
                                  side_effect=lambda *_: order.append("stop") or {"previous_state_schema": "1.2"}), \
                mock.patch.object(dev, "port_in_use", side_effect=SystemExit):
            with pytest.raises(SystemExit):
                dev.command_up(self.args(replace=True))
        assert (order) == (["preflight", "stop"])

    @pytest.mark.parametrize("digest_error", ["缺失", "摘要不符"])
    def test_replace_rejects_unavailable_managed_artifact_before_stopping(self, digest_error):
        data = Path(self._temp.name) / "artifact-data"
        candidate = Path(self._temp.name) / "fixed-harness"
        managed = candidate / "dsh/managed"
        assets = managed / "assets"
        assets.mkdir(parents=True)
        patch = Path(self.contract()["patch"]).name
        shutil.copyfile(self._managed / patch, managed / patch)
        digest = hashlib.sha256(b"fixed object").hexdigest()
        (assets / "SHA256SUMS").write_text(f"{digest}  fixture.wasm\n", encoding="utf-8")
        (managed / "artifacts.json").write_text(json.dumps({"schemaVersion": 1,
            "groups": [{"checksums": "dsh/managed/assets/SHA256SUMS", "files": ["fixture.wasm"]}]}), encoding="utf-8")
        data.mkdir()
        if digest_error == "摘要不符":
            stored = data / ".hep/state/artifacts/business-assets" / digest
            stored.parent.mkdir(parents=True)
            stored.write_bytes(b"damaged object")
        contract = dict(self.contract(), candidate_source_root=str(candidate), managed=str(managed), asset_root=str(data))
        stderr = io.StringIO()
        with mock.patch.object(dev, "REPO", data), mock.patch.object(dev, "resolve", return_value=contract), \
                mock.patch.object(dev, "stop_instance") as stop, mock.patch.object(dev, "write_instance") as write, \
                contextlib.redirect_stderr(stderr):
            self.write_existing()
            registration = dev.STATE_ROOT / "probe/instance.json"
            previous = registration.read_bytes()
            with pytest.raises(SystemExit):
                dev.command_up(self.args(replace=True))
            assert registration.read_bytes() == previous
        assert f"业务制品{digest_error}" in stderr.getvalue()
        assert not (data / ".hep/state/business-sources/managed-projections").exists()
        stop.assert_not_called()
        write.assert_not_called()

    def test_invalid_candidate_stops_before_instance_writes_and_stop(self):
        self.write_existing()
        with mock.patch.object(dev, "resolve", side_effect=ValueError('{"code":"candidate_assets_invalid","path":"dsh/workspace/.env"}')), \
                mock.patch.object(dev, "migrate_existing_instance") as stopper, \
                mock.patch.object(dev, "write_instance") as writer:
            with pytest.raises(ValueError, match="candidate_assets_invalid"):
                dev.command_up(self.args(replace=True))
        stopper.assert_not_called()
        writer.assert_not_called()

    def test_replace_rejects_unprepared_managed_build_before_stopping(self):
        candidate = Path(self._temp.name) / "build-harness"
        managed = candidate / "dsh/managed"
        plugin = managed / "fixture-plugin"
        plugin.mkdir(parents=True)
        patch = Path(self.contract()["patch"]).name
        shutil.copyfile(self._managed / patch, managed / patch)
        (plugin / "package-lock.json").write_text("{}", encoding="utf-8")
        (plugin / "package.json").write_text(json.dumps({"scripts": {"build": "node build.mjs"}, "hep": {"build": {
            "inputs": ["package.json", "package-lock.json"], "outputs": ["lib/client.js"],
        }}}), encoding="utf-8")
        data = Path(self._temp.name) / "build-data"
        data.mkdir()
        contract = dict(self.contract(), candidate_source_root=str(candidate), managed=str(managed), asset_root=str(data),
                        source_ref="git:" + "a" * 40)
        stderr = io.StringIO()
        with mock.patch.object(dev, "REPO", data), mock.patch.object(dev, "resolve", return_value=contract), \
                mock.patch.object(dev, "stop_instance") as stop, mock.patch.object(dev, "write_instance") as write, \
                contextlib.redirect_stderr(stderr):
            self.write_existing()
            registration = dev.STATE_ROOT / "probe/instance.json"
            previous = registration.read_bytes()
            with pytest.raises(SystemExit):
                dev.command_up(self.args(replace=True))
        assert "托管业务插件构建产物尚未准备" in stderr.getvalue()
        assert registration.read_bytes() == previous
        assert not (data / ".hep/state/business-sources/managed-projections").exists()
        stop.assert_not_called()
        write.assert_not_called()

    def test_replace_stops_own_instance_before_starting(self):
        self.write_existing()
        order = []
        stdout = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "migrate_existing_instance",
                                  side_effect=lambda *_: order.append("stop") or {
                                      "previous_state_schema": "1.2", "stop": {"stopped": True}}), \
                mock.patch.object(dev, "port_in_use", return_value=False), \
                mock.patch.object(dev, "preflight_new_instance"), \
                mock.patch.object(dev, "write_instance",
                                  side_effect=lambda *a, **k: order.append("write") or dev.STATE_ROOT / "probe"), \
                mock.patch.object(dev, "compose_env", return_value={}), \
                mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, stdout="", stderr="")), \
                mock.patch.object(dev, "wait_for_instance_listener", return_value=True), \
                mock.patch.object(dev, "wait_for_service", return_value=[{
                    "id": "abc", "state": "running", "status": "Up", "name": "x-dsh-1", "service": "dsh"}]), \
                contextlib.redirect_stdout(stdout):
            dev.command_up(self.args(replace=True))
        assert (order) == (["stop", "write"])
        report = json.loads(stdout.getvalue())
        assert (report["replaced"]) == ({
            "previous_state_schema": "1.2", "stop": {"stopped": True}})
        assert (report["session_preset"]) == ("security-operations-expert")
        assert (report["target_preset"]) == ("security-operations-expert")

    def test_replace_refuses_to_change_the_recorded_port(self):
        self.write_existing(port=3399)
        stderr = io.StringIO()
        with mock.patch.object(dev, "resolve", return_value=self.contract()), \
                mock.patch.object(dev, "stop_instance") as stopper, \
                contextlib.redirect_stderr(stderr):
            with pytest.raises(SystemExit):
                dev.command_up(self.args(replace=True, port=3302))
        assert ("不得改端口") in (stderr.getvalue())
        stopper.assert_not_called()

    def test_replace_result_nests_stop_report(self):
        self.write_existing()
        stopped = {"name": "probe", "stopped": True, "home_preserved": True}
        with mock.patch.object(dev, "stop_instance", return_value=stopped):
            result = dev.migrate_existing_instance(self.args(replace=True), self.contract())
        assert (result) == ({"previous_state_schema": "1.2", "stop": stopped})


class TestCliSurface:
    def test_root_help_lists_init_and_not_plan(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "dsh-dev"), "--help"],
            capture_output=True, text=True, check=False, timeout=60)
        assert (completed.returncode) == (0), completed.stderr
        assert ("init") in (completed.stdout)
        assert ("  plan") not in (completed.stdout)

    def test_source_help_lists_only_supported_selectors(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "dsh-dev"), "up", "--help"],
            capture_output=True, text=True, check=False, timeout=60)
        assert (completed.returncode) == (0), completed.stderr
        assert ("business:<agent-id>") in (completed.stdout)
        assert ("snapshot:") not in (completed.stdout)
        assert ("authoring") not in (completed.stdout)
        assert ("verification") not in (completed.stdout)

    def test_plan_command_is_removed(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "dsh-dev"), "plan", "--help"],
            capture_output=True, text=True, check=False, timeout=60)
        assert (completed.returncode) == (2)
        assert ("invalid choice") in (completed.stderr)

    def test_missing_source_and_mode_list_registered_values(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "dsh-dev"), "up", "--source", "--mode"],
            capture_output=True, text=True, check=False, timeout=60)
        assert (completed.returncode) == (2)
        assert (completed.stdout) == ("")
        assert ("business:<agent-id>") in (completed.stderr)
        assert ("可用 --mode：eval") in (completed.stderr)

    def test_up_help_documents_replace(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "dsh-dev"), "up", "--help"],
            capture_output=True, text=True, check=False, timeout=60)
        assert (completed.returncode) == (0), completed.stderr
        assert ("--replace") in (completed.stdout)
        assert ("--dry-run") in (completed.stdout)
        assert ("--lan-access") in (completed.stdout)


class TestImageBuildCommand:
    def test_image_build_does_not_use_generic_command_timeout(self):
        with mock.patch.object(dev.shutil, "which", return_value="/bin/bash"), \
                mock.patch.object(dev, "run") as runner, \
                contextlib.redirect_stdout(io.StringIO()):
            dev.command_image_build(types.SimpleNamespace(source="EXP-test-001"))
        runner.assert_called_once_with(
            ["bash", str(ADAPTER / "build-image.sh"), "--source", "EXP-test-001"],
            check=True, capture=False, timeout=None)


class TestUrlCommandGuard:
    """`url` 只在交互终端或显式 --non-interactive 下输出 Token URL。"""

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)

    def call(self, args, manifest=None):
        stdout = io.StringIO()
        with mock.patch.object(
            dev, "load_instance", return_value=(Path("/tmp"), manifest or {"port": 3081})
        ), \
                contextlib.redirect_stdout(stdout):
            dev.command_url(args)
        return stdout.getvalue()

    def test_non_tty_without_flag_fails_closed(self):
        with pytest.raises(SystemExit):
            self.call(types.SimpleNamespace(name="soe-verify", non_interactive=False))

    def test_non_tty_with_flag_prints_only_current_url(self):
        logs = mock.Mock(stdout=TOKEN)
        with mock.patch.object(dev, "running_container", return_value=("cid", "2026-01-01T00:00:00Z")), \
                mock.patch.object(dev, "run", return_value=logs), \
                mock.patch.object(dev, "probe_url", return_value={"ok": True, "reason": "token(303)→cookie→root 200"}):
            printed = self.call(types.SimpleNamespace(name="soe-verify", non_interactive=True))
        assert ("http://127.0.0.1:3081/?token=secret-token-value") in (printed)

    def test_prefixed_token_url_preserves_the_instance_base_path(self):
        logs = mock.Mock(stdout=TOKEN.replace("/?token=", "/assistant/?token="))
        with mock.patch.object(dev, "running_container", return_value=("cid", "started")), \
                mock.patch.object(dev, "run", return_value=logs), \
                mock.patch.object(dev, "probe_url", return_value={"ok": True}) as probe:
            printed = self.call(
                types.SimpleNamespace(name="soe-verify", non_interactive=True),
                {"port": 3081, "web_base_path": "/assistant/"},
            )
        expected = "http://127.0.0.1:3081/assistant/?token=secret-token-value"
        assert (printed) == (expected + "\n")
        probe.assert_called_once_with(expected, 3081)
        assert (dev.extract_auth_url(TOKEN, 3081, "/assistant/")) is None

    def test_cold_start_waits_for_current_process_url(self):
        logs = [mock.Mock(stdout=""), mock.Mock(stdout=TOKEN)]
        with mock.patch.object(dev, "running_container", return_value=("cid", "2026-01-01T00:00:00Z")), \
                mock.patch.object(dev, "run", side_effect=logs), \
                mock.patch.object(dev, "probe_url", return_value={"ok": True, "reason": "token(303)→cookie→root 200"}), \
                mock.patch.object(dev.time, "sleep") as sleeper:
            printed = self.call(types.SimpleNamespace(name="soe-verify", non_interactive=True))
        assert ("http://127.0.0.1:3081/?token=secret-token-value") in (printed)
        sleeper.assert_called_once_with(1.0)

    def test_lan_web_profile_uses_token_url(self):
        logs = mock.Mock(stdout=TOKEN)
        with mock.patch.object(dev, "running_container", return_value=("cid", "2026-01-01T00:00:00Z")), \
                mock.patch.object(dev, "run", return_value=logs), \
                mock.patch.object(dev, "probe_url", return_value={"ok": True, "reason": "token→cookie→root 200"}):
            printed = self.call(
                types.SimpleNamespace(name="soe-verify", non_interactive=True),
                {"port": 3081, "lan_access": True, "profile": "web"},
            )
        assert ("?token=secret-token-value") in (printed)

    def test_legacy_password_profile_prints_non_secret_url_without_tty_flag(self):
        with mock.patch.object(dev, "running_container", return_value=("cid", "started")), \
                mock.patch.object(dev, "probe_login_url",
                                  return_value={"ok": True, "reason": "root 302→login 200"}):
            printed = self.call(
                types.SimpleNamespace(name="soe-verify", non_interactive=False),
                {"port": 3154, "lan_access": True, "profile": "web-lan"},
            )
        assert (printed) == ("http://127.0.0.1:3154/\n")

    def test_no_auth_mode_prints_clean_url_without_tty_flag_or_log_token(self):
        with mock.patch.object(dev, "running_container", return_value=("cid", "started")), \
                mock.patch.object(dev, "probe_no_auth_url",
                                  return_value={"ok": True, "reason": "root 200"}), \
                mock.patch.object(dev, "run") as runner:
            printed = self.call(
                types.SimpleNamespace(name="soe-verify", non_interactive=False),
                {"port": 13181, "profile": "web", "unsafe_no_auth": True},
            )
        assert (printed) == ("http://127.0.0.1:13181/\n")
        runner.assert_not_called()

    def test_prefixed_no_auth_mode_reports_and_probes_the_site_path(self):
        with mock.patch.object(dev, "running_container", return_value=("cid", "started")), \
                mock.patch.object(dev, "probe_no_auth_url", return_value={"ok": True}) as probe:
            printed = self.call(
                types.SimpleNamespace(name="soe-verify", non_interactive=False),
                {"port": 13181, "unsafe_no_auth": True, "web_base_path": "/assistant/"},
            )
        assert (printed) == ("http://127.0.0.1:13181/assistant/\n")
        probe.assert_called_once_with(13181, "/assistant/")


class TestPortProbe:
    def test_detects_open_and_closed_port(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            assert (dev.port_in_use(port))
        assert not (dev.port_in_use(port))

    def test_detects_listener_outside_primary_loopback_address(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.2", 0))
            listener.listen()
            port = listener.getsockname()[1]
            assert (dev.port_in_use(port))
            with mock.patch.object(dev, "reserved_instance_ports", return_value=set()), \
                    mock.patch.object(dev, "instance_port_range", return_value=(port, 65535)):
                assert (dev.first_available_port("lan-probe")) > (port)

    def test_bind_errors_are_not_reported_as_an_available_port(self):
        with mock.patch.object(socket.socket, "bind", side_effect=PermissionError("test bind denied")):
            with pytest.raises(PermissionError):
                dev.port_in_use(3081)


class TestConcurrentStartup:
    def test_separate_data_roots_serialize_selection_until_socket_is_owned(self):
        """独立进程执行真实 command_up；仅 Docker/来源边界替换为实际 TCP 监听。"""
        script = r'''
import contextlib, importlib.util, io, json, socket, sys, time, types
from importlib.machinery import SourceFileLoader
from pathlib import Path
from unittest import mock
adapter, directory, name, port = sys.argv[1:]
spec = importlib.util.spec_from_loader('startup_probe', SourceFileLoader('startup_probe', str(Path(adapter) / 'dsh-dev')))
dev = importlib.util.module_from_spec(spec); spec.loader.exec_module(dev)
base = Path(directory); dev.REPO = base / name; dev.REPO.mkdir()
dev.STATE_ROOT = dev.REPO / 'instances'
dev.InstanceRegistry.postgres = False
(dev.REPO / 'config').mkdir()
(dev.REPO / 'config/sites.json').write_text(json.dumps({'assistant':'/assistant/'}))
dev.STARTUP_LOCK = base / 'startup.lock'; dev.instance_port_range = lambda: (int(port), int(port) + 1)
contract = {'source_id':'business:fixture','source_kind':'business','agent_id':'fixture',
 'preset_id':'fixture','workspace':'/tmp/ws','presets':'/tmp/presets','managed':'/tmp/managed',
 'patch':'/opt/managed/fixture.patch.yml','required_env_names':[], 'image':{'local_image_tag':'fixture'}}
selected = {'provider':'deepseek-official','model':'deepseek-flash'}
policy = dev._model_policy({'agent_id':'fixture','allowed':[selected],'default':selected},
 'fixture',source='business-config',manifest_sha256=None)
listener = None
def write_instance(name, **kwargs):
 target = dev.STATE_ROOT / name; target.mkdir(parents=True)
 (target / 'instance.json').write_text(json.dumps({'port':kwargs['port']}))
 return target
def docker(command, **kwargs):
 global listener
 if '--managed-web' in command:
  time.sleep(.25)
  listener = socket.socket(); listener.bind(('127.0.0.1', args.port)); listener.listen()
 return types.SimpleNamespace(returncode=0, stdout='', stderr='')
container = [{'id':name,'name':name,'service':'dsh','state':'running'}]
while not (base / 'go').exists(): time.sleep(.01)
args = types.SimpleNamespace(source='business:fixture', mode='verification', name=name,
 port=None, allow_missing_env=False, replace=False, startup_progress=True)
startup_log = io.StringIO()
with mock.patch.object(dev, 'resolve', return_value=contract), \
 mock.patch.object(dev, 'read_model_policy', return_value=policy), mock.patch.object(dev, 'assert_model_policy_current'), \
 mock.patch.object(dev, 'require_unused_docker_name'), mock.patch.object(dev, 'require_docker_registration'), \
 mock.patch.object(dev, 'existing_runtime_environment', return_value={}), \
 mock.patch.object(dev, 'check_environment'), mock.patch.object(dev, 'preflight_new_instance'), \
 mock.patch.object(dev, 'migrate_existing_instance', return_value=None), \
 mock.patch.object(dev, 'validate_image_identity', return_value={'image_id':'sha256:'+'1'*64, 'image_tag':'fixture', 'image_build_fingerprint':'sha256:'+'2'*64, 'platform':'linux/amd64'}), \
 mock.patch.object(dev, 'compose_env', return_value={}), mock.patch.object(dev, 'write_instance', side_effect=write_instance), \
 mock.patch.object(dev, 'run', side_effect=docker), mock.patch.object(dev, 'wait_for_service', return_value=container), \
 mock.patch.object(dev, 'load_instance', return_value=(dev.STATE_ROOT / name, {})), \
 mock.patch.object(dev, 'prepare_load_expectation', return_value=None), \
 mock.patch.object(dev, 'project_containers', return_value=container), \
 mock.patch.object(dev, 'container_owns_listener', side_effect=lambda *_, **__: listener is not None), \
 contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(startup_log):
 dev.command_up(args)
(base / (name + '.json')).write_text(json.dumps({'port':args.port, 'listener_owned': listener is not None,
 'stages': [line.removeprefix('dsh-dev startup stage: ') for line in startup_log.getvalue().splitlines()
            if line.startswith('dsh-dev startup stage: ')]}))
deadline = time.monotonic() + 5
while len(list(base.glob('*.json'))) < 2 and time.monotonic() < deadline: time.sleep(.02)
listener.close()
'''
        with tempfile.TemporaryDirectory() as directory, socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            start_port = probe.getsockname()[1]
            probe.close()
            processes = [subprocess.Popen([sys.executable, "-c", script, str(ADAPTER), directory, name, str(start_port)],
                                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                         for name in ("first", "second")]
            try:
                (Path(directory) / "go").touch()
                for process in processes:
                    output, error = process.communicate(timeout=15)
                    assert (process.returncode) == (0), error + output
                results = [json.loads((Path(directory) / (name + ".json")).read_text()) for name in ("first", "second")]
                assert (len({result["port"] for result in results})) == (2)
                assert (all(result["listener_owned"] for result in results))
                assert all(result["stages"] == ["model-policy-lock", "host-startup-lock", "prepare", "compose-up",
                                                 "service-readiness", "listener-verify", "image-references"] for result in results)
            finally:
                for process in processes:
                    if process.poll() is None:
                        process.kill()
                    process.communicate()

    def test_startup_lock_timeout_is_bounded_and_releases_after_process_exit(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(dev, "STARTUP_LOCK", Path(directory) / "startup.lock"):
            script = 'import fcntl,os,sys,time; fd=os.open(sys.argv[1],os.O_RDONLY|os.O_CREAT,0o644); fcntl.flock(fd,fcntl.LOCK_EX); print("locked",flush=True); time.sleep(20)'
            holder = subprocess.Popen([sys.executable, "-c", script, str(dev.STARTUP_LOCK)], stdout=subprocess.PIPE, text=True)
            try:
                assert (holder.stdout.readline().strip()) == ("locked")
                started = time.monotonic()
                with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                    with dev.instance_startup_lock(timeout=.05):
                        pytest.fail("不应进入其它进程持有的启动区间")
                assert (time.monotonic() - started) < (1)
            finally:
                holder.terminate(); holder.wait(timeout=3); holder.stdout.close()
            with dev.instance_startup_lock(timeout=.05):
                pass


class TestListenerReadiness:
    def test_service_observation_uses_a_short_capped_probe(self):
        with mock.patch.object(dev, "project_name", return_value="fixed-project"), \
                mock.patch.object(dev.time, "monotonic", return_value=10), \
                mock.patch.object(dev, "project_containers", side_effect=subprocess.TimeoutExpired("docker ps", 2)) as observe:
            assert dev.wait_for_service("ours", "dsh", timeout=2) is None
        observe.assert_called_once_with("ours", timeout=2, project="fixed-project")

    def test_listener_stops_scheduling_probes_when_its_budget_is_spent(self):
        clock = [0.0]
        running = [{"id": "ours", "service": "dsh", "state": "running"}]

        def slow_socket(_identity, _port, *, timeout):
            clock[0] += timeout
            return True

        with mock.patch.object(dev, "load_instance", return_value=(Path("/unused"), {})), \
                mock.patch.object(dev, "project_name", return_value="fixed-project"), \
                mock.patch.object(dev, "require_docker_registration") as registration, \
                mock.patch.object(dev, "project_containers", return_value=running) as observe, \
                mock.patch.object(dev, "container_owns_listener", side_effect=slow_socket), \
                mock.patch.object(dev.time, "monotonic", side_effect=lambda: clock[0]):
            assert not dev.wait_for_instance_listener("ours", 3212, timeout=2)
        registration.assert_called_once_with("ours", {}, timeout=2)
        observe.assert_called_once_with("ours", timeout=2, project="fixed-project")
        assert clock[0] == 2

    def test_cold_start_can_cross_thirty_seconds_and_still_requires_owned_listener(self):
        clock = [0.0]
        running = [{"id": "ours", "service": "dsh", "state": "running"}]
        def advance(seconds):
            clock[0] += seconds
        with mock.patch.object(dev, "load_instance", return_value=(Path("/unused"), {})), \
                mock.patch.object(dev, "project_name", return_value="fixed-project") as project, \
                mock.patch.object(dev, "require_docker_registration"), \
                mock.patch.object(dev, "project_containers", return_value=running), \
                mock.patch.object(dev.time, "monotonic", side_effect=lambda: clock[0]), \
                mock.patch.object(dev.time, "sleep", side_effect=advance), \
                mock.patch.object(dev, "container_owns_listener", side_effect=lambda *_, **__: clock[0] >= 45):
            assert (dev.wait_for_instance_listener("ours", 3212))
        project.assert_called_once_with("ours")
        assert (clock[0]) == (45)

    def test_native_socket_probe_reads_real_owned_descriptor(self):
        """Docker exec 边界替换为本进程命名空间中的 Node，其余探测脚本真实执行。"""
        def execute(command, **kwargs):
            return subprocess.run(command[3:], text=True, capture_output=True, timeout=5)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0)); listener.listen()
            port = listener.getsockname()[1]
            with mock.patch.object(dev, "run", side_effect=execute):
                assert (dev.container_owns_listener("container", port))
                listener.close()
                assert not (dev.container_owns_listener("container", port))

    def test_foreign_http_service_is_not_ready_without_container_socket(self):
        running = [{"id":"ours", "service":"dsh", "state":"running"}]
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), http.server.BaseHTTPRequestHandler) as server, \
                mock.patch.object(dev, "load_instance", return_value=(Path("/unused"), {})), \
                mock.patch.object(dev, "project_name", return_value="fixed-project"), \
                mock.patch.object(dev, "require_docker_registration"), \
                mock.patch.object(dev, "project_containers", return_value=running), \
                mock.patch.object(dev, "container_owns_listener", return_value=False) as owned:
            assert (dev.port_in_use(server.server_port))
            assert not (dev.wait_for_instance_listener("ours", server.server_port, timeout=0))
            owned.assert_called_once_with("ours", server.server_port, timeout=5)

    def test_exit_after_listener_probe_is_not_delivered_as_running(self):
        with mock.patch.object(dev, "load_instance", return_value=(Path("/unused"), {})), \
                mock.patch.object(dev, "project_name", return_value="fixed-project"), \
                mock.patch.object(dev, "require_docker_registration"), \
                mock.patch.object(dev, "project_containers", side_effect=[
                    [{"id":"ours", "service":"dsh", "state":"running"}],
                    [{"id":"ours", "service":"dsh", "state":"exited"}]]), \
                mock.patch.object(dev, "container_owns_listener", return_value=True):
            assert not (dev.wait_for_instance_listener("ours", 3212, timeout=0))


class _AuthStubHandler(http.server.BaseHTTPRequestHandler):
    """模拟 DSH Web 认证入口：token 命中即 303 并下发会话 Cookie。"""

    cookie_value = "session-cookie"
    root_status = 200
    with_token_status = 303
    set_cookie = True
    paths = []

    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler 约定
        self.paths.append(self.path)
        if "token=" in self.path:
            self.send_response(self.with_token_status)
            if self.set_cookie:
                self.send_header("Set-Cookie", f"dsh-auth-probe={self.cookie_value}; Path=/; HttpOnly")
            self.send_header("Location", "/")
            self.end_headers()
            return
        self.send_response(self.root_status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.end_headers()
        self.wfile.write(b"<html>window.__DSH_BOOT__ = {}</html>")

    def log_message(self, *args):  # 静默测试输出
        return


class TestAuthUrlProbe:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        _AuthStubHandler.paths = []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _AuthStubHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def teardown_method(self):
        self.server.shutdown()
        self.server.server_close()

    def test_token_redirect_sets_cookie_then_root_boots(self):
        """回归：urllib 默认跟随重定向会把 303 变成 200，必须仍判为通过。"""
        probe = dev.probe_url(f"http://127.0.0.1:{self.port}/?token=abc", self.port)
        assert (probe["ok"]), probe["reason"]

    def test_prefixed_token_probe_keeps_path_after_cookie_handshake(self):
        probe = dev.probe_url(f"http://127.0.0.1:{self.port}/assistant/?token=abc", self.port)
        assert (probe["ok"]), probe["reason"]
        assert (_AuthStubHandler.paths) == (["/assistant/?token=abc", "/assistant/"])

    def test_prefixed_no_auth_probe_keeps_the_site_path(self):
        assert (dev.probe_no_auth_url(self.port, "/assistant/")["ok"])
        assert (_AuthStubHandler.paths) == (["/assistant/"])

    def test_loopback_probe_bypasses_environment_http_proxy(self):
        with mock.patch.dict(os.environ, {"http_proxy": "http://127.0.0.1:1",
                                          "HTTP_PROXY": "http://127.0.0.1:1",
                                          "no_proxy": "", "NO_PROXY": ""}, clear=True):
            assert (dev.probe_no_auth_url(self.port, "/assistant/")["ok"])
        assert (_AuthStubHandler.paths) == (["/assistant/"])

    def test_no_auth_probe_requires_direct_boot_without_cookie(self):
        assert (dev.probe_no_auth_url(self.port)["ok"])
        _AuthStubHandler.root_status = 401
        try:
            assert not (dev.probe_no_auth_url(self.port)["ok"])
        finally:
            _AuthStubHandler.root_status = 200

    def test_missing_cookie_fails_closed(self):
        _AuthStubHandler.set_cookie = False
        try:
            probe = dev.probe_url(f"http://127.0.0.1:{self.port}/?token=abc", self.port)
        finally:
            _AuthStubHandler.set_cookie = True
        assert not (probe["ok"])
        assert ("Cookie") in (probe["reason"])

    def test_root_without_boot_marker_fails(self):
        _AuthStubHandler.root_status = 401
        try:
            probe = dev.probe_url(f"http://127.0.0.1:{self.port}/?token=abc", self.port)
        finally:
            _AuthStubHandler.root_status = 200
        assert not (probe["ok"])
        assert ("401") in (probe["reason"])


class _LoginGateStubHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler 约定
        if self.path.startswith("/auth/login"):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(b'<form action="/auth/login"><input name="username"></form>')
            return
        self.send_response(302)
        self.send_header("Location", "/auth/login?next=%2F")
        self.end_headers()

    def log_message(self, *args):
        return


class TestPasswordLoginProbe:
    def test_unauthenticated_root_redirects_to_password_form(self):
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _LoginGateStubHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            probe = dev.probe_login_url(server.server_address[1])
        finally:
            server.shutdown()
            server.server_close()
        assert (probe["ok"]), probe["reason"]


class TestBindHomeMigration:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        isolate_registration_guard(self)

    def test_runtime_user_follows_bind_home_owner_and_defaults_for_root_volume(self):
        with tempfile.TemporaryDirectory() as temporary:
            owner = Path(temporary).stat()
            assert (dev.runtime_user(temporary)) == ({
                "DSH_RUNTIME_UID": str(owner.st_uid or 1000),
                "DSH_RUNTIME_GID": str(owner.st_gid if owner.st_uid else 1000),
            })
        with mock.patch.object(os, "geteuid", return_value=0), mock.patch.object(os, "getegid", return_value=0):
            assert (dev.runtime_user()) == ({"DSH_RUNTIME_UID": "1000", "DSH_RUNTIME_GID": "1000"})
        with mock.patch.object(os, "geteuid", return_value=1006), mock.patch.object(os, "getegid", return_value=1011):
            assert (dev.runtime_user()) == ({"DSH_RUNTIME_UID": "1006", "DSH_RUNTIME_GID": "1011"})

    def test_root_business_patch_is_private_and_owned_by_container_user(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary)):
            contract = {
                "source_id": "business:example-agent", "source_kind": "business",
                "agent_id": "example-agent", "workspace": "/tmp/workspace", "presets": "/tmp/presets",
                "managed": "/tmp/managed", "preset_id": "example-agent", "patch": "/opt/dsh-managed/example.patch.yml",
                "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml", "required_env_names": [],
                "image": {"local_image_tag": IMAGE_TAG}, "business_control": {"config_file": "/tmp/business.json"},
            }
            def project_business(_contract, _name, _port, compose):
                return {"compose": compose, "patch": "{}", "localModelRoutes": {}, "registration": {}}
            with mock.patch.object(os, "geteuid", return_value=0), mock.patch.object(os, "chown") as chown, \
                 mock.patch.object(dev, "render_business_instance", side_effect=project_business):
                target = dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            patch = target / "business.patch.yml"
            assert (patch.stat().st_mode & 0o777) == (0o600)
            assert (chown.call_args_list[-1]) == (mock.call(patch, 1000, 1000))

    def test_old_home_is_not_implicitly_replaced_by_empty_directory(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary)):
            current = (Path(temporary) / "probe", {"name": "probe"})
            assert (dev.selected_home_directory("probe", current)) is None
            with pytest.raises(SystemExit):
                dev.selected_home_directory("probe", current, migrate_home=True)
            directory = current[0] / "dsh-home"
            directory.mkdir(parents=True)
            with pytest.raises(SystemExit):
                dev.selected_home_directory("probe", current, migrate_home=True)
            (directory / "session-fixture.json").write_text('{}')
            assert (dev.selected_home_directory("probe", current, migrate_home=True)) == (str(directory))

    def test_business_creation_initializes_heartbeat_and_restart_preserves_web_profile(self, tmp_path):
        seed_directory = tmp_path / "managed"
        seed_directory.mkdir()
        (seed_directory / "web-profile.package.json").write_text('{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-web-app"]}}}')
        seed = seed_directory / "web-profile.seed.patch.yml"
        seed_text = ("- insert:\n  - id: mcp-session-manager\n    config:\n      servers: [{id: fixture}]\n"
                     "- id: typert-gateway\n  config: {websocketHeartbeatIntervalMs: 2000, customOption: true}\n")
        seed.write_text(seed_text)
        contract = {
            "source_id": "business:example-agent", "source_kind": "business",
            "agent_id": "example-agent", "workspace": "/tmp/workspace", "presets": "/tmp/presets",
            "managed": str(seed_directory), "profile_manifest": str(seed_directory / "web-profile.package.json"),
            "preset_id": "example-agent", "patch": "/opt/dsh-managed/example.patch.yml",
            "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml", "required_env_names": [],
            "image": {"local_image_tag": IMAGE_TAG}, "business_control": {"config_file": "/tmp/business.json"},
        }
        project = dev.scoped_project_name("probe")
        labels = {"io.hep.workspace": dev.workspace_id(dev.REPO), "io.hep.instance": "probe"}
        compose = {"name": project, "services": {"dsh": {"container_name": dev.container_name("probe", project), "labels": labels}}}
        business = {"compose": yaml.safe_dump(compose), "patch": "{}", "localModelRoutes": {}, "registration": {}}
        business_command = dev.business_command

        def initialize_or_unregister(arguments, payload=None, timeout=30):
            if arguments[0] == "--unregister":
                return {}
            return business_command(arguments, payload, timeout)

        with mock.patch.object(dev, "STATE_ROOT", tmp_path / "instances"), \
             mock.patch.object(dev, "render_business_instance", return_value=business), \
             mock.patch.object(dev, "business_command", side_effect=initialize_or_unregister), \
             mock.patch.object(dev, "project_containers", return_value=[]), \
             mock.patch.object(dev, "require_docker_registration"):
            create = partial(dev.write_instance, mode="verification", contract=contract, port=3081)
            home = create("probe") / "dsh-home"
            settings = home / "profiles/web/cordis.patch.yml"
            initial = yaml.safe_load(settings.read_text())
            assert initial[0] == yaml.safe_load(seed_text)[0]
            assert initial[1]["config"] == {"websocketHeartbeatIntervalMs": 5000, "customOption": True}
            assert seed.read_text() == seed_text

            session = home / "session-fixture.json"
            session.write_text('{"fixture":true}')
            for old_value in (8000, 2000):
                manual = settings.read_text().replace("5000", str(old_value))
                settings.write_text(manual)
                create("probe")
                assert settings.read_text() == manual
                manifest = dev.load_instance("probe")[1]
                assert dev.delete_instance("probe", manifest)["home_preserved"] is True
                create("probe")
                assert yaml.safe_load(settings.read_text()) == initial
                assert session.read_text() == '{"fixture":true}'

            seed.unlink()
            project = dev.scoped_project_name("probe-other")
            compose["name"] = project
            compose["services"]["dsh"]["container_name"] = dev.container_name("probe-other", project)
            labels["io.hep.instance"] = "probe-other"
            business["compose"] = yaml.safe_dump(compose)
            renamed = create("probe-other") / "dsh-home/profiles/web/cordis.patch.yml"
            assert yaml.safe_load(renamed.read_text()) == [
                {"id": "typert-gateway", "config": {"websocketHeartbeatIntervalMs": 5000}},
            ]

    def test_bind_home_survives_delete_and_same_name_start(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.object(dev, "STATE_ROOT", Path(temporary)):
            contract = {
                "source_id": "business:example-agent", "source_kind": "business",
                "agent_id": "example-agent", "workspace": "/tmp/workspace", "presets": "/tmp/presets",
                "managed": "/tmp/managed", "preset_id": "example-agent", "patch": "/opt/dsh-managed/example.patch.yml",
                "evaluation_patch": "/opt/dsh-adapter/evaluation-registry.patch.yml", "required_env_names": [],
                "image": {"local_image_tag": IMAGE_TAG},
            }
            with mock.patch.object(os, "geteuid", return_value=0), mock.patch.object(os, "chown") as chown:
                target = dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            home = target / "dsh-home"
            assert (chown.call_args_list) == ([mock.call(home / relative, 1000, 1000, follow_symlinks=False)
                                                   for relative in ("", "profiles", "profiles/web")])
            manifest = json.loads((target / "instance.json").read_text())
            directory = Path(manifest["home_directory"])
            # 子卷挂载之前父目录必须已由调用用户创建，避免 Docker 以 root 创建它。
            assert ((directory / "profiles").is_dir())
            assert ((directory / "profiles").stat().st_uid) == (directory.stat().st_uid)
            assert ((directory / "profiles/web").stat().st_uid) == (directory.stat().st_uid)
            original_mkdir = Path.mkdir
            def inaccessible_profile(path, *args, **kwargs):
                if path == directory / "profiles/web":
                    raise PermissionError("旧失败 HOME 的目录不可写")
                return original_mkdir(path, *args, **kwargs)
            errors = io.StringIO()
            with mock.patch.object(Path, "mkdir", inaccessible_profile), contextlib.redirect_stderr(errors):
                with pytest.raises(SystemExit):
                    dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            assert ("保留原数据并修复目录属主或写权限") in (errors.getvalue())
            assert (json.loads((target / "instance.json").read_text())) == (manifest)
            storages = directory / "storages"
            storages.mkdir(mode=0o700)
            session_store = storages / "workspace.json"
            session_store.write_text('{"fixture":true}')
            session_store.chmod(0o600)
            external_store = Path(temporary) / "outside-private"
            external_store.mkdir()
            (external_store / "untouched.json").write_text('{}')
            (storages / "external").symlink_to(external_store, target_is_directory=True)
            with mock.patch.object(os, "geteuid", return_value=0), mock.patch.object(os, "chown") as chown:
                dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            chown.assert_any_call(storages, 1000, 1000, follow_symlinks=False)
            chown.assert_any_call(session_store, 1000, 1000, follow_symlinks=False)
            assert not (any(str(external_store) in str(call) or str(storages / "external") in str(call)
                                 for call in chown.call_args_list))
            assert (storages.stat().st_mode & 0o777) == (0o700)
            assert (session_store.stat().st_mode & 0o777) == (0o600)
            assert (session_store.read_text()) == ('{"fixture":true}')
            errors = io.StringIO()
            with mock.patch.object(os, "geteuid", return_value=0), \
                 mock.patch.object(os, "chown", side_effect=PermissionError(13, "Permission denied", str(session_store))), \
                 contextlib.redirect_stderr(errors), pytest.raises(SystemExit):
                dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            assert (str(session_store)) in (errors.getvalue())
            assert ("Permission denied") in (errors.getvalue())
            assert (session_store.read_text()) == ('{"fixture":true}')
            (directory / "profiles/web").rmdir()
            (directory / "profiles").rmdir()
            external = Path(temporary) / "external"
            external.mkdir()
            (directory / "profiles").symlink_to(external, target_is_directory=True)
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            assert not ((external / "web").exists())
            assert ((directory / "profiles").is_symlink())
            (directory / "profiles").unlink()
            dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            session = directory / "session-fixture.json"
            session.write_text('{"fixture":true}')
            (target / "asset-load").mkdir()
            (target / "asset-load/expected.json").write_text('{"nonce":"old-load"}')
            compose = (target / "compose.yaml").read_text()
            assert (compose.count("source: ${DSH_HOME_HOST:")) == (2)
            assert ("HARNESS_SITES_CONFIG=/opt/harness-config/sites.json") in (compose)
            assert ("  dsh-dev-probe-home:") not in (compose)
            (target / "external-link").symlink_to(Path(temporary))
            with mock.patch.object(dev, "project_containers", return_value=[]), mock.patch.object(dev, "require_docker_registration"):
                report = dev.delete_instance("probe", manifest)
            assert report["home_preserved"] is True
            assert not (target / "instance.json").exists()
            assert Path(temporary).is_dir()
            assert (target / "external-link").is_symlink()
            (target / "external-link").unlink()
            assert dev.existing_instance("probe") is None
            dev.write_instance("probe", mode="verification", contract=contract, port=3081)
            assert session.read_text() == '{"fixture":true}'

class TestWorkspaceInstanceOwnership:
    """共享状态目录不能使一个工作区接管另一个工作区的同名实例。"""

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.temporary = tempfile.TemporaryDirectory(prefix="instance ownership ")
        self.pytest_request.addfinalizer(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.state = self.root / "shared state"
        self.state.mkdir()
        (self.root / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-selected"}))
        for key, value in (("REPO", self.root), ("STATE_ROOT", self.state)):
            patch = mock.patch.object(dev, key, value)
            patch.start()
            self.pytest_request.addfinalizer(patch.stop)

    def register(self, name, owner):
        manifest = {"name": name, "workspace_id": owner, "asset_root": str(self.root),
                    "source_id": "business:fixture", "mode": "verification", "mounts": {}}
        target = self.state / name
        target.mkdir()
        (target / "instance.json").write_text(json.dumps(manifest))
        return target, manifest

    @pytest.mark.parametrize('case_index_1', range(7))
    def test_foreign_record_is_rejected_before_any_external_action(self, case_index_1):
        current = self.register('shared-name', 'workspace-foreign')
        calls = [lambda : dev.load_instance('shared-name'), lambda : dev.existing_instance('shared-name'), lambda : dev.validate_existing_identity('shared-name', current[1], current[1], 'verification', None), lambda : dev.command_stop(types.SimpleNamespace(name='shared-name')), lambda : dev.command_delete(types.SimpleNamespace(name='shared-name')), lambda : dev.stop_instance('shared-name', current[1]), lambda : dev.delete_instance('shared-name', current[1])]
        with mock.patch.object(dev, 'run') as runner, contextlib.redirect_stderr(io.StringIO()):
            invoke = tuple(calls)[case_index_1]
            with pytest.raises(SystemExit):
                invoke()
            runner.assert_not_called()
        assert (current[0] / 'instance.json').is_file()

    def test_list_excludes_foreign_registration_and_keeps_owned(self):
        self.register("owned", "workspace-selected")
        self.register("foreign", "workspace-foreign")
        output = io.StringIO()
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, '{"projects":{},"homes":{}}', "")), \
                contextlib.redirect_stdout(output):
            dev.command_ps(types.SimpleNamespace(all=True))
        assert ([value["name"] for value in json.loads(output.getvalue())["instances"]]) == (["owned"])

    def test_shared_state_omits_corrupt_unowned_records(self):
        self.register("owned", "workspace-selected")
        target = self.state / "foreign-broken"
        target.mkdir()
        (target / "instance.json").write_text("{not json")
        output = io.StringIO()
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, '{"projects":{},"homes":{}}', "")), \
                contextlib.redirect_stdout(output):
            dev.command_ps(types.SimpleNamespace(all=True))
        value = json.loads(output.getvalue())
        assert ([item["name"] for item in value["instances"]]) == (["owned"])
        assert (value["unowned_record_count"]) == (1)
        assert ("foreign-broken") not in (output.getvalue())

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_new_local_registration_cannot_reuse_global_docker_identity(self, case_index_1):
        occupied = 'abc\trunning\tUp\tshared-name\tdsh\n'
        (project_output, name_output) = tuple(((occupied, ''), ('', 'abc\n')))[case_index_1]
        with mock.patch.object(dev, 'run', side_effect=[subprocess.CompletedProcess([], 0, project_output, ''), subprocess.CompletedProcess([], 0, name_output, '')]) as runner, mock.patch.object(dev, 'write_instance') as write, contextlib.redirect_stderr(io.StringIO()):
            with pytest.raises(SystemExit):
                dev._command_up(types.SimpleNamespace(name='shared-name'), {}, None)
            write.assert_not_called()
            assert all((call.args[0][:3] == ['docker', 'ps', '-a'] for call in runner.call_args_list))
            assert not (self.state / 'shared-name').exists()


class TestDockerRegistrationIdentity:
    """A 停止后 B 复用全局名称时，A 的合法旧登记不能认领 B 的真实容器。"""

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.temporary = tempfile.TemporaryDirectory(prefix="docker registration ")
        self.pytest_request.addfinalizer(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.root, self.other = self.base / "workspace-a", self.base / "workspace-b"
        self.root.mkdir()
        self.state = self.root / ".hep/state/instances"
        self.name = "shared-name"
        self.target = self.state / self.name
        self.target.mkdir(parents=True)
        self.managed = self.root / "candidate/dsh/managed"
        self.managed.mkdir(parents=True)
        (self.managed / "web-profile.seed.patch.yml").write_text("[]\n")
        (self.root / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-a", "legacyRoots": []}))
        (self.target / "compose.yaml").write_text("services: {}\n")
        self.manifest = {"name": self.name, "workspace_id": "workspace-a", "asset_root": str(self.root),
                         "source_id": "business:fixture", "mode": "verification", "mounts": {"managed": str(self.managed)}}
        (self.target / "instance.json").write_text(json.dumps(self.manifest))
        for key, value in (("REPO", self.root), ("STATE_ROOT", self.state)):
            patch = mock.patch.object(dev, key, value)
            patch.start()
            self.pytest_request.addfinalizer(patch.stop)

    @staticmethod
    def labels(target):
        return {"ConfigFiles": str(target / "compose.yaml"), "WorkingDir": str(target)}

    @pytest.mark.parametrize('case_index_1', range(7))
    def test_stale_owned_registration_rejects_foreign_container_before_reads_or_mutations(self, case_index_1):
        metadata = self.labels(self.other / '.hep/state/instances' / self.name)
        args = types.SimpleNamespace(name=self.name, dry_run=False, mode='verification', analysis_workspace=None, tail=20, non_interactive=True)
        contract = dict(self.manifest, required_env_names=['DEEPSEEK_API_KEY'], optional_env_names=[])
        current = (self.target, self.manifest)
        calls = [lambda : dev.stop_instance(self.name, self.manifest), lambda : dev.delete_instance(self.name, self.manifest), lambda : dev.command_stop(args), lambda : dev.command_delete(args), lambda : dev.command_logs(args), lambda : dev.command_url(args), lambda : dev._command_up(args, contract, current)]
        invoke = tuple(calls)[case_index_1]
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(dev, 'resolve', return_value={'managed': str(self.managed)}), mock.patch.object(dev, 'run', return_value=subprocess.CompletedProcess([], 0, json.dumps(metadata), '')) as runner, contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            invoke()
        assert runner.call_count == 1
        command = runner.call_args.args[0]
        assert command[:3] == ['docker', 'ps', '-a']
        assert 'com.docker.compose.project.config_files' in command[-1]
        assert json.loads((self.target / 'instance.json').read_text()) == self.manifest

    def test_matching_registration_can_stop_with_only_mocked_docker_boundary(self):
        home = self.target / "dsh-home"
        home.mkdir()
        manifest = dict(self.manifest, home_directory=str(home))
        responses = [subprocess.CompletedProcess([], 0, json.dumps(self.labels(self.target)), ""),
                     subprocess.CompletedProcess([], 0, "", ""), subprocess.CompletedProcess([], 0, "", "")]
        with mock.patch.object(dev, "run", side_effect=responses) as runner:
            report = dev.stop_instance(self.name, manifest)
        assert (report["stopped"])
        assert (report["home_preserved"])
        assert ("down") in (runner.call_args_list[1].args[0])
        assert (runner.call_count) == (3)

    @pytest.mark.parametrize('case_index_1', range(5))
    def test_empty_project_is_allowed_but_unknown_or_partial_identity_is_rejected(self, case_index_1):
        valid = self.labels(self.target)
        replies = [subprocess.CompletedProcess([], 1, '', 'fixture-sensitive-detail'), subprocess.CompletedProcess([], 0, 'not-json', ''), subprocess.CompletedProcess([], 0, '{}', ''), subprocess.CompletedProcess([], 0, json.dumps(dict(valid, WorkingDir=str(self.other))), ''), subprocess.CompletedProcess([], 0, json.dumps(valid) + '\n{}', '')]
        response = tuple(replies)[case_index_1]
        errors = io.StringIO()
        with mock.patch.object(dev, 'run', return_value=response), contextlib.redirect_stderr(errors), pytest.raises(SystemExit):
            dev.require_docker_registration(self.name, self.manifest)
        assert 'fixture-sensitive-detail' not in errors.getvalue()
        with mock.patch.object(dev, 'run', return_value=subprocess.CompletedProcess([], 0, '', '')):
            assert dev.require_docker_registration(self.name, self.manifest) is None

    def test_explicit_legacy_root_maps_same_registration_path_only(self):
        legacy = self.base / "old workspace"
        (self.root / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-a", "legacyRoots": [str(legacy)]}))
        old_target = legacy / ".hep/state/instances" / self.name
        assert (dev.docker_registration_matches(self.name, [self.labels(old_target)]))
        assert not (dev.docker_registration_matches(self.name, [self.labels(legacy / ".hep/state/instances/another-name")]))
        assert not (dev.docker_registration_matches(self.name, [self.labels(self.base / "old workspace-copy/.hep/state/instances" / self.name)]))
        (self.root / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-a", "legacyRoots": []}))
        assert not (dev.docker_registration_matches(self.name, [self.labels(old_target)]))

    def test_shared_external_state_matches_its_actual_compose_location(self):
        shared = self.base / "shared state"
        with mock.patch.object(dev, "STATE_ROOT", shared):
            assert (dev.docker_registration_matches(self.name, [self.labels(shared / self.name)]))
            assert not (dev.docker_registration_matches(self.name, [self.labels(self.target)]))

    def test_batch_list_does_not_report_other_registration_container_as_running(self):
        foreign = dict(self.labels(self.other / ".hep/state/instances" / self.name),
                       Name=self.name, Service="dsh", State="running", Status="Up")
        observation = {"projects": {dev.project_name(self.name): [foreign]}, "homes": {}}
        output = io.StringIO()
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(observation), "")) as runner, \
                contextlib.redirect_stdout(output):
            dev.command_ps(types.SimpleNamespace(all=True))
        entry = json.loads(output.getvalue())["instances"][0]
        assert (entry["state"]) == ("unknown")
        assert (entry["ps_query"]) == ("unknown")
        assert ("归属") in (entry["ps"])
        assert (runner.call_count) == (1)
