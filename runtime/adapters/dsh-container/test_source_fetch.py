"""固定源码下载保留真实 Git 边界，瞬时网络错误可重试，认证/版本错误不重试。"""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import time

import pytest


ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).with_name("build-image.sh")
COMMIT = "a" * 40


def fetch_source():
    return SCRIPT.read_text().split("<<'FETCH_SOURCE'\n", 1)[1].split("\nFETCH_SOURCE", 1)[0]


def program_fixture(tmp_path):
    program = tmp_path / "program"
    program.mkdir(exist_ok=True)
    if not (program / "platform").exists():
        (program / "platform").symlink_to(ROOT / "platform", target_is_directory=True)
    return program


def test_build_stages_both_contexts_in_tmpdir_and_cleans_after_fetch_failure(tmp_path):
    program = tmp_path / "program"
    adapter = program / "runtime/adapters/dsh-container"
    adapter.mkdir(parents=True)
    script = adapter / SCRIPT.name
    shutil.copyfile(SCRIPT, script)
    platform = program / "platform"
    platform.mkdir()
    (platform / "tool-env.sh").write_text(
        'HEP_NODE="$FIXTURE_TOOL"\nHEP_PYTHON="$FIXTURE_TOOL"\n'
        'HEP_APT_MIRROR=http://deb.debian.org/debian\n'
        'HEP_NPM_REGISTRY=https://npm.example/\nHEP_PIP_INDEX_URL=https://pip.example/simple/\n'
    )
    binary = tmp_path / "bin"
    binary.mkdir()
    tool = binary / "fixture-tool"
    tool.write_text("""#!/bin/bash
set -eu
case "$1" in
  */source_contract.py)
    case "$2" in
      --image-metadata)
        printf '%s\n' '{"repository":"file:///fixture","commit":"fixture","tree":"fixture","pnpm_lock_sha256":"fixture","package_manager":"pnpm@10","node_base":"node:fixture","platform":"linux/amd64","cli_version":"fixture","local_image_tag":"runtime:fixture","build_fingerprint":"fixture"}' ;;
      --image-input-digests) printf '{}\n' ;;
      *) exit 1 ;;
    esac ;;
  -c) exec "$FIXTURE_PYTHON" "$@" ;;
  */stage-standalone.mts) test -d "$2"; printf '%s\n' "$2" >> "$FIXTURE_CONTEXTS" ;;
  --input-type=module)
    test -d "$4/.git"
    printf '%s\n' "$4" >> "$FIXTURE_CONTEXTS"
    printf 'fixture fetch failure\n' >&2
    exit 37
    ;;
esac
""")
    tool.chmod(0o755)
    (binary / "docker").symlink_to(tool)
    parent = tmp_path / "selected scratch"
    parent.mkdir()
    sibling = parent / "keep"
    sibling.write_text("unrelated")
    contexts = tmp_path / "contexts"
    env = dict(os.environ, PATH=str(binary) + os.pathsep + os.environ["PATH"], TMPDIR=parent.name,
               HARNESS_ASSET_ROOT=str(tmp_path / "asset"), FIXTURE_TOOL=str(tool), FIXTURE_CONTEXTS=str(contexts),
               FIXTURE_PYTHON=os.environ["HEP_PYTHON"])
    result = subprocess.run(
        ["bash", str(script), "--evidence-output", str(tmp_path / "receipt.json"), "--build-network", "host"],
        cwd=tmp_path, env=env, capture_output=True, text=True, timeout=10,
    )
    assert result.returncode == 37, result.stderr
    assert "fixture fetch failure" in result.stderr
    runtime, source = map(Path, contexts.read_text().splitlines())
    assert runtime.parent == source.parent
    assert runtime.parent.parent == parent.resolve()
    assert runtime != source
    assert not runtime.parent.exists()
    assert list(parent.iterdir()) == [sibling]
    assert sibling.read_text() == "unrelated"


