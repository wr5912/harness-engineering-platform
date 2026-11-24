"""当前 business-agents 来源合同的确定性测试。"""
import pytest

import json
import os
import subprocess
import sys
import tempfile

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


class TestSourceContract:
    @classmethod
    def setup_class(cls):
        cls.fixture = BusinessSourceFixture()
        cls.old_environment = os.environ.copy()
        os.environ["HARNESS_BUSINESS_AGENTS_ROOT"] = str(cls.fixture.business)
        os.environ["HARNESS_ASSET_ROOT"] = str(cls.fixture.data)

    @classmethod
    def teardown_class(cls):
        os.environ.clear()
        os.environ.update(cls.old_environment)
        cls.fixture.close()

    def resolve(self, selector="business:security-operations-expert", **kwargs):
        return source_contract.resolve(selector, repo=self.fixture.data, **kwargs)

    def test_business_source_resolves_complete_contract(self):
        result = self.resolve()
        assert (result["source_id"]) == ("business:security-operations-expert")
        assert (result["source_kind"]) == ("business")
        assert (result["agent_id"]) == ("security-operations-expert")
        assert (result["candidate_root"].endswith("business-agents/agents/security-operations-expert/dsh"))
        assert (result["patch"]) == ("/opt/dsh-managed/security-operations-expert.patch.yml")
        assert (result["preset"]) == ("/opt/dsh-presets/security-operations-expert/agent.cordis.yml")
        assert (result["required_env_names"]) == ([])
        assert (result["optional_env_names"]) == (["SAMPLE_API_KEY"])
        assert ("SAMPLE_API_KEY=") not in (json.dumps(result))

    def test_business_source_rejects_retired_contract_from_source_bridge(self):
        result = subprocess.CompletedProcess(
            [], 0, stdout=json.dumps({"source_kind": "experiment", "agent_id": "test-fixture",
                                      "candidate_root": "evolution/experiments/EXP-test-fixture-001/candidate/dsh"}), stderr="")
        with patch.object(source_contract, "effective_node", return_value="node"), \
                patch.object(source_contract.subprocess, "run", return_value=result):
            with pytest.raises(ValueError, match="来源工具未返回业务 Harness 合同"):
                self.resolve(require_assets=False)

    def test_default_source_uses_current_business_catalog(self):
        result = self.resolve("")
        assert (result["source_id"]) == ("business:security-operations-expert")
        assert (result["source_kind"]) == ("business")

    def test_public_environment_template_survives_host_contract_projection(self):
        path = self.fixture.agent / "dsh/workspace/deployment.env.example"
        try:
            path.write_text("NOTIFICATIONS_URL=nats://notifications.test:4222\nOPTIONAL_MODEL=\n", encoding="utf-8")
            result = self.resolve()
            assert result["optional_env_names"] == ["SAMPLE_API_KEY", "NOTIFICATIONS_URL", "OPTIONAL_MODEL"]
            assert result["environment_defaults"] == {"NOTIFICATIONS_URL": "nats://notifications.test:4222", "OPTIONAL_MODEL": ""}
        finally:
            path.unlink(missing_ok=True)

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_legacy_selectors_fail_before_filesystem_lookup(self, case_index_1):
        selector = tuple(('experiment:EXP-example-001', 'EXP-example-001', 'candidate:old'))[case_index_1]
        with pytest.raises(ValueError):
            source_contract.resolve(selector, repo=Path('/does/not/exist'))

    def test_business_source_does_not_fallback_to_data_root(self):
        with tempfile.TemporaryDirectory(prefix="dsh-business-missing-") as directory:
            root = Path(directory)
            (root / "agents/security-operations-expert/evaluation.md").parent.mkdir(parents=True)
            (root / "agents/security-operations-expert/evaluation.md").write_text("不应被读取\n", encoding="utf-8")
            with patch.dict(os.environ, {"HARNESS_BUSINESS_AGENTS_ROOT": str(root)}):
                with pytest.raises(ValueError, match="harness.yaml"):
                    source_contract.resolve("business:security-operations-expert", repo=self.fixture.data)

    def test_missing_harness_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="dsh-business-missing-harness-") as directory:
            business = Path(directory) / "business-agents"
            agent = business / "agents/missing-agent"
            agent.mkdir(parents=True)
            (agent / "evaluation.md").write_text("评测\n", encoding="utf-8")
            with patch.dict(os.environ, {"HARNESS_BUSINESS_AGENTS_ROOT": str(business)}):
                with pytest.raises(ValueError, match="harness.yaml"):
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
            with pytest.raises(ValueError, match="source file"):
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
            with pytest.raises(ValueError, match="source file"):
                self.resolve()
        finally:
            hardlink.unlink()

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_supported_linux_hosts_select_expected_images(self, case_index_1):
        (machine, expected) = tuple((('x86_64', 'linux/amd64'), ('amd64', 'linux/amd64'), ('aarch64', 'linux/arm64'), ('arm64', 'linux/arm64')))[case_index_1]
        with patch.object(source_contract.platform, 'system', return_value='Linux'), patch.object(source_contract.platform, 'machine', return_value=machine):
            image = self.resolve()['image']
            assert image['platform'] == expected
            assert '-' + expected.split('/')[1] + '-' in image['local_image_tag']

    def test_architecture_aliases_share_fingerprint_and_platforms_remain_distinct(self):
        images = {}
        for machine in ("x86_64", "amd64", "aarch64", "arm64"):
            with patch.object(source_contract.platform, "system", return_value="Linux"), patch.object(source_contract.platform, "machine", return_value=machine):
                images[machine] = self.resolve()["image"]
        assert images["x86_64"]["build_fingerprint"] == images["amd64"]["build_fingerprint"]
        assert images["aarch64"]["build_fingerprint"] == images["arm64"]["build_fingerprint"]
        assert images["x86_64"]["build_fingerprint"] != images["aarch64"]["build_fingerprint"]

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_unsupported_hosts_fail_closed(self, case_index_1):
        (system, machine) = tuple((('Linux', 'riscv64'), ('Darwin', 'arm64'), ('Windows', 'AMD64')))[case_index_1]
        with patch.object(source_contract.platform, 'system', return_value=system), patch.object(source_contract.platform, 'machine', return_value=machine):
            with pytest.raises(ValueError, match='unsupported DSH image host'):
                self.resolve()

    def test_env_name_cli_returns_names_without_values(self):
        completed = subprocess.run(
            [sys.executable, str(ADAPTER / "source_contract.py"), "--env-names"],
            capture_output=True, text=True, check=True,
            env={**os.environ, "HARNESS_ASSET_ROOT": str(self.fixture.data),
                 "HARNESS_BUSINESS_AGENTS_ROOT": str(self.fixture.business)},
        )
        assert (completed.stdout.splitlines()) == (self.resolve()["required_env_names"])
        assert ("=") not in (completed.stdout)

    def test_instance_desired_source_rejects_legacy_manifest(self):
        with pytest.raises(ValueError, match="incompatible legacy source"):
            source_contract.instance_desired_source({"source_id": "experiment:EXP-example-001"})


@pytest.mark.parametrize("role", ["standalone", "managed"])
def test_runtime_metadata_and_input_digests_do_not_resolve_business(tmp_path, role):
    env = {**os.environ, "HEP_DATA_ROOT": str(tmp_path), "HARNESS_ASSET_ROOT": str(tmp_path),
           "HARNESS_BUSINESS_AGENTS_ROOT": str(tmp_path / "absent-business")}
    cli = [sys.executable, str(ADAPTER / "source_contract.py"), "--runtime-role", role]

    def result(*args):
        completed = subprocess.run([*cli, *args], env=env, capture_output=True, text=True, check=True)
        return json.loads(completed.stdout)

    for source_args in [(), ("--source", "business:absent")]:
        identity = result("--image-identity-for", "linux/amd64", *source_args)
        metadata = result("--image-metadata", "--image-identity-for", "linux/amd64", *source_args)
        lock = json.loads((ADAPTER / "source.lock.json").read_text(encoding="utf-8"))
        assert metadata == {**lock, "platform": "linux/amd64", "local_image_tag": identity["tag"],
                            "build_fingerprint": identity["fingerprint"]}
        assert result("--image-input-digests", *source_args) == source_contract.image_build_input_digests(runtime_role=role)
