"""镜像身份只包含本次构建的实际 Web 输出。"""
import pytest

import json
import os
import subprocess
import shutil
import tempfile

from pathlib import Path

import source_contract


class TestImageInputs:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.directory = tempfile.TemporaryDirectory(prefix="runtime-image-inputs-")
        self.pytest_request.addfinalizer(self.directory.cleanup)
        self.program = Path(self.directory.name) / "program"
        self.adapter = self.program / "runtime/adapters/dsh-container"
        inputs = source_contract.image_build_input_digests() | source_contract.image_build_input_digests(runtime_role="managed")
        for name in inputs:
            if name.startswith("web/"):
                relative = "runtime/adapters/dsh-web/lib/" + name.removeprefix("web/")
            elif name.startswith("standalone/"):
                relative = "platform/plugin/lib/" + name.removeprefix("standalone/")
            elif name.startswith("platform/"):
                relative = name
            else:
                relative = "runtime/adapters/dsh-container/" + name
            target = self.program / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source_contract.ADAPTER.parents[2] / relative, target)
        self.web = self.program / "runtime/adapters/dsh-web/lib"

    def inputs(self):
        return source_contract.image_build_input_digests(lock_path=self.adapter / "source.lock.json", adapter=self.adapter)

    def test_obsolete_chunks_do_not_change_identity_but_active_outputs_do(self):
        original = self.inputs()
        (self.web / "chunk-OBSOLETE.mjs").write_text("old process artifact")
        assert (original) == (self.inputs())
        (self.web / "container-webserver.mjs").write_text("changed active adapter")
        assert (original) != (self.inputs())

    def test_missing_output_warns_and_records_remaining_files(self, capsys):
        path = self.web / "container-webserver.mjs"
        path.unlink()
        inputs = self.inputs()
        assert "web/container-webserver.mjs" not in inputs
        assert "web/platform-webserver.mjs" in inputs
        assert str(path) in capsys.readouterr().err

    def test_invalid_or_missing_manifest_warns_and_uses_actual_outputs(self, capsys):
        path = self.web / "build.outputs.json"
        for value in ({"schemaVersion": 1, "files": ["../outside.mjs"]}, {"schemaVersion": 1, "files": ["a.mjs", "a.mjs"]}, {}):
            path.write_text(json.dumps(value))
            inputs = self.inputs()
            assert "web/container-webserver.mjs" in inputs
            assert not any("../" in name for name in inputs)
            assert str(path) in capsys.readouterr().err
        path.unlink()
        inputs = self.inputs()
        assert "web/container-webserver.mjs" in inputs
        assert "web/build.outputs.json" not in inputs
        assert str(path) in capsys.readouterr().err

    @pytest.mark.parametrize("platform", ["linux/amd64", "linux/arm64"])
    def test_identity_distinguishes_roles_and_ignores_standalone_artifacts_in_managed(self, platform):
        lock_path = self.adapter / "source.lock.json"
        lock = json.loads(lock_path.read_text())
        def fingerprint(role):
            return source_contract.image_build_fingerprint(
                lock, image_platform_name=platform, lock_path=lock_path, adapter=self.adapter, runtime_role=role
            )
        managed = fingerprint("managed")
        standalone = fingerprint("standalone")
        assert managed != standalone
        (self.program / "platform/plugin/lib/standalone-plugin.js").write_text("standalone-specific change")
        assert fingerprint("managed") == managed
        updated_standalone = fingerprint("standalone")
        assert updated_standalone != standalone
        (self.adapter / "managed-dsh-projection.mts").write_text("managed-specific change")
        assert fingerprint("managed") != managed
        assert fingerprint("standalone") == updated_standalone