def run_fetch(tmp_path, failures, repository="https://github.com/example/dsh.git"):
    git = tmp_path / "git"
    state = tmp_path / "calls.json"
    git.write_text("#!" + os.environ["HEP_PYTHON"] + "\n" + """
import json, os, pathlib, sys
args = sys.argv[1:]
if "cat-file" in args:
    sys.exit(1)
if "rev-parse" in args:
    print("a" * 40); sys.exit(0)
if "fetch" not in args or not args[-2].startswith(("https:", "git@")):
    sys.exit(0)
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
    result = subprocess.run([os.environ["HEP_NODE"], "--input-type=module", "-", str(program_fixture(tmp_path)), str(tmp_path), repository, COMMIT], input=fetch_source(), capture_output=True, text=True, env=env, timeout=25)
    return result, json.loads(state.read_text())


def test_fetch_prefers_ssh_then_retries_same_https_commit_on_transient_tls(tmp_path):
    result, calls = run_fetch(tmp_path, ["git@github.com: Permission denied (publickey).", "GnuTLS recv error (-110): The TLS connection was non-properly terminated.", ""])
    assert result.returncode == 0, result.stderr
    assert len(calls) == 3
    assert "git@github.com:example/dsh.git" in calls[0]
    assert "https://github.com/example/dsh.git" in calls[1]
    assert calls[1] == calls[2]
    assert all(call[-1].startswith(COMMIT + ":refs/hep-fetch/") for call in calls)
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
    assert all(call[-2] == url and call[-1].startswith(COMMIT + ":refs/hep-fetch/") for call in calls)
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
    result = subprocess.run([os.environ["HEP_NODE"], "--input-type=module", "-", str(program_fixture(tmp_path)), str(target), repository.as_uri(), commit], input=fetch_source(), capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    actual = subprocess.check_output(["git", "-C", str(target), "rev-parse", "FETCH_HEAD"], text=True).strip()
    assert actual == commit
    assert subprocess.check_output(["git", "-C", str(target), "show", "FETCH_HEAD:asset.txt"], text=True) == "locked"


def commit_repository(repository, value):
    repository.mkdir()
    subprocess.run(["git", "init", "-q", str(repository)], check=True)
    (repository / "asset.txt").write_text(value)
    subprocess.run(["git", "-C", str(repository), "add", "asset.txt"], check=True)
    subprocess.run(["git", "-C", str(repository), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", value], check=True)
    return subprocess.check_output(["git", "-C", str(repository), "rev-parse", "HEAD"], text=True).strip()


def native_fetch(program, target, repository, commit, env=None):
    target.mkdir()
    subprocess.run(["git", "init", "-q", str(target)], check=True)
    return subprocess.run([os.environ["HEP_NODE"], "--input-type=module", "-", str(program), str(target), repository, commit], input=fetch_source(), capture_output=True, text=True, timeout=15, env=env)


def test_second_build_uses_shared_objects_without_source_and_urls_do_not_mix(tmp_path):
    program = program_fixture(tmp_path)
    repository = tmp_path / "source-a"
    commit = commit_repository(repository, "source-a")
    first = native_fetch(program, tmp_path / "first", repository.as_uri(), commit)
    assert first.returncode == 0, first.stderr
    repository.rename(tmp_path / "source-a-unavailable")
    second = native_fetch(program, tmp_path / "second", repository.as_uri(), commit)
    assert second.returncode == 0, second.stderr
    assert "复用本机" in second.stderr
    assert subprocess.check_output(["git", "-C", str(tmp_path / "second"), "show", "FETCH_HEAD:asset.txt"], text=True) == "source-a"
    other = tmp_path / "source-b"
    other_commit = commit_repository(other, "source-b")
    missing = native_fetch(program, tmp_path / "wrong-source", other.as_uri(), commit)
    assert missing.returncode != 0
    assert "not our ref" in missing.stderr
    correct = native_fetch(program, tmp_path / "correct-source", other.as_uri(), other_commit)
    assert correct.returncode == 0, correct.stderr
    assert subprocess.check_output(["git", "-C", str(tmp_path / "correct-source"), "show", "FETCH_HEAD:asset.txt"], text=True) == "source-b"
    assert len(list((program / ".hep/state/upstream-sources").glob("*.git"))) == 2


def test_interrupted_fetch_does_not_become_success_and_can_retry(tmp_path):
    program = program_fixture(tmp_path)
    repository = tmp_path / "source"
    commit = commit_repository(repository, "source")
    target = tmp_path / "interrupted"
    target.mkdir()
    subprocess.run(["git", "init", "-q", str(target)], check=True)
    binary = tmp_path / "bin"
    binary.mkdir()
    marker = tmp_path / "fetch-started"
    real_git = subprocess.check_output(["sh", "-c", "command -v git"], text=True).strip()
    wrapper = binary / "git"
    wrapper.write_text("#!" + os.environ["HEP_PYTHON"] + "\n" + f'''import os, pathlib, sys, time
if "fetch" in sys.argv and sys.argv[-2] == {repository.as_uri()!r}:
    pathlib.Path({str(marker)!r}).touch()
    time.sleep(60)
os.execv({real_git!r}, [{real_git!r}] + sys.argv[1:])
''')
    wrapper.chmod(0o755)
    process = subprocess.Popen([os.environ["HEP_NODE"], "--input-type=module", "-", str(program), str(target), repository.as_uri(), commit], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True, env={**os.environ, "PATH": str(binary) + os.pathsep + os.environ["PATH"]})
    try:
        process.stdin.write(fetch_source())
        process.stdin.close()
        deadline = time.monotonic() + 10
        while not marker.exists() and process.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        assert marker.exists(), "原生 fetch 没有进入预期阶段"
        os.killpg(process.pid, signal.SIGTERM)
        assert process.wait(timeout=5) != 0
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            process.wait(timeout=5)
        process.stdout.close()
        process.stderr.close()
    retried = native_fetch(program, tmp_path / "retried", repository.as_uri(), commit)
    assert retried.returncode == 0, retried.stderr


def test_native_branch_fetch_records_current_head_on_each_build(tmp_path):
    program = program_fixture(tmp_path)
    repository = tmp_path / "source"
    first_commit = commit_repository(repository, "first")
    branch = subprocess.check_output(["git", "-C", str(repository), "symbolic-ref", "--short", "HEAD"], text=True).strip()
    first = native_fetch(program, tmp_path / "first", repository.as_uri(), branch)
    assert first.returncode == 0, first.stderr
    assert subprocess.check_output(["git", "-C", str(tmp_path / "first"), "rev-parse", "FETCH_HEAD"], text=True).strip() == first_commit
    (repository / "asset.txt").write_text("second")
    subprocess.run(["git", "-C", str(repository), "add", "asset.txt"], check=True)
    subprocess.run(["git", "-C", str(repository), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "second"], check=True)
    second_commit = subprocess.check_output(["git", "-C", str(repository), "rev-parse", "HEAD"], text=True).strip()
    second = native_fetch(program, tmp_path / "second", repository.as_uri(), branch)
    assert second.returncode == 0, second.stderr
    assert "复用本机" not in second.stderr
    assert subprocess.check_output(["git", "-C", str(tmp_path / "second"), "rev-parse", "FETCH_HEAD"], text=True).strip() == second_commit
    assert subprocess.check_output(["git", "-C", str(tmp_path / "second"), "show", "FETCH_HEAD:asset.txt"], text=True) == "second"


def test_concurrent_fetches_read_their_own_result_in_shared_cache(tmp_path):
    program = program_fixture(tmp_path)
    repository = tmp_path / "source"
    first_commit = commit_repository(repository, "first")
    first_branch = subprocess.check_output(["git", "-C", str(repository), "symbolic-ref", "--short", "HEAD"], text=True).strip()
    subprocess.run(["git", "-C", str(repository), "checkout", "-qb", "other"], check=True)
    (repository / "asset.txt").write_text("other")
    subprocess.run(["git", "-C", str(repository), "add", "asset.txt"], check=True)
    subprocess.run(["git", "-C", str(repository), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "other"], check=True)
    other_commit = subprocess.check_output(["git", "-C", str(repository), "rev-parse", "HEAD"], text=True).strip()
    assert native_fetch(program, tmp_path / "prime", repository.as_uri(), first_commit).returncode == 0
    binary = tmp_path / "bin"
    binary.mkdir()
    first_done, other_done = tmp_path / "first-done", tmp_path / "other-done"
    real_git = subprocess.check_output(["sh", "-c", "command -v git"], text=True).strip()
    wrapper = binary / "git"
    wrapper.write_text("#!" + os.environ["HEP_PYTHON"] + "\n" + f'''import os, pathlib, subprocess, sys, time
a = sys.argv[1:]
if "fetch" not in a or a[-2] != {repository.as_uri()!r}:
    os.execv({real_git!r}, [{real_git!r}] + a)
first, other = pathlib.Path({str(first_done)!r}), pathlib.Path({str(other_done)!r})
branch = a[-1].split(":", 1)[0]
def wait(marker):
    deadline = time.monotonic() + 10
    while not marker.exists():
        if time.monotonic() > deadline: sys.exit(91)
        time.sleep(0.01)
if branch == "other": wait(first)
result = subprocess.run([{real_git!r}] + a)
if result.returncode: sys.exit(result.returncode)
if branch == {first_branch!r}:
    first.touch(); wait(other)
else:
    other.touch()
''')
    wrapper.chmod(0o755)
    processes = []
    try:
        for name, branch in (("first", first_branch), ("other", "other")):
            target = tmp_path / name
            target.mkdir()
            subprocess.run(["git", "init", "-q", str(target)], check=True)
            child = subprocess.Popen([os.environ["HEP_NODE"], "--input-type=module", "-", str(program), str(target), repository.as_uri(), branch], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True, env={**os.environ, "PATH": str(binary) + os.pathsep + os.environ["PATH"]})
            processes.append(child)
            child.stdin.write(fetch_source())
            child.stdin.close()
            child.stdin = None
        for child in processes:
            _, stderr = child.communicate(timeout=15)
            assert child.returncode == 0, stderr
        for name, expected in (("first", first_commit), ("other", other_commit)):
            actual = subprocess.check_output(["git", "-C", str(tmp_path / name), "rev-parse", "FETCH_HEAD"], text=True).strip()
            assert actual == expected
    finally:
        for child in processes:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(timeout=5)
