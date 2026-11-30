"""只替换 Docker/来源边界，不启动实例、不访问真实数据。"""
import pytest
import contextlib
import hashlib
import importlib.util
import io
import json
import subprocess
import tempfile
import types

from importlib.machinery import SourceFileLoader
from pathlib import Path
from unittest import mock

ADAPTER = Path(__file__).resolve().parent
spec = importlib.util.spec_from_loader("reload_dev", SourceFileLoader("reload_dev", str(ADAPTER / "dsh-dev")))
dev = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dev)
ASSET = "sha256:" + "a" * 64
GENERATION = "sha256:" + "b" * 64


class TestInstanceReload:
    @pytest.fixture(autouse=True)
    def setup(self, request, monkeypatch):
        self.pytest_request = request
        self.temporary = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(self.temporary.cleanup)
        root = Path(self.temporary.name)
        monkeypatch.setattr(dev.InstanceRegistry, "postgres", False)
        repository = mock.patch.object(dev, "REPO", root)
        repository.start()
        self.pytest_request.addfinalizer(repository.stop)
        state = mock.patch.object(dev, "STATE_ROOT", root)
        state.start()
        self.pytest_request.addfinalizer(state.stop)
        (root / "workspace.json").write_text(json.dumps({
            "schemaVersion": 1, "id": "workspace-test", "legacyRoots": [],
        }), encoding="utf-8")
        self.target = root / "exact-one"
        self.target.mkdir()
        self.manifest = {"name": "exact-one", "asset_root": str(root), "workspace_id": "workspace-test",
                         "source_id": "business:fixture", "source_ref": "git:" + "a" * 40,
                         "mode": "eval", "port": 23001,
                         "home_directory": "/existing/home", "home_volume": "existing-volume",
                         "trusted_host": "example.test", "lan_access": False, "unsafe_no_auth": False,
                         "skip_testing_notice": True, "session_preset": "fixture",
                         "mounts": {"plugin_node_modules": "/existing/node_modules"},
                         "model_policy": {"default": {"provider": "registered", "model": "same-model"}},
                         "business_control": {"launch_config_file": "/existing/business.json",
                                              "access_mode": "anonymous", "identity_mode": "development",
                                              "runtime_generation": "same-gateway-identity"},
                         "asset_load": {"digest": "previous-success", "loaded_at": "previous-time"}}
        self.save()
        self.generation = {"id": "exact-container", "started_at": "new-process-time", "running": True}
        self.status = {"current_digest": ASSET, "generation_digest": GENERATION, "status": "unknown"}

    def save(self):
        (self.target / "instance.json").write_text(json.dumps(self.manifest))

    def args(self, **overrides):
        return types.SimpleNamespace(**{**dict(name="exact-one", dry_run=False, model_policy="/projection.json",
            expected_asset_digest=ASSET, expected_generation_digest=GENERATION), **overrides})

    def test_stopped_instance_rejected_before_source_resolution_or_launch(self):
        with mock.patch.object(dev, "observe_generation", return_value={**self.generation, "running": False}), \
                mock.patch.object(dev, "asset_contract") as source, mock.patch.object(dev, "command_up") as up:
            with pytest.raises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                dev.reload_one(self.args())
            source.assert_not_called()
            up.assert_not_called()

    @pytest.mark.parametrize("previous,selected", [
        ("business:fixture", "business:fixture@" + "a" * 40),
        ("business:fixture@" + "a" * 40, "business:fixture"),
        ("business:fixture@v1", "business:fixture@v2"),
    ])
    def test_same_business_agent_versions_reuse_existing_identity(self, previous, selected):
        manifest = {**self.manifest, "agent_id": "fixture", "source_id": previous}
        dev.validate_existing_identity("exact-one", manifest, {"agent_id": "fixture", "source_id": selected}, "eval")
        assert manifest["home_directory"] == "/existing/home"
        assert manifest["port"] == 23001
        assert manifest["business_control"]["access_mode"] == "anonymous"

    def test_switch_between_variant_and_fixed_parent_requires_exact_old_source(self):
        previous = "business:fixture/variants/VAR-one@" + "a" * 40
        selected = "business:fixture@" + "b" * 40
        manifest = {**self.manifest, "agent_id": "fixture", "source_id": previous}
        contract = {"agent_id": "fixture", "source_id": selected}
        for stale in ({}, {"source_switch_from": "business:fixture/variants/VAR-two@" + "a" * 40}):
            with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.validate_existing_identity("exact-one", manifest, {**contract, **stale}, "eval")
        dev.validate_existing_identity("exact-one", manifest, {**contract, "source_switch_from": previous}, "eval")
        assert manifest["home_directory"] == "/existing/home"
        assert manifest["source_id"] == previous

    @pytest.mark.parametrize("selector", ["business:fixture", "business:fixture@v1"])
    def test_recorded_fixed_commit_does_not_depend_on_current_tag_target(self, selector):
        manifest = {**self.manifest, "source_id": selector}
        with mock.patch.object(dev, "resolve", return_value={}) as resolve, mock.patch.object(dev, "assert_asset_dependencies"):
            dev.asset_contract(manifest)
        assert resolve.call_args.args[0] == "business:fixture@" + "a" * 40
        assert resolve.call_args.kwargs["source_ref"] == manifest["source_ref"]

    def test_native_mcp_home_rollback_restores_only_owned_instance_files(self):
        home = self.target / "dsh-home"
        patch = home / "profiles/web/cordis.patch.yml"
        patch.parent.mkdir(parents=True)
        self.manifest["home_directory"] = str(home)
        self.manifest.pop("business_control")
        self.save()
        original = (f"# 固定夹具\n- insert:\n  - id: mcp-session-manager\n"
                    f"    name: '{dev.LEGACY_MCP_ENTRY}'\n"
                    f"    config: {{label: '{dev.LEGACY_MCP_ENTRY}'}}\n").encode()
        patch.write_bytes(original)
        patch.chmod(0o640)
        compose = self.target / "compose.yaml"
        compose.write_bytes(b"old-compose")
        pending = {**self.manifest, "native_mcp": True}
        current = (self.target, self.manifest)
        edit = dev.native_mcp_home_edit("exact-one", current)
        with mock.patch.object(dev, "existing_instance", return_value=(self.target, pending)), \
                mock.patch.object(dev, "stop_instance") as stop, pytest.raises(RuntimeError, match="固定启动失败"):
            with dev.apply_native_mcp_home(self.args(native_mcp_home_edit=edit), current) as apply:
                apply()
                assert patch.read_bytes() == original.replace(dev.LEGACY_MCP_ENTRY.encode(), dev.NATIVE_MCP_ENTRY.encode(), 1)
                assert patch.stat().st_mode & 0o777 == 0o640
                compose.write_bytes(b"new-compose")
                (self.target / "model.patch.yml").write_bytes(b"new-model")
                (self.target / "instance.json").write_text(json.dumps(pending), encoding="utf-8")
                raise RuntimeError("固定启动失败")
        stop.assert_called_once_with("exact-one", pending)
        assert patch.read_bytes() == original
        assert compose.read_bytes() == b"old-compose"
        assert not (self.target / "model.patch.yml").exists()
        assert json.loads((self.target / "instance.json").read_text()) == self.manifest

        edited = original + b"# concurrent fixture write\n"
        patch.write_bytes(edited)
        with mock.patch.object(dev, "stop_instance") as stop, pytest.raises(SystemExit):
            with dev.apply_native_mcp_home(self.args(native_mcp_home_edit=edit), current):
                pytest.fail("过期配置不应进入启动事务")
        stop.assert_not_called()
        assert patch.read_bytes() == edited

    def test_native_mcp_home_converts_only_explicit_fixed_sources_and_detects_seed_changes(self):
        home = self.target / "dsh-home"
        patch = home / "profiles/web/cordis.patch.yml"
        patch.parent.mkdir(parents=True)
        self.manifest["home_directory"] = str(home)
        self.manifest.pop("business_control")
        self.save()
        untouched = ("        # 保留单独保存的本地连接\n"
                     "        - {id: local, url: 'http://fixture.invalid/local', specUrl: ''}\n"
                     "      groups: [{id: saved, members: [{serverId: first, names: [lookup]}]}]\n"
                     "      sharedToken: fixture-local-group\n")
        original = (f"- insert:\n  - id: mcp-session-manager\n    name: '{dev.LEGACY_MCP_ENTRY}'\n"
                    "    config:\n      servers:\n"
                    "        - id: first\n          specUrl: http://old.invalid/spec\n"
                    "          authType: login\n          loginPassword: fixture-old-only\n"
                    "          tools: {mode: selected, names: [lookup]}\n"
                    "        - {id: second, enabled: false, specUrl: 'http://old.invalid/other'}\n"
                    + untouched).encode()
        seed = self.target / "web-profile.seed.patch.yml"
        approved = (f"- insert:\n  - id: mcp-session-manager\n    name: '{dev.NATIVE_MCP_ENTRY}'\n"
                    "    config:\n      servers:\n"
                    "        - id: first\n          url: http://fixture.invalid/first\n"
                    "          headers: [{name: Authorization, value: 'Bearer fixture-new'}]\n"
                    "          tools: {mode: all}\n"
                    "        - {id: second, url: 'http://fixture.invalid/second'}\n"
                    "        - {id: import-no-new-sources, url: 'http://fixture.invalid/unselected'}\n")
        seed.write_text(approved, encoding="utf-8")
        patch.write_bytes(original)
        current = self.target, self.manifest
        contract = {"source_ref": "git:" + "c" * 40, "profile_manifest": str(seed.with_name("web-profile.package.json"))}
        with pytest.raises(SystemExit):
            dev.native_mcp_home_edit("exact-one", current, {**contract, "source_ref": None})
        edit = dev.native_mcp_home_edit("exact-one", current, contract)
        result = edit.after.decode()
        assert dev.NATIVE_MCP_ENTRY in result and result.endswith(untouched)
        assert "fixture-old-only" not in result and "import-no-new-sources" not in result
        assert "fixture-new" not in json.dumps(edit.receipt)
        assert edit.receipt["source_ids"] == ["first", "second"]
        assert edit.receipt["source_ref"] == contract["source_ref"]
        parsed = dev.yaml.safe_load(result)[0]["insert"][0]["config"]["servers"]
        assert parsed[0]["tools"] == {"mode": "selected", "names": ["lookup"]}
        assert parsed[0]["headers"] == [{"name": "Authorization", "value": "Bearer fixture-new"}]
        assert parsed[1] == {"id": "second", "enabled": False, "url": "http://fixture.invalid/second"}
        with dev.apply_native_mcp_home(self.args(native_mcp_home_edit=edit), current) as apply:
            seed.write_text(approved + "# 后续来源写入\n", encoding="utf-8")
            with pytest.raises(SystemExit):
                apply()
        assert patch.read_bytes() == original

        seed.write_text(approved.replace("id: second", "id: missing"), encoding="utf-8")
        with pytest.raises(SystemExit):
            dev.native_mcp_home_edit("exact-one", current, contract)
        assert patch.read_bytes() == original

    def test_native_mcp_home_retains_same_kind_source_from_fixed_seed_byte_for_byte(self):
        home = self.target / "dsh-home"
        patch = home / "profiles/web/cordis.patch.yml"
        patch.parent.mkdir(parents=True)
        self.manifest["home_directory"] = str(home)
        self.manifest.pop("business_control")
        self.save()
        original = (f"# 实例私有配置\n- insert:\n  - id: mcp-session-manager\n"
                    f"    name: '{dev.LEGACY_MCP_ENTRY}'\n    config:\n      servers:\n"
                    "        - id: weather\n          specUrl: http://127.0.0.1:38108/openapi.json\n"
                    "          authType: credential\n          apiKey: fixture-home-weather\n"
                    "          headers: []\n          tools: {mode: all, names: []}\n").encode()
        fixed = original.decode().replace(dev.LEGACY_MCP_ENTRY, dev.NATIVE_MCP_ENTRY)
        fixed = fixed.replace("http://127.0.0.1:38108/openapi.json", "https://weather.invalid/source.json")
        fixed = fixed.replace("fixture-home-weather", "fixture-seed-weather")
        seed = self.target / "web-profile.seed.patch.yml"
        current = self.target, self.manifest
        contract = {"source_ref": "git:" + "c" * 40, "profile_manifest": str(seed.with_name("web-profile.package.json"))}
        patch.write_bytes(original)
        patch.chmod(0o640)
        seed.write_text(fixed.replace("headers: []", "url: https://weather.invalid/mcp"), encoding="utf-8")
        with pytest.raises(SystemExit):
            dev.native_mcp_home_edit("exact-one", current, contract)
        assert patch.read_bytes() == original

        seed.write_text(fixed, encoding="utf-8")
        edit = dev.native_mcp_home_edit("exact-one", current, contract)
        assert edit.after == original.replace(dev.LEGACY_MCP_ENTRY.encode(), dev.NATIVE_MCP_ENTRY.encode(), 1)
        assert edit.receipt["source_ids"] == edit.receipt["retained_source_ids"] == ["weather"]
        receipt = json.dumps(edit.receipt)
        assert all(value not in receipt for value in ("fixture-home-weather", "fixture-seed-weather", "weather.invalid"))
        with dev.apply_native_mcp_home(self.args(native_mcp_home_edit=edit), current) as apply:
            apply()
        assert patch.read_bytes() == edit.after
        assert patch.stat().st_mode & 0o777 == 0o640

    @pytest.mark.parametrize("selected,agent,mode", [
        ("business:other-agent", "other-agent", "eval"),
        ("business:fixture@v2", "other-agent", "eval"),
        ("business:fixture@v2", "fixture", "verification"),
    ])
    def test_source_switch_preserves_agent_and_execution_mode(self, selected, agent, mode):
        manifest = {**self.manifest, "agent_id": "fixture"}
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.validate_existing_identity("exact-one", manifest, {"agent_id": agent, "source_id": selected}, mode)

    def test_explicit_mcp_sync_is_previewed_and_forwarded_to_existing_lifecycle(self):
        receipt = {"before_digest": ASSET, "server_ids": ["current"]}
        contract = {"agent_id": "fixture"}
        with mock.patch.object(dev, "reload_snapshot", return_value=(contract, self.manifest, self.status)), \
                mock.patch.object(dev, "sync_source_mcp", return_value=receipt) as sync, \
                mock.patch.object(dev, "command_up") as up, contextlib.redirect_stdout(io.StringIO()) as output:
            dev.reload_one(self.args(dry_run=True, apply_source_mcp=True))
            assert (json.loads(output.getvalue())["mcp_connection_sync"]) == (receipt)
            sync.assert_called_once_with(contract, self.manifest)
            up.assert_not_called()
            dev.reload_one(self.args(apply_source_mcp=True))
            assert (up.call_args.args[0].apply_source_mcp)

    def test_reload_reuses_exact_registered_parameters_and_lifecycle(self):
        with mock.patch.object(dev, "reload_snapshot", return_value=({"agent_id": "fixture"}, self.manifest, self.status)), \
                mock.patch.object(dev, "command_up") as up:
            dev.reload_one(self.args())
            launch = up.call_args.args[0]
        for key in ("name", "source_ref", "mode", "port", "trusted_host", "lan_access", "unsafe_no_auth", "skip_testing_notice"):
            assert (getattr(launch, key)) == (self.manifest[key])
        assert (launch.source) == (self.manifest["source_id"])
        assert (launch.plugin_node_modules) == ("/existing/node_modules")
        assert (launch.business_control) == ("/existing/business.json")
        assert (launch.business_access_mode) is None
        assert (launch.business_identity_mode) is None
        assert (launch.replace)
        assert not (launch.migrate_home)
        assert not (launch.allow_missing_env)
        assert (launch.model_policy) == ("/projection.json")
        assert (launch.reload_manifest) == (self.manifest)

    def test_legacy_identity_is_rejected_without_migration_fallback(self):
        legacy = {**self.manifest, "source_id": "experiment:EXP-fixture-027-r0123456789ab"}
        with pytest.raises(ValueError, match="incompatible legacy source"):
            dev.instance_desired_source(legacy, repo=dev.REPO)

    def test_reload_snapshot_bypasses_status_cache_for_cas(self):
        with mock.patch.object(dev, "observe_generation", return_value=self.generation), \
                mock.patch.object(dev, "asset_contract", return_value={}), \
                mock.patch.object(dev, "asset_command", return_value=self.status) as assets:
            dev.reload_snapshot("exact-one")
        assert (assets.call_args.kwargs["cache"]) is (False)

    def test_cas_conflict_blocks_lifecycle_before_preparation(self):
        for status in ({**self.status, "current_digest": "sha256:" + "c" * 64},
                       {**self.status, "generation_digest": "sha256:" + "d" * 64}):
            args = self.args(reload_manifest=self.manifest, source=self.manifest["source_id"], mode="eval",
                             analysis_workspace=None)
            with mock.patch.object(dev, "reload_snapshot", return_value=({}, self.manifest, status)), \
                    mock.patch.object(dev, "model_policy_start_lock", return_value=contextlib.nullcontext()), \
                    mock.patch.object(dev, "instance_startup_lock", return_value=contextlib.nullcontext()), \
                    mock.patch.object(dev, "prepare_up") as prepare, mock.patch.object(dev, "stop_instance") as stop:
                with pytest.raises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                    dev.command_up(args)
                prepare.assert_not_called()
                stop.assert_not_called()

    def test_batch_partial_failure_preserves_receipts_and_does_not_replay(self):
        def reload(args):
            if args.name == "failed":
                dev.fail("装载尚未核验")
            print(json.dumps({"name": args.name, "asset_status": {"status": "current"}}))
        output, errors = io.StringIO(), io.StringIO()
        with mock.patch.object(dev, "reload_one", side_effect=reload) as execute, \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            with pytest.raises(SystemExit):
                dev.command_reload(self.args(name=["exact-one", "failed"], expected_asset_digest=[ASSET, ASSET],
                                             expected_generation_digest=[GENERATION, GENERATION]))
        result = json.loads(output.getvalue())
        assert (result["partial_success"])
        assert ([item["ok"] for item in result["items"]]) == ([True, False])
        assert ("尚未核验") in (result["items"][1]["error"])
        assert (execute.call_count) == (2)

    def test_batch_pauses_after_unknown_without_dispatching_remaining_targets(self):
        def reload(args):
            dev.record_reload_attempt(args.name, "unknown", "实际加载尚未核验")
            dev.fail("装载尚未核验")
        output = io.StringIO()
        with mock.patch.object(dev, "reload_one", side_effect=reload) as execute, \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(io.StringIO()):
            with pytest.raises(SystemExit):
                dev.command_reload(self.args(name=["exact-one", "not-dispatched"], expected_asset_digest=[ASSET, ASSET],
                                             expected_generation_digest=[GENERATION, GENERATION]))
        result = json.loads(output.getvalue())
        assert (execute.call_count) == (1)
        assert not (result["items"][0]["ok"])
        assert (result["items"][1]["status"]) == ("not_executed")

    def test_list_without_runtime_receipt_does_not_scan_historical_dependencies(self):
        self.manifest["asset_load"] = {"digest": ASSET, "source_files": [{"path": "dependency.js", "sha256": "e" * 64}]}
        (self.target / "instance.json").write_text(json.dumps(self.manifest), encoding="utf-8")
        output = io.StringIO()
        with mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, "{}", "")), \
                mock.patch.object(dev, "instance_belongs_to_workspace", return_value=True), \
                mock.patch.object(dev, "instance_entry", return_value={"name": "exact-one", "state": "running"}), \
                mock.patch.object(dev, "asset_contract") as source, contextlib.redirect_stdout(output):
            dev.command_ps(types.SimpleNamespace(all=True))
        source.assert_not_called()
        item = json.loads(output.getvalue())["instances"][0]
        assert (item["asset_status"]["status"]) == ("unknown")
        assert (item["asset_status"]["current_digest"]) is None
        assert (item["asset_status"]["loaded"]) == ({"digest": ASSET})
        assert ("source_files") in (json.loads((self.target / "instance.json").read_text())["asset_load"])

    @pytest.mark.parametrize("current_source", [True, False])
    def test_verified_receipt_requires_matching_bytes_process_source_and_preset(self, current_source):
        files = [{"path": "/opt/source.js", "sha256": "e" * 64}]
        expected = {"nonce": "new-nonce", "source_id": self.manifest["source_id"], "digest": ASSET,
                    "preset_id": "fixture", "files": files, "source_files": files, "configuration_digest": ASSET}
        receipt = {**{key: value for key, value in expected.items() if key != "files"}, "ok": True,
                   "files_digest": "sha256:" + hashlib.sha256(json.dumps(files, separators=(",", ":")).encode()).hexdigest(),
                   "pid": 123, "loaded_at": "new-loaded-time"}
        def assets(operation, *_args, **_kwargs):
            return files if operation == "applied" else {"digest": ASSET if current_source else "sha256:" + "c" * 64}
        with mock.patch.object(dev, "observe_generation", return_value=self.generation), \
                mock.patch.object(dev, "asset_contract", return_value={}), \
                mock.patch.object(dev, "asset_command", side_effect=assets), \
                mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(receipt), "")):
            status = dev.verify_load_receipt("exact-one", {}, expected)
        assert (status["status"]) == ("current" if current_source else "pending_reload")
        assert status["loaded"]["digest"] == ASSET
        assert status["current_digest"] == (ASSET if current_source else "sha256:" + "c" * 64)
        saved = json.loads((self.target / "instance.json").read_text())
        assert (saved["asset_load"]["container_id"]) == ("exact-container")
        assert (saved["asset_load"]["verification"]) == ("runtime-observer")
        assert (saved["asset_load"]["source_files"]) == (files)
        assert (saved["asset_load"]["configuration_digest"]) == (ASSET)
        assert (saved["asset_reload_attempt"]["status"]) == ("verified")
        for broken in ({**receipt, "nonce": "old-nonce"}, {**receipt, "files_digest": "invalid"}):
            self.save()
            with mock.patch.object(dev, "observe_generation", return_value=self.generation), \
                    mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(broken), "")), \
                    mock.patch.object(dev.time, "sleep"), contextlib.redirect_stderr(io.StringIO()):
                with pytest.raises(SystemExit):
                    dev.verify_load_receipt("exact-one", {}, expected)
            assert (json.loads((self.target / "instance.json").read_text())["asset_load"]) == (self.manifest["asset_load"])

    def test_previous_generation_receipt_cannot_claim_current_runtime_loaded(self):
        files = [{"path": "/opt/source.js", "sha256": "e" * 64}]
        expected = {"nonce": "new-nonce", "source_id": self.manifest["source_id"], "digest": ASSET,
                    "preset_id": "fixture", "files": files}
        receipt = {**{key: value for key, value in expected.items() if key != "files"}, "ok": True,
                   "files_digest": "sha256:" + hashlib.sha256(json.dumps(files, separators=(",", ":")).encode()).hexdigest(),
                   "pid": 123, "loaded_at": "new-loaded-time"}
        with mock.patch.object(dev, "observe_generation", side_effect=[self.generation, {**self.generation, "id": "another-container"}]), \
                mock.patch.object(dev, "run", return_value=subprocess.CompletedProcess([], 0, json.dumps(receipt), "")), \
                mock.patch.object(dev, "stop_instance") as stop, contextlib.redirect_stderr(io.StringIO()) as errors:
            with pytest.raises(SystemExit):
                dev.verify_load_receipt("exact-one", {}, expected)
        assert "前一运行代次" in errors.getvalue()
        assert json.loads((self.target / "instance.json").read_text())["asset_load"] == self.manifest["asset_load"]
        stop.assert_not_called()

    def test_mid_reload_source_change_cannot_produce_success(self):
        with mock.patch.object(dev, "asset_contract", return_value={}), \
                mock.patch.object(dev, "asset_command", return_value={"digest": "changed"}), \
                contextlib.redirect_stderr(io.StringIO()):
            with pytest.raises(SystemExit):
                dev.assert_reload_source({"reload_manifest": self.manifest, "reload_source_digest": ASSET})
        assert (json.loads((self.target / "instance.json").read_text())["asset_load"]["digest"]) == ("previous-success")

    def test_failure_after_stop_keeps_last_receipt_and_marks_unknown(self):
        def fail_after_stop(*_):
            dev.record_reload_attempt("exact-one", "running", "正在重载")
            dev.fail("装载尚未核验")
        args = self.args(source=self.manifest["source_id"], mode="eval", analysis_workspace=None,
                         reload_manifest=self.manifest)
        with mock.patch.object(dev, "assert_reload_cas"), \
                mock.patch.object(dev, "model_policy_start_lock", return_value=contextlib.nullcontext()), \
                mock.patch.object(dev, "instance_startup_lock", return_value=contextlib.nullcontext()), \
                mock.patch.object(dev, "prepare_up", return_value=({}, (self.target, self.manifest))), \
                mock.patch.object(dev, "existing_runtime_environment", return_value={}), \
                mock.patch.object(dev, "_command_up", side_effect=fail_after_stop), contextlib.redirect_stderr(io.StringIO()):
            with pytest.raises(SystemExit):
                dev.command_up(args)
        saved = json.loads((self.target / "instance.json").read_text())
        assert (saved["asset_load"]) == (self.manifest["asset_load"])
        assert (saved["asset_reload_attempt"]["status"]) == ("unknown")