class TestManagedDshProjection:
    @pytest.fixture(params=["x64", "arm64"])
    def installed_dsh(self, request, tmp_path):
        root = tmp_path / "dsh"
        store = root / "node_modules/.pnpm"
        arch = request.param
        other_arch = "arm64" if arch == "x64" else "x64"

        def package(name, version, context=""):
            path = store / f"{name.replace('/', '+')}@{version}{context}" / "node_modules" / name
            path.mkdir(parents=True)
            (path / "package.json").write_text(json.dumps({"name": name, "version": version}))
            return path

        def alias(path, destination):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.symlink_to(os.path.relpath(destination, path.parent))
            return path

        stable = package("playwright", "1.61.1")
        stable_core = package("playwright-core", "1.61.1")
        alpha = package("playwright", "1.63.0-alpha-2026-08-31")
        alpha_core = package("playwright-core", "1.63.0-alpha-2026-08-31")
        alias(store / "node_modules/playwright-core", alpha_core)
        playwright_links = []
        for folder in ("apps/web/node_modules", "benchmarks/node_modules", "packages/experimental/inspector/node_modules",
                       "packages/client/ui-device-info/node_modules", "node_modules/.pnpm/node_modules"):
            link = alias(root / folder / "playwright", stable)
            command = link.parent / ".bin/playwright"
            command.parent.mkdir(exist_ok=True)
            command.write_text(f"#!/bin/sh\n# cmd-shim-target=/opt/dsh/{link.relative_to(root)}/cli.js\n")
            playwright_links.extend((link, command))

        vite = package("vite", "5.4.21", "_@types+node@22.20.1_lightningcss@1.33.0")
        docs_vite = alias(root / "website/node_modules/vite", vite)
        old_esbuild = package("esbuild", "0.21.5")
        old_native = package(f"@esbuild/linux-{arch}", "0.21.5")
        other_native = package(f"@esbuild/linux-{other_arch}", "0.21.5")
        vite6 = package("vite", "6.4.3", "_@types+node@22.20.1_jiti@2.7.0_lightningcss@1.33.0_tsx@4.23.13_yaml@2.9.0")
        web_esbuild = package("esbuild", "0.25.12")
        web_native = package(f"@esbuild/linux-{arch}", "0.25.12")
        web_other_native = package(f"@esbuild/linux-{other_arch}", "0.25.12")
        web_esbuild_link = alias(vite6.parent / "esbuild", web_esbuild)
        web_native_link = alias(web_esbuild.parent / f"@esbuild/linux-{arch}", web_native)
        web_vite_links = []
        for workspace in ("apps/desktop", "apps/web"):
            workspace_root = root / workspace
            web_vite_links.append(alias(workspace_root / "node_modules/vite", vite6))
            (workspace_root / "package.json").write_text(json.dumps({"devDependencies": {"vite": "^6.4.3"}}))
        for peer in (
            "@vitest+mocker@4.1.11_vite@6.4.3_@types+node@22.20.1_jiti@2.7.0_lightningcss@1.33.0_tsx@4.23.13_yaml@2.9.0_",
            "vitest@4.1.11_@opentelemetry+api@1.9.1_@types+node@22.20.1_@vitest+coverage-v8@4.1.11_h_34df61de08e4e80f92aceb9dc355b02d",
        ):
            web_vite_links.append(alias(store / peer / "node_modules/vite", vite6))
        runtime_esbuild = package("esbuild", "0.28.1")
        runtime_native = package(f"@esbuild/linux-{arch}", "0.28.1")
        tsx = package("tsx", "4.23.13")
        runtime_link = alias(tsx.parent / "esbuild", runtime_esbuild)
        runtime_native_link = alias(runtime_esbuild.parent / f"@esbuild/linux-{arch}", runtime_native)
        recent_esbuild = package("esbuild", "0.28.2")
        recent_native = package(f"@esbuild/linux-{arch}", "0.28.2")
        recent_other_native = package(f"@esbuild/linux-{other_arch}", "0.28.2")
        vite8 = package("vite", "8.2.2", "_@types+node@22.20.1_esbuild@0.28.2_jiti@2.7.0_tsx@4.23.13_yaml@2.9.0")
        (vite8 / "package.json").write_text(json.dumps({
            "name": "vite", "version": "8.2.2", "peerDependencies": {"esbuild": "^0.27.0 || ^0.28.0"},
            "peerDependenciesMeta": {"esbuild": {"optional": True}},
        }))
        recent_vite_link = alias(vite8.parent / "esbuild", recent_esbuild)
        recent_native_link = alias(recent_esbuild.parent / f"@esbuild/linux-{arch}", recent_native)
        hmr_links = []
        hmr = root / "packages/boot/hmr"
        for workspace, specifier in ((hmr, "^0.28.2"), (root / "vendor/hmr", "^0.28.1")):
            hmr_links.append(alias(workspace / "node_modules/esbuild", recent_esbuild))
            (workspace / "package.json").write_text(json.dumps({"devDependencies": {"esbuild": specifier}}))
        hoisted = alias(store / "node_modules/esbuild", recent_esbuild)
        hoisted_native = alias(store / f"node_modules/@esbuild/linux-{arch}", recent_native)
        recent_commands = []
        command_targets = [(link.parent, link) for link in [*hmr_links, hoisted]]
        command_targets.append((vite8 / "node_modules", recent_esbuild))
        for directory, target in command_targets:
            command = directory / ".bin/esbuild"
            command.parent.mkdir(parents=True, exist_ok=True)
            command.write_text(f"#!/bin/sh\n# cmd-shim-target=/opt/dsh/{target.relative_to(root)}/bin/esbuild\n")
            recent_commands.append(command)
        native_link = alias(old_esbuild.parent / f"@esbuild/linux-{arch}", old_native)
        other_native_link = alias(old_esbuild.parent / f"@esbuild/linux-{other_arch}", other_native)
        docs_link = alias(vite.parent / "esbuild", old_esbuild)
        server = package("@modelcontextprotocol/server", "2.2.0")
        adapter = package("@modelcontextprotocol/node", "2.0.0", "_@modelcontextprotocol+server@2.2.0_hono@4.13.7")
        client = package("@modelcontextprotocol/client", "2.2.0")
        v1 = package("@modelcontextprotocol/sdk", "1.31.0", "_supports-color@9.4.0_zod@4.6.6")
        hono = package("hono", "4.13.7")
        hono_node = package("@hono/node-server", "1.19.17", "_hono@4.13.7")
        retained_sdk = [v1, hono, hono_node, alias(v1.parents[1] / "@hono/node-server", hono_node),
                        alias(hono_node.parents[1] / "hono", hono)]
        importer = root / "packages/mcp/mcp-client"
        importer.mkdir(parents=True)
        (importer / "package.json").write_text(json.dumps({
            "dependencies": {"@modelcontextprotocol/client": "2.2.0"},
            "devDependencies": {"@modelcontextprotocol/server": "2.2.0", "@modelcontextprotocol/node": "2.0.0"},
        }))
        retained_sdk.extend((client, alias(importer / "node_modules/@modelcontextprotocol/client", client)))
        cua_mcp = root / "packages/experimental/cua-mcp"
        cua_mcp.mkdir(parents=True)
        (cua_mcp / "package.json").write_text(json.dumps({"dependencies": {"@modelcontextprotocol/server": "2.2.0"}}))
        retained_sdk.extend((server, alias(cua_mcp / "node_modules/@modelcontextprotocol/server", server)))
        sdk_links = [alias(base / "@modelcontextprotocol/node", adapter)
                     for base in (importer / "node_modules", store / "node_modules")]
        alias(adapter.parents[1] / "@modelcontextprotocol/server", server)
        cli = root / "apps/cli/lib/bin.js"
        cli.parent.mkdir(parents=True)
        cli.write_text("#!/usr/bin/env node\n")
        cli.chmod(0o755)
        linked_cli = cli.with_name("bin-copy.js")
        os.link(cli, linked_cli)
        # 与镜像构建一致，托管投影消费已裁剪 MCP 测试依赖的共享安装树。
        omit_sdk = source_contract.ADAPTER / "omit-dsh-mcp-test-deps.mjs"
        prune = subprocess.run([os.environ.get("HEP_NODE") or "node", str(omit_sdk), str(root)],
                               capture_output=True, text=True, timeout=15)
        assert prune.returncode == 0, prune.stderr
        return {
            "root": root, "arch": arch, "docs_link": docs_link, "native_link": native_link,
            "destination": tmp_path / "managed", "runtime_esbuild": runtime_esbuild,
            "cli": cli, "linked_cli": linked_cli,
            "vite6": vite6, "web_esbuild": web_esbuild, "web_native": web_native,
            "web_esbuild_link": web_esbuild_link, "web_native_link": web_native_link,
            "recent_esbuild": recent_esbuild, "recent_native": recent_native, "recent_vite_link": recent_vite_link,
            "recent_native_link": recent_native_link, "hmr_link": hmr_links[0], "vendor_hmr_link": hmr_links[1],
            "hoisted": hoisted, "hoisted_native": hoisted_native, "recent_command": recent_commands[-1],
            "hmr": hmr, "vite8": vite8,
            "shared_removed": [adapter.parents[2], *sdk_links],
            "removed": [stable, stable_core, *playwright_links, old_esbuild, old_native, docs_link, native_link,
                        web_esbuild, web_native, web_esbuild_link, web_native_link,
                        recent_esbuild, recent_native, recent_vite_link, recent_native_link,
                        *hmr_links, hoisted, hoisted_native, *recent_commands],
            "retained": [alpha, alpha_core, docs_vite, other_native, other_native_link,
                         vite6, web_other_native, *web_vite_links, *retained_sdk,
                         vite8, recent_other_native, tsx, runtime_esbuild, runtime_native, runtime_link, runtime_native_link],
        }

    def project(self, installed_dsh):
        projection = source_contract.ADAPTER / "managed-dsh-projection.mts"
        return subprocess.run([
            os.environ.get("HEP_NODE") or "node", "--input-type=module", "-e",
            "const { projectManagedDsh } = await import(process.argv[1]); "
            "projectManagedDsh(process.argv[2], process.argv[3], process.argv[4]);",
            projection.as_uri(), str(installed_dsh["root"]), str(installed_dsh["destination"]), installed_dsh["arch"],
        ], capture_output=True, text=True, timeout=15)

    def test_writes_only_runtime_content_and_preserves_input_links_and_modes(self, installed_dsh):
        result = self.project(installed_dsh)
        assert result.returncode == 0, result.stderr
        root, destination = installed_dsh["root"], installed_dsh["destination"]
        for path in installed_dsh["shared_removed"]:
            projected = destination / path.relative_to(root)
            assert not (path.exists() or path.is_symlink() or projected.exists() or projected.is_symlink())
        for path in installed_dsh["removed"]:
            assert path.exists() or path.is_symlink()
            projected = destination / path.relative_to(root)
            assert not (projected.exists() or projected.is_symlink())
        for path in installed_dsh["retained"]:
            projected = destination / path.relative_to(root)
            assert projected.exists()
            if path.is_symlink():
                assert projected.readlink() == path.readlink()
        cli, linked_cli = [destination / installed_dsh[name].relative_to(root) for name in ("cli", "linked_cli")]
        assert cli.stat().st_ino == linked_cli.stat().st_ino
        assert cli.stat().st_mode & 0o777 == 0o755

    @pytest.mark.parametrize("alias", [
        "docs_link", "native_link", "web_esbuild_link", "web_native_link",
        "recent_vite_link", "recent_native_link", "hmr_link", "vendor_hmr_link", "hoisted", "hoisted_native",
    ])
    def test_changed_link_fails_before_writing(self, installed_dsh, alias):
        link = installed_dsh[alias]
        link.unlink()
        link.symlink_to(installed_dsh["runtime_esbuild"])
        result = self.project(installed_dsh)
        assert result.returncode != 0
        assert str(link) in result.stderr
        assert not installed_dsh["destination"].exists()
        assert all(path.exists() for path in installed_dsh["removed"])

    @pytest.mark.parametrize("target", ["web_esbuild", "web_native", "vite6", "recent_esbuild", "recent_native"])
    def test_unknown_backlink_fails_before_writing(self, installed_dsh, target):
        unexpected = installed_dsh["root"] / "apps/cli/node_modules/unexpected"
        unexpected.parent.mkdir(parents=True)
        unexpected.symlink_to(os.path.relpath(installed_dsh[target], unexpected.parent))
        result = self.project(installed_dsh)
        assert result.returncode != 0
        assert str(unexpected) in result.stderr
        assert not installed_dsh["destination"].exists()

    def test_vite6_declared_as_runtime_dependency_fails_before_writing(self, installed_dsh):
        manifest = installed_dsh["root"] / "apps/web/package.json"
        manifest.write_text(json.dumps({"dependencies": {"vite": "^6.4.3"}}))
        result = self.project(installed_dsh)
        assert result.returncode != 0
        assert "Vite 6" in result.stderr
        assert "apps/web" in result.stderr
        assert not installed_dsh["destination"].exists()

    @pytest.mark.parametrize("target", ["recent_esbuild", "recent_native"])
    def test_esbuild_version_drift_fails_before_writing(self, installed_dsh, target):
        manifest = installed_dsh[target] / "package.json"
        config = json.loads(manifest.read_text())
        manifest.write_text(json.dumps({**config, "version": "0.28.3"}))
        result = self.project(installed_dsh)
        assert result.returncode != 0
        assert str(manifest.parent) in result.stderr
        assert "依赖身份已变化" in result.stderr
        assert not installed_dsh["destination"].exists()

    def test_esbuild_command_drift_fails_before_writing(self, installed_dsh):
        command = installed_dsh["recent_command"]
        command.write_text(command.read_text().replace("0.28.2", "0.28.1"))
        result = self.project(installed_dsh)
        assert result.returncode != 0
        assert str(command) in result.stderr
        assert not installed_dsh["destination"].exists()

    @pytest.mark.parametrize("target", ["hmr", "vite8"])
    def test_esbuild_runtime_declaration_fails_before_writing(self, installed_dsh, target):
        manifest = installed_dsh[target] / "package.json"
        config = json.loads(manifest.read_text())
        manifest.write_text(json.dumps({**config, "dependencies": {"esbuild": "^0.28.2"}}))
        result = self.project(installed_dsh)
        assert result.returncode != 0
        assert str(installed_dsh[target]) in result.stderr
        assert not installed_dsh["destination"].exists()
