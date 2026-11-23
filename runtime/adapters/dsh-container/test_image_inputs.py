"""镜像身份只包含本次构建的实际 Web 输出。"""
import pytest

import json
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
