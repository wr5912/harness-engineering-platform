"""部署复用制品与打包构建的边界，所有文件均位于私有临时根。"""

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest


@pytest.fixture
def prepared_platform(tmp_path, monkeypatch):
    entry = Path(__file__).with_name("dsh-platform-internal.py")
    spec = importlib.util.spec_from_file_location("prebuilt_platform_fixture", entry)
    platform = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(platform)
    repo, data, home = (tmp_path / name for name in ("program", "data", "home"))
    plugin, web = repo / "platform/plugin", repo / "runtime/adapters/dsh-web"
    for directory in (plugin / "node_modules", web / "node_modules", data, home / "sessions"):
        directory.mkdir(parents=True)
    (plugin / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n")
    (data / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-prebuilt", "extensions": []}))
    (home / "sessions/keep.txt").write_text("本次构建不能改变原生会话")
    (home / ".credentials.yaml").write_text("fixture: not-a-real-key\n")
    monkeypatch.setattr(platform, "REPO", repo)
    monkeypatch.setattr(platform, "PLUGIN", plugin)
    monkeypatch.setattr(platform, "WEB", web)
    monkeypatch.setattr(platform, "asset_root", lambda: data)
    monkeypatch.setattr(platform, "platform_home", lambda: home)
    monkeypatch.setenv("HARNESS_ASSET_ROOT", str(data))
    monkeypatch.setenv("HEP_PNPM", "/must-not-execute/pnpm")
    monkeypatch.setattr(platform, "runtime_dsh", lambda _home: (Path("/bundle/dsh"), "fixture-version"))
    monkeypatch.setattr(platform, "runtime_environment", lambda _home: {})
    monkeypatch.setattr(platform, "rendered_profile", lambda **_options: {
        "package.json": json.dumps({"name": "fixture-profile", "private": True, "dependencies": {},
                                    "dsh": {"profile": {"patchReload": True, "bundles": []}}}) + "\n",
        platform.PLATFORM_PATCH: "[]\n",
    })
    events = []
    monkeypatch.setattr(platform, "prepare_mcp_configuration", lambda _profile: events.append("migrate"))
    monkeypatch.setattr(platform, "migrate_native_profile_references", lambda _profile: events.append("references-migrate"))
    monkeypatch.setattr(platform, "link_bundle", lambda _profile: events.append("link"))
    monkeypatch.setattr(platform, "synchronize_runtime_image_references", lambda _home: events.append("references"))

    def artifacts():
        for name in ("index.js", "client.js", "mcp-manager.js", "mcp.js"):
            target = plugin / "lib" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("export {};\n")
        target = web / "lib/platform-webserver.mjs"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("export {};\n")

    def command(label, argv, **_options):
        events.append((label, argv))

    def build_artifacts(_home, _offline):
        events.append(("插件构建", ["platform/source-build.mts"]))
        artifacts()
        return []

    monkeypatch.setattr(platform, "build_command", command)
    monkeypatch.setattr(platform, "build_artifacts", build_artifacts)
    return platform, repo, data, home, events, artifacts


def test_prebuilt_prepares_runtime_and_profile_without_executing_build(prepared_platform):
    platform, repo, _data, home, events, artifacts = prepared_platform
    requirements = repo / "platform/mcp/lfx/requirements.txt"
    requirements.parent.mkdir(parents=True)
    requirements.write_text("fixture-only\n")
    artifacts()
    platform.prepare(home, offline=True, use_prebuilt=True)
    commands = [event for event in events if isinstance(event, tuple)]
    assert [label for label, _ in commands] == ["LFX 运行环境准备"]
    assert "link" in events
    assert "references" in events
    assert (home / "profiles" / platform.PROFILE_NAME / platform.PLATFORM_PATCH).read_text() == "[]\n"
    assert (home / "sessions/keep.txt").read_text() == "本次构建不能改变原生会话"
    assert (home / ".credentials.yaml").read_text() == "fixture: not-a-real-key\n"


def test_prebuilt_missing_artifact_only_warns_without_implicit_rebuild(prepared_platform, capsys):
    platform, repo, _data, home, events, artifacts = prepared_platform
    artifacts()
    (repo / "platform/plugin/lib/client.js").unlink()
    platform.prepare(home, offline=True, use_prebuilt=True)
    assert "缺少插件构建产物" in capsys.readouterr().err
    assert not any(isinstance(event, tuple) for event in events)
    assert "link" in events


def test_workspace_extension_entry_uses_data_root_and_rejects_escape(prepared_platform):
    platform, _repo, data, _home, _events, _artifacts = prepared_platform
    entry = data / "mcp/extensions/data/build.mjs"
    entry.parent.mkdir(parents=True)
    entry.write_text("export {}\n")
    extension = {"id": "data-extension", "path": "mcp", "entry": "mcp/extensions/data/build.mjs"}
    assert platform.extension_entry(extension) == entry.resolve()
    with pytest.raises(platform.PlatformError, match="路径无效"):
        platform.extension_entry({**extension, "entry": "../outside/build.mjs"})
    with pytest.raises(platform.PlatformError, match="相对路径"):
        platform.extension_entry({**extension, "entry": "/tmp/build.mjs"})


@pytest.mark.parametrize("with_workspace", [True, False])
def test_build_only_compiles_without_runtime_or_profile_changes(prepared_platform, with_workspace):
    platform, _repo, data, home, events, _artifacts = prepared_platform
    if not with_workspace:
        (data / "workspace.json").unlink()
    platform.prepare(home, offline=True, build_only=True)
    assert [label for label, _ in events] == ["插件构建"]
    assert not (home / "profiles").exists()
    assert (home / "sessions/keep.txt").read_text() == "本次构建不能改变原生会话"
    assert (home / ".credentials.yaml").read_text() == "fixture: not-a-real-key\n"


def test_development_prepare_still_builds(prepared_platform):
    platform, _repo, _data, home, events, _artifacts = prepared_platform
    platform.prepare(home, offline=True)
    assert any(isinstance(event, tuple) and event[0] == "插件构建" for event in events)
    assert "link" in events


def test_preparation_modes_are_exclusive_before_writing(prepared_platform):
    platform, _repo, _data, home, events, _artifacts = prepared_platform
    with pytest.raises(platform.PlatformError, match="不能同时使用"):
        platform.prepare(home, offline=True, use_prebuilt=True, build_only=True)
    assert events == []
    assert not (home / "profiles").exists()


def declared_extension(prepared_platform):
    platform, repo, data, home, events, artifacts = prepared_platform
    descriptor = json.loads((data / "workspace.json").read_text())
    extension = {"id": "fixture-extension", "path": "extensions/fixture-extension"}
    descriptor["extensions"] = [extension]
    (data / "workspace.json").write_text(json.dumps(descriptor))
    (data / extension["path"]).mkdir(parents=True)
    entry = repo / "platform/extensions/fixture-extension/build.mjs"
    entry.parent.mkdir(parents=True)
    entry.write_text("throw new Error('编译器不应在预编译安装路径运行');\n")
    (entry.parent.parent / "entries.json").write_text(json.dumps({extension["id"]: str(entry.relative_to(repo))}))
    output = data / "mcp/.local/build-cache/fixture-frozen-output"
    output.mkdir(parents=True)
    (output / "plugin.js").write_text("export default {};\n")
    record = {"id": extension["id"], "output": str(output.relative_to(data))}
    installation = repo / ".local/installation.json"
    installation.parent.mkdir()
    installation.write_text(json.dumps({"extensions": [record]}))
    artifacts()
    return extension, output, record, installation


def test_prebuilt_extension_uses_manifest_then_active_sources_without_compiler(prepared_platform, monkeypatch):
    platform, repo, _data, home, events, _artifacts = prepared_platform
    extension, output, record, installation = declared_extension(prepared_platform)
    monkeypatch.setattr(platform, "subprocess", SimpleNamespace(run=lambda *_args, **_kwargs: pytest.fail("预编译安装及路径读取不得运行编译器")))
    platform.prepare(home, offline=True, use_prebuilt=True)
    sources = json.loads((home / "profiles" / platform.PROFILE_NAME / "harness-platform.sources.json").read_text())
    assert sources["extensions"] == [record]
    assert (output / "node_modules").is_symlink()
    assert (output / "node_modules").resolve() == repo / "platform/plugin/node_modules"
    installation.unlink()
    assert platform.extension_output(extension, path_only=True) == output
    platform.check_artifacts()
    assert not any(isinstance(event, tuple) for event in events)


def test_prebuilt_missing_extension_never_implicitly_rebuilds(prepared_platform, monkeypatch):
    platform, _repo, _data, home, events, _artifacts = prepared_platform
    _extension, output, _record, _installation = declared_extension(prepared_platform)
    (output / "plugin.js").unlink()
    monkeypatch.setattr(platform, "subprocess", SimpleNamespace(run=lambda *_args, **_kwargs: pytest.fail("缺少制品应报告重打包，不在安装机编译")))
    with pytest.raises(platform.PlatformError, match="编译制品不可用"):
        platform.prepare(home, offline=True, use_prebuilt=True)
    assert not (home / "profiles").exists()
    assert not any(isinstance(event, tuple) for event in events)


def test_normal_prepare_records_output_from_source_builder(prepared_platform, monkeypatch):
    platform, _repo, _data, home, _events, _artifacts = prepared_platform
    extension, output, record, installation = declared_extension(prepared_platform)
    installation.unlink()
    commands = []

    def build(dsh_home, offline):
        commands.append((dsh_home, offline))
        return [record]

    monkeypatch.setattr(platform, "build_artifacts", build)
    platform.prepare(home, offline=True)
    assert commands == [(home, True)]
    sources = json.loads((home / "profiles" / platform.PROFILE_NAME / "harness-platform.sources.json").read_text())
    assert sources["extensions"] == [record]
    assert platform.extension_output(extension, path_only=True) == output
