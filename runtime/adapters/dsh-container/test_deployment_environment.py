"""GUI/CLI 共用持久运行参数入口，使用隔离的实例执行边界。"""

from contextlib import nullcontext
import importlib.util
from importlib.machinery import SourceFileLoader
import json
from pathlib import Path
import os
import sys
from types import SimpleNamespace

import pytest


@pytest.fixture
def dev(monkeypatch):
    adapter = Path(__file__).parent / "dsh-dev"
    spec = importlib.util.spec_from_loader("deployment_env_dev", SourceFileLoader("deployment_env_dev", str(adapter)))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def configure(root, text):
    path = root / "config/deployment.yaml"
    path.parent.mkdir(parents=True)
    path.write_text(text, encoding="utf-8")


def run_cli(dev, tmp_path, monkeypatch, arguments):
    monkeypatch.setenv("HARNESS_ASSET_ROOT", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["dsh-dev", "--repo", str(tmp_path), *arguments])
    dev.main()


def test_runtime_environment_has_no_cwd_or_transient_shell_dependency(dev, tmp_path, monkeypatch):
    assert dev.deployment_runtime_environment(tmp_path) == {}
    configure(tmp_path, "runtimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n")
    monkeypatch.chdir(tmp_path.parent)
    assert dev.deployment_runtime_environment(tmp_path)["INSPECTION_ASSET_URL"] == "http://host.docker.internal:53001/api/v1/assets"


def test_instance_secret_publishes_from_data_scratch(dev, tmp_path, monkeypatch):
    monkeypatch.setattr(dev, "REPO", tmp_path)
    directory = tmp_path / ".hep/state/instances/zz-test-scratch"
    directory.mkdir(parents=True)
    replace = os.replace
    observed = []

    def record(source, target):
        observed.append(source)
        replace(source, target)

    monkeypatch.setattr(dev.os, "replace", record)
    dev.write_runtime_environment(directory, {"FIXTURE": "updated"}, os.getuid(), os.getgid())
    target = directory / dev.RUNTIME_ENV_SECRET_FILE
    assert json.loads(target.read_text()) == {"FIXTURE": "updated"}
    assert target.stat().st_mode & 0o777 == 0o600
    assert len(observed) == 1
    work = tmp_path / ".tmp/work"
    assert observed[0].parent.parent == work
    assert list(work.iterdir()) == []
    assert list(directory.iterdir()) == [target]


def test_instance_secret_refuses_linked_data_scratch(dev, tmp_path, monkeypatch):
    repository, outside = tmp_path / "data", tmp_path / "other"
    directory = repository / ".hep/state/instances/zz-test-scratch"
    directory.mkdir(parents=True)
    outside.mkdir()
    (repository / ".tmp").symlink_to(outside, target_is_directory=True)
    monkeypatch.setattr(dev, "REPO", repository)
    with pytest.raises(ValueError, match="实体目录"):
        dev.write_runtime_environment(directory, {"FIXTURE": "blocked"}, os.getuid(), os.getgid())
    assert list(directory.iterdir()) == []
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize("mapping", ["[]", "null", "{BAD: 123}", "{'NOT=ENV': value}"])
def test_runtime_environment_requires_native_environment_string_mapping(dev, tmp_path, mapping):
    configure(tmp_path, "runtimeEnvironment: " + mapping + "\n")
    with pytest.raises(ValueError, match="runtimeEnvironment"):
        dev.deployment_runtime_environment(tmp_path)


