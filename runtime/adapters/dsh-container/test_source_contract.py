"""当前 business-agents 来源合同的确定性测试。"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
import source_contract


ADAPTER = Path(__file__).resolve().parent


class BusinessSourceFixture:
    """构造最小完整 business Harness，不依赖 data 仓历史 Experiment。"""

    def __init__(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="dsh-business-source-")
        self.root = Path(self.temporary.name)
        self.data = self.root / "data"
        self.business = self.root / "business-agents"
        self.agent = self.business / "agents" / "security-operations-expert"
        (self.agent / "dsh/workspace").mkdir(parents=True)
        (self.agent / "dsh/presets/security-operations-expert").mkdir(parents=True)
        (self.agent / "dsh/managed").mkdir(parents=True)
        (self.agent / "dsh/workspace/AGENTS.md").write_text("固定测试角色\n", encoding="utf-8")
        (self.agent / "dsh/presets/security-operations-expert/agent.cordis.yml").write_text("[]\n", encoding="utf-8")
        (self.agent / "dsh/managed/security-operations-expert.patch.yml").write_text("[]\n", encoding="utf-8")
        (self.agent / "evaluation.md").write_text("# 固定测试评测\n", encoding="utf-8")
        (self.agent / "harness.yaml").write_text(yaml.safe_dump({
            "schema_version": "1.0",
            "agent": {"id": "security-operations-expert", "name": "Security Operations Expert"},
            "loadable_assets": {
                "workspace": "dsh/workspace", "preset_root": "dsh/presets",
                "managed_root": "dsh/managed", "preset_id": "security-operations-expert",
                "preset_file": "security-operations-expert/agent.cordis.yml",
                "profile_patch": "dsh/managed/security-operations-expert.patch.yml",
            },
            "credential_environment_keys": ["SAMPLE_API_KEY"],
        }, sort_keys=False), encoding="utf-8")
        (self.data / "config").mkdir(parents=True)
        (self.data / "config/repositories.json").write_text(json.dumps({
            "repositories": [{"id": "business-agents", "path": "../business-agents"}],
        }), encoding="utf-8")

    def close(self):
        self.temporary.cleanup()


class SourceContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixture = BusinessSourceFixture()
        cls.old_environment = os.environ.copy()
        os.environ["HARNESS_BUSINESS_AGENTS_ROOT"] = str(cls.fixture.business)
        os.environ["HARNESS_ASSET_ROOT"] = str(cls.fixture.data)

    @classmethod
    def tearDownClass(cls):
        os.environ.clear()
        os.environ.update(cls.old_environment)
        cls.fixture.close()

    def resolve(self, selector="business:security-operations-expert", **kwargs):
        return source_contract.resolve(selector, repo=self.fixture.data, **kwargs)

    def test_business_source_resolves_complete_contract(self):
        result = self.resolve()
        self.assertEqual(result["source_id"], "business:security-operations-expert")
        self.assertEqual(result["source_kind"], "business")
        self.assertEqual(result["agent_id"], "security-operations-expert")
        self.assertTrue(result["candidate_root"].endswith("business-agents/agents/security-operations-expert/dsh"))
        self.assertEqual(result["patch"], "/opt/dsh-managed/security-operations-expert.patch.yml")
        self.assertEqual(result["preset"], "/opt/dsh-presets/security-operations-expert/agent.cordis.yml")
        self.assertEqual(result["required_env_names"], [])
        self.assertEqual(result["optional_env_names"], ["SAMPLE_API_KEY"])
        self.assertNotIn("SAMPLE_API_KEY=", json.dumps(result))

    def test_default_source_uses_current_business_catalog(self):
        result = self.resolve("")
        self.assertEqual(result["source_id"], "business:security-operations-expert")
        self.assertEqual(result["source_kind"], "business")

    def test_legacy_selectors_fail_before_filesystem_lookup(self):
        for selector in ("experiment:EXP-example-001", "EXP-example-001", "candidate:old"):
            with self.subTest(selector=selector):
                with self.assertRaises(ValueError):
                    source_contract.resolve(selector, repo=Path("/does/not/exist"))

    def test_business_source_does_not_fallback_to_data_root(self):
        with tempfile.TemporaryDirectory(prefix="dsh-business-missing-") as directory:
            root = Path(directory)
            (root / "agents/security-operations-expert/evaluation.md").parent.mkdir(parents=True)
            (root / "agents/security-operations-expert/evaluation.md").write_text("不应被读取\n", encoding="utf-8")
            with patch.dict(os.environ, {"HARNESS_BUSINESS_AGENTS_ROOT": str(root)}):
                with self.assertRaisesRegex(ValueError, "harness.yaml"):
                    source_contract.resolve("business:security-operations-expert", repo=self.fixture.data)

    def test_missing_harness_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="dsh-business-missing-harness-") as directory:
            business = Path(directory) / "business-agents"
            agent = business / "agents/missing-agent"
            agent.mkdir(parents=True)
            (agent / "evaluation.md").write_text("评测\n", encoding="utf-8")
            with patch.dict(os.environ, {"HARNESS_BUSINESS_AGENTS_ROOT": str(business)}):
                with self.assertRaisesRegex(ValueError, "harness.yaml"):
                    source_contract.resolve("business:missing-agent", repo=self.fixture.data)

    def test_nested_symlink_and_hardlink_assets_are_rejected(self):
        agent = self.fixture.agent
        external = self.fixture.root / "external"
        external.mkdir()
        (external / "linked.patch.yml").write_text("[]\n", encoding="utf-8")
        (agent / "dsh/managed/linked.patch.yml").symlink_to(external / "linked.patch.yml")
        original = yaml.safe_load((agent / "harness.yaml").read_text(encoding="utf-8"))
        original["loadable_assets"]["profile_patch"] = "dsh/managed/linked.patch.yml"
        (agent / "harness.yaml").write_text(yaml.safe_dump(original), encoding="utf-8")
        try:
            with self.assertRaisesRegex(ValueError, "source file"):
                self.resolve()
        finally:
            (agent / "dsh/managed/linked.patch.yml").unlink()
            (agent / "harness.yaml").write_text(yaml.safe_dump({
                "schema_version": "1.0", "agent": {"id": "security-operations-expert"},
                "loadable_assets": {
                    "workspace": "dsh/workspace", "preset_root": "dsh/presets",
                    "managed_root": "dsh/managed", "preset_id": "security-operations-expert",
                    "preset_file": "security-operations-expert/agent.cordis.yml",
                    "profile_patch": "dsh/managed/security-operations-expert.patch.yml",
                }, "credential_environment_keys": ["SAMPLE_API_KEY"],
            }), encoding="utf-8")
        patch_file = agent / "dsh/managed/security-operations-expert.patch.yml"
        hardlink = agent / "dsh/managed/shared.patch.yml"
        hardlink.hardlink_to(patch_file)
        try:
            with self.assertRaisesRegex(ValueError, "source file"):
                self.resolve()
        finally:
            hardlink.unlink()

    def test_supported_linux_hosts_select_expected_images(self):
        images = {}
        for machine, expected in (("x86_64", "linux/amd64"), ("amd64", "linux/amd64"),
                                  ("aarch64", "linux/arm64"), ("arm64", "linux/arm64")):
            with self.subTest(machine=machine), patch.object(source_contract.platform, "system", return_value="Linux"), \
                    patch.object(source_contract.platform, "machine", return_value=machine):
                image = self.resolve()["image"]
                self.assertEqual(image["platform"], expected)
                self.assertIn("-" + expected.split("/")[1] + "-", image["local_image_tag"])
                images[machine] = image
        self.assertEqual(images["x86_64"]["build_fingerprint"], images["amd64"]["build_fingerprint"])
        self.assertEqual(images["aarch64"]["build_fingerprint"], images["arm64"]["build_fingerprint"])
        self.assertNotEqual(images["x86_64"]["build_fingerprint"], images["aarch64"]["build_fingerprint"])

    def test_unsupported_hosts_fail_closed(self):
        for system, machine in (("Linux", "riscv64"), ("Darwin", "arm64"), ("Windows", "AMD64")):
            with self.subTest(system=system, machine=machine), patch.object(source_contract.platform, "system", return_value=system), \
                    patch.object(source_contract.platform, "machine", return_value=machine):
                with self.assertRaisesRegex(ValueError, "unsupported DSH image host"):
                    self.resolve()

    def test_env_name_cli_returns_names_without_values(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "source_contract.py"), "--env-names"],
            capture_output=True, text=True, check=True,
            env={**os.environ, "HARNESS_ASSET_ROOT": str(self.fixture.data),
                 "HARNESS_BUSINESS_AGENTS_ROOT": str(self.fixture.business)},
        )
        self.assertEqual(completed.stdout.splitlines(), self.resolve()["required_env_names"])
        self.assertNotIn("=", completed.stdout)

    def test_instance_desired_source_rejects_legacy_manifest(self):
        with self.assertRaisesRegex(ValueError, "incompatible legacy source"):
            source_contract.instance_desired_source({"source_id": "experiment:EXP-example-001"})


if __name__ == "__main__":
    unittest.main()
