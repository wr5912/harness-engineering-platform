"""Runtime 镜像切换的本地状态与恢复合同；Docker 只作为外部边界替换。"""

import importlib.util
import json
import os
import subprocess
from importlib.machinery import SourceFileLoader
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml


ADAPTER = Path(__file__).resolve().parent
OLD_ID = "sha256:" + "1" * 64
NEW_ID = "sha256:" + "2" * 64
OLD_FINGERPRINT = "sha256:" + "3" * 64
NEW_FINGERPRINT = "sha256:" + "4" * 64


@pytest.fixture
def dev(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_loader(
        "image_switch_dev", SourceFileLoader("image_switch_dev", str(ADAPTER / "dsh-dev"))
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "REPO", tmp_path)
    monkeypatch.setattr(module, "STATE_ROOT", tmp_path / "instances")
    monkeypatch.setattr(module.InstanceRegistry, "postgres", False)
    return module


@pytest.fixture
def instance(dev, tmp_path):
    directory = dev.STATE_ROOT / "runtime-fixture"
    directory.mkdir(parents=True)
    home = directory / "dsh-home"
    (home / "sessions").mkdir(parents=True)
    (home / "sessions" / "session.json").write_text('{"messages":["已保存会话"]}\n', encoding="utf-8")
    manifest = {
        "name": directory.name,
        "asset_root": str(tmp_path),
        "source_id": "business:runtime-fixture",
        "mode": "verification",
        "port": 23841,
        "image_tag": "hep_standard_image:old",
        "image_id": OLD_ID,
        "image_build_fingerprint": OLD_FINGERPRINT,
        "image_platform": "linux/amd64",
        "home_directory": str(home),
        "session_preset": "runtime-fixture",
        "mounts": {"workspace": "/fixture/workspace", "managed": "/fixture/managed", "presets": "/fixture/presets"},
        "model_policy": {"source": "platform", "default": {"provider": "fixture", "model": "same-model"}},
        "business_control": {"runtime_generation": "same-gateway", "launch_config_file": "/fixture/business.json"},
        "asset_load": {"digest": "old-digest", "nonce": "previous-process"},
    }
    (directory / "instance.json").write_text(json.dumps(manifest), encoding="utf-8")
    (directory / "compose.yaml").write_text("services:\n  dsh:\n    image: ${DSH_IMAGE_TAG}\n", encoding="utf-8")
    return SimpleNamespace(directory=directory, home=home, manifest=manifest)


def selected_state(dev, selected):
    path = dev.REPO / ".local" / "runtime-images" / "registry.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"schemaVersion": 1, "environment": "lab", "selected": selected,
                                "previousByInstance": {}}), encoding="utf-8")
    return path


def image_args(**extra):
    return SimpleNamespace(**{"name": "runtime-fixture", "image_tag": "hep_standard_image:new", "image_id": NEW_ID,
                              "image_fingerprint": NEW_FINGERPRINT, "image_platform": "linux/amd64", **extra})


def test_compose_image_reference_uses_immutable_id_when_tag_moves(dev):
    assert dev.image_reference("hep_standard_image:movable", OLD_ID) == OLD_ID
    assert dev.image_reference("hep_standard_image:another-tag", OLD_ID) == OLD_ID
    assert dev.image_reference("hep_standard_image:legacy", None) == "hep_standard_image:legacy"


def test_identity_validation_inspects_recorded_image_id_instead_of_moved_tag(dev, monkeypatch):
    inspected = []

    def docker(command, **_kwargs):
        inspected.append(command)
        if command[1] == "run":
            return subprocess.CompletedProcess(command, 0, "0.2.2-rc.2\n", "")
        # 可移动 tag 已指向另一镜像；已登记的 immutable ID 仍然存在且能核验。
        image_id = OLD_ID if command[3] == OLD_ID else NEW_ID
        metadata = {"Id": image_id, "Os": "linux", "Architecture": "amd64",
                    "RepoTags": [] if image_id == OLD_ID else ["hep_standard_image:movable"],
                    "Config": {"Labels": {dev.IMAGE_LABEL_KEY: OLD_FINGERPRINT}}}
        return subprocess.CompletedProcess(command, 0, json.dumps(metadata), "")

    monkeypatch.setattr(dev, "run", docker)
    identity = dev.validate_image_identity({
        "source_id": "business:runtime-fixture",
        "image": {"local_image_tag": "hep_standard_image:movable", "build_fingerprint": OLD_FINGERPRINT,
                  "platform": "linux/amd64"},
    }, current=None, override={"image_id": OLD_ID})
    assert inspected[0] == ["docker", "image", "inspect", OLD_ID, "--format", "{{json .}}"]
    assert inspected[1][:2] == ["docker", "run"]
    assert inspected[1][-3:] == [OLD_ID, "/opt/dsh/apps/cli/lib/bin.js", "--version"]
    assert identity["image_id"] == OLD_ID
    assert identity["image_ref"] == OLD_ID


@pytest.mark.parametrize("code,output,expected", [
    (0, "0.2.1-rc.5", "0.2.1-rc.5"),
    (0, "", "无法确认"),
    (1, "", "无法确认"),
])
def test_identity_validation_rejects_wrong_or_unverifiable_runtime(dev, monkeypatch, capsys, code, output, expected):
    def docker(command, **_kwargs):
        if command[1] == "run":
            return subprocess.CompletedProcess(command, code, output, "")
        return subprocess.CompletedProcess(command, 0, json.dumps({"Id": OLD_ID}), "")

    monkeypatch.setattr(dev, "run", docker)
    with pytest.raises(SystemExit):
        dev.validate_image_identity({"image": {"local_image_tag": "hep_standard_image:old"}})
    assert expected in capsys.readouterr().err


