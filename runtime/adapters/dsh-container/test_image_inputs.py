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
        (self.adapter / "prune-managed-playwright.mts").write_text("managed-specific change")
        assert fingerprint("managed") != managed
        assert fingerprint("standalone") == updated_standalone


class TestManagedDevelopmentPrune:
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
                       "node_modules/.pnpm/node_modules"):
            link = alias(root / folder / "playwright", stable)
            command = link.parent / ".bin/playwright"
            command.parent.mkdir(exist_ok=True)
            command.write_text(f"#!/bin/sh\n# cmd-shim-target={link / 'cli.js'}\n")
            playwright_links.extend((link, command))

        vite = package("vite", "5.4.21", "_@types+node@22.20.1_lightningcss@1.33.0")
        docs_vite = alias(root / "website/node_modules/vite", vite)
        old_esbuild = package("esbuild", "0.21.5")
        old_native = package(f"@esbuild/linux-{arch}", "0.21.5")
        other_native = package(f"@esbuild/linux-{other_arch}", "0.21.5")
        newer = [package("esbuild", version) for version in ("0.25.12", "0.28.1", "0.28.2")]
        newer_native = [package(f"@esbuild/linux-{arch}", version) for version in ("0.25.12", "0.28.1", "0.28.2")]
        native_link = alias(old_esbuild.parent / f"@esbuild/linux-{arch}", old_native)
        other_native_link = alias(old_esbuild.parent / f"@esbuild/linux-{other_arch}", other_native)
        docs_link = alias(vite.parent / "esbuild", old_esbuild)
        hoisted = alias(store / "node_modules/esbuild", newer[-1])
        hoisted_native = alias(store / f"node_modules/@esbuild/linux-{arch}", newer_native[-1])
        return {
            "root": root, "arch": arch, "docs_link": docs_link, "native_link": native_link,
            "newest": newer[-1],
            "removed": [stable, stable_core, *playwright_links, old_esbuild, old_native, docs_link, native_link],
            "retained": [alpha, alpha_core, docs_vite, other_native, other_native_link, hoisted,
                         hoisted_native, *newer, *newer_native],
        }

    def prune(self, installed_dsh):
        pruner = source_contract.ADAPTER / "prune-managed-playwright.mts"
        return subprocess.run([
            os.environ.get("HEP_NODE") or "node", "--input-type=module", "-e",
            "const { pruneManagedDevelopmentPackages } = await import(process.argv[1]); "
            "pruneManagedDevelopmentPackages(process.argv[2], process.argv[3]);",
            pruner.as_uri(), str(installed_dsh["root"]), installed_dsh["arch"],
        ], capture_output=True, text=True, timeout=15)

    def test_removes_only_locked_development_entities_and_links(self, installed_dsh):
        result = self.prune(installed_dsh)
        assert result.returncode == 0, result.stderr
        assert all(not (path.exists() or path.is_symlink()) for path in installed_dsh["removed"])
        assert all(path.exists() for path in installed_dsh["retained"])

    @pytest.mark.parametrize("alias", ["docs_link", "native_link"])
    def test_changed_link_fails_before_removing_either_dependency(self, installed_dsh, alias):
        link = installed_dsh[alias]
        link.unlink()
        link.symlink_to(installed_dsh["newest"])
        result = self.prune(installed_dsh)
        assert result.returncode != 0
        assert str(link) in result.stderr
        assert all(path.exists() for path in installed_dsh["removed"])
