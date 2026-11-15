from __future__ import annotations
import pytest

import copy
import importlib.util

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "source_verification_validator", ROOT / "runtime/research/validate_experiment.py"
)
VALIDATOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VALIDATOR)


def verification(*, implementation: bool, fixture: bool) -> dict:
    names = ["candidate", "workspace", "presets", "managed"]
    if implementation:
        names.append("evaluation_implementation")
    if fixture:
        names.append("mcp_fixture")
    return {"status": "matched", "reason": None, "checks": [
        {"component": name, "status": "matched", "expected_sha256": "a" * 64,
         "actual_sha256": "a" * 64} for name in names
    ]}


class TestSourceVerification:
    @pytest.mark.parametrize('case_index_1', range(2))
    def test_only_locked_optional_components_are_accepted(self, case_index_1) -> None:
        for implementation in (False, True):
            fixture = tuple((False, True))[case_index_1]
            value = verification(implementation=implementation, fixture=fixture)
            assert VALIDATOR.valid_source_verification(value, implementation, fixture)
            assert not VALIDATOR.valid_source_verification(value, implementation, not fixture)

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_locked_fixture_cannot_be_replaced_or_duplicated(self, case_index_1) -> None:
        original = verification(implementation=True, fixture=True)
        component = tuple(('workspace', 'arbitrary_fixture'))[case_index_1]
        value = copy.deepcopy(original)
        value['checks'][-1]['component'] = component
        assert not VALIDATOR.valid_source_verification(value, True, True)

    def test_changed_fixture_requires_changed_aggregate(self) -> None:
        value = verification(implementation=True, fixture=True)
        value["checks"][-1].update(status="changed", actual_sha256="b" * 64)
        assert not (VALIDATOR.valid_source_verification(value, True, True))
        value.update(status="changed", reason="source-changed")
        assert (VALIDATOR.valid_source_verification(value, True, True))

    def test_unavailable_fixture_keeps_failure_reason(self) -> None:
        value = verification(implementation=True, fixture=True)
        value["checks"][-1].update(status="unavailable", actual_sha256=None, error_type="FileNotFoundError")
        value.update(status="unavailable", reason="source-unavailable")
        assert (VALIDATOR.valid_source_verification(value, True, True))
        del value["checks"][-1]["error_type"]
        assert not (VALIDATOR.valid_source_verification(value, True, True))

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_fixture_digest_and_check_fields_remain_strict(self, case_index_1) -> None:
        updates = tuple(({'actual_sha256': 'bad'}, {'unexpected': True}, {'status': 'ignored'}))[case_index_1]
        value = verification(implementation=True, fixture=True)
        value['checks'][-1].update(updates)
        assert not VALIDATOR.valid_source_verification(value, True, True)
