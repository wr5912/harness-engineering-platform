"""跨数据工作区的 Docker 原生端口保留，不查询宿主真实 Docker。"""

import importlib.util
import json
import subprocess
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest


ADAPTER = Path(__file__).resolve().parent


@pytest.fixture
def dev(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_loader("instance_ports_dev", SourceFileLoader("instance_ports_dev", str(ADAPTER / "dsh-dev")))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "REPO", tmp_path / "data")
    monkeypatch.setattr(module, "STATE_ROOT", module.REPO / ".hep/state/instances")
    monkeypatch.setattr(module.InstanceRegistry, "postgres", False)
    monkeypatch.setattr(module, "port_in_use", lambda _port: False)
    return module


def binding(dev, name, root, port, state="exited", **overrides):
    target = root / ".hep/state/instances" / name
    value = {"name": name, "Name": name, "Service": "dsh", "Project": dev.project_name(name), "State": state,
             "ConfigFiles": str(target / "compose.yaml"), "WorkingDir": str(target),
             "port_bindings": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]}}
    value.update(overrides)
    return value


def own_record(dev, name, port):
    target = dev.instance_dir(name)
    target.mkdir(parents=True)
    (target / "instance.json").write_text(json.dumps({"name": name, "source_id": "business:test01", "asset_root": str(dev.REPO), "port": port}))


def test_local_stopped_record_and_foreign_running_and_stopped_ports_are_reserved(dev, monkeypatch, tmp_path):
    own_record(dev, "local-stopped", 18500)
    values = [binding(dev, "foreign-stopped", tmp_path / "other", 18501),
              binding(dev, "foreign-running", tmp_path / "other", 18502, "running")]
    monkeypatch.setattr(dev, "docker_instance_observation", lambda: {"port_bindings": values})
    assert dev.reserved_instance_ports("new-instance") == {18500, 18501, 18502}
    assert dev.first_available_port("new-instance") == 18503


def test_only_same_workspace_exact_named_registration_is_excluded(dev, monkeypatch, tmp_path):
    own_record(dev, "same-name", 18500)
    values = [binding(dev, "same-name", dev.REPO, 18500), binding(dev, "same-name", tmp_path / "other", 18501)]
    monkeypatch.setattr(dev, "docker_instance_observation", lambda: {"port_bindings": values})
    assert dev.reserved_instance_ports("same-name") == {18501}
    assert dev.first_available_port("same-name") == 18500
    values[0]["WorkingDir"] = str(tmp_path / "incorrect")
    assert dev.reserved_instance_ports("same-name") == {18500, 18501}


def test_unowned_same_path_registration_cannot_be_excluded(dev, monkeypatch):
    own_record(dev, "same-name", 18500)
    path = dev.instance_dir("same-name") / "instance.json"
    value = json.loads(path.read_text()); value.pop("asset_root"); path.write_text(json.dumps(value))
    monkeypatch.setattr(dev, "docker_instance_observation", lambda: {"port_bindings": [binding(dev, "same-name", dev.REPO, 18500)]})
    assert dev.docker_reserved_instance_ports("same-name") == {18500}


def test_tcp_all_host_addresses_and_independent_dsh_are_protected_udp_and_bad_data_are_ignored(dev, monkeypatch, tmp_path):
    values = [binding(dev, "independent", tmp_path / "exported", 18500, Project="hep-agent-independent"),
              binding(dev, "mixed", tmp_path / "other", 0, port_bindings={
                  "3000/tcp": [{"HostIp": "", "HostPort": "18501"}, {"HostIp": "::", "HostPort": "18502"},
                               {"HostPort": "0"}, {"HostPort": "65536"}, {"HostPort": 18503}, {"HostPort": "invalid"}, None],
                  "3000/udp": [{"HostPort": "18503"}], "invalid": [{"HostPort": "18504"}], "123/tcp": None}),
              binding(dev, "other-service", tmp_path / "other", 18505, Service="redis"), None, {}]
    monkeypatch.setattr(dev, "docker_instance_observation", lambda: {"port_bindings": values})
    assert dev.docker_reserved_instance_ports("new-instance") == {18500, 18501, 18502}


@pytest.mark.parametrize("value", [None, {}, "invalid"])
def test_unknown_port_observation_preserves_local_records_without_new_startup_error(dev, monkeypatch, value):
    own_record(dev, "local", 18500)
    monkeypatch.setattr(dev, "docker_instance_observation", lambda: {"port_bindings": value})
    assert dev.reserved_instance_ports("other") == {18500}


def test_docker_unavailable_retains_existing_observation_error_boundary(dev, monkeypatch):
    monkeypatch.setattr(dev, "run", lambda *_args, **_kwargs: subprocess.CompletedProcess([], 1, "", "daemon unavailable"))
    assert dev.docker_instance_observation() == {}
