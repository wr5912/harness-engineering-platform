"""固定源码下载保留真实 Git 边界，瞬时网络错误可重试，认证/版本错误不重试。"""
import json
import os
from pathlib import Path
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).with_name("build-image.sh")
COMMIT = "a" * 40


def fetch_source():
    return SCRIPT.read_text().split("<<'FETCH_SOURCE'\n", 1)[1].split("\nFETCH_SOURCE", 1)[0]


def run_fetch(tmp_path, failures, repository="https://github.com/example/dsh.git"):
    git = tmp_path / "git"
    state = tmp_path / "calls.json"
    git.write_text("#!" + os.environ["HEP_PYTHON"] + "\n" + """
import json, os, pathlib, sys
target = pathlib.Path(os.environ["FETCH_CALLS"])
calls = json.loads(target.read_text()) if target.exists() else []
calls.append(sys.argv[1:]); target.write_text(json.dumps(calls))
failures = json.loads(os.environ["FETCH_FAILURES"])
failure = failures[min(len(calls)-1, len(failures)-1)]
if failure:
    print(failure, file=sys.stderr); sys.exit(128)
print("Receiving objects: 100%", file=sys.stderr)
""")
    git.chmod(0o755)
    env = dict(os.environ, PATH=str(tmp_path) + os.pathsep + os.environ["PATH"], FETCH_CALLS=str(state), FETCH_FAILURES=json.dumps(failures))
    result = subprocess.run([os.environ["HEP_NODE"], "--input-type=module", "-", str(ROOT), str(tmp_path), repository, COMMIT], input=fetch_source(), capture_output=True, text=True, env=env, timeout=25)
    return result, json.loads(state.read_text())


def test_fetch_prefers_ssh_then_retries_same_https_commit_on_transient_tls(tmp_path):
    result, calls = run_fetch(tmp_path, ["git@github.com: Permission denied (publickey).", "GnuTLS recv error (-110): The TLS connection was non-properly terminated.", ""])
    assert result.returncode == 0, result.stderr
    assert len(calls) == 3
    assert "git@github.com:example/dsh.git" in calls[0]
    assert "https://github.com/example/dsh.git" in calls[1]
    assert calls[1] == calls[2]
    assert all(call[-1] == COMMIT for call in calls)
    assert all("--progress" in call and "http.lowSpeedTime=60" in call for call in calls)
    assert "GnuTLS recv error (-110)" in result.stderr
    assert "重试（2/3）" in result.stderr
    assert result.stdout == ""


@pytest.mark.parametrize("failure", ["fatal: Authentication failed", "fatal: remote error: upload-pack: not our ref " + COMMIT])
def test_fetch_does_not_retry_authentication_or_unknown_commit(tmp_path, failure):
    result, calls = run_fetch(tmp_path, [failure], "https://example.com/private/repository.git")
    assert result.returncode != 0
    assert len(calls) == 1
    assert failure in result.stderr


def test_fetch_retry_is_bounded_and_source_credentials_are_not_printed(tmp_path):
    url = "https://user:private-password@example.com/repo.git?token=private-token"
    result, calls = run_fetch(tmp_path, ["GnuTLS recv error (-110) accessing " + url], url)
    assert result.returncode != 0
    assert len(calls) == 3
    assert all(call[-2] == url and call[-1] == COMMIT for call in calls)
    assert "GnuTLS recv error (-110)" in result.stderr
    assert "private-password" not in result.stderr
    assert "private-token" not in result.stderr


def test_real_git_fetches_requested_commit_instead_of_latest_branch(tmp_path):
    repository, target = tmp_path / "source", tmp_path / "target"
    for directory in (repository, target):
        directory.mkdir()
        subprocess.run(["git", "init", "-q", str(directory)], check=True)
    for value in ("locked", "newer"):
        (repository / "asset.txt").write_text(value)
        subprocess.run(["git", "-C", str(repository), "add", "asset.txt"], check=True)
        subprocess.run(["git", "-C", str(repository), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", value], check=True)
        if value == "locked":
            commit = subprocess.check_output(["git", "-C", str(repository), "rev-parse", "HEAD"], text=True).strip()
    result = subprocess.run([os.environ["HEP_NODE"], "--input-type=module", "-", str(ROOT), str(target), repository.as_uri(), commit], input=fetch_source(), capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    actual = subprocess.check_output(["git", "-C", str(target), "rev-parse", "FETCH_HEAD"], text=True).strip()
    assert actual == commit
    assert subprocess.check_output(["git", "-C", str(target), "show", "FETCH_HEAD:asset.txt"], text=True) == "locked"
