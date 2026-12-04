"""SDK 模式的来源生成和 CLI 分流；运行行为另由真实标准容器验证。"""
import pytest
import contextlib
import importlib.util
from importlib.machinery import SourceFileLoader
import io
import json
from pathlib import Path
import tempfile
import types

from unittest import mock

ADAPTER = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_loader("dsh_sdk_dev", SourceFileLoader("dsh_sdk_dev", str(ADAPTER / "dsh-dev")))
dev = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dev)


class TestSdkMode:
    @pytest.mark.parametrize("configured", [False, True])
    def test_sdk_projects_deployment_values_and_preserves_explicit_empty_values(self, tmp_path, configured):
        path = tmp_path / "input.json"
        path.write_text(json.dumps({"input": "test"}))
        deployment_url = "https://deployment.fixture.invalid"
        if configured:
            deployment = tmp_path / "config/deployment.yaml"
            deployment.parent.mkdir()
            deployment.write_text(f"runtimeEnvironment:\n  SERVICE_URL: {deployment_url}\n  UNDECLARED_VALUE: fixture\n")
        contract = {"profile": "sdk", "agent_id": "sdk-example", "source_id": "business:sdk-example",
                    "source_kind": "business", "preset_id": "sdk-example", "image": {"local_image_tag": "standard"},
                    "workspace": "workspace", "presets": "presets", "managed": "managed",
                    "optional_env_names": ["SERVICE_URL", "OPTIONAL_MODEL"],
                    "environment_defaults": {"SERVICE_URL": "http://default.test", "OPTIONAL_MODEL": ""}}
        identity = {"image_id": "image", "image_tag": "standard", "platform": "linux/amd64", "image_build_fingerprint": "fingerprint"}
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.dict(dev.os.environ, {"SERVICE_URL": "", "HEP_TEST_INSTANCE_REGISTRY": "file"}, clear=True))
            stack.enter_context(mock.patch.object(dev, "REPO", tmp_path))
            returns = {"resolve": contract, "instance_dir": tmp_path, "existing_instance": None,
                       "running_dsh_image_id": (None, False), "read_model_policy": {
                           "default": None, "source": "platform", "sha256": "policy",
                           "manifest_sha256": "manifest", "allowed": [], "credential_refs": []},
                       "validate_image_identity": identity, "prepare_harness_projection": {},
                       "runtime_mounts": [], "model_policy_patch": [], "source_local_model_routes": {}}
            for name, value in returns.items():
                stack.enter_context(mock.patch.object(dev, name, return_value=value))
            for name in ["require_unused_docker_name", "assert_direct_model_available", "check_environment",
                         "assert_asset_dependencies", "check_managed_plugin_dependencies"]:
                stack.enter_context(mock.patch.object(dev, name))
            launch = stack.enter_context(mock.patch.object(dev, "start_sdk_worker"))
            launch.return_value.wait.return_value = 0
            dev.command_sdk_run(types.SimpleNamespace(source="business:sdk-example", instance="sdk-example", input_file=str(path)))
            environment = launch.call_args.kwargs["env"]
            assert environment["SERVICE_URL"] == (deployment_url if configured else "")
            assert environment["OPTIONAL_MODEL"] == ""
            assert "UNDECLARED_VALUE" not in environment
            assert dev.os.environ["SERVICE_URL"] == ""
            assert json.loads((tmp_path / "sdk-launch.json").read_text())["environmentNames"] == ["SERVICE_URL", "OPTIONAL_MODEL"]

    def test_sdk_creation_is_owned_by_business_agents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with pytest.raises(ValueError, match="business-agents"):
                dev.create_harness("sdk-example", repo=root, profile="sdk")

    def test_web_creation_is_owned_by_business_agents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with pytest.raises(ValueError, match="business-agents"):
                dev.create_harness("web-example", repo=root)

    def test_sdk_runner_rejects_web_before_inspecting_or_starting_containers(self):
        with mock.patch.object(dev, "resolve", return_value={"profile": "web"}), mock.patch.object(dev, "run") as execute:
            with pytest.raises(SystemExit):
                dev.command_sdk_run(types.SimpleNamespace(source="experiment:example"))
            execute.assert_not_called()

    def test_sdk_url_has_no_http_entry_and_requires_no_running_process(self):
        with mock.patch.object(dev, "load_instance", return_value=(Path("/unused"), {"profile": "sdk"})), mock.patch.object(dev, "require_docker_registration") as inspect:
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                dev.command_url(types.SimpleNamespace(name="sdk-example"))
            assert (json.loads(output.getvalue())["url"]) is None
            inspect.assert_not_called()

    def test_invalid_session_id_fails_before_docker_or_state_creation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "input.json"
            path.write_text(json.dumps({"input": "test", "session_id": 17}))
            with mock.patch.object(dev, "resolve", return_value={"profile": "sdk"}), mock.patch.object(dev, "existing_instance") as inspect:
                with pytest.raises(SystemExit):
                    dev.command_sdk_run(types.SimpleNamespace(source="experiment:example", instance="sdk-example", input_file=str(path)))
                inspect.assert_not_called()

    def test_existing_sdk_instance_missing_home_never_creates_an_empty_replacement(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory)
            input_file = target / "input.json"
            input_file.write_text(json.dumps({"input": "continue"}))
            manifest = {"profile": "sdk", "home_directory": str(target / "dsh-home")}
            with mock.patch.object(dev, "resolve", return_value={"profile": "sdk"}), \
                 mock.patch.object(dev, "instance_dir", return_value=target), \
                 mock.patch.object(dev, "existing_instance", return_value=(target, manifest)), \
                 mock.patch.object(dev, "validate_existing_identity"), \
                 mock.patch.object(dev, "require_docker_registration") as inspect, \
                 mock.patch.object(dev, "start_sdk_worker") as launch:
                with pytest.raises(SystemExit):
                    dev.command_sdk_run(types.SimpleNamespace(source="experiment:example", instance="sdk-example", input_file=str(input_file)))
                inspect.assert_not_called()
                launch.assert_not_called()
                assert not ((target / "dsh-home").exists())

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_existing_sdk_instance_must_keep_its_registered_plain_home(self, case_index_1):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory)
            input_file = target / 'input.json'
            input_file.write_text(json.dumps({'input': 'continue'}))
            actual = target / 'actual-home'
            actual.mkdir()
            (target / 'dsh-home').symlink_to(actual, target_is_directory=True)
            recorded = tuple((str(target / 'dsh-home'), str(actual), None))[case_index_1]
            with mock.patch.object(dev, 'resolve', return_value={'profile': 'sdk'}), mock.patch.object(dev, 'instance_dir', return_value=target), mock.patch.object(dev, 'existing_instance', return_value=(target, {'profile': 'sdk', 'home_directory': recorded})), mock.patch.object(dev, 'validate_existing_identity'), mock.patch.object(dev, 'require_docker_registration') as inspect:
                with pytest.raises(SystemExit):
                    dev.command_sdk_run(types.SimpleNamespace(source='experiment:example', instance='sdk-example', input_file=str(input_file)))
                inspect.assert_not_called()

    def test_stop_marker_prevents_source_resolution_and_launch(self):
        with tempfile.TemporaryDirectory() as directory:
            marker = Path(directory) / "stop-requested"
            marker.touch()
            output = io.StringIO()
            with mock.patch.dict(dev.os.environ, {"HARNESS_SDK_STOP_FILE": str(marker)}), \
                 mock.patch.object(dev, "resolve") as resolve, contextlib.redirect_stdout(output):
                with pytest.raises(SystemExit):
                    dev.command_sdk_run(types.SimpleNamespace(instance="sdk-example"))
                resolve.assert_not_called()
                receipt = json.loads(output.getvalue())
                assert (receipt["status"]) == ("stopped")
                assert not (receipt["runtime_started"])

    def test_cancel_during_preparation_preserves_completed_instance_and_never_starts_node(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory)
            home = target / "dsh-home"; home.mkdir()
            path = target / "input.json"; path.write_text(json.dumps({"input": "test"}))
            marker = target / "stop-requested"
            manifest = {"profile": "sdk", "home_directory": str(home), "sdk_operation_id": "old-operation", "status": "completed"}
            recorded = target / "instance.json"; recorded.write_text(json.dumps(manifest))
            original = recorded.read_bytes()
            contract = {"profile": "sdk", "agent_id": "sdk-example"}
            def preparing(_contract, **_identity_options):
                marker.touch()
                return {"image_id": "fixture-image"}
            with mock.patch.dict(dev.os.environ, {"HARNESS_SDK_STOP_FILE": str(marker)}), \
                 mock.patch.object(dev, "resolve", return_value=contract), \
                 mock.patch.object(dev, "instance_dir", return_value=target), \
                 mock.patch.object(dev, "existing_instance", return_value=(target, manifest)), \
                 mock.patch.object(dev, "validate_existing_identity"), \
                 mock.patch.object(dev, "require_docker_registration"), \
                 mock.patch.object(dev, "running_dsh_image_id", return_value=(None, False)), \
                 mock.patch.object(dev, "read_model_policy", return_value={}), \
                 mock.patch.object(dev, "assert_direct_model_available"), \
                 mock.patch.object(dev, "check_environment"), \
                 mock.patch.object(dev, "validate_image_identity", side_effect=preparing), \
                 mock.patch.object(dev, "start_sdk_worker") as launch, contextlib.redirect_stdout(io.StringIO()):
                with pytest.raises(SystemExit):
                    dev.command_sdk_run(types.SimpleNamespace(source="experiment:example", instance="sdk-example", input_file=str(path)))
                launch.assert_not_called()
                assert (recorded.read_bytes()) == (original)
