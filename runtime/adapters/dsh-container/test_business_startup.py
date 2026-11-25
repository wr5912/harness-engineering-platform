"""业务启动的 Python 接缝测试；实际渲染与权限决策由 TypeScript 测试覆盖。"""
import pytest
import contextlib
import importlib.util
import io
import json
from importlib.machinery import SourceFileLoader
from pathlib import Path
import tempfile
import types

import subprocess
from unittest import mock

ADAPTER = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_loader("dsh_dev_business", SourceFileLoader("dsh_dev_business", str(ADAPTER / "dsh-dev")))
dev = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dev)


class TestBusinessStartup:
    @pytest.fixture(autouse=True)
    def setup(self, request, monkeypatch):
        self.pytest_request = request
        temporary = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(temporary.cleanup)
        self.root = Path(temporary.name)
        self.state = self.root / "instances"
        monkeypatch.setattr(dev.InstanceRegistry, "postgres", False)
        self.contract = {"source_id": "business:soc", "source_kind": "business", "agent_id": "soc", "preset_id": "soc",
                         "workspace": str(self.root / "workspace"), "presets": str(self.root / "presets"), "managed": str(self.root / "managed"),
                         "image": {"local_image_tag": "standard-image"}, "required_env_names": []}
        for target, value in [("REPO", self.root), ("STATE_ROOT", self.state), ("resolve", mock.Mock(return_value=self.contract)),
                              ("current_web_base_path", mock.Mock(return_value="/assistant/"))]:
            patch = mock.patch.object(dev, target, value); patch.start(); self.pytest_request.addfinalizer(patch.stop)

    def args(self, **values):
        defaults = dict(source="business:soc", mode="verification", name="business-test", port=53191, analysis_workspace=None,
                        plugin_node_modules=None, lan_access=False, unsafe_no_auth=False, skip_testing_notice=False, trusted_host=None,
                        business_control=str(self.root / "launch.json"), dry_run=True, replace=False, migrate_home=False)
        defaults.update(values)
        return types.SimpleNamespace(**defaults)

    def helper(self):
        def launch(_file, target):
            identity = target.get("identityMode", "published")
            return {"assetRoot": str(self.root), "sourceDigest": "sha256:fixed", "registered": False,
                    "development": identity == "development", "identityMode": identity,
                    "accessMode": target.get("accessMode", "authenticated")}
        return mock.patch.object(dev, "business_helper", side_effect=launch)

    def test_business_dry_run_preserves_tree_and_closes_direct_flags(self):
        args = self.args()
        policy = {"agent_id": "soc", "source": "platform", "default": {"provider": "fixture", "model": "fixture"},
                  "allowed": [], "sha256": "fixture", "manifest_sha256": None, "credential_refs": []}
        with self.helper(), mock.patch.object(dev, "read_model_policy", return_value=policy), \
             mock.patch.object(dev, "run") as commands, contextlib.redirect_stdout(io.StringIO()) as output:
            contract, current = dev.prepare_up(args)
            dev._command_up(args, contract, current)
        assert not (self.state.exists())
        assert not (args.lan_access)
        assert not (args.unsafe_no_auth)
        assert (args.skip_testing_notice)
        commands.assert_not_called()
        plan = json.loads(output.getvalue())
        assert (plan["business_control"]["scheduling_supported"])
        assert (plan["network"]) == ("private bridge (host port 127.0.0.1 only)")

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_business_rejects_unsafe_flags_and_existing_unmanaged_home(self, case_index_1):
        changes = tuple(({'unsafe_no_auth': True}, {'lan_access': True}, {'migrate_home': True}))[case_index_1]
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.prepare_up(self.args(**changes))
        home = self.state / 'business-test/dsh-home'
        home.mkdir(parents=True)
        (home / 'old-session').write_text('preserve')
        with self.helper(), mock.patch.object(dev, 'read_model_policy', return_value={'source': 'platform', 'default': None}), contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.prepare_up(self.args())
        assert '只有无需认证的实例可以复用保留的 HOME' in error.getvalue()
        assert (home / 'old-session').read_text() == 'preserve'

    def test_existing_registration_cannot_switch_business_boundary(self):
        for old_business, new_file in [(None, str(self.root / "launch.json")), ({"runtime_generation": "existing"}, None)]:
            manifest = {"port": 53191, **({"business_control": old_business} if old_business else {})}
            with mock.patch.object(dev, "existing_instance", return_value=(self.state, manifest)), \
                 mock.patch.object(dev, "validate_existing_identity"), contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                dev.prepare_up(self.args(business_control=new_file))

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_retained_home_only_reused_for_anonymous_access_without_writes(self, case_index_1):
        home = self.state / 'business-test/dsh-home'
        home.mkdir(parents=True)
        session = home / 'old-session'
        session.write_text('preserve')
        (development, access_mode) = tuple([(True, 'anonymous'), (True, 'authenticated'), (False, 'anonymous'), (False, 'authenticated')])[case_index_1]
        launch = {'assetRoot': str(self.root), 'sourceDigest': 'sha256:fixed', 'registered': False, 'development': development, 'identityMode': 'development' if development else 'published', 'accessMode': access_mode}
        with mock.patch.object(dev, 'business_helper', return_value=launch), mock.patch.object(dev, 'read_model_policy', return_value={'source': 'platform', 'default': None}):
            if access_mode == 'anonymous':
                (contract, current) = dev.prepare_up(self.args())
                assert current is None
                assert contract['business_control']['runtime_generation']
            else:
                with contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
                    dev.prepare_up(self.args())
                assert '只有无需认证的实例可以复用保留的 HOME' in error.getvalue()
        assert session.read_text() == 'preserve'
        assert list(home.parent.iterdir()) == [home]
        home.rename(self.root / 'original-home')
        home.symlink_to(self.root / 'original-home', target_is_directory=True)
        with mock.patch.object(dev, 'business_helper', return_value={**launch, 'development': True, 'accessMode': 'anonymous'}), mock.patch.object(dev, 'read_model_policy', return_value={'source': 'platform', 'default': None}), contextlib.redirect_stderr(io.StringIO()) as error, pytest.raises(SystemExit):
            dev.prepare_up(self.args())
        assert '只有无需认证的实例可以复用保留的 HOME' in error.getvalue()

    @pytest.mark.parametrize('case_index_1', range(3))
    @pytest.mark.parametrize('case_index_2', range(3))
    def test_creation_policy_validates_retained_home_before_gateway_registration(self, case_index_1, case_index_2):
        home = self.state / 'business-test/dsh-home'
        home.mkdir(parents=True)
        (home / 'session').write_text('preserve')
        (identity, access) = tuple([('development', 'anonymous'), ('development', 'authenticated'), ('published', 'anonymous')])[case_index_1]
        with self.helper(), mock.patch.object(dev, 'read_model_policy', return_value={'source': 'platform', 'default': None}):
            args = self.args(business_access_mode=access, business_identity_mode=identity)
            if access == 'anonymous':
                dev.prepare_up(args)
            else:
                with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                    dev.prepare_up(args)
        assert (home / 'session').read_text() == 'preserve'
        changes = tuple(({'business_control': None, 'business_access_mode': 'anonymous', 'business_identity_mode': 'development'}, {'business_access_mode': 'anonymous'}, {'business_identity_mode': 'development'}))[case_index_2]
        with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.prepare_up(self.args(**changes))
        with mock.patch.object(dev, 'existing_instance', return_value=(self.state, {})), contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
            dev.prepare_up(self.args(business_access_mode='anonymous', business_identity_mode='development'))

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_development_refreshes_source_and_preserves_runtime_generation(self, case_index_1):
        manifest = {'port': 53191, 'business_control': {'runtime_generation': 'existing', 'source_digest': 'sha256:old'}}
        policy = {'agent_id': 'soc', 'source': 'platform', 'default': {'provider': 'fixture', 'model': 'fixture'}, 'allowed': []}
        development = tuple((True, False))[case_index_1]
        with mock.patch.object(dev, 'existing_instance', return_value=(self.state, manifest)), mock.patch.object(dev, 'validate_existing_identity'), mock.patch.object(dev, 'read_model_policy', return_value=policy), mock.patch.object(dev, 'business_helper', return_value={'assetRoot': str(self.root), 'sourceDigest': 'sha256:new', 'registered': True, 'development': development, 'identityMode': 'development' if development else 'published', 'accessMode': 'authenticated'}):
            args = self.args(model_policy='policy.json', replace=True)
            if development:
                (contract, _) = dev.prepare_up(args)
                assert contract['business_control']['source_digest'] == 'sha256:new'
                assert contract['business_control']['runtime_generation'] == 'existing'
            else:
                with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                    dev.prepare_up(args)

    def test_creation_identity_reaches_preflight_and_renderer_before_registration(self):
        with self.helper() as helper, mock.patch.object(dev, "read_model_policy", return_value={"source": "platform", "default": None}):
            contract, _ = dev.prepare_up(self.args(business_access_mode="anonymous", business_identity_mode="development"))
            assert (helper.call_args.args[1]["identityMode"]) == ("development")
            assert (helper.call_args.args[1]["accessMode"]) == ("anonymous")
            contract["patch"] = "/opt/dsh-managed/managed.patch.yml"
            with mock.patch.object(dev, "workspace_id", return_value="workspace-fixture"):
                dev.render_business_instance(contract, "business-test", 53191, "compose-fixture")
            assert (helper.call_args.args[1]["identityMode"]) == ("development")
            assert (helper.call_args.args[1]["accessMode"]) == ("anonymous")

    def test_business_environment_uses_instance_patch_in_current_and_historical_operations(self):
        contract = {**self.contract, "patch": "managed.patch.yml", "evaluation_patch": "evaluation.patch.yml", "business_control": {"source_digest": "fixed"}}
        current = dev.compose_env(contract, "verification", 53191, "business-test")
        historical = dev.instance_compose_env({"name": "business-test", "business_control": {"runtime_generation": "fixed"}})
        expected = str(self.state / "business-test/business.patch.yml")
        assert (current["DSH_BUSINESS_PATCH_HOST"]) == (expected)
        assert (historical["DSH_BUSINESS_PATCH_HOST"]) == (expected)

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_business_url_returns_only_verified_gateway_entry_without_owner_log_lookup(self, case_index_1):
        manifest = {'agent_id': 'soc', 'business_control': {'runtime_generation': 'fixed'}}
        url = 'http://business.localhost:53190/agents/soc/instances/business-test/'
        status = tuple([200, 401])[case_index_1]
        output = io.StringIO()
        response = {'url': url, 'ready': True, 'httpStatus': status}
        with mock.patch.object(dev, 'load_instance', return_value=(self.state, manifest)), mock.patch.object(dev, 'require_docker_registration'), mock.patch.object(dev, 'running_container'), mock.patch.object(dev, 'business_command', return_value=response) as run, mock.patch.object(dev.urllib.request, 'build_opener') as opener, contextlib.redirect_stdout(output):
            dev.command_url(types.SimpleNamespace(name='business-test', non_interactive=False))
        assert output.getvalue().strip() == url
        assert '--check-entry' in run.call_args.args[0]
        opener.assert_not_called()

    def test_business_url_preserves_probe_failure_without_returning_link(self):
        manifest = {"agent_id": "soc", "business_control": {"runtime_generation": "fixed"}}
        output, error = io.StringIO(), io.StringIO()
        response = {"url": "http://business.localhost/", "ready": False,
                    "detail": "业务网关入口返回 HTTP 403；Runtime 接入版本未报告，请重载该实例后重试"}
        with mock.patch.object(dev, "load_instance", return_value=(self.state, manifest)), \
             mock.patch.object(dev, "require_docker_registration"), mock.patch.object(dev, "running_container"), \
             mock.patch.object(dev, "business_command", return_value=response), \
             contextlib.redirect_stdout(output), contextlib.redirect_stderr(error), pytest.raises(SystemExit):
            dev.command_url(types.SimpleNamespace(name="business-test", non_interactive=False))
        assert (output.getvalue()) == ("")
        assert (response["detail"]) in (error.getvalue())

    def test_business_url_reports_real_entry_error_without_node_warning(self):
        config = self.root / "config/business-access.json"
        config.parent.mkdir()
        config.write_text(json.dumps({"enabled": True, "gateway": {"instances": []}}))
        manifest = {"agent_id": "soc", "business_control": {"runtime_generation": "fixed"}}
        stderr = io.StringIO()
        with mock.patch.object(dev, "load_instance", return_value=(self.state, manifest)), \
             mock.patch.object(dev, "require_docker_registration"), mock.patch.object(dev, "running_container"), \
             mock.patch.object(dev.urllib.request, "build_opener") as opener, \
             contextlib.redirect_stderr(stderr), pytest.raises(SystemExit):
            dev.command_url(types.SimpleNamespace(name="business-test", non_interactive=False))
        assert ("实例未向业务网关开放") in (stderr.getvalue())
        assert ("Warning") not in (stderr.getvalue())
        assert ("配置或来源文件解析失败") not in (stderr.getvalue())
        opener.assert_not_called()

    def test_business_helper_reports_safe_specific_failure_category(self):
        error = "BUSINESS_STARTUP_ERROR:业务来源 MCP manager 声明冲突或配置无效\n"
        result = subprocess.CompletedProcess([], 1, "", "private-secret-value\n" + error)
        stderr = io.StringIO()
        with mock.patch.object(dev.subprocess, "run", return_value=result), contextlib.redirect_stderr(stderr), pytest.raises(SystemExit):
            dev.business_helper(str(self.root / "launch.json"), {"compose": "services: {}"})
        assert ("业务来源 MCP manager 声明冲突或配置无效") in (stderr.getvalue())
        assert ("private-secret-value") not in (stderr.getvalue())
