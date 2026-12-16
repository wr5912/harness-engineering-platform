"""启动器隔离测试；替换 DSH/pnpm 外部进程，保留真实 CLI、文件和端口路径。"""
import pytest

import json
import os
import re
from pathlib import Path
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

import runpy
import http.cookiejar
import urllib.request
import urllib.parse
from unittest import mock


PLATFORM = Path(__file__).resolve().parent
VERSION = json.loads((PLATFORM.parent / "runtime/adapters/dsh-container/source.lock.json").read_text())["cli_version"]


def test_five_repository_launcher_requires_the_registered_manager_home(tmp_path, monkeypatch):
    data = tmp_path / "manager-workspace" / "harness-engineering-platform-data"
    legacy = data / ".hep" / "state" / "platform-home"
    legacy.mkdir(parents=True)
    home = tmp_path / "platform-manager-dsh-home"
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg-config"))
    monkeypatch.setenv("HARNESS_ASSET_ROOT", str(data))
    monkeypatch.delenv("HEP_DATA_ROOT", raising=False)
    monkeypatch.delenv("HARNESS_MANAGER_DSH_HOME", raising=False)
    launcher = runpy.run_path(str(PLATFORM / "dsh-platform-internal.py"))
    resolve_home = launcher["platform_home"]
    error = launcher["PlatformError"]
    with pytest.raises(error, match="缺少已登记的实体管理助手 HOME"):
        resolve_home()
    monkeypatch.setenv("HARNESS_MANAGER_DSH_HOME", str(legacy))
    with pytest.raises(error, match="须使用对应的五仓目录"):
        resolve_home()
    monkeypatch.delenv("HARNESS_MANAGER_DSH_HOME")
    home.symlink_to(legacy, target_is_directory=True)
    with pytest.raises(error, match="缺少已登记的实体管理助手 HOME"):
        resolve_home()
    home.unlink()
    home.mkdir()
    assert resolve_home() == home


def test_native_manager_presets_only_scope_filesystem_discovery(tmp_path):
    import yaml

    native = os.environ.get("HEP_DSH") or shutil.which("dsh")
    launcher = runpy.run_path(str(PLATFORM / "dsh-platform-internal.py"))
    if not native or launcher["packaged_dsh_version"](native) != VERSION:
        pytest.skip(f"需要原生 DSH {VERSION} 及其内置 Preset")

    profile = tmp_path / "profiles" / "harness-platform"
    profile.mkdir(parents=True)
    (profile / "package.json").write_text(json.dumps({"dsh": {"profile": {"bundles": [
        "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app",
    ]}}}))
    (profile / "cordis.yml").write_text("[]\n")
    user_patch = profile / "cordis.patch.yml"
    user_patch.write_text("- id: ui-theme\n  config: {theme: dark}\n")
    overlay = profile / "harness-platform.patch.yml"
    overlay.write_text("- id: skill-filesystem\n  disabled: false\n  config: {includeDefaultRoots: false}\n")

    def native_config():
        result = subprocess.run([native, "--profile", "harness-platform", "--patch", str(overlay), "--dump-config"],
                                env={**os.environ, "DSH_HOME": str(tmp_path)}, capture_output=True, text=True, timeout=20)
        assert result.returncode == 0, result.stderr
        return yaml.load(result.stdout, Loader=yaml.BaseLoader)

    expected = native_config()
    for row in expected:
        if row["id"] in {"preset-standard", "preset-ptc", "preset-cordis"}:
            filesystem = next(plugin for plugin in row["config"]["plugins"] if plugin["id"] == "skill-filesystem")
            filesystem.setdefault("config", {})["includeDefaultRoots"] = "false"
    launcher["apply_manager_preset_skill_scope"](tmp_path, native)
    assert native_config() == expected
    assert user_patch.read_text() == "- id: ui-theme\n  config: {theme: dark}\n"
    assert overlay.stat().st_mode & 0o777 == 0o600
    before = overlay.stat()
    launcher["apply_manager_preset_skill_scope"](tmp_path, native)
    assert overlay.stat().st_mtime_ns == before.st_mtime_ns


