"""只使用临时目录测试 Candidate 三树身份与冻结，不写入真实 Experiment。"""
import pytest

import contextlib
import importlib.util
import io
import os
import shutil
import subprocess
import tempfile

from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).with_name("mutation-receipt.py")
SPEC = importlib.util.spec_from_file_location("dsh_mutation_receipt", MODULE_PATH)
receipt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(receipt)


class TestCandidateSource:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.temporary = tempfile.TemporaryDirectory(prefix="dsh-candidate-source-test-")
        request.addfinalizer(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.original = (
            receipt.REPO,
            receipt.DSH_ROOT,
            receipt.WORKSPACE,
            receipt.ALLOWED_ROOTS,
            receipt.FROZEN,
        )
        request.addfinalizer(self.restore_source_paths)
        receipt.DSH_ROOT = self.root / "candidate/dsh"
        receipt.WORKSPACE = receipt.DSH_ROOT / "workspace"
        receipt.ALLOWED_ROOTS = {
            receipt.WORKSPACE,
            receipt.DSH_ROOT / "presets",
            receipt.DSH_ROOT / "managed",
        }
        receipt.FROZEN = self.root / "snapshots/frozen-sources"
        for folder in receipt.ALLOWED_ROOTS:
            folder.mkdir(parents=True)
        (receipt.WORKSPACE / "AGENTS.md").write_text("candidate", encoding="utf-8")
        (receipt.DSH_ROOT / "presets/preset.yml").write_text("preset", encoding="utf-8")
        (receipt.DSH_ROOT / "managed/guard.mjs").write_text("guard", encoding="utf-8")

    def restore_source_paths(self):
        (
            receipt.REPO,
            receipt.DSH_ROOT,
            receipt.WORKSPACE,
            receipt.ALLOWED_ROOTS,
            receipt.FROZEN,
        ) = self.original

    def freeze(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            receipt.freeze()
        return Path(output.getvalue().strip())

    def test_sparse_file_over_64_mib_is_rejected_before_reading(self):
        asset = receipt.WORKSPACE / "oversized.bin"
        with asset.open("wb") as output:
            output.truncate(receipt.DEFAULT_LIMITS["max_file_bytes"] + 1)
        with pytest.raises(ValueError, match="64 MiB limit"):
            receipt.snapshot(receipt.WORKSPACE)

    def test_total_bytes_depth_and_nodes_have_fail_closed_limits(self):
        (receipt.DSH_ROOT / "managed/extra.txt").write_text("12345", encoding="utf-8")
        with pytest.raises(ValueError, match="total byte limit"):
            receipt.snapshot(receipt.DSH_ROOT / "managed", {"max_total_bytes": 8})
        with pytest.raises(ValueError, match="node limit"):
            receipt.snapshot(receipt.DSH_ROOT / "managed", {"max_nodes": 2})
        (receipt.WORKSPACE / "one/two/three").mkdir(parents=True)
        with pytest.raises(ValueError, match="depth limit"):
            receipt.snapshot(receipt.WORKSPACE, {"max_depth": 2})
        with pytest.raises(ValueError, match="cannot be widened"):
            receipt.snapshot(
                receipt.WORKSPACE,
                {"max_file_bytes": receipt.DEFAULT_LIMITS["max_file_bytes"] + 1},
            )

    def test_special_mode_bits_are_retained(self):
        asset = receipt.WORKSPACE / "AGENTS.md"
        os.chmod(asset, 0o1755)
        current = receipt.snapshot(receipt.WORKSPACE)
        assert (current["files"][0]["mode"]) == ("1755")

    def test_node_modules_are_not_candidate_assets(self):
        dependencies = receipt.DSH_ROOT / "managed/node_modules"
        dependencies.mkdir()
        (dependencies / "package.js").write_text("dependency", encoding="utf-8")
        (dependencies / "link.js").symlink_to("package.js")
        current = receipt.snapshot(receipt.DSH_ROOT / "managed")
        assert ([item["path"] for item in current["files"]]) == (["guard.mjs"])
        assert ([item["path"] for item in current["directories"]]) == (["."])
        (receipt.DSH_ROOT / "managed/link.js").symlink_to("guard.mjs")
        with pytest.raises(ValueError, match="unsupported asset type"):
            receipt.snapshot(receipt.DSH_ROOT / "managed")

    def test_verification_workspace_adds_only_the_controlled_env_to_a_copy(self):
        original = receipt.snapshot(receipt.WORKSPACE)
        target = self.root / "verification-workspace"
        digest = receipt.verification_workspace(target)
        staged = receipt.snapshot(target, allowed_roots={target})
        control = MODULE_PATH.parent / "verification-home-controls/locked-bootstrap.env"
        assert digest == staged["tree_sha256"]
        assert [row for row in staged["files"] if row["path"] != ".env"] == original["files"]
        assert (target / ".env").read_bytes() == control.read_bytes()
        assert (target / ".env").stat().st_mode == control.stat().st_mode
        assert not (receipt.WORKSPACE / ".env").exists()

        original_env = receipt.WORKSPACE / ".env"
        original_env.write_bytes(control.read_bytes())
        original_env.chmod(0o600)
        assert receipt.verification_workspace(self.root / "controlled-workspace") == digest
        assert original_env.stat().st_mode & 0o777 == 0o600

        (receipt.WORKSPACE / ".env").write_text("PRIVATE_SETTING=value\n", encoding="utf-8")
        with pytest.raises(ValueError, match="controlled comment-only sentinel"):
            receipt.verification_workspace(self.root / "second-workspace")
        assert not (self.root / "second-workspace").exists()

    def test_hardlinked_asset_is_rejected_before_freeze(self):
        os.link(receipt.WORKSPACE / "AGENTS.md", receipt.WORKSPACE / "shared.md")
        with pytest.raises(ValueError, match="hardlinked asset"):
            receipt.freeze()

    def test_empty_directory_is_not_silently_lost_in_frozen_copy(self):
        (receipt.WORKSPACE / "unused").mkdir()
        with pytest.raises(ValueError, match="empty asset directory"):
            receipt.freeze()
        assert not (receipt.FROZEN.exists())

    def test_directory_modes_are_part_of_frozen_identity(self):
        nested = receipt.WORKSPACE / "nested"
        nested.mkdir()
        (nested / "task.txt").write_text("task", encoding="utf-8")
        os.chmod(nested, 0o750)
        frozen = self.freeze()
        assert ((frozen / "workspace/nested").stat().st_mode & 0o777) == (0o750)
        os.chmod(frozen / "workspace/nested", 0o755)
        with pytest.raises(ValueError, match="drifted"):
            receipt.verify_frozen(frozen)

    def test_failed_freeze_cleans_read_only_new_directories(self):
        nested = receipt.WORKSPACE / "nested"
        nested.mkdir()
        (nested / "task.txt").write_text("task", encoding="utf-8")
        os.chmod(nested, 0o555)
        with patch.object(receipt, "frozen_snapshots", side_effect=ValueError("forced mismatch")):
            with pytest.raises(ValueError, match="forced mismatch"):
                receipt.freeze()
        assert (list(receipt.FROZEN.iterdir())) == ([])

    def test_default_256_level_directory_bound_rejects_level_257(self):
        folder = receipt.WORKSPACE
        for _ in range(receipt.DEFAULT_LIMITS["max_depth"] + 1):
            folder = folder / "d"
            folder.mkdir()
        with pytest.raises(ValueError, match="depth limit"):
            receipt.snapshot(receipt.WORKSPACE)

    def test_freeze_keeps_actual_bytes_and_restores_deleted_candidate(self):
        frozen = self.freeze()
        expected = receipt.verify_frozen(frozen)
        (receipt.WORKSPACE / "AGENTS.md").write_text("later edit", encoding="utf-8")
        assert ((frozen / "workspace/AGENTS.md").read_text(encoding="utf-8")) == ("candidate")
        shutil.rmtree(receipt.DSH_ROOT)
        with contextlib.redirect_stdout(io.StringIO()):
            receipt.restore(frozen)
        assert ((receipt.WORKSPACE / "AGENTS.md").read_text(encoding="utf-8")) == ("candidate")
        assert (receipt.verify_frozen(frozen)) == (expected)

    def test_tampered_frozen_bytes_cannot_restore(self):
        frozen = self.freeze()
        (frozen / "workspace/AGENTS.md").write_text("tampered", encoding="utf-8")
        shutil.rmtree(receipt.DSH_ROOT)
        with pytest.raises(ValueError, match="drifted"):
            receipt.restore(frozen)
        assert not (receipt.DSH_ROOT.exists())

    def test_freeze_rejects_private_env_and_git_ignored_file(self):
        (receipt.WORKSPACE / ".env").write_text("SECRET=value\n", encoding="utf-8")
        with pytest.raises(ValueError, match="controlled comment-only sentinel"):
            receipt.freeze()
        (receipt.WORKSPACE / ".env").unlink()

        receipt.REPO = self.root
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        (self.root / ".gitignore").write_text("*.private\n", encoding="utf-8")
        (receipt.WORKSPACE / "local.private").write_text("not for snapshot\n", encoding="utf-8")
        with pytest.raises(ValueError, match="Git-ignored files"):
            receipt.freeze()
        assert not (receipt.FROZEN.exists())
