"""程序与数据分离后的路径、来源与旧 fixture 兼容合同。"""
import pytest

import json
import os
import tempfile
import subprocess
import sys

from pathlib import Path
from unittest import mock

from workspace_paths import asset_root, instance_belongs_to_workspace, instances_root, source_catalog, sites_config, workspace_id


class TestWorkspacePaths:
    def test_business_registration_requires_explicit_workspace_root(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "workspace.json").write_text('{"schemaVersion":1,"id":"workspace-fixture"}')
            candidate = root / "business-agents/agents/example-agent/dsh"
            manifest = {"source_id": "business:example-agent", "asset_root": str(root),
                        "mounts": {"workspace": str(candidate / "dsh/workspace")}}
            assert (instance_belongs_to_workspace(root, manifest))
            manifest["asset_root"] = str(root / "another-workspace")
            assert not (instance_belongs_to_workspace(root, manifest))
            manifest["asset_root"] = str(root)
            manifest["source_id"] = "experiment:VAR-example-001-r0123456789ab"
            assert not (instance_belongs_to_workspace(root, manifest))

    def test_first_agent_can_be_created_in_empty_external_workspace(self):
        adapter = Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "workspace.json").write_text('{"schemaVersion":1,"id":"workspace-fixture"}')
            (root / "config").mkdir()
            (root / "config/sources.json").write_text('{"schema_version":"1.1","sources":{}}')
            created = subprocess.run([sys.executable, str(adapter / "dsh-dev"), "--repo", str(root),
                                      "init", "workspace-fixture"], capture_output=True, text=True)
            assert (created.returncode) != (0)
            assert ("business-agents") in (created.stderr)
            assert not ((root / "agents/workspace-fixture").exists())

    def test_business_sources_keep_precise_workspace_ownership(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "workspace.json").write_text('{"schemaVersion":1,"id":"workspace-fixture"}')
            for agent in ("example-agent", "other-agent"):
                candidate = root / "business-agents/agents" / agent / "dsh"
                manifest = {"source_id": "business:" + agent, "asset_root": str(root),
                            "mounts": {"workspace": str(candidate / "dsh/workspace")}}
                assert (instance_belongs_to_workspace(root, manifest))
                manifest.pop("asset_root")
                assert not (instance_belongs_to_workspace(root, manifest))
                manifest["asset_root"] = str(root)
                manifest["source_id"] += "@release-v1"
                assert instance_belongs_to_workspace(root, manifest)
                manifest["source_id"] += " invalid"
                assert not instance_belongs_to_workspace(root, manifest)

    def test_initialized_workspace_never_falls_back_to_legacy_catalog(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            legacy = root / "runtime/adapters/dsh-container/sources.json"
            legacy.parent.mkdir(parents=True)
            legacy.write_text('{}')
            assert (source_catalog(root)) == (legacy)
            (root / "workspace.json").write_text(json.dumps({"schemaVersion": 1, "id": "workspace-test"}))
            assert (source_catalog(root)) == (root / "config/sources.json")
            assert (workspace_id(root)) == ("workspace-test")

    def test_sites_configuration_stays_in_selected_workspace(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            assert (sites_config(root)) == (root / "config/sites.json")
            legacy = root / "runtime/adapters/dsh-web/sites.json"
            legacy.parent.mkdir(parents=True)
            legacy.write_text('{"platform":"/hep/","assistant":"/assistant/"}')
            assert (sites_config(root)) == (legacy)
            (root / "workspace.json").write_text('{"schemaVersion":1,"id":"workspace-test"}')
            assert (sites_config(root)) == (root / "config/sites.json")

    def test_instance_overrides_and_default_use_one_data_workspace(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict(os.environ, {}, clear=True):
            root = Path(temporary)
            assert (instances_root(root)) == (root / ".hep/state/instances")
            os.environ["XDG_STATE_HOME"] = str(root / "isolated")
            assert (instances_root(root)) == (root / "isolated/dsh-dev")
            os.environ["HARNESS_INSTANCE_STATE_ROOT"] = str(root / "specific")
            assert (instances_root(root)) == (root / "specific")
            os.environ["HARNESS_ASSET_ROOT"] = str(root)
            assert (asset_root()) == (root)

    def test_default_data_root_does_not_depend_on_working_directory(self):
        with tempfile.TemporaryDirectory() as home, mock.patch.dict(os.environ, {"HOME": home}, clear=True):
            assert (asset_root()) == (Path.home() / "harness-engineering-platform-data")

    def test_deployment_locator_selects_data_root_and_explicit_environment_has_priority(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict(os.environ, {"HOME": temporary}, clear=True):
            locator = Path(temporary) / ".config/harness-engineering-platform/workspace.json"
            locator.parent.mkdir(parents=True)
            selected = Path(temporary) / "selected data"
            locator.write_text(json.dumps({"assetRoot": str(selected)}))
            assert (asset_root()) == (selected)
            explicit = Path(temporary) / "explicit"
            os.environ["HARNESS_ASSET_ROOT"] = str(explicit)
            assert (asset_root()) == (explicit)

    def test_instance_state_overrides_expand_home_and_anchor_relative_paths_to_assets(self):
        with tempfile.TemporaryDirectory() as temporary, mock.patch.dict(os.environ, {}, clear=True):
            root = Path(temporary) / "user data"
            home = Path(temporary) / "home"
            os.environ["HOME"] = str(home)
            for value, expected in [("~", home), ("~/private state", home / "private state"),
                                    ("state/instances", root / "state/instances")]:
                os.environ["HARNESS_INSTANCE_STATE_ROOT"] = value
                assert (instances_root(root)) == (expected)
            del os.environ["HARNESS_INSTANCE_STATE_ROOT"]
            os.environ["XDG_STATE_HOME"] = "state"
            assert (instances_root(root)) == (root / "state/dsh-dev")
            os.environ["XDG_STATE_HOME"] = "~/state"
            assert (instances_root(root)) == (home / "state/dsh-dev")
            os.environ["HARNESS_INSTANCE_STATE_ROOT"] = "~another-user/state"
            with pytest.raises(ValueError, match="仅支持当前用户"):
                instances_root(root)