@pytest.mark.parametrize("command", ["up", "reload"])
def test_web_instance_projects_only_declared_deployment_environment(dev, tmp_path, monkeypatch, command):
    url = "http://host.docker.internal:53001/api/v1/assets"
    configure(tmp_path, f"runtimeEnvironment:\n  INSPECTION_ASSET_URL: {url}\n  UNDECLARED_RUNTIME_VALUE: fixture\n")
    monkeypatch.setenv("INSPECTION_ASSET_URL", "http://old-transient.invalid")
    monkeypatch.delenv("UNDECLARED_RUNTIME_VALUE", raising=False)
    contract = {"source_id": "business:fixture", "required_env_names": ["INSPECTION_ASSET_URL"]}
    manifest = {"source_id": contract["source_id"], "mode": "verification", "port": 18500,
                "asset_root": str(tmp_path), "mounts": {}}
    asset_digest, generation_digest = ("sha256:" + digit * 64 for digit in "ab")
    status = {"current_digest": asset_digest, "generation_digest": generation_digest}
    current = (tmp_path, manifest) if command == "reload" else None
    monkeypatch.setattr(dev, "reload_snapshot", lambda _name: (contract, manifest, status))
    monkeypatch.setattr(dev, "prepare_up", lambda _args: (contract, current))
    monkeypatch.setattr(dev, "model_policy_start_lock", lambda _repo: nullcontext())
    monkeypatch.setattr(dev, "instance_startup_lock", nullcontext)
    monkeypatch.setattr(dev, "warn_runtime_image_references", lambda: None)
    observed = []

    def runtime_boundary(_args, prepared, _current):
        observed.append(prepared["runtime_environment_values"])
        print(json.dumps({"asset_status": {"status": "current"}}))

    monkeypatch.setattr(dev, "_command_up", runtime_boundary)
    arguments = (["reload", "fixture", "--expected-asset-digest", asset_digest,
                  "--expected-generation-digest", generation_digest] if current else
                 ["up", "--name", "fixture", "--source", contract["source_id"], "--mode", "eval", "--port", "18500"])
    run_cli(dev, tmp_path, monkeypatch, arguments)
    assert observed == [{"INSPECTION_ASSET_URL": url}]
    assert os.environ["INSPECTION_ASSET_URL"] == "http://old-transient.invalid"
    assert "UNDECLARED_RUNTIME_VALUE" not in os.environ


def test_broken_public_configuration_does_not_block_stopping_or_reading_existing_instances(dev, tmp_path, monkeypatch):
    configure(tmp_path, "runtimeEnvironment: []\n")
    observed = []
    monkeypatch.setattr(dev, "command_delete", lambda args: observed.append(args.name))
    run_cli(dev, tmp_path, monkeypatch, ["delete", "fixture"])
    assert observed == ["fixture"]


def test_existing_secret_does_not_hide_deployment_updates_from_execution(dev, tmp_path, monkeypatch):
    configure(tmp_path, "runtimeEnvironment: {OLD_SETTING: current, NEW_REQUIRED: present}\n")
    monkeypatch.setattr(dev, "REPO", tmp_path)
    instance = tmp_path / "instance"
    instance.mkdir()
    dev.write_runtime_environment(instance, {"OLD_SETTING": "previous", "LEGACY_TOKEN": "fixture"}, os.getuid(), os.getgid())
    contract = {"source_id": "business:fixture", "required_env_names": ["NEW_REQUIRED"],
                "optional_env_names": ["OLD_SETTING", "LEGACY_TOKEN"]}
    args = SimpleNamespace(name="fixture", mode="verification", analysis_workspace=None)
    current = (instance, {"asset_root": str(tmp_path), "source_id": contract["source_id"], "mode": args.mode,
                          "runtime_environment_secret": dev.RUNTIME_ENV_SECRET_FILE})

    values, sources, changed = dev.resolve_launch_environment(args, contract, current)
    assert values == {"OLD_SETTING": "current", "NEW_REQUIRED": "present", "LEGACY_TOKEN": "fixture"}
    assert sources == {"OLD_SETTING": "deployment", "NEW_REQUIRED": "deployment", "LEGACY_TOKEN": "instance-legacy"}
    assert changed == ["NEW_REQUIRED", "OLD_SETTING"]
    dev.check_environment(contract, None, values)

    args.retain_runtime_env = ["OLD_SETTING"]
    values, sources, _ = dev.resolve_launch_environment(args, contract, current)
    assert values["OLD_SETTING"] == "previous"
    assert sources["OLD_SETTING"] == "instance-override"
    assert values["NEW_REQUIRED"] == "present"


def test_launch_confirmation_rejects_changed_runtime_inputs(dev, monkeypatch, capsys):
    monkeypatch.setenv("HEP_INSTANCE_PREVIEW_KEY", "1" * 64)
    args = SimpleNamespace(name="fixture", mode="verification", port=18500)
    contract = {"source_id": "business:fixture", "image": {"image_id": "sha256:" + "2" * 64},
                "runtime_environment_values": {"LOCAL_TOKEN": "fixture-secret"}}
    dev.confirm_launch_plan(args, contract, None)
    args.expected_launch_digest = contract["launch_digest"]
    dev.confirm_launch_plan(args, contract, None)

    contract["runtime_environment_values"]["LOCAL_TOKEN"] = "updated-secret"
    with pytest.raises(SystemExit):
        dev.confirm_launch_plan(args, contract, None)
    error = capsys.readouterr().err
    assert "请重新预览" in error
    assert "fixture-secret" not in error and "updated-secret" not in error
