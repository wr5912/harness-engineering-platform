from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest
import yaml


VALIDATOR = Path(__file__).resolve().parents[1] / "runtime/research/validate_repository.py"


@pytest.fixture
def data_root(tmp_path):
    (tmp_path / "workspace.json").write_text('{"schemaVersion":1,"id":"workspace-validator-fixture"}')
    return tmp_path


def validate(root, *args):
    return subprocess.run(
        [sys.executable, str(VALIDATOR), str(root), *args],
        capture_output=True, text=True, check=False, timeout=10,
    )


def test_current_repository_check_ignores_old_worktree_and_checks_current_run_assets(data_root):
    historical = data_root / "evolution/experiments/EXP-example-001"
    historical.mkdir(parents=True)
    (historical / "change.yaml").write_text("无法解析的旧工作树")
    (historical / "symlink").symlink_to("missing")
    agent = data_root / "agents/example"
    agent.mkdir(parents=True)
    (agent / "manifest.yaml").write_text("agent_id: example\nactive_experiment: EXP-example-002\n")
    (agent / "evaluation.md").write_text("当前评测口径")
    current = data_root / "evolution/runs/fixture"
    current.mkdir(parents=True)
    (current / "missing-evidence").symlink_to("missing")

    result = validate(data_root)
    assert result.returncode == 1, result.stderr
    errors = json.loads(result.stdout)["errors"]
    assert [(issue["code"], issue["path"]) for issue in errors] == [
        ("ASSET_SYMLINK", "evolution/runs/fixture/missing-evidence"),
    ]
    (current / "missing-evidence").unlink()
    result = validate(data_root)
    assert result.returncode == 0, result.stdout


def test_retired_experiment_option_cannot_read_checkout(data_root):
    result = validate(data_root, "--experiment", "EXP-example-001")
    assert result.returncode == 2
    assert "unrecognized arguments: --experiment" in result.stderr
    assert not result.stdout


def test_release_contract_checks_artifacts_without_requiring_current_experiment(data_root):
    release = data_root / "releases/example-v1.0.0"
    release.mkdir(parents=True)
    files = {
        "README.md": "非生产",
        "evaluation.md": "固定评测口径",
        "harness.yaml": "schema_version: '1.0'\n",
        "runtime.yaml": "schema_version: '1.0'\n",
    }
    for name, content in files.items():
        (release / name).write_text(content, encoding="utf-8")
    records = []
    for name, content in sorted(files.items()):
        raw = content.encode("utf-8")
        records.append({"path": name, "sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)})
    raw_records = json.dumps(records, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    digest = hashlib.sha256(raw_records).hexdigest()
    (release / "artifact-manifest.json").write_text(json.dumps({"schema_version": "1.0", "tree_sha256": digest, "files": records}))
    manifest = {
        "schema_version": "1.0", "release_id": release.name, "agent_id": "example", "version": "1.0.0",
        "source_experiment": "EXP-example-001", "source_commit": "a" * 40,
        "evaluation_ref": "evaluation.md", "runtime_compatibility": "fixture-runtime", "artifact_digest": "sha256:" + digest,
    }
    (release / "manifest.yaml").write_text(yaml.safe_dump(manifest))

    result = validate(data_root)
    assert result.returncode == 0, result.stdout
    (release / "harness.yaml").write_text("schema_version: '1.1'\n")
    result = validate(data_root)
    assert result.returncode == 1, result.stderr
    assert {issue["code"] for issue in json.loads(result.stdout)["errors"]} == {"RELEASE_DIGEST", "RELEASE_ARTIFACT"}
