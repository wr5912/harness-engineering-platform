"""当前运行合同不兼容旧 Experiment/Candidate 来源。"""
import pytest

import os
import sys
import tempfile

from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import source_contract


class TestStrictSourceContract:
    @pytest.mark.parametrize('case_index_1', range(3))
    def test_legacy_selectors_are_rejected_before_filesystem_lookup(self, case_index_1):
        selector = tuple(('experiment:EXP-example-001', 'EXP-example-001', 'candidate:old'))[case_index_1]
        with pytest.raises(ValueError):
            source_contract.resolve(selector, repo=Path('/does/not/exist'))

    def test_instance_desired_source_rejects_legacy_manifest(self):
        with pytest.raises(ValueError, match="incompatible legacy source"):
            source_contract.instance_desired_source({"source_id": "experiment:EXP-example-001"})

    def test_business_source_does_not_fallback_to_data_or_sibling(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "agents/example/evaluation.md").parent.mkdir(parents=True)
            (root / "agents/example/evaluation.md").write_text("# stale data\n", encoding="utf-8")
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop("HARNESS_BUSINESS_AGENTS_ROOT", None)
                result = source_contract._agent_asset_roots(root, "example")
            assert (result["reference_root"]) is None
            assert (result["business_root"]) is None
