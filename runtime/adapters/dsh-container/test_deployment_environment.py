"""GUI/CLI 共用持久运行参数入口；不启动 Docker。"""

import importlib.util
from importlib.machinery import SourceFileLoader
from pathlib import Path
import os
import sys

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


def test_runtime_environment_has_no_cwd_or_transient_shell_dependency(dev, tmp_path, monkeypatch):
    assert dev.deployment_runtime_environment(tmp_path) == {}
    configure(tmp_path, "runtimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n")
    monkeypatch.chdir(tmp_path.parent)
    assert dev.deployment_runtime_environment(tmp_path)["INSPECTION_ASSET_URL"] == "http://host.docker.internal:53001/api/v1/assets"


@pytest.mark.parametrize("mapping", ["[]", "null", "{BAD: 123}", "{'NOT=ENV': value}"])
def test_runtime_environment_requires_native_environment_string_mapping(dev, tmp_path, mapping):
    configure(tmp_path, "runtimeEnvironment: " + mapping + "\n")
    with pytest.raises(ValueError, match="runtimeEnvironment"):
        dev.deployment_runtime_environment(tmp_path)


@pytest.mark.parametrize("arguments,handler", [
    (["up", "--name", "fixture", "--source", "business:test01", "--port", "18500"], "command_up"),
    (["reload", "fixture"], "command_reload"),
    (["sdk-run", "--source", "business:test01", "--instance", "fixture", "--input-file", "input.json"], "command_sdk_run"),
    (["image-switch", "fixture", "--image-tag", "fixture:v1", "--image-id", "sha256:" + "1" * 64,
      "--image-fingerprint", "sha256:" + "2" * 64, "--image-platform", "linux/amd64"], "command_image_switch"),
])
def test_every_instance_execution_entry_activates_persistent_environment(dev, tmp_path, monkeypatch, arguments, handler):
    configure(tmp_path, "runtimeEnvironment:\n  INSPECTION_ASSET_URL: http://host.docker.internal:53001/api/v1/assets\n")
    monkeypatch.setenv("INSPECTION_ASSET_URL", "http://old-transient.invalid")
    observed = []
    monkeypatch.setattr(dev, handler, lambda _args: observed.append(os.environ.get("INSPECTION_ASSET_URL")))
    monkeypatch.setattr(sys, "argv", ["dsh-dev", "--repo", str(tmp_path), *arguments])
    dev.main()
    assert observed == ["http://host.docker.internal:53001/api/v1/assets"]


def test_broken_public_configuration_does_not_block_stopping_or_reading_existing_instances(dev, tmp_path, monkeypatch):
    configure(tmp_path, "runtimeEnvironment: []\n")
    observed = []
    monkeypatch.setattr(dev, "command_delete", lambda args: observed.append(args.name))
    monkeypatch.setattr(sys, "argv", ["dsh-dev", "--repo", str(tmp_path), "delete", "fixture"])
    dev.main()
    assert observed == ["fixture"]