def test_compose_restart_refuses_to_start_existing_container_with_old_runtime(dev, monkeypatch, instance, capsys):
    def docker(command, **_kwargs):
        if command[:2] == ["docker", "ps"]:
            assert "-a" in command
            return subprocess.CompletedProcess(command, 0, "stopped-container\n", "")
        if command[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(command, 0, OLD_ID + "\n", "")
        assert command[:2] == ["docker", "run"]
        assert command[-3] == OLD_ID
        return subprocess.CompletedProcess(command, 0, "0.2.1-rc.5\n", "")

    monkeypatch.setattr(dev, "load_instance", lambda _name: (instance.directory, instance.manifest))
    monkeypatch.setattr(dev, "require_docker_registration", lambda *_args: None)
    monkeypatch.setattr(dev, "run", docker)
    with pytest.raises(SystemExit):
        dev.command_compose(SimpleNamespace(name=instance.directory.name, compose_args=["--", "restart"]))
    assert "实际 0.2.1-rc.5" in capsys.readouterr().err


def test_new_instance_uses_selected_identity_and_existing_instance_retains_its_image(dev, instance):
    selected_state(dev, {"id": NEW_ID, "tag": "hep_standard_image:new", "arch": "amd64",
                         "fingerprint": NEW_FINGERPRINT})
    assert dev.selected_runtime_image() == {
        "local_image_tag": "hep_standard_image:new", "image_id": NEW_ID,
        "build_fingerprint": NEW_FINGERPRINT, "platform": "linux/amd64",
        "workspace_default": True,
    }
    assert dev.selected_runtime_image((instance.directory, instance.manifest)) == {
        "local_image_tag": "hep_standard_image:old", "image_id": OLD_ID,
        "build_fingerprint": OLD_FINGERPRINT, "platform": "linux/amd64",
    }


def test_standalone_fixture_uses_its_frozen_tag_with_a_managed_workspace_default(dev):
    selected_state(dev, {"id": OLD_ID, "tag": "example:managed", "arch": "amd64", "fingerprint": OLD_FINGERPRINT})
    args = SimpleNamespace(mcp_fixture="/fixture.json", image_tag="example:standalone", image_fingerprint=NEW_FINGERPRINT,
                           image_platform="linux/amd64")
    contract = {"image": {"local_image_tag": args.image_tag, "build_fingerprint": NEW_FINGERPRINT, "platform": "linux/amd64"}}
    requested = dev.runtime_image_request(contract, dev.launch_image_override(args, None))
    assert requested["reference"] == args.image_tag and requested["id"] is None
    assert requested["fingerprint"] == NEW_FINGERPRINT and not requested["workspace_default"]
    assert dev.selected_runtime_image()["image_id"] == OLD_ID


def test_invalid_selection_is_warning_and_does_not_block_source_default(dev, capsys):
    path = selected_state(dev, {"id": NEW_ID, "tag": "hep_standard_image:new", "arch": "unknown",
                                "fingerprint": NEW_FINGERPRINT})
    assert dev.selected_runtime_image()["image_id"] == NEW_ID
    assert "warning" in capsys.readouterr().err
    path.write_text("{", encoding="utf-8")
    assert dev.selected_runtime_image() == {}
    assert "warning" in capsys.readouterr().err


def test_untagged_selected_image_and_existing_instance_use_immutable_id(dev, instance):
    selected_state(dev, {"id": NEW_ID, "arch": "amd64", "fingerprint": NEW_FINGERPRINT})
    assert dev.selected_runtime_image()["local_image_tag"] == NEW_ID
    manifest = {**instance.manifest, "image_tag": None}
    assert dev.selected_runtime_image((instance.directory, manifest))["local_image_tag"] == OLD_ID


def test_readiness_checks_selected_id_even_if_the_same_tag_exists(dev, monkeypatch, capsys):
    tag = "hep_standard_image:movable"
    selected_state(dev, {"id": OLD_ID, "tag": tag, "arch": "amd64", "fingerprint": OLD_FINGERPRINT})
    inspected = []

    def docker(command, **kwargs):
        inspected.append(command[3])
        assert command[:3] == ["docker", "image", "inspect"]
        if command[3] == OLD_ID:
            return subprocess.CompletedProcess(command, 1, "", f"Error response from daemon: No such image: {OLD_ID}")
        return subprocess.CompletedProcess(command, 0, json.dumps({"Id": NEW_ID, "RepoTags": [tag]}), "")

    monkeypatch.setattr(dev, "run", docker)
    args = SimpleNamespace()
    dev.command_runtime_image_readiness(args)
    readiness = json.loads(capsys.readouterr().out)
    assert readiness["state"] == "missing"
    assert readiness["reference"] == OLD_ID
    assert readiness["target_platform"] == "linux/amd64"
    assert "导入" in readiness["message"]
    with pytest.raises(SystemExit):
        dev.validate_image_identity({}, override=dev.launch_image_override(args, None))
    assert "docker image inspect 退出码 1" in capsys.readouterr().err
    assert inspected == [OLD_ID, OLD_ID]


@pytest.mark.parametrize(("failure", "message"), [
    (FileNotFoundError(), "未找到 Docker 命令"),
    (PermissionError(), "没有访问 Docker 的权限"),
    (subprocess.TimeoutExpired("docker", 5), "超时"),
    ("permission denied while trying to connect to the Docker daemon socket", "没有访问 Docker 的权限"),
    ("Cannot connect to the Docker daemon", "无法连接 Docker 服务"),
    ("failed to connect to the docker API: dial unix socket: connect: no such file or directory", "无法连接 Docker 服务"),
    ("proxy error while reading Docker response: No such image", "无法读取 Docker 镜像"),
])
def test_readiness_distinguishes_docker_query_failures_from_missing(dev, monkeypatch, capsys, failure, message):
    selected_state(dev, {"id": OLD_ID, "arch": "amd64", "fingerprint": OLD_FINGERPRINT})

    def docker(command, *, check, timeout):
        assert command[:4] == ["docker", "image", "inspect", OLD_ID]
        assert 0 < timeout <= dev.RUNTIME_IMAGE_READINESS_TIMEOUT and not check
        if isinstance(failure, Exception):
            raise failure
        return subprocess.CompletedProcess(command, 1, "", failure)

    monkeypatch.setattr(dev, "run", docker)
    dev.command_runtime_image_readiness(SimpleNamespace())
    readiness = json.loads(capsys.readouterr().out)
    assert readiness["state"] == "unavailable"
    assert readiness["reference"] == OLD_ID
    assert message in readiness["message"]


@pytest.mark.parametrize(("image_os", "arch", "fingerprint", "state"), [
    ("linux", "amd64", OLD_FINGERPRINT, "ready"),
    ("linux", "amd64", NEW_FINGERPRINT, "warning"),
    ("linux", "arm64", NEW_FINGERPRINT, "unavailable"),
    ("windows", "amd64", OLD_FINGERPRINT, "unavailable"),
])
def test_readiness_and_launch_share_selected_image_and_warnings(dev, monkeypatch, capsys, image_os, arch, fingerprint, state):
    selected_state(dev, {"id": OLD_ID, "arch": "amd64", "fingerprint": OLD_FINGERPRINT})
    metadata = {"Id": OLD_ID, "Os": image_os, "Architecture": arch,
                "Config": {"Labels": {dev.IMAGE_LABEL_KEY: fingerprint}}}

    calls = []

    def docker(command, **_):
        calls.append(command[:2])
        if command[:2] == ["docker", "run"]:
            assert command[command.index("--entrypoint") + 2] == OLD_ID
            return subprocess.CompletedProcess(command, 0, "0.2.2-rc.2\n", "")
        assert command[:4] == ["docker", "image", "inspect", OLD_ID]
        return subprocess.CompletedProcess(command, 0, json.dumps(metadata), "")

    def unexpected(*_, **__):
        pytest.fail("已有工作区默认时不应扫描业务或重新准备来源")

    monkeypatch.setattr(dev, "run", docker)
    monkeypatch.setattr(dev, "locked_runtime_image", unexpected)
    monkeypatch.setattr(dev, "resolve", unexpected)
    args = SimpleNamespace()
    dev.command_runtime_image_readiness(args)
    readiness = json.loads(capsys.readouterr().out)
    assert readiness["state"] == state
    assert readiness["reference"] == OLD_ID
    assert readiness["target_platform"] == "linux/amd64"
    assert calls == [["docker", "image"]]
    override = dev.launch_image_override(args, None)
    if state == "unavailable":
        with pytest.raises(SystemExit):
            dev.validate_image_identity({}, override=override)
        assert "架构不符" in capsys.readouterr().err
        assert calls == [["docker", "image"], ["docker", "image"]]
        return
    actual = dev.validate_image_identity({}, override=override)
    assert actual["image_id"] == readiness["image_id"]
    assert calls[-1] == ["docker", "run"]
    warnings = capsys.readouterr().err
    for warning in readiness.get("warnings", []):
        assert warning in warnings
    assert len(readiness.get("warnings", [])) == (1 if state == "warning" else 0)


@pytest.mark.parametrize("damaged_registry", [True, False])
def test_readiness_without_default_uses_locked_image_with_remaining_budget(dev, monkeypatch, capsys, damaged_registry):
    if damaged_registry:
        selected_state(dev, {"id": OLD_ID, "arch": "amd64"}).write_text("{", encoding="utf-8")
    tag = "hep_standard_image:locked"
    steps = []
    started = dev.time.monotonic()
    monkeypatch.setattr(dev.time, "monotonic", lambda: started + len(steps))

    def locked_image(*, timeout):
        steps.append(("lock", timeout))
        return {"local_image_tag": tag, "build_fingerprint": OLD_FINGERPRINT, "platform": "linux/amd64"}

    def docker(command, *, check, timeout):
        assert command[:4] == ["docker", "image", "inspect", tag]
        steps.append(("docker", timeout))
        return subprocess.CompletedProcess(command, 0, json.dumps({
            "Id": OLD_ID, "Os": "linux", "Architecture": "amd64",
            "Config": {"Labels": {dev.IMAGE_LABEL_KEY: OLD_FINGERPRINT}},
        }), "")

    monkeypatch.setattr(dev, "locked_runtime_image", locked_image)
    monkeypatch.setattr(dev, "run", docker)
    dev.command_runtime_image_readiness(SimpleNamespace())
    assert json.loads(capsys.readouterr().out) == {
        "state": "ready", "reference": tag, "target_platform": "linux/amd64", "image_id": OLD_ID,
    }
    assert steps == [("lock", 5.0), ("docker", 4.0)]


def test_native_mcp_uses_platform_default_and_rejects_non_standalone_role(dev, monkeypatch, capsys):
    selected_state(dev, {"id": NEW_ID, "arch": "amd64", "fingerprint": NEW_FINGERPRINT})
    args = SimpleNamespace()
    tag = "hep_standard_image:standalone"
    contract = {"native_mcp": True, "image": {"local_image_tag": tag}}
    metadata = {"Id": NEW_ID, "Os": "linux", "Architecture": "amd64",
                "Config": {"Labels": {"io.hep.runtime-role": "managed"}}}

    def docker(command, **_):
        if command[:2] == ["docker", "run"]:
            assert command[command.index("--entrypoint") + 2] == NEW_ID
            return subprocess.CompletedProcess(command, 0, "0.2.2-rc.2\n", "")
        assert command[:4] == ["docker", "image", "inspect", NEW_ID]
        return subprocess.CompletedProcess(command, 0, json.dumps(metadata), "")

    monkeypatch.setattr(dev, "run", docker)
    override = dev.launch_image_override(args, None)
    with pytest.raises(SystemExit):
        dev.validate_image_identity(contract, override=override)
    assert "需要 standalone Runtime" in capsys.readouterr().err
    metadata["Config"]["Labels"]["io.hep.runtime-role"] = "standalone"
    assert dev.validate_image_identity(contract, override=override)["image_id"] == NEW_ID


def test_managed_create_rejects_effective_image_change_after_preview(dev, monkeypatch, capsys):
    selected_state(dev, {"id": OLD_ID, "arch": "amd64", "fingerprint": OLD_FINGERPRINT})
    args = SimpleNamespace(name="runtime-fixture", mode="verification", port=18560, analysis_workspace=None, dry_run=True)
    monkeypatch.setenv("HEP_INSTANCE_PREVIEW_KEY", "a" * 64)
    monkeypatch.setattr(dev, "assert_project_workspace_origin", lambda *_: None)
    monkeypatch.setattr(dev, "require_unused_docker_name", lambda *_: None)
    monkeypatch.setattr(dev, "reserved_instance_ports", lambda *_: set())
    monkeypatch.setattr(dev, "check_environment", lambda *_: None)
    monkeypatch.setattr(dev, "build_plan", lambda _args, contract, _origin: {
        "image_id": contract["image"]["image_id"], "launch_digest": contract["launch_digest"],
    })

    def docker(command, **_):
        if command[:2] == ["docker", "run"]:
            assert command[command.index("--entrypoint") + 2] in (OLD_ID, NEW_ID)
            return subprocess.CompletedProcess(command, 0, "0.2.2-rc.2\n", "")
        assert command[:3] == ["docker", "image", "inspect"]
        return subprocess.CompletedProcess(command, 0, json.dumps({
            "Id": command[3], "Os": "linux", "Architecture": "amd64",
            "Config": {"Labels": {dev.IMAGE_LABEL_KEY: OLD_FINGERPRINT}},
        }), "")

    def unexpected(*_):
        pytest.fail("启动摘要变化时不得继续启动")

    monkeypatch.setattr(dev, "run", docker)
    monkeypatch.setattr(dev, "assert_asset_dependencies", unexpected)
    source = {"source_id": "business:runtime-fixture", "runtime_environment_values": {}}
    dev._command_up(args, {**source}, None)
    preview = json.loads(capsys.readouterr().out)
    assert preview["image_id"] == OLD_ID
    args.expected_launch_digest = preview["launch_digest"]
    args.dry_run = False
    selected_state(dev, {"id": NEW_ID, "arch": "amd64", "fingerprint": OLD_FINGERPRINT})
    with pytest.raises(SystemExit):
        dev._command_up(args, {**source}, None)
    assert "启动输入与预览不一致，请重新预览" in capsys.readouterr().err


@pytest.mark.parametrize("running", [False, True])
@pytest.mark.parametrize("kind", ["valid", "legacy-label", "missing-platform", "different-running-image"])
def test_audit_only_reports_changed_records_without_mutating_containers(dev, instance, monkeypatch, capsys, running, kind):
    manifest_file = instance.directory / "instance.json"
    if kind == "missing-platform":
        manifest = dict(instance.manifest)
        manifest.pop("image_platform")
        manifest_file.write_text(json.dumps(manifest), encoding="utf-8")
    original_manifest = manifest_file.read_bytes()
    session = instance.home / "sessions/session.json"
    original_session = session.read_bytes()
    calls = []

    def docker(command, **_kwargs):
        calls.append(command)
        if command[:3] == ["docker", "image", "inspect"]:
            label = "org.ai-agent-harness.dsh.image-build-fingerprint" if kind == "legacy-label" else dev.IMAGE_LABEL_KEY
            return subprocess.CompletedProcess(command, 0, json.dumps({
                "Id": OLD_ID, "Os": "linux", "Architecture": "amd64",
                "Config": {"Labels": {label: OLD_FINGERPRINT}},
            }), "")
        if command[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(command, 0, NEW_ID if kind == "different-running-image" else OLD_ID, "")
        if command[:2] == ["docker", "ps"]:
            value = ("restored-container" if running or "-a" in command else "") if command[-1] == "{{.ID}}" else json.dumps({
                "ConfigFiles": str(instance.directory / "compose.yaml"), "WorkingDir": str(instance.directory),
            })
            return subprocess.CompletedProcess(command, 0, value, "")
        assert command == ["docker", "update", "--restart=no", "restored-container"]
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setattr(dev, "run", docker)
    stopped = []
    monkeypatch.setattr(dev, "stop_instance", lambda name, manifest, **kwargs: stopped.append((name, kwargs)))
    dev.command_runtime_image_audit(SimpleNamespace())
    report = json.loads(capsys.readouterr().out)["instances"]
    assert report[0]["status"] == ("warning" if kind in ("legacy-label", "different-running-image") else "available")
    assert stopped == []
    assert [call for call in calls if call[:2] == ["docker", "update"]] == []
    assert manifest_file.read_bytes() == original_manifest
    assert session.read_bytes() == original_session


def test_audit_query_failure_preserves_instance_and_reports_specific_reason(dev, instance, monkeypatch, capsys):
    original = (instance.directory / "instance.json").read_bytes()
    monkeypatch.setattr(dev, "require_docker_registration", lambda *_args: None)
    monkeypatch.setattr(dev, "run", lambda command, **_kwargs: subprocess.CompletedProcess(command, 1, "", "Docker unavailable"))
    dev.command_runtime_image_audit(SimpleNamespace())
    report = json.loads(capsys.readouterr().out)
    assert report['instances'][0]['status'] == 'warning'
    assert "未能查询当前容器镜像" in report['instances'][0]['error']
    assert (instance.directory / "instance.json").read_bytes() == original


def test_load_expectation_replaces_previous_process_nonce_without_touching_home(dev, instance, monkeypatch):
    before = (instance.home / "sessions" / "session.json").read_bytes()
    source_files = [{"path": "roles/main.md", "sha256": "a" * 64}]
    applied_files = [{"path": "/opt/harness-candidate/roles/main.md", "sha256": "a" * 64}]
    monkeypatch.setattr(dev, "load_instance", lambda _name: (instance.directory, instance.manifest))
    monkeypatch.setattr(dev, "assert_reload_source", lambda _contract: None)
    monkeypatch.setattr(dev, "asset_command", lambda operation, *_args, **_kwargs:
                        {"digest": "current-digest", "files": source_files, "configuration_digest": "same-config"}
                        if operation == "source" else applied_files)
    nonces = iter(["first-process", "second-process"])
    monkeypatch.setattr(dev.secrets, "token_hex", lambda _size: next(nonces))
    previous_umask = os.umask(0o077)
    try:
        first = dev.prepare_load_expectation(instance.manifest["name"], {})
        second = dev.prepare_load_expectation(instance.manifest["name"], {})
    finally:
        os.umask(previous_umask)
    assert first["nonce"] != second["nonce"]
    directory = instance.directory / "asset-load"
    receipt = directory / "expected.json"
    assert directory.stat().st_mode & 0o777 == 0o755
    assert receipt.stat().st_mode & 0o777 == 0o644
    assert json.loads(receipt.read_text()) == second
    assert second["files"] == applied_files
    assert second["source_files"] == source_files
    assert (instance.home / "sessions" / "session.json").read_bytes() == before


@pytest.fixture
def switching(dev, instance, monkeypatch):
    """真实保存实例文件；仅把 Docker、来源解析和进程装载观察器替换为确定性边界。"""
    calls = []
    native = SimpleNamespace(asset_contract=dev.asset_contract, prepare_load_expectation=dev.prepare_load_expectation,
                             verify_switched_runtime=dev.verify_switched_runtime, home_snapshot=dev.image_switch_home_snapshot,
                             existing_runtime_environment=dev.existing_runtime_environment,
                             instance_compose_env=dev.instance_compose_env)
    runtime = {"id": OLD_ID, "verify": None}

    def load(_name):
        return instance.directory, json.loads((instance.directory / "instance.json").read_text())

    def identity(contract, current=None, replace=False, override=None):
        value = {**contract.get("image", {}), **(override or {})}
        return {"image_tag": value["local_image_tag"], "image_id": value.get("image_id", NEW_ID),
                "image_ref": value.get("image_id", NEW_ID),
                "image_build_fingerprint": value["build_fingerprint"], "platform": value["platform"]}

    def run(command, **kwargs):
        calls.append(("command", command, kwargs))
        if "--managed-web" in command:
            runtime["id"] = kwargs["env"]["IMAGE_ID"]
        return subprocess.CompletedProcess(command, 0, "", "")

    def expectation(name, contract):
        result = {"nonce": f"process-{len([row for row in calls if row[0] == 'expectation'])}",
                  "source_id": instance.manifest["source_id"], "digest": "same-assets"}
        calls.append(("expectation", name, result))
        return result

    def verify(name, manifest, contract, expected, home_snapshot):
        calls.append(("verify", manifest["image_id"], expected["nonce"]))
        if runtime["verify"]:
            return runtime["verify"](manifest)
        assert runtime["id"] == manifest["image_id"]
        return {"image_verified": True, "dsh_running": True, "asset_status": {"status": "current"},
                "home": {"verified": True}}

    monkeypatch.setattr(dev, "load_instance", load)
    monkeypatch.setattr(dev, "validate_image_identity", identity)
    monkeypatch.setattr(dev, "running_dsh_image_id", lambda _name: (runtime["id"], False))
    monkeypatch.setattr(dev, "require_docker_registration", lambda *_args: None)
    monkeypatch.setattr(dev, "existing_runtime_environment", lambda *_args: {})
    monkeypatch.setattr(dev, "asset_contract", lambda _manifest: {"source_id": instance.manifest["source_id"]})
    monkeypatch.setattr(dev, "instance_compose_env", lambda manifest: {"IMAGE_ID": manifest["image_id"]})
    monkeypatch.setattr(dev, "run", run)
    monkeypatch.setattr(dev, "wait_for_service", lambda *_args, **_kwargs:
                        [{"service": "dsh", "state": "running", "name": instance.manifest["name"]}])
    monkeypatch.setattr(dev, "image_switch_activity", lambda _manifest: {"running_sessions": 0})
    monkeypatch.setattr(dev, "prepare_load_expectation", expectation)
    monkeypatch.setattr(dev, "image_switch_home_snapshot", lambda _manifest: {"fixture": "home-before"}, raising=False)
    monkeypatch.setattr(dev, "verify_switched_runtime", verify, raising=False)
    return SimpleNamespace(calls=calls, runtime=runtime, load=load, native=native)


def failure_receipt(stderr):
    line = next(line for line in reversed(stderr.splitlines()) if line.startswith("dsh-dev failed: {"))
    return json.loads(line.removeprefix("dsh-dev failed: "))


@pytest.mark.parametrize("rollback", [False, True])
@pytest.mark.parametrize("configured", [False, True])
def test_image_switch_and_rollback_keep_declared_environment(dev, instance, switching, monkeypatch, capsys, rollback, configured):
    manifest = {**instance.manifest, "required_env_names": ["MODEL_API_KEY"],
                "optional_env_names": ["NOTIFICATION_URL"],
                "model_policy": {**instance.manifest["model_policy"], "credential_env_names": ["MODEL_API_KEY"]}}
    deployment_url = "nats://deployment.fixture.invalid:4222"
    deployment = dev.REPO / "config/deployment.yaml"
    deployment.parent.mkdir()
    deployment.write_text(f"runtimeEnvironment:\n  NOTIFICATION_URL: {deployment_url}\n  UNDECLARED_VALUE: fixture\n")
    secret_path = instance.directory / dev.RUNTIME_ENV_SECRET_FILE
    secret_bytes = None
    if configured:
        manifest["runtime_environment_secret"] = dev.RUNTIME_ENV_SECRET_FILE
        dev.write_runtime_environment(instance.directory, {"MODEL_API_KEY": "existing-key", "NOTIFICATION_URL": "nats://fixture:4222"},
                                      dev.os.getuid(), dev.os.getgid())
        secret_bytes = secret_path.read_bytes()
    (instance.directory / "instance.json").write_text(json.dumps(manifest), encoding="utf-8")
    monkeypatch.setenv("MODEL_API_KEY", "caller-key")
    monkeypatch.setenv("NOTIFICATION_URL", "nats://first-launch.test:4222")
    monkeypatch.setenv("UNDECLARED_SECRET", "not-forwarded")
    monkeypatch.setattr(dev, "existing_runtime_environment", switching.native.existing_runtime_environment)
    monkeypatch.setattr(dev, "validate_existing_identity", lambda *_args: None)
    if rollback:
        def fail_target(value):
            if value["image_id"] == NEW_ID:
                raise RuntimeError("target load failed")
            return {"image_verified": True, "dsh_running": True}
        switching.runtime["verify"] = fail_target
        with pytest.raises(SystemExit):
            dev._command_image_switch(image_args())
    else:
        dev._command_image_switch(image_args())
    recreates = [row for row in switching.calls if row[0] == "command" and "--managed-web" in row[1]]
    assert len(recreates) == (2 if rollback else 1)
    for row in recreates:
        environment = row[2]["env"]
        assert environment.get("MODEL_API_KEY") == (None if configured else "caller-key")
        assert environment.get("NOTIFICATION_URL") == (None if configured else deployment_url)
        assert "UNDECLARED_SECRET" not in environment
        assert "UNDECLARED_VALUE" not in environment
    if configured:
        assert secret_path.read_bytes() == secret_bytes
    else:
        assert not secret_path.exists()
    assert all(".Config.Env" not in " ".join(row[1]) for row in switching.calls if row[0] == "command")
    assert dev.os.environ["MODEL_API_KEY"] == "caller-key"
    assert dev.os.environ["NOTIFICATION_URL"] == "nats://first-launch.test:4222"
    output = capsys.readouterr()
    receipt = (instance.directory / "runtime-image-switch.json").read_text()
    for secret in ("caller-key", "existing-key", "not-forwarded"):
        assert secret not in output.out + output.err + receipt


def test_image_switch_missing_credential_preserves_running_instance(dev, instance, switching, monkeypatch, capsys):
    manifest = {**instance.manifest, "required_env_names": ["MODEL_API_KEY"],
                "model_policy": {**instance.manifest["model_policy"], "credential_env_names": ["MODEL_API_KEY"]}}
    path = instance.directory / "instance.json"
    path.write_text(json.dumps(manifest), encoding="utf-8")
    before = path.read_bytes()
    monkeypatch.delenv("MODEL_API_KEY", raising=False)
    with pytest.raises(SystemExit):
        dev._command_image_switch(image_args())
    assert "MODEL_API_KEY" in capsys.readouterr().err
    assert switching.runtime["id"] == OLD_ID
    assert path.read_bytes() == before
    assert not (instance.directory / "runtime-image-switch.json").exists()
    assert not any(row[0] == "command" and "--managed-web" in row[1] for row in switching.calls)


def test_image_switch_checks_legacy_mcp_before_snapshot(dev, instance, switching, monkeypatch, capsys):
    path = instance.directory / "instance.json"
    manifest = {**instance.manifest}
    manifest.pop("business_control")
    path.write_text(json.dumps(manifest), encoding="utf-8")
    before = path.read_bytes()
    fixed = {"source_id": "business:fixture@legacy", "source_ref": "git:" + "1" * 40}
    monkeypatch.setattr(dev, "asset_contract", lambda _manifest: fixed)
    monkeypatch.setattr(dev, "image_switch_home_snapshot", lambda _manifest: pytest.fail("不兼容镜像不应生成 HOME 快照"))

    def incompatible(contract, selected):
        assert contract == fixed and selected == NEW_ID
        dev.fail("旧原生 MCP SDK 无法加载")

    monkeypatch.setattr(dev, "assert_legacy_mcp_image", incompatible)
    with pytest.raises(SystemExit):
        dev._command_image_switch(image_args())
    assert "旧原生 MCP SDK" in capsys.readouterr().err
    assert switching.runtime["id"] == OLD_ID
    assert path.read_bytes() == before
    assert not (instance.directory / "runtime-image-switch.json").exists()


def test_switch_verifies_fresh_runtime_and_preserves_home_sessions_and_nonimage_configuration(dev, instance, switching, capsys):
    compose_before = (instance.directory / "compose.yaml").read_bytes()
    session_before = (instance.home / "sessions" / "session.json").read_bytes()
    dev._command_image_switch(image_args())
    receipt = json.loads(capsys.readouterr().out)
    assert receipt["status"] == "updated"
    assert receipt["changed"] is True
    manifest = switching.load(instance.manifest["name"])[1]
    assert manifest["image_id"] == NEW_ID
    for key in ("source_id", "model_policy", "business_control", "mounts", "home_directory", "port", "session_preset"):
        assert manifest[key] == instance.manifest[key]
    assert (instance.directory / "compose.yaml").read_bytes() == compose_before
    assert (instance.home / "sessions" / "session.json").read_bytes() == session_before
    kinds = [row[0] for row in switching.calls]
    assert "expectation" in kinds and "verify" in kinds
    first_up = next(index for index, row in enumerate(switching.calls) if row[0] == "command" and "--managed-web" in row[1])
    assert kinds.index("expectation") < first_up < kinds.index("verify")
    command = switching.calls[first_up][1]
    assert "--force-recreate" in command
    assert "--pull" not in command


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("fail_target", [False, True])
def test_switch_and_rollback_select_image_fallback_without_moving_home(dev, instance, switching, monkeypatch, capsys,
                                                                       legacy, fail_target):
    name = instance.manifest["name"]
    project = dev.project_name(name)
    compose_path = instance.directory / "compose.yaml"
    template = (ADAPTER / "verification.compose.yaml").read_text(encoding="utf-8")
    compose_path.write_text(dev.render_compose(template, mode="verification", name=name, project=project,
                                                port=instance.manifest["port"], bind_home=True,
                                                image_fingerprint=OLD_FINGERPRINT, image_id=None if legacy else OLD_ID))
    before = yaml.safe_load(compose_path.read_text())
    fallback_key = project + "-fallback" + ("-" + OLD_FINGERPRINT[7:19] if legacy else "")
    old_volume = f"{project}_{fallback_key}" if legacy else f"{project}-fallback-{OLD_ID[7:]}"

    def environment(manifest):
        return {**switching.native.instance_compose_env(manifest), "IMAGE_ID": manifest["image_id"]}

    monkeypatch.setattr(dev, "instance_compose_env", environment)

    if fail_target:
        def verify(manifest):
            if manifest["image_id"] == NEW_ID:
                raise RuntimeError("目标初始化失败")
            return {"image_verified": True}

        switching.runtime["verify"] = verify
        with pytest.raises(SystemExit):
            dev._command_image_switch(image_args(image_fingerprint=OLD_FINGERPRINT))
        assert failure_receipt(capsys.readouterr().err)["status"] == "rolled_back"
    else:
        dev._command_image_switch(image_args(image_fingerprint=OLD_FINGERPRINT))
        assert json.loads(capsys.readouterr().out)["status"] == "updated"
        dev._command_image_switch(image_args(image_id=OLD_ID, image_tag="hep_standard_image:old", image_fingerprint=OLD_FINGERPRINT))
        assert json.loads(capsys.readouterr().out)["status"] == "updated"

    started = [row[2]["env"] for row in switching.calls if row[0] == "command" and "--managed-web" in row[1]]
    assert [(env["DSH_IMAGE_TAG"], env["DSH_FALLBACK_VOLUME"]) for env in started] == [
        (NEW_ID, f"{project}-fallback-{NEW_ID[7:]}"), (OLD_ID, old_volume),
    ]
    assert [env["DSH_HOME_HOST"] for env in started] == [str(instance.home)] * 2
    after = yaml.safe_load(compose_path.read_text())
    assert after["services"] == before["services"]
    assert after["volumes"][fallback_key]["name"] == dev.FALLBACK_VOLUME_REFERENCE
    if legacy:
        assert after[dev.FALLBACK_ORIGIN] == {"image_id": OLD_ID, "volume": fallback_key}
    regenerated = yaml.safe_load(dev.render_compose(
        template, mode="verification", name=name, project=project, port=instance.manifest["port"], bind_home=True,
        image_fingerprint=OLD_FINGERPRINT, image_id=OLD_ID,
        fallback_origin=dev.legacy_fallback_origin(after, project, OLD_ID),
    ))
    assert regenerated == after
    assert NEW_ID[7:] not in compose_path.read_text()
    assert dev.instance_compose_env(switching.load(name)[1])["DSH_FALLBACK_VOLUME"] == old_volume


def test_same_running_image_is_idempotent_and_does_not_recreate_container(dev, instance, switching, capsys):
    manifest = {**instance.manifest, "image_tag": "hep_standard_image:new", "image_id": NEW_ID,
                "image_build_fingerprint": NEW_FINGERPRINT}
    (instance.directory / "instance.json").write_text(json.dumps(manifest), encoding="utf-8")
    switching.runtime["id"] = NEW_ID
    dev._command_image_switch(image_args())
    receipt = json.loads(capsys.readouterr().out)
    assert receipt["status"] == "unchanged"
    assert receipt["changed"] is False
    assert not any(row[0] == "command" and "--managed-web" in row[1] for row in switching.calls)
    assert not any(row[0] == "expectation" for row in switching.calls)


def test_two_serialized_switches_record_the_previous_image_from_inside_startup_lock(dev, instance, switching, capsys):
    dev.command_image_switch(image_args())
    first = json.loads(capsys.readouterr().out)
    third = "sha256:" + "5" * 64
    dev.command_image_switch(image_args(image_id=third, image_tag="hep_standard_image:third"))
    second = json.loads(capsys.readouterr().out)
    registry = json.loads((dev.REPO / ".local/runtime-images/registry.json").read_text())
    assert first["previous"]["image_id"] == OLD_ID
    assert second["previous"]["image_id"] == NEW_ID
    assert registry["previousByInstance"][instance.manifest["name"]]["id"] == NEW_ID
    assert switching.load(instance.manifest["name"])[1]["image_id"] == third


def test_pending_recovery_already_on_previous_image_finishes_receipt_and_allows_next_switch(dev, instance, switching, capsys):
    previous = {key: instance.manifest[key] for key in
                ("image_tag", "image_id", "image_build_fingerprint", "image_platform")}
    receipt_path = instance.directory / "runtime-image-switch.json"
    receipt_path.write_text(json.dumps({"name": instance.manifest["name"], "status": "recovering",
                                      "previous": previous, "previous_manifest": instance.manifest,
                                      "image": {"image_id": NEW_ID}}), encoding="utf-8")
    dev.command_image_switch(image_args(image_tag="hep_standard_image:old", image_id=OLD_ID,
                                        image_fingerprint=OLD_FINGERPRINT))
    recovered = json.loads(capsys.readouterr().out)
    assert recovered["status"] == "rolled_back"
    assert recovered["rollback"]["verified"] is True
    assert json.loads(receipt_path.read_text())["status"] == "rolled_back"
    assert [row[1] for row in switching.calls if row[0] == "verify"] == [OLD_ID]
    dev.command_image_switch(image_args())
    next_switch = json.loads(capsys.readouterr().out)
    assert next_switch["status"] == "updated"
    assert switching.load(instance.manifest["name"])[1]["image_id"] == NEW_ID


def test_failed_target_restores_and_verifies_previous_image_with_new_expectation(dev, instance, switching, capsys):
    def verify(manifest):
        if manifest["image_id"] == NEW_ID:
            raise RuntimeError("新 Runtime 未返回加载回执")
        assert switching.runtime["id"] == OLD_ID
        return {"image_verified": True, "dsh_running": True, "asset_status": {"status": "current"},
                "home": {"verified": True}}

    switching.runtime["verify"] = verify
    with pytest.raises(SystemExit):
        dev._command_image_switch(image_args())
    captured = capsys.readouterr()
    assert captured.out == ""
    receipt = failure_receipt(captured.err)
    assert receipt["status"] == "rolled_back"
    assert receipt["rollback"]["verified"] is True
    assert switching.load(instance.manifest["name"])[1]["image_id"] == OLD_ID
    verified = [row[1] for row in switching.calls if row[0] == "verify"]
    assert verified == [NEW_ID, OLD_ID]
    nonces = [row[2]["nonce"] for row in switching.calls if row[0] == "expectation"]
    assert len(nonces) == 2 and len(set(nonces)) == 2


def test_failed_switch_never_restarts_a_rejected_previous_image(dev, instance, switching, monkeypatch, capsys):
    validate = dev.validate_image_identity

    def strict(contract, **kwargs):
        if kwargs.get("override", {}).get("image_id") == OLD_ID:
            dev.fail("旧镜像禁止启动")
        return validate(contract, **kwargs)

    monkeypatch.setattr(dev, "validate_image_identity", strict)
    switching.runtime["verify"] = lambda _manifest: (_ for _ in ()).throw(RuntimeError("目标装载失败"))
    with pytest.raises(SystemExit):
        dev._command_image_switch(image_args())
    receipt = failure_receipt(capsys.readouterr().err)
    assert receipt["status"] == "recovery_required"
    assert receipt["rollback"]["verified"] is False
    assert "旧镜像禁止启动" in receipt["rollback"]["error"]
    started = [row[2]["env"]["IMAGE_ID"] for row in switching.calls
               if row[0] == "command" and "--managed-web" in row[1]]
    assert started == [NEW_ID]
    assert switching.load(instance.manifest["name"])[1]["image_id"] == NEW_ID
    # 不再接受旧镜像，也不能迫使用户只能回退到被拒绝的旧镜像。
    switching.runtime["verify"] = None
    dev._command_image_switch(image_args())
    recovered = json.loads(capsys.readouterr().out)
    assert recovered["status"] == "updated"
    assert recovered["image_verified"] is True
    assert "rollback" not in recovered
    assert recovered["recovery_of"]["image_id"] == NEW_ID
    assert switching.load(instance.manifest["name"])[1]["image_id"] == NEW_ID
    assert (instance.home / "sessions/session.json").read_text() == '{"messages":["已保存会话"]}\n'


@pytest.mark.parametrize("dry_run", [True, False])
def test_switch_records_actual_previous_platform_when_old_manifest_omits_it(dev, instance, switching, monkeypatch, capsys, dry_run):
    manifest = dict(instance.manifest)
    manifest.pop("image_platform")
    before = json.dumps(manifest)
    (instance.directory / "instance.json").write_text(before, encoding="utf-8")
    run = dev.run

    def inspect(command, **kwargs):
        if command[:3] == ["docker", "image", "inspect"]:
            assert command[3] == OLD_ID
            return subprocess.CompletedProcess(command, 0, json.dumps({"Id": OLD_ID, "Os": "linux", "Architecture": "amd64"}), "")
        return run(command, **kwargs)

    monkeypatch.setattr(dev, "run", inspect)
    dev._command_image_switch(image_args(dry_run=dry_run))
    receipt = json.loads(capsys.readouterr().out)
    assert receipt["previous"]["image_platform"] == "linux/amd64"
    if dry_run:
        assert (instance.directory / "instance.json").read_text() == before
        assert not (instance.directory / "runtime-image-switch.json").exists()
    else:
        assert receipt["status"] == "updated"
        assert (instance.home / "sessions/session.json").read_text() == '{"messages":["已保存会话"]}\n'


@pytest.mark.parametrize("metadata", [{}, {"Id": NEW_ID, "Os": "linux", "Architecture": "amd64"},
                                     {"Id": OLD_ID, "Os": "windows", "Architecture": "amd64"}])
def test_switch_continues_when_previous_image_metadata_is_incomplete(dev, instance, switching, monkeypatch, capsys, metadata):
    manifest = dict(instance.manifest)
    manifest.pop("image_platform")
    before = json.dumps(manifest)
    (instance.directory / "instance.json").write_text(before, encoding="utf-8")
    actual_run = dev.run
    def command(command, **kwargs):
        if command[:3] == ['docker', 'image', 'inspect']:
            return subprocess.CompletedProcess(command, 0, json.dumps(metadata), '')
        return actual_run(command, **kwargs)
    monkeypatch.setattr(dev, 'run', command)
    dev._command_image_switch(image_args())
    receipt = json.loads(capsys.readouterr().out)
    assert receipt['status'] == 'updated'
    assert receipt['previous']['image_id'] == OLD_ID
    assert switching.load(instance.manifest['name'])[1]['image_id'] == NEW_ID
    assert (instance.home / 'sessions/session.json').read_text() == '{"messages":["已保存会话"]}\n'


def test_failed_rollback_reports_recovery_required_instead_of_success(dev, instance, switching, capsys):
    switching.runtime["verify"] = lambda _manifest: (_ for _ in ()).throw(RuntimeError("加载不可核验"))
    with pytest.raises(SystemExit):
        dev._command_image_switch(image_args())
    captured = capsys.readouterr()
    assert captured.out == ""
    receipt = failure_receipt(captured.err)
    assert receipt["status"] == "recovery_required"
    assert receipt["rollback"]["verified"] is False
    saved = json.loads((instance.directory / "runtime-image-switch.json").read_text())
    assert saved["status"] == "recovery_required"


def test_interrupted_switch_is_not_blindly_replayed(dev, instance, switching, capsys):
    previous = {key: instance.manifest[key] for key in
                ("image_tag", "image_id", "image_build_fingerprint", "image_platform")}
    (instance.directory / "runtime-image-switch.json").write_text(json.dumps({
        "status": "switching", "previous": previous, "previous_manifest": instance.manifest,
        "image": {"image_id": NEW_ID},
    }), encoding="utf-8")
    with pytest.raises(SystemExit):
        dev._command_image_switch(image_args())
    receipt = failure_receipt(capsys.readouterr().err)
    assert receipt["status"] == "recovery_required"
    assert switching.calls == []


def test_explicit_rollback_after_interruption_can_restore_previous_recorded_image(dev, instance, switching, capsys):
    previous = {key: instance.manifest[key] for key in
                ("image_tag", "image_id", "image_build_fingerprint", "image_platform")}
    switched_manifest = {**instance.manifest, "image_id": NEW_ID,
                         "image_tag": "hep_standard_image:new", "image_build_fingerprint": NEW_FINGERPRINT}
    (instance.directory / "instance.json").write_text(json.dumps(switched_manifest), encoding="utf-8")
    (instance.directory / "runtime-image-switch.json").write_text(json.dumps({
        "status": "recovery_required", "previous": previous, "previous_manifest": instance.manifest,
        "image": {"image_id": NEW_ID},
    }), encoding="utf-8")
    switching.runtime["id"] = "sha256:" + "9" * 64
    dev._command_image_switch(image_args(image_tag="hep_standard_image:old", image_id=OLD_ID,
                                        image_fingerprint=OLD_FINGERPRINT))
    receipt = json.loads(capsys.readouterr().out)
    assert receipt["image_verified"] is True
    assert switching.load(instance.manifest["name"])[1]["image_id"] == OLD_ID
    assert [row[1] for row in switching.calls if row[0] == "verify"] == [OLD_ID]


def test_home_binding_verification_does_not_freeze_native_runtime_state(dev, instance):
    before = dev.image_switch_home_snapshot(instance.manifest)
    assert "files" not in before
    # session/settings/query/projection 均可能由原生运行时合法写入；镜像切换不复制或重写 HOME。
    native_state = instance.home / "storages/future-native-state/session.json"
    native_state.parent.mkdir(parents=True)
    native_state.write_text('{"revision":1}', encoding="utf-8")
    with (instance.home / "sessions/session.json").open("a", encoding="utf-8") as stream:
        stream.write('{"event":"原生追加记录"}\n')
    result = dev.verify_image_switch_home(instance.manifest, before)
    assert result["verified"] is True
    assert result["retention"] == "same-home-binding"
    assert native_state.read_text(encoding="utf-8") == '{"revision":1}'


@pytest.mark.parametrize("change", ["permission", "owner", "path"])
def test_home_binding_verification_checks_persistent_path_owner_and_permissions(dev, instance, change):
    before = dev.image_switch_home_snapshot(instance.manifest)
    manifest = dict(instance.manifest)
    if change == "permission":
        instance.home.chmod(0o700 if before["mode"] != 0o700 else 0o750)
    elif change == "owner":
        before["uid"] += 1
    else:
        elsewhere = instance.home.parent / "different-home"
        elsewhere.mkdir()
        manifest["home_directory"] = str(elsewhere)
    with pytest.raises(RuntimeError, match="HOME"):
        dev.verify_image_switch_home(manifest, before)


def test_home_binding_snapshot_does_not_walk_or_hash_user_or_derived_files(dev, instance, monkeypatch):
    def unexpected(*_args, **_kwargs):
        raise AssertionError("产品切换不应扫描HOME内容")
    monkeypatch.setattr(dev.os, "walk", unexpected)
    monkeypatch.setattr(Path, "read_bytes", unexpected)
    before = dev.image_switch_home_snapshot(instance.manifest)
    assert dev.verify_image_switch_home(instance.manifest, before)["verified"] is True


@pytest.mark.parametrize("fail_target", [False, True])
def test_distinct_runtime_fingerprints_get_real_configuration_digests_for_target_and_rollback(dev, instance, switching, monkeypatch, tmp_path, capsys, fail_target):
    # 仓库来源与Docker/原生进程是外部边界；配置摘要和装载闭包使用真实Node实现。
    roots = {}
    for kind in ("workspace", "presets", "managed"):
        directory = tmp_path / "selected-source" / kind
        directory.mkdir(parents=True)
        (directory / ("AGENTS.md" if kind == "workspace" else "asset.txt")).write_text("同一业务资产", encoding="utf-8")
        roots[kind] = str(directory)
    manifest = {**instance.manifest, "mounts": roots}
    (instance.directory / "instance.json").write_text(json.dumps(manifest), encoding="utf-8")
    source = {"source_id": manifest["source_id"], **roots, "patch": "/opt/dsh-managed/asset.txt",
              "image": {"build_fingerprint": NEW_FINGERPRINT, "local_image_tag": "current-source:new", "platform": "linux/amd64"}}
    monkeypatch.setattr(dev, "resolve", lambda *_args, **_kwargs: {**source, "image": dict(source["image"])})
    monkeypatch.setattr(dev, "assert_asset_dependencies", lambda _contract: None)
    monkeypatch.setattr(dev, "asset_contract", switching.native.asset_contract)
    monkeypatch.setattr(dev, "prepare_load_expectation", switching.native.prepare_load_expectation)
    monkeypatch.setattr(dev, "verify_switched_runtime", switching.native.verify_switched_runtime)
    monkeypatch.setattr(dev, "image_switch_home_snapshot", switching.native.home_snapshot)
    observed = []

    def loaded(name, contract, expected):
        actual_manifest = switching.load(name)[1]
        actual = dev.asset_command("source", contract, actual_manifest)
        assert contract["image"]["image_id"] == actual_manifest["image_id"]
        assert contract["image"]["build_fingerprint"] == actual_manifest["image_build_fingerprint"]
        assert expected["configuration_digest"] == actual["configuration_digest"]
        assert expected["digest"] == actual["digest"]
        assert expected["files"] and expected["source_files"]
        observed.append({"fingerprint": actual_manifest["image_build_fingerprint"], "digest": actual["configuration_digest"], "nonce": expected["nonce"]})
        if fail_target and actual_manifest["image_id"] == NEW_ID:
            raise RuntimeError("目标镜像原生装载失败")
        return {"status": "current", "configuration_digest": actual["configuration_digest"]}

    monkeypatch.setattr(dev, "verify_load_receipt", loaded)
    if fail_target:
        with pytest.raises(SystemExit):
            dev._command_image_switch(image_args())
        assert failure_receipt(capsys.readouterr().err)["status"] == "rolled_back"
    else:
        dev._command_image_switch(image_args())
        assert json.loads(capsys.readouterr().out)["status"] == "updated"
        dev._command_image_switch(image_args(image_id=OLD_ID, image_fingerprint=OLD_FINGERPRINT, image_tag="hep_standard_image:old"))
        assert json.loads(capsys.readouterr().out)["status"] == "updated"
    assert [entry["fingerprint"] for entry in observed] == [NEW_FINGERPRINT, OLD_FINGERPRINT]
    assert observed[0]["digest"] != observed[1]["digest"]
    assert observed[0]["nonce"] != observed[1]["nonce"]
    assert switching.runtime["id"] == OLD_ID


def test_default_selection_environment_is_a_label_and_preserves_previous(dev, monkeypatch, capsys):
    from contextlib import nullcontext
    selected = {"id": OLD_ID, "arch": "amd64", "fingerprint": OLD_FINGERPRINT}
    path = selected_state(dev, selected)
    state = json.loads(path.read_text())
    previous = {"kept-instance": {"id": OLD_ID, "arch": "amd64", "fingerprint": OLD_FINGERPRINT}}
    state["previousByInstance"] = previous
    path.write_text(json.dumps(state))
    monkeypatch.setattr(dev, "instance_startup_lock", lambda: nullcontext())
    monkeypatch.setattr(dev, "validate_image_identity", lambda *_args, **_kwargs: {
        'image_id': NEW_ID, 'image_tag': NEW_ID, 'platform': 'linux/amd64', 'image_build_fingerprint': NEW_FINGERPRINT,
        'role': 'standalone',
    })
    monkeypatch.setattr(dev, "assert_runtime_core", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(dev, "hold_runtime_image_reference", lambda _image: None)
    monkeypatch.setattr(dev, "warn_runtime_image_references", lambda: {"warnings": []})
    target = {"id": NEW_ID, "arch": "amd64", "fingerprint": NEW_FINGERPRINT}
    dev.command_runtime_image_select(SimpleNamespace(selection_json=json.dumps(target), environment="acceptance-amd64"))
    assert json.loads(capsys.readouterr().out)["selected"]["id"] == NEW_ID
    actual = json.loads(path.read_text())
    assert actual["environment"] == "acceptance-amd64"
    assert actual["previousByInstance"] == previous
    assert dev.runtime_image_registry()["selected"]["id"] == NEW_ID