class TestPlatformLauncher:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.temp = tempfile.TemporaryDirectory()
        request.addfinalizer(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "repository with spaces"
        shutil.copytree(PLATFORM, self.repo / "platform", ignore=shutil.ignore_patterns("plugin"))
        self.plugin = self.repo / "platform" / "plugin"
        self.plugin.mkdir(parents=True)
        shutil.copytree(PLATFORM / "plugin/assets", self.plugin / "assets")
        shutil.copytree(PLATFORM / "plugin/src", self.plugin / "src")
        manager = self.repo / "plugins/mcp-manager"
        manager.mkdir(parents=True)
        shutil.copyfile(PLATFORM.parent / "plugins/mcp-manager/resource-address.ts", manager / "resource-address.ts")
        self.web = self.repo / "runtime" / "adapters" / "dsh-web"
        self.web.mkdir(parents=True)
        adapter = self.repo / "runtime/adapters/dsh-container"
        adapter.mkdir(parents=True)
        for filename in ("workspace_paths.py", "source.lock.json"):
            shutil.copyfile(PLATFORM.parent / "runtime/adapters/dsh-container" / filename, adapter / filename)
        self.assets = self.root / "data workspace with spaces"
        (self.assets / "config").mkdir(parents=True)
        (self.assets / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-test", "legacyRoots": []}))
        (self.assets / "config/sites.json").write_text(json.dumps({"assistant": "/assistant/", "platform": "/hep/"}))
        (self.assets / "config/sources.json").write_text('{"schema_version":"1.1","sources":{}}')
        (self.assets / "config/mcp-compositions.json").write_text('{"schema_version":"1.0","compositions":[]}')
        (self.assets / ".hep/state/credentials").mkdir(parents=True)
        (self.assets / ".hep/state/credentials/admin.json").write_text('{"username":"fixture","password":"fixture-password"}')
        subprocess.run([shutil.which("git"), "init", "--quiet", str(self.assets)], check=True)
        (self.plugin / "package.json").write_text(json.dumps({
            "name": "@harness-engineering-platform/harness-platform", "peerDependencies": {
                "@deepseek-ai/dsh-client-connection": VERSION,
                "@deepseek-ai/cordis": "4.0.5",
            },
        }))
        (self.plugin / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n")
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for command in ("git", "dirname", "uname"):
            (self.bin / command).symlink_to(shutil.which(command))
        selected_node = os.environ.get("HEP_NODE") or os.environ.get("HARNESS_NODE") or shutil.which("node")
        real_node = Path(selected_node).resolve()
        if real_node == (PLATFORM / "bin/node").resolve():
            raise RuntimeError("启动器测试需要统一环境选定的真实 Node.js，不能转发回命令适配器")
        self.write_executable("node", f'''
import json, os, sys
if len(sys.argv) > 2 and sys.argv[1].endswith("/platform/deploy/cli.mts") and sys.argv[2] == "lfx-prepare":
    print(json.dumps({{"python": sys.executable}}))
    sys.exit(0)
os.execv({str(real_node)!r}, [{str(real_node)!r}, *sys.argv[1:]])
''')
        self.write_executable("ip", 'import os\nprint(os.environ.get("FAKE_ROUTE", \'[{"prefsrc":"127.0.0.1"}]\'))\n')
        self.trace = self.root / "dsh-trace.jsonl"
        self.pnpm_trace = self.root / "pnpm-trace.jsonl"
        self.write_executable("dsh", r'''
import json, os, pathlib, signal, sys, time
if sys.argv[1:] == ["--version"]:
    print(__DSH_CLI_VERSION__)
else:
    first_app_flag = sys.argv.index("--host") if "--host" in sys.argv else sys.argv.index("--port")
    if max(i for i, flag in enumerate(sys.argv) if flag == "--patch") > first_app_flag:
        print("error: unknown option '--patch'", file=sys.stderr)
        sys.exit(2)
    if "--host" in sys.argv and sys.argv[sys.argv.index("--host") + 1] == "0.0.0.0":
        print("error: --host 0.0.0.0 is an unspecified (wildcard) address", file=sys.stderr)
        sys.exit(2)
    with open(os.environ["FAKE_DSH_TRACE"], "a") as handle:
        handle.write(json.dumps({"args": sys.argv[1:], "home": os.environ["DSH_HOME"],
                                 "repository": os.environ["HARNESS_ASSET_ROOT"], "cwd": os.getcwd(),
                                 "sites_config": os.environ["HARNESS_SITES_CONFIG"],
                                 "extensions": json.loads(os.environ["HARNESS_MANAGER_EXTENSIONS"]),
                                 "runtime_entry": os.environ["HARNESS_DSH_ENTRY"],
                                 "pnpm": os.environ.get("HEP_PNPM")}) + "\n")
    if os.environ.get("FAKE_DSH_WELCOME"):
        patch = pathlib.Path(os.environ["DSH_HOME"]) / "profiles/harness-platform/cordis.patch.yml"
        if "ui-settings-general" not in patch.read_text():
            patch.write_text("- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: 1\n")
    if os.environ.get("FAKE_DSH_STAY"):
        signal.signal(signal.SIGINT, lambda signum, frame: sys.exit(130))
        pathlib.Path(os.environ["FAKE_DSH_READY"]).touch()
        while True:
            time.sleep(0.05)
'''.replace("__DSH_CLI_VERSION__", repr(VERSION)))
        self.write_executable("pnpm", r'''
import json, os, pathlib, sys
if sys.argv[1:] == ["--version"]:
    print(os.environ.get("FAKE_PNPM_VERSION", "11.28.5"))
    sys.exit(0)
with open(os.environ["FAKE_PNPM_TRACE"], "a") as handle:
    handle.write(json.dumps({"args": sys.argv[1:], "cwd": os.getcwd(),
                            "executable": sys.argv[0], "pnpm": os.environ.get("HEP_PNPM"),
                            "verify_deps": os.environ.get("pnpm_config_verify_deps_before_run")}) + "\n")
if os.environ.get("FAKE_PNPM_FAIL") == "build" and sys.argv[1:] == ["run", "build"]:
    print("[ERR_PNPM_TEST_BUILD] fixture build failed", file=sys.stderr)
    sys.exit(1)
if os.environ.get("FAKE_PNPM_FAIL") not in (None, "", "build"):
    sys.exit(1)
if sys.argv[1:] == ["install", "--frozen-lockfile"] and os.environ.get("FAKE_PROFILE_INSTALL"):
    manifest = json.loads(pathlib.Path("package.json").read_text())
    if manifest.get("name") == "dsh-profile-harness-platform":
        for name in manifest.get("dependencies", {}):
            package = pathlib.Path("node_modules", *name.split("/"))
            package.mkdir(parents=True, exist_ok=True)
            (package / "package.json").write_text(json.dumps({"name": name}))
        lock = pathlib.Path("node_modules/.pnpm/lock.yaml")
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_bytes(pathlib.Path("pnpm-lock.yaml").read_bytes())
if sys.argv[1:] == ["run", "build"]:
    pathlib.Path("lib").mkdir(exist_ok=True)
    pathlib.Path("lib/index.js").write_text("export function apply() {}\n")
    pathlib.Path("lib/mcp-manager.js").write_text("export function apply() {}\n")
    pathlib.Path("lib/platform-mcp-manager.js").write_text("export function apply() {}\n")
    pathlib.Path("lib/client.js").write_text("export function apply() {}\n")
    web = pathlib.Path("../../runtime/adapters/dsh-web/lib")
    web.mkdir(parents=True, exist_ok=True)
    (web / "platform-webserver.mjs").write_text("export default class WebServer {}\n")
''')
        self.env = self.fixture_environment(os.environ)
        self.home = self.assets / ".hep/state/platform-home"
        self.profile = self.home / "profiles" / "harness-platform"
        self.cwd = self.root / "unrelated-cwd"
        self.cwd.mkdir()
        self.launcher = self.repo / "platform" / "dsh-platform-internal.py"

    def fixture_environment(self, parent):
        """隔离所有运行上下文，再绑定夹具自己的目录和工具。"""
        inherited = {name: value for name, value in parent.items()
                     if not name.startswith(("HARNESS_", "HEP_", "DSH_"))}
        return {**inherited, "PATH": str(self.bin), "HOME": str(self.root / "user"), "XDG_CONFIG_HOME": str(self.root / "user/.config"),
                    # 统一入口优先读取 HEP_*；夹具必须显式绑定自己的工具，不能被
                    # 启动测试外层的 HEP_PNPM/HEP_NODE 污染。
                    "HEP_NODE": str(self.bin / "node"), "HEP_PYTHON": sys.executable, "HEP_PNPM": str(self.bin / "pnpm"),
                    "HARNESS_NODE": str(self.bin / "node"), "HARNESS_PYTHON": sys.executable,
                    "XDG_STATE_HOME": str(self.root / "state"), "HARNESS_ASSET_ROOT": str(self.assets),
                    "DSH_HOME": str(self.root / "unrelated-dsh-home"),
                    "FAKE_DSH_TRACE": str(self.trace), "FAKE_PNPM_TRACE": str(self.pnpm_trace)}

    def write_executable(self, name, code):
        path = self.bin / name
        path.write_text(f"#!{sys.executable}\n" + code)
        path.chmod(0o755)

    def provide_compatible_pnpm_and_native_download(self):
        adapter = self.repo / "runtime/adapters/dsh-container"
        for name in ("source-lock.mts", "source.lock.json"):
            shutil.copyfile(PLATFORM.parent / "runtime/adapters/dsh-container" / name, adapter / name)
        self.env["HEP_DSH"] = str(self.bin / "dsh")
        self.env["FAKE_PNPM_VERSION"] = "10.30.3"
        native = (self.bin / "pnpm").read_text().replace(
            'print(os.environ.get("FAKE_PNPM_VERSION", "11.28.5"))', 'print("11.28.5")')
        self.write_executable("npm", f'''
import json, pathlib, sys
if sys.argv[1:] == ["--version"]:
    print("11.9.0")
    sys.exit(0)
assert sys.argv[-1] == "pnpm@11.28.5" and "--ignore-scripts" in sys.argv
root = pathlib.Path(sys.argv[sys.argv.index("--prefix") + 1]) / "node_modules/pnpm"
entry = root / "bin/pnpm.cjs"
entry.parent.mkdir(parents=True)
(root / "package.json").write_text(json.dumps({{"name": "pnpm", "version": "11.28.5", "bin": "bin/pnpm.cjs"}}))
entry.write_text({native!r})
entry.chmod(0o755)
''')
        return self.repo / ".hep/state/toolchain/pnpm/11.28.5/node_modules/pnpm/bin/pnpm.cjs"

    def run_cli(self, *args, env=None):
        return subprocess.run([sys.executable, str(self.launcher), *args], cwd=self.cwd,
                              env=env or self.env, capture_output=True, text=True, timeout=10)

    def load_launcher(self):
        # 每个夹具的 workspace_paths 绑定自己的程序根及工具路径。
        with mock.patch.dict(sys.modules), mock.patch.object(sys, "path", sys.path.copy()):
            sys.modules.pop("workspace_paths", None)
            return runpy.run_path(str(self.launcher))

    def run_mcp_migration(self, *args):
        return subprocess.run([self.env["HEP_NODE"], str(PLATFORM / "hep.mts"), "mcp", "migrate",
                               "--program-root", str(self.launcher.parents[1]), "--data-root",
                               self.env["HARNESS_ASSET_ROOT"], *args], cwd=self.cwd, env=self.env,
                              capture_output=True, text=True, timeout=20)

    def migrate_mcp(self):
        result = self.run_mcp_migration()
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    def prepare(self):
        result = self.run_cli("prepare")
        assert (result.returncode) == (0), result.stderr

    def test_fixture_does_not_inherit_or_mutate_an_external_runtime_home(self):
        outside = self.root / "external-context"
        profile = outside / "manager/profiles/harness-platform"
        package = profile / "node_modules/@harness-engineering-platform/harness-platform"
        package.parent.mkdir(parents=True)
        package.symlink_to(outside / "original-plugin", target_is_directory=True)
        sentinel = profile / "cordis.patch.yml"
        sentinel.write_text("外部管理 HOME 不得被测试更改。\n")
        poison = {**os.environ, **{name: str(outside / suffix) for name, suffix in {
            "HARNESS_PROGRAM_ROOT": "program", "HEP_PROGRAM_ROOT": "program",
            "HARNESS_ASSET_ROOT": "data", "HEP_ASSET_ROOT": "data",
            "HARNESS_MANAGER_DSH_HOME": "manager", "HARNESS_MANAGER_WORKSPACE_ROOT": "workspace",
            "HARNESS_BUSINESS_AGENTS_ROOT": "business", "HARNESS_INSTANCE_STATE_ROOT": "instances",
            "HEP_ENV_FILE": "other-env.sh", "DSH_HOME": "manager",
        }.items()}}
        isolated = self.fixture_environment(poison)
        assert isolated["HARNESS_ASSET_ROOT"] == str(self.assets)
        for name in ("HARNESS_PROGRAM_ROOT", "HEP_PROGRAM_ROOT", "HARNESS_MANAGER_DSH_HOME",
                     "HARNESS_MANAGER_WORKSPACE_ROOT", "HARNESS_BUSINESS_AGENTS_ROOT",
                     "HARNESS_INSTANCE_STATE_ROOT", "HEP_ENV_FILE"):
            assert name not in isolated
        original_link = os.readlink(package)
        original_patch = sentinel.read_bytes()
        with mock.patch.dict(os.environ, poison, clear=True):
            result = self.run_cli("prepare", env=isolated)
            assert result.returncode == 0, result.stderr
            with mock.patch.dict(os.environ, isolated, clear=True):
                namespace = self.load_launcher()
                assert namespace["platform_home"]() == self.home
                with mock.patch("sys.stdout"):
                    namespace["prepare"](namespace["platform_home"]())
        assert os.readlink(package) == original_link
        assert sentinel.read_bytes() == original_patch
        own_package = self.profile / "node_modules/@harness-engineering-platform/harness-platform"
        assert own_package.resolve() == self.plugin.resolve()

    def configure_versioned_manager_home(self):
        """为 Profile 依赖回归测试准备一个独立的版本化管理助手 HOME。"""
        home = self.root / "platform-manager-dsh-home"
        (home / ".git").mkdir(parents=True)
        profile = home / "profiles/harness-platform"
        profile.mkdir(parents=True)
        manifest = {
            "name": "dsh-profile-harness-platform",
            "private": True,
            "dependencies": {
                "dsh-think-zh": "github:Len7183/DSH-Think-zh#fixture-commit",
            },
            "dsh": {"profile": {"bundles": [
                "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app",
                "@harness-engineering-platform/harness-platform", "dsh-think-zh",
            ], "patchReload": "startup"}},
        }
        (profile / "package.json").write_text(json.dumps(manifest), encoding="utf-8")
        (profile / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
        (profile / "pnpm-workspace.yaml").write_text("packages: []\n", encoding="utf-8")
        (profile / "cordis.patch.yml").write_text("[]\n", encoding="utf-8")
        dependency = profile / "node_modules/dsh-think-zh"
        dependency.mkdir(parents=True)
        (dependency / "package.json").write_text(json.dumps({"name": "dsh-think-zh"}), encoding="utf-8")
        self.home = home
        self.profile = profile
        self.env["HARNESS_MANAGER_DSH_HOME"] = str(home)
        return manifest

    def remove_mcp_store(self):
        for path in (self.assets / "mcp/manager.json", self.assets / "config/mcp-manager.json", self.assets / ".hep/state/credentials/mcp-manager.json",
                     self.assets / ".hep/state/credentials/mcp-manager/credentials.json"):
            path.unlink(missing_ok=True)

    def mcp_store(self):
        return json.loads((self.assets / "mcp/manager.json").read_text())

    def free_port(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            return listener.getsockname()[1]

    def snapshot(self):
        return {str(path.relative_to(self.root)): (path.stat().st_mtime_ns, path.read_bytes())
                for path in self.root.rglob("*") if path.is_file()}

    def test_prepare_from_any_cwd_renders_absolute_plugin_and_preserves_home(self):
        session = self.home / "sessions" / "keep-session"
        session.parent.mkdir(parents=True)
        session.write_text("retained")
        self.prepare()
        calls = [json.loads(line) for line in self.pnpm_trace.read_text().splitlines()]
        assert ([call["args"] for call in calls]) == ([["install", "--no-frozen-lockfile"], ["run", "build"]])
        assert (all(call["cwd"] == str(self.plugin) for call in calls))
        manifest = json.loads((self.profile / "package.json").read_text())
        assert (manifest["dsh"]["profile"]["bundles"]) == (["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app",
                          "@harness-engineering-platform/harness-platform"])
        bundle = self.profile / "node_modules/@harness-engineering-platform/harness-platform"
        assert (bundle.is_symlink())
        assert (bundle.resolve()) == (self.plugin)
        assert (manifest["dsh"]["profile"]["patchReload"]) == ("startup")
        patch = (self.profile / "harness-platform.patch.yml").read_text()
        assert (json.dumps(str(self.plugin / "lib" / "index.js"))) in (patch)
        assert ("{{HARNESS_PLATFORM_PLUGIN}}") not in (patch)
        assert "- id: hep-workspace-files\n" not in patch, "隐藏文件开关复用原生文件搜索栏"
        assert "- id: workspace-files\n" not in patch, "不能替换原生 workspaceFiles 远程服务"
        assert "- id: agent-preset-registry\n" not in patch, "平台覆盖会锁定原生默认 Preset 设置"
        assert "{{HARNESS_WORKSPACE_FILES}}" not in patch
        assert (json.dumps(str(self.home / ".agents/skills"))) in (patch)
        assert (json.dumps(str(self.assets / ".agents/skills"))) not in (patch)
        assert ("management-skills") not in (patch)
        assert (str(self.repo / "platform/skills")) not in (patch)
        assert ("{{HARNESS_PLATFORM_SKILLS}}") not in (patch)
        assert (json.dumps(str(self.web / "lib/platform-webserver.mjs"))) in (patch)
        assert ("{{HARNESS_PLATFORM_WEBSERVER}}") not in (patch)
        assert ("inject: [webStartup]") in (patch)
        web_runtime = patch.split("- id: web-runtime", 1)[1].split("- id:", 1)[0]
        assert "inject: [webStartup]" in web_runtime
        assert "publicUrl: !!js ctx.webStartup.publicUrl" in web_runtime
        assert ("- id: skill-filesystem\n  disabled: false\n  config:\n    includeDefaultRoots: false\n") in (patch)
        assert ((self.profile / "cordis.patch.yml").read_text()) == ("[]\n")
        assert self.mcp_store() == {"schemaVersion": 2, "servers": [], "groups": [], "publicationAuth": {"bearerToken": ""}}
        self.prepare()
        assert (session.read_text()) == ("retained")
        assert not (Path(self.env["DSH_HOME"]).exists())

    def test_offline_knowledge_archive_selects_local_fetch_without_overwriting_native_settings(self):
        self.prepare()
        rendered = self.profile / "harness-platform.patch.yml"
        assert ("harness-offline-knowledge") not in (rendered.read_text())
        native = self.profile / "cordis.patch.yml"
        native.write_text("- id: retained-user-plugin\n  disabled: true\n")
        archive = self.assets / "knowledge/offline/index.json"
        archive.parent.mkdir(parents=True)
        archive.write_text('{"schemaVersion":1,"kind":"harness-offline-knowledge","sources":[]}')
        self.prepare()
        patch = rendered.read_text()
        assert ("fetchProvider: harness-offline-knowledge") in (patch)
        assert (json.dumps(str(archive))) in (patch)
        assert (json.dumps(str(self.plugin / "lib/standalone-knowledge.js"))) in (patch)
        assert (native.read_text()) == ("- id: retained-user-plugin\n  disabled: true\n")

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_native_plugin_registration_survives_start_and_prepare(self, case_index_1):
        self.prepare()
        path = self.profile / 'package.json'
        manifest = json.loads(path.read_text())
        manifest['dependencies'] = {'enabled-plugin': 'github:owner/plugin#fixed-commit', 'disabled-plugin': '1.0.0'}
        manifest['devDependencies'] = {'test-dependency': '1.0.0'}
        manifest['dsh']['profile']['bundles'].append('enabled-plugin')
        manifest['dsh']['profile']['compatibility'] = {'fixture': True}
        path.write_text(json.dumps(manifest))
        patch = '- id: enabled-plugin\n  config:\n    language: zh\n'
        (self.profile / 'cordis.patch.yml').write_text(patch)
        phase = tuple(('installed', 'prepared'))[case_index_1]
        if phase == 'prepared':
            self.prepare()
        result = self.run_cli('start', '--dry-run', '--port', str(self.free_port()))
        assert result.returncode == 0, result.stderr
        assert json.loads(path.read_text()) == manifest
        assert (self.profile / 'cordis.patch.yml').read_text() == patch

    def test_versioned_profile_installs_declared_plugin_and_preserves_platform_bundle_link(self):
        manifest = self.configure_versioned_manager_home()
        shutil.rmtree(self.profile / "node_modules/dsh-think-zh")
        self.env["FAKE_PROFILE_INSTALL"] = "1"
        native = self.provide_compatible_pnpm_and_native_download()
        result = subprocess.run([self.repo / "platform/dsh-platform", "prepare"], cwd=self.cwd,
                                env=self.env, capture_output=True, text=True, timeout=15)
        assert result.returncode == 0, result.stderr
        calls = [json.loads(line) for line in self.pnpm_trace.read_text().splitlines()]
        assert ([call["args"] for call in calls]) == ([
            ["install", "--frozen-lockfile"],
            ["install", "--no-frozen-lockfile"],
            ["run", "build"],
        ])
        assert (calls[0]["cwd"]) == (str(self.profile))
        assert (calls[1]["cwd"]) == (str(self.plugin))
        assert [(call["executable"], call["pnpm"]) for call in calls] == [
            (str(native), str(native)), (str(self.bin / "pnpm"), str(self.bin / "pnpm")),
            (str(self.bin / "pnpm"), str(self.bin / "pnpm")),
        ]
        assert (json.loads((self.profile / "package.json").read_text())) == (manifest)
        assert ((self.profile / "node_modules/dsh-think-zh/package.json").is_file())
        bundle = self.profile / "node_modules/@harness-engineering-platform/harness-platform"
        assert (bundle.is_symlink())
        assert (bundle.resolve()) == (self.plugin)
        assert self.mcp_store() == {"schemaVersion": 2, "servers": [], "groups": [], "publicationAuth": {"bearerToken": ""}}

    @pytest.mark.parametrize("public_location", ["config/mcp-manager.json", "mcp/manager.json"])
    @pytest.mark.parametrize("prepare_args", [(), ("--offline",), ("--offline", "--use-prebuilt")])
    def test_versioned_home_prepare_initializes_missing_mcp_credentials(self, public_location, prepare_args):
        self.configure_versioned_manager_home()
        patch = self.profile / "cordis.patch.yml"
        patch.write_text("- id: custom-plugin\n  config: {language: zh}\n", encoding="utf-8")
        public_path = self.assets / public_location
        public_path.parent.mkdir(parents=True, exist_ok=True)
        public_path.write_text(json.dumps({"schemaVersion": 1, "servers": [
            {"id": "saved", "enabled": False, "tools": {"mode": "all", "names": []}}
        ], "groups": []}) + "\n", encoding="utf-8")
        preserved = {path: path.read_bytes() for path in (public_path, patch, self.profile / "package.json")}
        if "--use-prebuilt" in prepare_args:
            built = self.run_cli("prepare", "--offline", "--build-only")
            assert built.returncode == 0, built.stderr
        result = self.run_cli("prepare", *prepare_args)
        assert result.returncode != 0
        assert "hep mcp migrate" in result.stderr
        assert public_path.read_bytes() == preserved[public_path]
        # 此夹具只有独立 MCP 配置，没有旧业务组合扩展。
        (self.assets / "config/mcp-compositions.json").unlink()
        assert self.migrate_mcp()["status"] == "applied"
        self.prepare()
        active = self.assets / "mcp/manager.json"
        assert not (self.assets / ".hep/state/mcp/credentials/credentials.json").exists()
        assert not (self.assets / ".hep/state/credentials/mcp-manager/credentials.json").exists()
        if public_path != active:
            assert not public_path.exists()
        before = preserved.pop(public_path)
        archived = list((self.assets / ".hep/state/mcp-migrations").glob(f"*/{public_location}"))
        assert any(path.read_bytes() == before for path in archived)
        migrated = json.loads(active.read_text())
        assert migrated["schemaVersion"] == 2
        assert migrated["servers"][0]["auth"] == {"type": "none"}
        assert stat.S_IMODE(active.stat().st_mode) == 0o600
        assert (self.assets / ".hep/state/mcp/runtime/manager.json").is_file()
        migrated["publicationAuth"]["bearerToken"] = "fixture-group-token"
        active.write_text(json.dumps(migrated) + "\n", encoding="utf-8")
        preserved[active] = active.read_bytes()
        result = self.run_cli("prepare", *prepare_args)
        assert result.returncode == 0, result.stderr
        for path, content in preserved.items():
            assert path.read_bytes() == content, f"prepare 不得覆盖已有配置：{path}"

    def test_versioned_profile_offline_does_not_require_lock_materialization(self):
        self.configure_versioned_manager_home()
        result = self.run_cli("prepare", "--offline")
        assert result.returncode == 0, result.stderr
        installed_lock = self.profile / "node_modules/.pnpm/lock.yaml"
        installed_lock.parent.mkdir(parents=True)
        installed_lock.write_text((self.profile / "pnpm-lock.yaml").read_text(), encoding="utf-8")
        (self.plugin / "node_modules").mkdir()
        (self.web / "node_modules").mkdir()
        self.pnpm_trace.unlink()
        result = self.run_cli("prepare", "--offline")
        assert (result.returncode) == (0), result.stderr
        calls = [json.loads(line) for line in self.pnpm_trace.read_text().splitlines()]
        assert ([call["args"] for call in calls]) == ([["run", "build"]])
        bundle = self.profile / "node_modules/@harness-engineering-platform/harness-platform"
        assert (bundle.is_symlink())
        assert (bundle.resolve()) == (self.plugin)

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_versioned_profile_start_accepts_unmaterialized_lock_records(self, case_index_1):
        self.configure_versioned_manager_home()
        (self.plugin / 'lib').mkdir()
        for name in ('index.js', 'client.js', 'mcp-manager.js', 'platform-mcp-manager.js'):
            (self.plugin / 'lib' / name).write_text('export {}\n', encoding='utf-8')
        (self.web / 'lib').mkdir(parents=True)
        (self.web / 'lib/platform-webserver.mjs').write_text('export {}\n', encoding='utf-8')
        extra = tuple(((), ('--applied',)))[case_index_1]
        result = self.run_cli('start', *extra, '--dry-run', '--port', str(self.free_port()))
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)['profile'] == str(self.profile)
        assert 'Traceback' not in result.stderr

    def test_prepare_restores_required_bundles_without_enabling_disabled_plugins(self):
        self.prepare()
        path = self.profile / "package.json"
        manifest = json.loads(path.read_text())
        required = manifest["dsh"]["profile"]["bundles"][:]
        manifest["private"] = False
        manifest["dependencies"] = {"disabled-plugin": "1.0.0"}
        manifest["dsh"]["profile"]["bundles"] = [required[-1], "enabled-plugin"]
        path.write_text(json.dumps(manifest))
        result = self.run_cli("start", "--dry-run", "--port", str(self.free_port()))
        assert result.returncode == 0, result.stderr
        assert json.loads(path.read_text()) == manifest
        self.prepare()
        restored = json.loads(path.read_text())
        assert (restored["private"])
        assert (restored["dsh"]["profile"]["bundles"]) == (required + ["enabled-plugin"])
        assert (restored["dependencies"]) == (manifest["dependencies"])

    @pytest.mark.parametrize('case_index_1', range(6))
    def test_invalid_native_manifest_is_preserved(self, case_index_1):
        self.prepare()
        path = self.profile / 'package.json'
        source = tuple(('{', '[]', '{"dsh": null}', '{"dsh": {"profile": []}}', '{"dsh": {"profile": {"bundles": "plugin"}}}', '{"dsh": {"profile": {"bundles": [null]}}}'))[case_index_1]
        path.write_text(source)
        for command in (('prepare',), ('start', '--dry-run', '--port', str(self.free_port()))):
            result = self.run_cli(*command)
            if command[0] == 'prepare':
                assert result.returncode != 0
                assert '保留原配置' in result.stderr
            else:
                assert result.returncode == 0, result.stderr
            assert 'Traceback' not in result.stderr
            assert path.read_text() == source

    def test_prepare_offline_skips_pnpm_install(self):
        (self.plugin / "node_modules").mkdir()
        (self.web / "node_modules").mkdir()
        result = self.run_cli("prepare", "--offline")
        assert (result.returncode) == (0), result.stderr
        calls = [json.loads(line) for line in self.pnpm_trace.read_text().splitlines()]
        assert ([call["args"] for call in calls]) == ([["run", "build"]])
        assert (calls[0]["verify_deps"]) == ("false")
        assert ((self.plugin / "lib/index.js").is_file())
        assert ((self.web / "lib/platform-webserver.mjs").is_file())

    def test_model_credentials_only_enter_runtime_environment_with_explicit_values_first(self):
        credentials = self.assets / ".hep/state/credentials/models.llm-api-key"
        credentials.parent.mkdir(parents=True, exist_ok=True)
        content = json.dumps({
            "DEEPSEEK_API_KEY": "fixture-file-key",
            "LOCAL_LLM_BASE_URL": "http://127.0.0.1:8000",
            "LOCAL_LLM_API_KEY": "fixture-local-key",
            "XIAOMI_TOKEN_PLAN_CN_API_KEY": "fixture-mimo-key",
            "UNRELATED_VALUE": "must-not-enter-environment",
        })
        credentials.write_text(content)
        namespace = self.load_launcher()
        with mock.patch.dict(os.environ, {"DEEPSEEK_API_KEY": "fixture-explicit-key", "HARNESS_ASSET_ROOT": str(self.assets)}, clear=True):
            environment = namespace["runtime_environment"](self.home)
            assert (dict(os.environ)) == ({"DEEPSEEK_API_KEY": "fixture-explicit-key", "HARNESS_ASSET_ROOT": str(self.assets)})
        assert (environment["DEEPSEEK_API_KEY"]) == ("fixture-explicit-key")
        assert (environment["LOCAL_LLM_BASE_URL"]) == ("http://127.0.0.1:8000")
        assert (environment["LOCAL_LLM_API_KEY"]) == ("fixture-local-key")
        assert (environment["XIAOMI_TOKEN_PLAN_CN_API_KEY"]) == ("fixture-mimo-key")
        assert ("UNRELATED_VALUE") not in (environment)
        assert (environment["HARNESS_ASSET_ROOT"]) == (str(self.assets))
        assert (credentials.read_text()) == (content)

    def test_physical_manager_workspace_is_native_cwd_and_data_remains_asset_root(self):
        manager = self.root / "manager-workspace"
        manager.mkdir()
        moved = manager / "harness-engineering-platform-data"
        self.assets.rename(moved)
        self.assets = moved
        self.env["HARNESS_ASSET_ROOT"] = str(moved)
        self.env.pop("HARNESS_MANAGER_WORKSPACE_ROOT", None)
        self.home = self.root / "platform-manager-dsh-home"
        self.home.mkdir()
        self.profile = self.home / "profiles/harness-platform"
        (moved / "config/assistant-workspace.json").write_text(json.dumps({"workspaceRoot": ".."}))
        self.prepare()
        result = self.run_cli("start", "--port", str(self.free_port()))
        assert (result.returncode) == (0), result.stderr
        trace = json.loads(self.trace.read_text().splitlines()[-1])
        assert (trace["cwd"]) == (str(manager))
        assert (trace["repository"]) == (str(moved))

    def test_manager_home_is_discovered_outside_physical_business_workspace(self):
        manager = self.root / "manager-workspace"
        moved = manager / "harness-engineering-platform-data"
        moved.mkdir(parents=True)
        home = self.root / "platform-manager-dsh-home"
        profile = home / "profiles/harness-platform"
        profile.mkdir(parents=True)
        (profile / "package.json").write_text('{}')
        namespace = self.load_launcher()
        with mock.patch.dict(os.environ, {"HARNESS_ASSET_ROOT": str(moved), "HOME": str(self.root)}, clear=True):
            assert (namespace["platform_home"]()) == (home)
            assert (namespace["manager_workspace_root"]()) == (manager)

    def test_native_mcp_identity_moves_with_home_without_changing_configuration(self):
        self.prepare()
        self.remove_mcp_store()  # 模拟已有原生 Patch 首次升级，新 Store 尚不存在。
        old_profile = self.root / "old home/profiles/harness-platform"
        bundle = old_profile / "node_modules/@harness-engineering-platform/harness-platform"
        bundle.parent.mkdir(parents=True)
        bundle.symlink_to(self.plugin, target_is_directory=True)
        previous = (bundle / "lib/mcp-manager.js").as_uri().replace("%40", "@")
        expected = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        source = ("- id: ui-settings-general\n  name: stable-package-name\n  config:\n    welcomeNoticeVersion: 1\n"
                  "- id: mcp-session-manager\n  name: " + json.dumps(previous) + "\n"
                  "  config:\n    servers:\n      - id: fixture-api\n        apiKey: fixture-private-value\n"
                  "        enabled: true\n        tools: {mode: all, names: []}\n"
                  "        specUrl: http://127.0.0.1:58001/openapi.json\n"
                  "    groups:\n      - id: fixture-group\n        members:\n          - serverId: fixture-api\n            names: [basic_status]\n"
                  "    sharedToken: '" + "0" * 64 + "'\n")
        patch = self.profile / "cordis.patch.yml"
        patch.write_text(source)
        blocked = self.run_cli("start", "--dry-run", "--port", str(self.free_port()))
        assert blocked.returncode == 0, blocked.stderr
        assert (patch.read_text()) == (source)
        assert ("fixture-private-value") not in (blocked.stderr)
        ordinary = self.run_cli("prepare")
        assert ordinary.returncode != 0
        assert "hep mcp migrate" in ordinary.stderr
        assert patch.read_text() == source
        assert not (self.assets / "mcp/manager.json").exists()
        plan = self.run_mcp_migration("--dry-run")
        assert plan.returncode == 0, plan.stderr
        assert json.loads(plan.stdout)["status"] == "planned"
        assert patch.read_text() == source
        receipt = self.migrate_mcp()
        assert receipt["status"] == "applied"
        assert (patch.read_text()) == ("- id: ui-settings-general\n  name: stable-package-name\n  config:\n    welcomeNoticeVersion: 1\n")
        manager = self.mcp_store()
        assert [server["id"] for server in manager["servers"]] == ["fixture-api"]
        assert [group["id"] for group in manager["groups"]] == ["fixture-group"]
        assert manager["servers"][0]["auth"] == {"type": "openapiSecurity", "credential": "fixture-private-value"}
        assert manager["publicationAuth"]["bearerToken"] == "0" * 64
        assert stat.S_IMODE((self.assets / "mcp/manager.json").stat().st_mode) == 0o600
        assert "fixture-private-value" not in (self.assets / ".hep/state/mcp/runtime/manager.json").read_text()
        backup = Path(receipt["receipt"]) / "cordis.patch.yml"
        assert (backup.read_bytes()) == (source.encode())
        assert (stat.S_IMODE(backup.stat().st_mode)) == (0o600)
        self.prepare()
        assert (patch.read_text()) == ("- id: ui-settings-general\n  name: stable-package-name\n  config:\n    welcomeNoticeVersion: 1\n")
        assert (self.run_cli("start", "--dry-run", "--port", str(self.free_port())).returncode) == (0)

    @pytest.mark.parametrize("existing_projection", [False, True])
    def test_explicit_home_migration_rolls_back_patch_config_and_projection(self, existing_projection):
        self.prepare()
        self.remove_mcp_store()
        manager = self.assets / "mcp/manager.json"
        runtime = self.assets / ".hep/state/mcp/runtime/manager.json"
        old_projection = b'{"fixture":"old-projection"}\n'
        if existing_projection:
            runtime.write_bytes(old_projection)
        else:
            runtime.unlink()
        patch = self.profile / "cordis.patch.yml"
        name = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        original = ("- id: mcp-session-manager\r\n  name: " + json.dumps(name)
                    + "\r\n  config: {servers: [], groups: []}\r\n"
                    "- id: another-plugin\r\n  config: {language: zh}\r\n").encode()
        patch.write_bytes(original)
        patch.chmod(0o640)
        with mock.patch.dict(os.environ, self.env, clear=True):
            namespace = self.load_launcher()
            migrate = namespace["migrate_mcp_home"]

            def fail_after_projection(_):
                assert manager.is_file()
                assert b"mcp-session-manager" not in patch.read_bytes()
                runtime.write_bytes(b'{"fixture":"new-projection"}\n')
                raise namespace["PlatformError"]("fixture projection failure")

            with mock.patch.dict(migrate.__globals__, prepare_mcp_catalog=fail_after_projection):
                with pytest.raises(namespace["PlatformError"], match="fixture projection failure"):
                    migrate(self.profile)
        assert patch.read_bytes() == original
        assert stat.S_IMODE(patch.stat().st_mode) == 0o640
        assert not manager.exists()
        if existing_projection:
            assert runtime.read_bytes() == old_projection
        else:
            assert not runtime.exists()
        migrations = self.assets / ".hep/state/mcp-migrations"
        assert not list(migrations.glob("home-*"))
        assert not (self.assets / ".hep/state/mcp-migration.lock").exists()

    def test_native_mcp_identity_does_not_rewrite_an_unrelated_plugin(self):
        self.prepare()
        source = "- id: mcp-session-manager\n  name: file:///unrelated/plugin.js\n  config:\n    servers: []\n"
        patch = self.profile / "cordis.patch.yml"
        patch.write_text(source)
        result = self.run_cli("prepare")
        assert (result.returncode) != (0)
        assert "hep mcp migrate" in result.stderr
        migration = self.run_mcp_migration("--dry-run")
        assert migration.returncode != 0
        assert "不属于已知平台 bundle" in migration.stderr
        assert (patch.read_text()) == (source)

    def test_prepare_restores_data_and_program_elsewhere_preserving_native_settings(self):
        self.prepare()
        self.remove_mcp_store()
        old_bundle = self.profile / "node_modules/@harness-engineering-platform/harness-platform"
        previous = (old_bundle / "lib/mcp-manager.js").as_uri().replace("%40", "@")
        original = ("# 保留全部用户配置\n- id: mcp-session-manager\n  name: " + json.dumps(previous)
                    + "\n  config:\n    servers: [{id: retained, apiKey: fixture-private-value, enabled: true, tools: {mode: all, names: []}, specUrl: 'http://127.0.0.1:58001/openapi.json'}]\n"
                    "    groups: [{id: retained-group, members: []}]\n- id: agent-default-model\n  config: {reasoningEffort: max}\n")
        (self.profile / "cordis.patch.yml").write_text(original)
        session = self.home / "sessions/retained-session"
        session.parent.mkdir(exist_ok=True)
        session.write_text("unchanged history")
        replacement = self.root / "replacement program"
        recovered = self.root / "recovered data"
        shutil.copytree(self.repo, replacement, symlinks=True)
        shutil.copytree(self.assets, recovered, symlinks=True)
        self.launcher = replacement / "platform/dsh-platform-internal.py"
        self.env["HARNESS_ASSET_ROOT"] = str(recovered)
        recovered_profile = recovered / ".hep/state/platform-home/profiles/harness-platform"
        assert self.migrate_mcp()["status"] == "applied"
        self.prepare()
        assert ((recovered_profile / "cordis.patch.yml").read_text()) == ("# 保留全部用户配置\n- id: agent-default-model\n  config: {reasoningEffort: max}\n")
        manager = json.loads((recovered / "mcp/manager.json").read_text())
        assert manager["servers"][0]["id"] == "retained"
        assert manager["groups"][0]["id"] == "retained-group"
        assert manager["servers"][0]["auth"]["credential"] == "fixture-private-value"
        assert "fixture-private-value" not in (recovered / ".hep/state/mcp/runtime/manager.json").read_text()
        assert ((recovered_profile / "node_modules/@harness-engineering-platform/harness-platform").resolve()) == (replacement / "platform/plugin")
        patch = (recovered_profile / "harness-platform.patch.yml").read_text()
        assert (str(recovered / ".hep/state/platform-home/.agents/skills")) in (patch)
        assert (json.dumps(str(recovered / ".agents/skills"))) not in (patch)
        assert ("management-skills") not in (patch)
        assert not ((recovered / ".hep/state/build-cache/management-skills").exists())
        assert ((recovered / ".hep/state/platform-home/sessions/retained-session").read_text()) == ("unchanged history")
        assert ((self.profile / "cordis.patch.yml").read_text()) == (original)
        assert (old_bundle.resolve()) == (self.plugin)
        self.prepare()
        result = self.run_cli("start", "--dry-run", "--port", str(self.free_port()))
        assert (result.returncode) == (0), result.stderr
        assert (json.loads(result.stdout)["repository"]) == (str(replacement))

    def test_generated_links_restore_after_old_program_removed_but_preserve_unknown_objects(self):
        namespace = self.load_launcher()
        target = self.root / "generated"
        source = self.plugin
        missing = self.root / "removed-program/platform/plugin"
        target.symlink_to(missing, target_is_directory=True)
        namespace["link_program_asset"](target, source, Path("platform/plugin"))
        assert (target.resolve()) == (source)
        target.unlink()
        unknown = self.root / "unrelated"
        unknown.mkdir()
        target.symlink_to(unknown, target_is_directory=True)
        with pytest.raises(namespace["PlatformError"]):
            namespace["link_program_asset"](target, source, Path("platform/plugin"))
        assert (target.resolve()) == (unknown)
        target.unlink()
        target.mkdir()
        (target / "keep").write_text("retain")
        with pytest.raises(namespace["PlatformError"]):
            namespace["link_program_asset"](target, source, Path("platform/plugin"))
        assert ((target / "keep").read_text()) == ("retain")

    def test_existing_unrelated_mcp_identity_is_rejected_before_bundle_relink(self):
        self.prepare()
        unrelated = self.root / "unrelated home/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform/lib"
        unrelated.mkdir(parents=True)
        (unrelated / "mcp-manager.js").write_text("unrelated")
        source = "- id: mcp-session-manager\n  name: " + json.dumps((unrelated / "mcp-manager.js").as_uri().replace("%40", "@")) + "\n  config: {servers: []}\n"
        patch = self.profile / "cordis.patch.yml"
        patch.write_text(source)
        result = self.run_cli("prepare")
        assert (result.returncode) != (0)
        assert "hep mcp migrate" in result.stderr
        migration = self.run_mcp_migration("--dry-run")
        assert migration.returncode != 0
        assert "另一份程序" in migration.stderr
        assert (patch.read_text()) == (source)
        assert ((self.profile / "node_modules/@harness-engineering-platform/harness-platform").resolve()) == (self.plugin)

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_native_mcp_multiline_yaml_name_preserves_current_patch_bytes(self, case_index_1):
        self.prepare()
        expected = (self.profile / 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js').as_uri().replace('%40', '@')
        folded = '"' + expected[:60] + '\\\n    ' + expected[60:120] + '\\\n    ' + expected[120:] + '"'
        source = '# 保留原生用户配置\n- id: mcp-session-manager\n  name: ' + folded + " # 保留同行说明\n  config:\n    sharedToken: '" + 'f' * 64 + "'\n    groups: [{id: existing-group, members: []}]\n- id: agent-default-model\n  config: {reasoningEffort: max}\n"
        patch = self.profile / 'cordis.patch.yml'
        newline = tuple(('\n', '\r\n'))[case_index_1]
        self.remove_mcp_store()
        original = source.replace('\n', newline).encode()
        patch.write_bytes(original)
        assert self.migrate_mcp()["status"] == "applied"
        assert patch.read_bytes() == '# 保留原生用户配置\n- id: agent-default-model\n  config: {reasoningEffort: max}\n'.replace('\n', newline).encode()
        assert self.mcp_store()['publicationAuth']['bearerToken'] == 'f' * 64
        result = self.run_cli('start', '--dry-run', '--port', str(self.free_port()))
        assert result.returncode == 0, result.stderr
        assert 'fixture-private-value' not in result.stdout + result.stderr

    def test_native_mcp_multiline_old_name_only_replaces_target_scalar(self):
        self.prepare()
        self.remove_mcp_store()
        previous = (self.root / "old missing home/profiles/harness-platform/node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        expected = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        folded = '"' + previous[:70] + '\\\n    ' + previous[70:] + '"'
        source = ("- name: " + folded + " # 原路径\n  id: mcp-session-manager\n"
                  "  config:\n    servers: [{id: fixture-api, apiKey: fixture-private-value, enabled: true, tools: {mode: all, names: []}, specUrl: 'http://127.0.0.1:58001/openapi.json'}]\n"
                  "    groups: [{id: fixture-group, members: [{serverId: fixture-api, names: [lookup]}]}]\n"
                  "- id: other-plugin\n  config: {name: preserved}\n")
        patch = self.profile / "cordis.patch.yml"
        patch.write_text(source)
        blocked = self.run_cli("start", "--dry-run", "--port", str(self.free_port()))
        assert blocked.returncode == 0, blocked.stderr
        assert ("fixture-private-value") not in (blocked.stderr)
        assert self.migrate_mcp()["status"] == "applied"
        assert (patch.read_text()) == ("- id: other-plugin\n  config: {name: preserved}\n")
        assert (self.mcp_store()["servers"][0]["auth"]["credential"]) == ("fixture-private-value")
        assert (self.run_cli("start", "--dry-run", "--port", str(self.free_port())).returncode) == (0)

    def test_legacy_mcp_header_is_private_and_new_home_recovers_from_store(self):
        self.prepare()
        self.remove_mcp_store()
        patch = self.profile / "cordis.patch.yml"
        name = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        source = ("- id: mcp-session-manager\n  name: " + json.dumps(name) + "\n  config:\n"
                  "    servers:\n      - id: fixture-http\n        enabled: true\n        tools: {mode: all, names: []}\n"
                  "        url: http://127.0.0.1:58001/mcp\n"
                  "        headers: [{name: Authorization, value: 'Bearer fixture-private-header'}]\n"
                  "    groups: [{id: fixture-group, members: [{serverId: fixture-http, names: [lookup]}]}]\n"
                  "    sharedToken: '" + "a" * 64 + "'\n"
                  "- id: ui-settings-general\n  config: {welcomeNoticeVersion: 1}\n")
        patch.write_text(source)
        self.migrate_mcp()
        manager_path = self.assets / "mcp/manager.json"
        manager = manager_path.read_bytes()
        assert self.mcp_store()["servers"][0]["headers"] == [{"name": "Authorization", "value": "Bearer fixture-private-header"}]
        runtime = self.assets / ".hep/state/mcp/runtime/manager.json"
        assert b"fixture-private-header" not in runtime.read_bytes()
        assert not (self.assets / ".local/credentials/mcp-manager.json").exists()
        assert patch.read_text() == "- id: ui-settings-general\n  config: {welcomeNoticeVersion: 1}\n"
        old_home = self.home.with_name("saved-platform-home")
        self.home.rename(old_home)
        self.prepare()
        assert (self.profile / "cordis.patch.yml").read_text() == "[]\n"
        assert manager_path.read_bytes() == manager
        assert (self.run_cli("start", "--dry-run", "--port", str(self.free_port())).returncode) == (0)

    def test_existing_mcp_store_rejects_divergent_legacy_patch(self):
        self.prepare()
        patch = self.profile / "cordis.patch.yml"
        name = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        original = ("- id: mcp-session-manager\n  name: " + json.dumps(name)
                    + "\n  config: {servers: [{id: concurrent, enabled: true, tools: {mode: all, names: []}, specUrl: 'http://127.0.0.1:58001/openapi.json'}], groups: []}\n")
        patch.write_text(original)
        manager = self.assets / "mcp/manager.json"
        before = manager.read_bytes()
        result = self.run_cli("prepare")
        assert result.returncode != 0
        assert "hep mcp migrate" in result.stderr
        migrated = self.run_mcp_migration()
        assert migrated.returncode != 0
        assert "并存" in migrated.stderr
        assert patch.read_text() == original
        assert manager.read_bytes() == before

    def test_missing_private_mcp_credentials_are_initialized_for_ui_setup(self):
        self.prepare()
        self.remove_mcp_store()
        public_path = self.assets / "config/mcp-manager.json"
        private_path = self.assets / ".local/credentials/mcp-manager/credentials.json"
        public = {"schemaVersion": 1, "servers": [{"id": "saved", "enabled": False,
                 "tools": {"mode": "all", "names": []}}], "groups": []}
        public_path.write_text(json.dumps(public))
        result = self.run_cli("prepare")
        assert result.returncode != 0
        assert "hep mcp migrate" in result.stderr
        (self.assets / "config/mcp-compositions.json").unlink()
        assert self.migrate_mcp()["status"] == "applied"
        manager = self.mcp_store()
        assert manager["schemaVersion"] == 2
        assert manager["publicationAuth"]["bearerToken"] == ""
        assert manager["servers"] == [{**public["servers"][0], "auth": {"type": "none"}}]
        assert not public_path.exists()
        assert not private_path.exists()
        started = self.run_cli("start", "--dry-run", "--port", str(self.free_port()))
        assert started.returncode == 0, started.stderr

    @pytest.mark.parametrize("dangling", [False, True])
    def test_prepare_blocks_empty_initialization_with_orphaned_mcp_credentials(self, dangling):
        self.configure_versioned_manager_home()
        retired = self.assets / ".local/credentials/mcp-manager.json"
        retired.parent.mkdir(parents=True, exist_ok=True)
        if dangling:
            retired.symlink_to("mcp-manager/credentials.json")
        else:
            retired.write_bytes(b"synthetic historical fixture\n")
        patch = self.profile / "cordis.patch.yml"
        original = patch.read_bytes()

        result = self.run_cli("prepare", "--offline")
        assert result.returncode != 0
        assert "仅有旧 MCP 凭据" in result.stderr
        assert not (self.assets / "mcp/manager.json").exists()
        assert patch.read_bytes() == original
        if dangling:
            assert retired.readlink() == Path("mcp-manager/credentials.json")
        else:
            assert retired.read_bytes() == b"synthetic historical fixture\n"

    def test_v2_prepare_does_not_read_or_relocate_retired_mcp_credentials(self):
        self.configure_versioned_manager_home()
        self.prepare()
        canonical = self.assets / "mcp/manager.json"
        original = canonical.read_bytes()
        retired = self.assets / ".local/credentials/mcp-manager.json"
        retired.parent.mkdir(parents=True, exist_ok=True)
        sentinel = self.root / "outside-fixture.json"
        sentinel.write_bytes(b"synthetic historical fixture\n")
        retired.symlink_to(sentinel)
        recovery = self.assets / ".hep/state/mcp-migrations"
        archived = set(recovery.glob('*'))

        result = self.run_cli("prepare", "--offline")
        assert result.returncode == 0, result.stderr
        assert canonical.read_bytes() == original
        assert retired.is_symlink()
        assert retired.readlink() == sentinel
        assert sentinel.read_bytes() == b"synthetic historical fixture\n"
        assert set(recovery.glob('*')) == archived
        assert json.loads((self.assets / ".hep/state/mcp/runtime/manager.json").read_text())["schemaVersion"] == "runtime"

    def test_sensitive_query_in_legacy_url_is_not_written_to_public_config(self):
        self.prepare()
        self.remove_mcp_store()
        patch = self.profile / "cordis.patch.yml"
        name = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        original = ("- id: mcp-session-manager\n  name: " + json.dumps(name) + "\n  config:\n    servers:\n"
                    "      - id: fixture-api\n        enabled: true\n        tools: {mode: all, names: []}\n"
                    "        specUrl: 'http://127.0.0.1:58001/openapi.json?api_key=fixture-private'\n"
                    "    groups: []\n")
        patch.write_text(original)
        result = self.run_mcp_migration()
        assert (result.returncode) != (0)
        assert ("地址含凭据") in (result.stderr)
        assert ("fixture-private") not in (result.stderr)
        assert (patch.read_text()) == (original)
        assert not ((self.assets / "config/mcp-manager.json").exists())
        assert not ((self.assets / ".local/credentials/mcp-manager.json").exists())

    def test_unknown_legacy_mcp_field_is_not_silently_discarded(self):
        self.prepare()
        self.remove_mcp_store()
        patch = self.profile / "cordis.patch.yml"
        name = (self.profile / "node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js").as_uri().replace("%40", "@")
        original = ("- id: mcp-session-manager\n  name: " + json.dumps(name) + "\n  config:\n    servers:\n"
                    "      - id: fixture-api\n        specUrl: http://127.0.0.1:58001/openapi.json\n"
                    "        futureCredential: fixture-private\n    groups: []\n")
        patch.write_text(original)
        result = self.run_mcp_migration()
        assert (result.returncode) != (0)
        assert ("未知字段") in (result.stderr)
        assert ("fixture-private") not in (result.stderr)
        assert (patch.read_text()) == (original)
        assert not ((self.assets / "config/mcp-manager.json").exists())

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_legacy_mcp_missing_identity_or_duplicate_yaml_key_is_rejected(self, case_index_1):
        self.prepare()
        self.remove_mcp_store()
        patch = self.profile / 'cordis.patch.yml'
        name = (self.profile / 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js').as_uri().replace('%40', '@')
        (source, marker) = tuple((('- id: mcp-session-manager\n  config: {servers: [], groups: []}\n', '缺少 name'), ('- id: mcp-session-manager\n  name: ' + json.dumps(name) + '\n  config:\n    servers: []\n    servers: []\n    groups: []\n', '重复')))[case_index_1]
        patch.write_text(source)
        result = self.run_mcp_migration()
        assert result.returncode != 0
        assert marker in result.stderr
        assert patch.read_text() == source
        assert not (self.assets / 'config/mcp-manager.json').exists()

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_legacy_mcp_missing_native_default_fields_is_rejected(self, case_index_1):
        self.prepare()
        self.remove_mcp_store()
        patch = self.profile / 'cordis.patch.yml'
        name = (self.profile / 'node_modules/@harness-engineering-platform/harness-platform/lib/mcp-manager.js').as_uri().replace('%40', '@')
        (config, marker) = tuple((("servers: [{id: fixture, enabled: true, specUrl: 'http://127.0.0.1:58001/openapi.json'}]\n    groups: []", 'enabled/tools'), ('servers: []\n    groups: [{id: fixture}]', '分组'), ('servers: []\n    groups: [{id: fixture, members: [{serverId: fixture}]}]', '分组成员')))[case_index_1]
        source = '- id: mcp-session-manager\n  name: ' + json.dumps(name) + '\n  config:\n    ' + config + '\n'
        patch.write_text(source)
        result = self.run_mcp_migration()
        assert result.returncode != 0
        assert marker in result.stderr
        assert patch.read_text() == source
        assert not (self.assets / 'config/mcp-manager.json').exists()

    def test_uninstall_codex_patch_preserves_other_settings(self):
        normalize = self.load_launcher()["without_codex_patch"]
        source = "- id: other\n  config: !expr '{}'\n- id: llm-openai-codex\n  config: {retryPolicy: {maxRetries: 17}}\n- id: model\n  config: {provider: local-qwen}\n"
        expected = "- id: other\n  config: !expr '{}'\n- id: model\n  config: {provider: local-qwen}\n"
        assert normalize(source) == expected
        assert normalize(expected) == expected

    @pytest.mark.parametrize("git_home,published", [(False, False), (True, False), (True, True)])
    def test_uninstall_codex_connect_removes_only_plugin_state(self, git_home, published):
        namespace = self.load_launcher()
        if git_home:
            (self.home / '.git').mkdir(parents=True)
        if published:
            receipt = self.repo / '.hep/state/installation.json'
            receipt.parent.mkdir(parents=True, exist_ok=True)
            receipt.write_text('{}')
        profile = self.home / 'profiles' / 'harness-platform'
        profile.mkdir(parents=True, exist_ok=True)
        manifest = {'dependencies': {'dsh-codex-connect': '1.0.0', '@openai/codex': '0.1.0'},
                    'dsh': {'profile': {'bundles': ['dsh-codex-connect', 'native-bundle']}}}
        (profile / 'package.json').write_text(json.dumps(manifest))
        (profile / 'cordis.patch.yml').write_text('- id: llm-openai-codex\n  config: {}\n- id: local-qwen\n  config: {model: Qwen3.8-27B}\n')
        (profile / 'pnpm-lock.yaml').write_text('importers:\n  .:\n    dependencies:\n      dsh-codex-connect:\n        specifier: 1.0.0\n        version: 1.0.0\n      keep:\n        specifier: 2.0.0\npackages:\n  dsh-codex-connect@1.0.0:\n    resolution: {integrity: fixture}\n\n  keep@2.0.0:\n    resolution: {integrity: keep}\nsnapshots:\n  dsh-codex-connect@1.0.0:\n    dependencies:\n      keep: 2.0.0\n\n  keep@2.0.0: {}\n')
        for relative in ['node_modules/dsh-codex-connect', 'node_modules/.pnpm/dsh-codex-connect@1.0.0']:
            (profile / relative).mkdir(parents=True, exist_ok=True)
        plugin_files = [
            '.openai-codex-auth.json',
            '.openai-codex-auth.json.v1-backup',
            '.openai-codex-trusted-origins.json',
            'dsh-codex-connect/images/v1/fixture.png',
            'codex-connect-tasks/fixture.json',
            'profiles/harness-platform/node_modules/.bin/dsh-codex-connect',
        ]
        for relative in [*plugin_files, 'sessions/keep.json']:
            path = self.home / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('preserved')
        namespace['uninstall_codex_connect'](self.home)
        result = json.loads((profile / 'package.json').read_text())
        assert result['dependencies'] == {'@openai/codex': '0.1.0'}
        assert result['dsh']['profile']['bundles'] == ['native-bundle']
        assert (profile / 'cordis.patch.yml').read_text() == '- id: local-qwen\n  config: {model: Qwen3.8-27B}\n'
        assert 'dsh-codex-connect' not in (profile / 'pnpm-lock.yaml').read_text()
        assert 'keep@2.0.0' in (profile / 'pnpm-lock.yaml').read_text()
        assert not (profile / 'node_modules/dsh-codex-connect').exists()
        assert not list((profile / 'node_modules/.pnpm').glob('dsh-codex-connect@*'))
        assert all(not (self.home / path).exists() for path in plugin_files)
        assert not (self.home / 'dsh-codex-connect').exists()
        assert not (self.home / 'codex-connect-tasks').exists()
        assert (self.home / 'sessions/keep.json').read_text() == 'preserved'

    def test_missing_yaml_dependency_does_not_block_bootstrap_check(self):
        with mock.patch.dict(sys.modules, {"yaml": None}):
            namespace = self.load_launcher()
            with mock.patch.dict(os.environ, self.env, clear=True):
                assert (namespace["bootstrap_state"]()["ready"])
            with pytest.raises(namespace["PlatformError"]) as error:
                namespace["check_mcp_patch_owner"](self.profile / "cordis.patch.yml")
            assert ("Python 依赖 PyYAML") in (str(error.value))

    def test_source_start_initializes_missing_admin_with_fixed_default(self):
        self.prepare()
        account = self.assets / ".hep/state/credentials/admin.json"
        account.unlink()
        port = str(self.free_port())
        preview = self.run_cli("start", "--dry-run", "--port", port)
        assert preview.returncode == 0, preview.stderr
        assert not account.exists()
        result = self.run_cli("start", "--port", port)
        assert result.returncode == 0, result.stderr
        assert json.loads(account.read_text(encoding="utf-8")) == {"username": "admin", "password": "admin123"}
        assert stat.S_IMODE(account.stat().st_mode) == 0o600

    @staticmethod
    def legacy_model_key_reference(provider, key):
        expression = (f"process.env.HEP_LLM_API_KEY_PROVIDER === '{provider}' && process.env.HEP_LLM_API_KEY_FILE "
                      f"? 'HEP_MANAGED_LLM_API_KEY' : '{key}'")
        return f"!!js {json.dumps(expression)}"

    @pytest.mark.parametrize("action", ["prepare", "prebuilt", "start", "applied-start"])
    def test_native_model_reference_migration_preserves_user_patch(self, action):
        self.configure_versioned_manager_home()
        self.prepare()
        patch = self.profile / "cordis.patch.yml"
        local = self.legacy_model_key_reference("local-qwen", "LOCAL_LLM_API_KEY")
        xiaomi = self.legacy_model_key_reference("xiaomi-token-plan-cn", "XIAOMI_TOKEN_PLAN_CN_API_KEY")
        source = (
            "# 中文注释\r\n- id: llm-pi-ai\r\n  config:\r\n    providers:\r\n"
            "      local-qwen:\r\n        apiKeyEnv: {local} # 保留同行注释\r\n"
            "      xiaomi-token-plan-cn: {{apiKeyEnv: {xiaomi}, title: 固定资料}}\r\n"
            "      custom: {{apiKeyEnv: !!js \"process.env.CUSTOM_REFERENCE\"}}\r\n"
            "- id: other-plugin\r\n  config: {{apiKeyEnv: {same_expression}}}\r\n"
        )
        original = source.format(local=local, xiaomi=xiaomi, same_expression=local).encode("utf-8")
        expected = source.format(local="LOCAL_LLM_API_KEY", xiaomi="XIAOMI_TOKEN_PLAN_CN_API_KEY",
                                 same_expression=local).encode("utf-8")
        patch.write_bytes(original)
        patch.chmod(0o640)
        owner = (patch.stat().st_uid, patch.stat().st_gid)
        before = self.snapshot()
        port = str(self.free_port())
        preview = self.run_cli("start", "--dry-run", "--port", port)
        assert preview.returncode == 0, preview.stderr
        assert self.snapshot() == before
        commands = {
            "prepare": ("prepare",),
            "prebuilt": ("prepare", "--offline", "--use-prebuilt"),
            "start": ("start", "--port", port),
            "applied-start": ("start", "--applied", "--port", port),
        }
        result = self.run_cli(*commands[action])
        assert result.returncode == 0, result.stderr
        assert patch.read_bytes() == expected
        assert stat.S_IMODE(patch.stat().st_mode) == 0o640
        assert (patch.stat().st_uid, patch.stat().st_gid) == owner
        timestamp = patch.stat().st_mtime_ns
        repeated = self.run_cli(*commands[action])
        assert repeated.returncode == 0, repeated.stderr
        assert patch.stat().st_mtime_ns == timestamp

    def test_native_model_reference_migration_preserves_shared_yaml_and_custom_provider_links(self):
        self.prepare()
        patch = self.profile / "cordis.patch.yml"
        local = self.legacy_model_key_reference("local-qwen", "LOCAL_LLM_API_KEY")
        before = (
            "- id: llm-pi-ai\n  config:\n    providers:\n"
            f"      local-qwen: &shared {{apiKeyEnv: {local}}}\n"
            "      xiaomi-token-plan-cn: {apiKeyEnv: CUSTOM_PROVIDER_KEY}\n"
            "      custom: *shared\n"
        ).encode("utf-8")
        patch.write_bytes(before)
        result = self.run_cli("start", "--port", str(self.free_port()))
        assert result.returncode == 0, result.stderr
        assert patch.read_bytes() == before

    def test_native_model_reference_migration_native_wrapping_and_same_id_rows(self):
        self.prepare()
        patch = self.profile / "cordis.patch.yml"
        local = self.legacy_model_key_reference("local-qwen", "LOCAL_LLM_API_KEY")
        xiaomi = self.legacy_model_key_reference("xiaomi-token-plan-cn", "XIAOMI_TOKEN_PLAN_CN_API_KEY")
        # yaml@2.9.0 的原生 ConfigEditor 将长带标签双引号标量折行。
        local = local.replace(" && process.env.", " &&\n          process.env.").replace(" : 'LOCAL", " :\n          'LOCAL")
        xiaomi = xiaomi.replace(" && process.env.", " &&\n          process.env.")
        native = "- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:\n    providers:\n"
        bare = "- id: llm-pi-ai\n  config:\n    providers:\n"
        local_field = "      local-qwen:\n        apiKeyEnv: "
        xiaomi_field = "      xiaomi-token-plan-cn:\n        apiKeyEnv: "
        enabled = "- id: llm-pi-ai\n  disabled: false\n"
        other = native.replace("@deepseek-ai/dsh-llm-pi-ai", "@example.invalid/custom-fixture") + xiaomi_field + xiaomi + "\n"
        insert = "- id: llm-pi-ai\n  insert: []\n  config:\n    providers:\n" + local_field + local + "\n"
        source = (native + local_field + local + " # 留在原行\n" + enabled + other
                  + bare + xiaomi_field + xiaomi + "\n" + insert)
        expected = (native + local_field + "LOCAL_LLM_API_KEY # 留在原行\n" + enabled + other
                    + bare + xiaomi_field + "XIAOMI_TOKEN_PLAN_CN_API_KEY\n" + insert)
        patch.write_text(source, encoding="utf-8")
        result = self.run_cli("start", "--applied", "--port", str(self.free_port()))
        assert result.returncode == 0, result.stderr
        assert patch.read_text(encoding="utf-8") == expected
        assert not (self.profile / "package.json.lock").exists()

    def test_native_model_reference_migration_preserves_occupied_native_writer_lock(self):
        self.prepare()
        patch = self.profile / "cordis.patch.yml"
        legacy = self.legacy_model_key_reference("local-qwen", "LOCAL_LLM_API_KEY")
        original = ("- id: llm-pi-ai\n  config:\n    providers:\n"
                    f"      local-qwen: {{apiKeyEnv: {legacy}}}\n").encode("utf-8")
        patch.write_bytes(original)
        lock = self.profile / "package.json.lock"
        lock.write_text(f"{os.getpid()}\n", encoding="ascii")
        lock.chmod(0o600)
        before = (lock.stat().st_ino, lock.stat().st_mtime_ns, lock.read_bytes())
        port = str(self.free_port())
        preview = self.run_cli("start", "--applied", "--dry-run", "--port", port)
        assert preview.returncode == 0, preview.stderr
        assert patch.read_bytes() == original
        assert (lock.stat().st_ino, lock.stat().st_mtime_ns, lock.read_bytes()) == before
        result = self.run_cli("start", "--applied", "--port", port)
        assert result.returncode != 0
        assert "原生 Profile 正在写入" in result.stderr
        assert patch.read_bytes() == original
        assert (lock.stat().st_ino, lock.stat().st_mtime_ns, lock.read_bytes()) == before
        assert not self.trace.exists()

    @pytest.mark.parametrize("change_mode", [False, True])
    def test_native_model_reference_migration_preserves_concurrent_patch_write(self, change_mode):
        self.prepare()
        patch = self.profile / "cordis.patch.yml"
        local = self.legacy_model_key_reference("local-qwen", "LOCAL_LLM_API_KEY")
        original = (
            "- id: llm-pi-ai\n  config:\n    providers:\n"
            f"      local-qwen: {{apiKeyEnv: {local}}}\n"
        ).encode("utf-8")
        patch.write_bytes(original)
        patch.chmod(0o640)
        concurrent = original if change_mode else original + b"# parallel user edit\n"
        real_fsync = os.fsync
        lock = self.profile / "package.json.lock"

        def finish_staging(descriptor):
            assert lock.read_text(encoding="ascii") == f"{os.getpid()}\n"
            assert stat.S_IMODE(lock.stat().st_mode) == 0o600
            real_fsync(descriptor)
            if change_mode:
                patch.chmod(0o600)
            else:
                patch.write_bytes(concurrent)

        namespace = self.load_launcher()
        with mock.patch.object(os, "fsync", side_effect=finish_staging):
            with pytest.raises(namespace["PlatformError"], match="在迁移期间发生修改"):
                namespace["migrate_native_model_key_references"](self.profile)
        assert patch.read_bytes() == concurrent
        assert stat.S_IMODE(patch.stat().st_mode) == (0o600 if change_mode else 0o640)
        assert not lock.exists()

    def test_absent_model_credentials_preserve_launch_environment(self):
        namespace = self.load_launcher()
        with mock.patch.dict(os.environ, {"LOCAL_LLM_API_KEY": "fixture-explicit", "HARNESS_ASSET_ROOT": str(self.assets)}, clear=True):
            environment = namespace["runtime_environment"](self.home)
        assert (environment) == ({
            "LOCAL_LLM_API_KEY": "fixture-explicit",
            "DSH_HOME": str(self.home), "HARNESS_ASSET_ROOT": str(self.assets),
            "HARNESS_BUSINESS_AGENTS_ROOT": str(self.assets), "HARNESS_MANAGER_WORKSPACE_ROOT": str(self.assets),
            "HARNESS_PROGRAM_ROOT": str(self.repo), "HARNESS_PYTHON": sys.executable, "HARNESS_SITES_CONFIG": str(self.assets / "config/sites.json"),
        })

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_invalid_model_credentials_never_disclose_contents(self, case_index_1):
        credentials = self.assets / '.hep/state/credentials/models.llm-api-key'
        credentials.parent.mkdir(parents=True, exist_ok=True)
        namespace = self.load_launcher()
        content = tuple(('{"DEEPSEEK_API_KEY": "fixture-sensitive"', '["fixture-sensitive"]', '{"DEEPSEEK_API_KEY": 123}'))[case_index_1]
        credentials.write_text(content)
        with mock.patch.dict(os.environ, {'HARNESS_ASSET_ROOT': str(self.assets)}, clear=True), pytest.raises(namespace['PlatformError']) as error:
            namespace['runtime_environment'](self.home)
        assert 'fixture-sensitive' not in str(error.value)
        assert '123' not in str(error.value)

    def test_dry_run_is_read_only_and_reports_runtime_contract(self):
        self.prepare()
        before = self.snapshot()
        port = self.free_port()
        result = self.run_cli("start", "--dry-run", "--port", str(port))
        assert (result.returncode) == (0), result.stderr
        preview = json.loads(result.stdout)
        assert (preview["repository"]) == (str(self.repo))
        assert (preview["home"]) == (str(self.home))
        assert (preview["profile"]) == (str(self.profile))
        assert (preview["plugin"]) == (str(self.plugin / "lib" / "index.js"))
        assert (preview["patch"]) == (str(self.profile / "harness-platform.patch.yml"))
        assert (preview["host"]) == ("127.0.0.1")
        assert (preview["port"]) == (port)
        assert (preview["base_url"]) == (f"http://127.0.0.1:{port}/hep/")
        assert (preview["webserver"]) == (str(self.web / "lib/platform-webserver.mjs"))
        assert ("--from-default-profile") not in (preview["command"])
        assert (self.snapshot()) == (before)
        assert not (self.trace.exists())

    def test_missing_workspace_dry_run_reports_browser_initialization_without_writes(self):
        missing = self.root / "missing data"
        result = self.run_cli("start", "--dry-run", env={**self.env, "HARNESS_ASSET_ROOT": str(missing)})
        assert (result.returncode) == (0), result.stderr
        value = json.loads(result.stdout)
        assert (value["mode"]) == ("initialization")
        assert (value["base_url"].endswith("/hep/"))
        assert not (missing.exists())
        assert not (self.trace.exists())

    def test_browser_initialization_hands_selected_root_to_real_launcher_and_next_start(self):
        locked_pnpm = self.provide_compatible_pnpm_and_native_download()
        selected = self.root / "new selected data"
        missing = str(self.root / "missing")
        port = self.free_port()
        log = self.root / "bootstrap.log"
        with log.open("w") as output:
            process = subprocess.Popen([sys.executable, str(self.launcher), "start", "--host", "127.0.0.1", "--port", str(port)],
                                       cwd=self.cwd, env={**self.env, "HEP_DATA_ROOT": missing, "HARNESS_ASSET_ROOT": missing},
                                       stdout=output, stderr=output, text=True, start_new_session=True)
            try:
                deadline = time.monotonic() + 10
                access = None
                while time.monotonic() < deadline and process.poll() is None:
                    text = log.read_text()
                    paths = re.findall(r"文件：(.*/access-url)", text)
                    if paths and "初始化页面：" in text:
                        access = Path(paths[-1]).read_text().strip()
                        break
                    time.sleep(0.03)
                assert (access) is not None, log.read_text()
                assert ("?bootstrap=") not in (log.read_text())
                origin = f"http://127.0.0.1:{port}"
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
                with opener.open(access, timeout=5) as response:
                    assert (response.status) == (200)
                def request(endpoint, value):
                    req = urllib.request.Request(origin + "/hep/bootstrap/" + endpoint, data=json.dumps(value).encode(),
                                                 headers={"Content-Type": "application/json", "Origin": origin})
                    with opener.open(req, timeout=20) as response:
                        return json.load(response)
                payload = {"action": "new", "root": str(selected)}
                preview = request("preview", payload)
                assert (preview["canApply"])
                result = request("apply", {**payload, "previewRevision": preview["revision"], "account": {"username": "new-user", "password": "new-fixture-private"}})
                assert (result["ok"])
                process.wait(timeout=15)
                assert (process.returncode) == (0), log.read_text()
                assert ("new-fixture-private") not in (log.read_text())
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                    process.wait(timeout=5)
        trace = json.loads(self.trace.read_text().splitlines()[-1])
        assert (trace["repository"]) == (str(selected))
        assert (trace["home"]) == (str(selected / ".hep/state/platform-home"))
        assert trace["pnpm"] == str(locked_pnpm)
        later_env = dict(self.env)
        del later_env["HARNESS_ASSET_ROOT"]
        later = self.run_cli("start", "--dry-run", "--port", str(self.free_port()), env=later_env)
        assert (later.returncode) == (0), later.stderr
        assert (json.loads(later.stdout)["asset_root"]) == (str(selected))

    def test_dry_run_does_not_create_unprepared_home(self):
        result = self.run_cli("start", "--dry-run")
        assert result.returncode == 0, result.stderr
        assert ("缺少插件构建产物") in (result.stderr)
        assert not (self.home.exists())

    def test_foreign_bundle_is_preserved_and_not_a_start_gate(self):
        self.prepare()
        bundle = self.profile / "node_modules/@harness-engineering-platform/harness-platform"
        bundle.unlink()
        bundle.mkdir()
        (bundle / "keep").write_text("foreign")
        result = self.run_cli("prepare")
        assert (result.returncode) != (0)
        assert ((bundle / "keep").read_text()) == ("foreign")
        result = self.run_cli("start", "--dry-run")
        assert result.returncode == 0, result.stderr
        assert not (self.trace.exists())

    def test_missing_entry_fails_before_prepare(self):
        (self.bin / "dsh").unlink()
        result = self.run_cli("prepare")
        assert result.returncode != 0
        assert "统一环境未找到 DSH" in result.stderr
        assert not self.home.exists()

    @pytest.mark.parametrize("output,actual", [
        ('print("0.2.1-rc.5")', "0.2.1-rc.5"),
        ('print("")', "无法确认"),
        ("raise SystemExit(1)", "无法确认"),
    ])
    def test_prepare_rejects_wrong_or_unverifiable_dsh(self, output, actual):
        self.write_executable("dsh", output + "\n")
        result = self.run_cli("prepare")
        assert result.returncode != 0
        assert VERSION in result.stderr
        assert actual in result.stderr
        assert not self.home.exists()
        assert not self.pnpm_trace.exists()

    def test_applied_preflight_reads_only_bound_native_version_without_running_the_cli(self):
        self.prepare()
        package = self.root / "native-dsh"
        entry = package / "lib/bin.js"
        entry.parent.mkdir(parents=True)
        recorded = self.root / "native-version-probes"
        self.write_executable(entry, f"from pathlib import Path\nPath({str(recorded)!r}).touch()\nprint('0.3.0')\n")
        manifest = {"name": "@deepseek-ai/dsh", "version": VERSION, "bin": {"dsh": "lib/bin.js"}}
        (package / "package.json").write_text(json.dumps(manifest))
        env = {**self.env, "HEP_DSH": str(entry)}

        applied = self.run_cli("start", "--applied", "--dry-run", env=env)
        assert applied.returncode == 0, applied.stderr
        assert json.loads(applied.stdout)["dsh_version"] == VERSION
        assert not recorded.exists()

        normal = self.run_cli("start", "--dry-run", env=env)
        assert normal.returncode != 0
        assert VERSION in normal.stderr and "0.3.0" in normal.stderr
        assert recorded.exists()
        recorded.unlink()

        manifest["bin"]["dsh"] = "lib/other.js"
        (package / "package.json").write_text(json.dumps(manifest))
        fallback = self.run_cli("start", "--applied", "--dry-run", env=env)
        assert fallback.returncode != 0
        assert VERSION in fallback.stderr and "0.3.0" in fallback.stderr
        assert recorded.exists()

    def test_missing_client_warns_and_edited_profile_remains_launchable(self):
        self.prepare()
        (self.plugin / "lib" / "client.js").unlink()
        result = self.run_cli("start", "--dry-run")
        assert result.returncode == 0, result.stderr
        assert ("client.js") in (result.stderr)
        self.prepare()
        (self.profile / "harness-platform.patch.yml").write_text("[]\n")
        result = self.run_cli("start", "--dry-run")
        assert result.returncode == 0, result.stderr
        assert (self.profile / "harness-platform.patch.yml").read_text() == "[]\n"
        assert not (self.trace.exists())

    def test_build_failure_keeps_existing_profile(self):
        self.prepare()
        before = (self.profile / "harness-platform.patch.yml").read_bytes()
        (self.repo / "platform" / "profile" / "cordis.patch.yml").write_text("[]\n")
        result = self.run_cli("prepare", env={**self.env, "FAKE_PNPM_FAIL": "1"})
        assert (result.returncode) != (0)
        assert ("插件依赖安装失败（退出码 1）") in (result.stderr)
        assert ((self.profile / "harness-platform.patch.yml").read_bytes()) == (before)

    def test_build_failure_reports_step_and_reason(self):
        self.prepare()
        result = self.run_cli("prepare", env={**self.env, "FAKE_PNPM_FAIL": "build"})
        assert (result.returncode) != (0)
        assert ("插件构建失败（退出码 1）：[ERR_PNPM_TEST_BUILD] fixture build failed") in (result.stderr)
        assert ("平台 Profile 未更新") in (result.stderr)

    def test_missing_web_adapter_warns_without_a_start_gate(self):
        self.prepare()
        (self.web / "lib/platform-webserver.mjs").unlink()
        result = self.run_cli("start", "--dry-run")
        assert result.returncode == 0, result.stderr
        assert ("Web 基址适配构建产物") in (result.stderr)
        assert not (self.trace.exists())

    def test_port_conflict_fails_and_does_not_select_another_port(self):
        self.prepare()
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            result = self.run_cli("start", "--port", str(port))
        assert (result.returncode) != (0)
        assert (f"127.0.0.1:{port}") in (result.stderr)
        assert not (self.trace.exists())

    def test_installed_start_reuses_prepared_binding_when_candidate_inputs_are_invalid(self):
        manager = self.root / "manager-workspace"
        manager.mkdir()
        data = manager / "harness-engineering-platform-data"
        self.assets.rename(data)
        business = manager / "business-agents"
        business.mkdir()
        self.env["HARNESS_ASSET_ROOT"] = str(data)
        self.home = self.root / "platform-manager-dsh-home"
        self.home.mkdir()
        self.profile = self.home / "profiles/harness-platform"
        (data / "config/assistant-workspace.json").write_text(json.dumps({
            "workspaceRoot": "..", "defaultRepositoryId": "manager-workspace",
        }))
        marker = self.repo / ".hep/state/installation.json"
        marker.parent.mkdir(parents=True)
        marker.write_text(json.dumps({"workspace": {"repositories": []}, "data": {"commit": "fixture"}}))
        self.prepare()
        applied = self.repo / ".hep/state/applied-platform.json"
        snapshot = json.loads(applied.read_text())
        assert snapshot["managerWorkspaceRoot"] == str(manager)
        assert snapshot["platform"] == "/hep/"
        for path in ["workspace.json", "config/sites.json", "config/assistant-workspace.json"]:
            (data / path).write_text("invalid candidate\n")
        business.rmdir()
        port = str(self.free_port())
        preview = self.run_cli("start", "--port", port, "--dry-run")
        assert preview.returncode == 0, preview.stderr
        assert json.loads(preview.stdout)["workspace_id"] == "workspace-test"
        result = self.run_cli("start", "--port", port)
        assert result.returncode == 0, result.stderr
        launch = json.loads(self.trace.read_text().splitlines()[-1])
        assert launch["cwd"] == str(manager)
        assert launch["sites_config"] == str(applied)
        assert launch["extensions"] == snapshot["extensions"]

    def test_foreground_interrupt_and_restart_reuse_home(self):
        self.prepare()
        session = self.home / "sessions" / "keep-session"
        session.parent.mkdir(parents=True)
        session.write_text("retained")
        for attempt in range(2):
            ready = self.root / f"ready-{attempt}"
            env = {**self.env, "FAKE_DSH_STAY": "1", "FAKE_DSH_READY": str(ready),
                   "FAKE_DSH_WELCOME": "1"}
            process = subprocess.Popen(
                [sys.executable, str(self.launcher), "start", "--port", str(self.free_port())],
                cwd=self.cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            try:
                deadline = time.monotonic() + 5
                while not ready.exists() and process.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                assert (ready.exists()), "替身 DSH 未启动"
                native_patch = (self.profile / "cordis.patch.yml").read_bytes()
                assert (b"welcomeNoticeVersion") in (native_patch)
                process.send_signal(signal.SIGINT)
                process.communicate(timeout=5)
                assert (process.returncode) == (130)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.communicate()
            assert (session.read_text()) == ("retained")
            preview = self.run_cli("start", "--dry-run", "--port", str(self.free_port()))
            assert (preview.returncode) == (0), preview.stderr
            self.prepare()
            assert ((self.profile / "cordis.patch.yml").read_bytes()) == (native_patch)
        calls = [json.loads(line) for line in self.trace.read_text().splitlines()]
        assert (len(calls)) == (2)
        for call in calls:
            assert (call["home"]) == (str(self.home))
            assert (call["repository"]) == (str(self.assets))
            assert (call["runtime_entry"]) == (str((self.bin / "dsh").resolve()))
            assert (call["args"][:6]) == (["--profile", "harness-platform", "--patch",
                             str(self.profile / "harness-platform.patch.yml"), "--host", "127.0.0.1"])
            assert (call["args"][-1]) == ("--no-open")

    def test_public_entry_uses_native_dsh_flags_while_runtime_keeps_local_http(self):
        self.prepare()
        port = self.free_port()
        public_url = "https://platform.example/hep/"
        result = self.run_cli("start", "--dry-run", "--port", str(port), "--public-url", public_url)
        assert (result.returncode) == (0), result.stderr
        preview = json.loads(result.stdout)
        assert (preview["base_url"]) == (f"http://127.0.0.1:{port}/hep/")
        assert (preview["public_url"]) == (public_url)
        command = preview["command"]
        assert (command[command.index("--public-url") + 1]) == (public_url)
        assert ("platform.example") in (command[command.index("--trusted-host") + 1:])
        assert (f"127.0.0.1:{port}") in (command[command.index("--trusted-host") + 1:])

    def test_stopped_server_time_wait_does_not_block_restart(self):
        self.prepare()
        with socket.socket() as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            port = listener.getsockname()[1]
            with socket.create_connection(("127.0.0.1", port)) as client:
                connection, _ = listener.accept()
                connection.close()
                assert (client.recv(1)) == (b"")
        result = self.run_cli("start", "--dry-run", "--port", str(port))
        assert (result.returncode) == (0), result.stderr

    def test_default_state_location_and_invalid_ports(self):
        env = self.env.copy()
        del env["XDG_STATE_HOME"]
        result = self.run_cli("prepare", env=env)
        assert (result.returncode) == (0), result.stderr
        default_home = self.assets / ".hep/state/platform-home"
        assert ((default_home / "profiles" / "harness-platform" / "package.json").is_file())
        for port in ("0", "65536", "invalid"):
            result = self.run_cli("start", "--port", port)
            assert (result.returncode) != (0)
            assert ("1 至 65535") in (result.stderr)

    def test_default_route_and_explicit_host_use_same_address_everywhere(self):
        self.prepare()
        env = {**self.env, "FAKE_ROUTE": '[{"prefsrc":"127.0.0.2"}]'}
        result = self.run_cli("start", "--dry-run", "--port", str(self.free_port()), env=env)
        assert (result.returncode) == (0), result.stderr
        preview = json.loads(result.stdout)
        assert (preview["host"]) == ("127.0.0.2")
        assert (preview["command"][preview["command"].index("--host") + 1]) == ("127.0.0.2")
        (self.bin / "ip").unlink()
        result = self.run_cli("start", "--host", "127.0.0.1", "--dry-run", "--port", str(self.free_port()))
        assert (result.returncode) == (0), result.stderr
        assert (json.loads(result.stdout)["host"]) == ("127.0.0.1")
        result = self.run_cli("start", "--dry-run")
        assert (result.returncode) != (0)
        assert ("--host") in (result.stderr)

    def test_wildcard_bind_uses_concrete_public_url(self):
        self.prepare()
        result = self.run_cli("start", "--host", "0.0.0.0", "--dry-run")
        assert result.returncode == 0, result.stderr
        preview = json.loads(result.stdout)
        assert preview["host"] == "0.0.0.0"
        assert "0.0.0.0" not in preview["public_url"]
        assert "trust-origin" not in preview["command"]
        assert "--host" not in preview["command"]
        patches = [Path(preview["command"][i + 1]) for i, arg in enumerate(preview["command"]) if arg == "--patch"]
        assert patches[-1].name == "listen-all.patch.yml"
        assert "host: 0.0.0.0" in patches[-1].read_text()
        # 原生 Patch 替换整个 config，必须保留端口、TLS 和压缩配置。
        import yaml
        original = yaml.compose((PLATFORM / "profile/cordis.patch.yml").read_text())
        overlay = yaml.compose(patches[-1].read_text())
        def fields(node):
            return {key.value: value for key, value in node.value}
        base = fields(fields(original.value[0])["insert"].value[0])["config"]
        changed = fields(fields(overlay.value[0])["config"])
        expected = fields(base)
        assert changed.keys() == expected.keys()
        for key, value in expected.items():
            if key != "host":
                assert (changed[key].tag, changed[key].value) == (value.tag, value.value)
        result = self.run_cli("start", "--host", "0.0.0.0", "--port", str(self.free_port()))
        assert result.returncode == 0, result.stderr

    def test_invalid_route_and_hosts_fail_without_launch(self):
        self.prepare()
        for route in ('[]', 'invalid', '[{}]', '[{"prefsrc":"0.0.0.0"}]'):
            result = self.run_cli("start", "--dry-run", env={**self.env, "FAKE_ROUTE": route})
            assert (result.returncode) != (0)
            assert ("--host") in (result.stderr)
        for host in ("::", "localhost", "bad", "224.0.0.1", "255.255.255.255"):
            result = self.run_cli("start", "--host", host)
            assert (result.returncode) != (0)
            assert ("IPv4") in (result.stderr)
        assert not (self.trace.exists())
