"""构建后诊断不拒绝交付，来源回执保留真实 Git 与文件事实。"""
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess

import pytest


SCRIPT = Path(__file__).with_name("build-image.sh")
IMAGE_ID = "sha256:" + "1" * 64


def source_recording(source):
    start = source.index('task_declared_source_commit=')
    return source[start:source.index('# 记录实际来源后', start)]


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], text=True).strip()


@pytest.mark.parametrize("mode", ["match", "stderr", "mismatch", "run-failure", "inspect-failure"])
@pytest.mark.parametrize("role", ["managed", "standalone"])
def test_build_records_actual_source_and_probe_differences_only_warn(tmp_path, mode, role):
    repository = tmp_path / "source with spaces"
    repository.mkdir()
    git(repository, "init", "-q")
    lock = b"lockfileVersion: '9.0'\n"
    (repository / "pnpm-lock.yaml").write_bytes(lock)
    git(repository, "add", ".")
    git(repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "source")
    actual = {"commit": git(repository, "rev-parse", "HEAD"), "tree": git(repository, "rev-parse", "HEAD^{tree}"), "pnpm_lock_sha256": hashlib.sha256(lock).hexdigest()}
    matches = mode in ("match", "stderr")
    declared = actual if matches else {"commit": "a" * 40, "tree": "b" * 40, "pnpm_lock_sha256": "c" * 64}
    docker = tmp_path / "docker"
    docker.write_text("#!" + os.environ["HEP_PYTHON"] + "\n" + '''
import json, os, sys
a = sys.argv[1:]
mode = os.environ["PROBE_MODE"]
if mode == "stderr": print("successful native probe warning", file=sys.stderr)
with open(os.environ["PROBE_CALLS"], "a") as calls:
    calls.write(json.dumps(a) + "\\n")
if mode == "inspect-failure" and a[0] == "image" or mode == "run-failure" and a[0] == "run":
    print("native diagnostic failure", file=sys.stderr); sys.exit(42)
if a[0] == "image":
    values = {"{{.Id}}": "sha256:" + "1" * 64, "{{.Os}}/{{.Architecture}}": "linux/arm64" if mode == "mismatch" else "linux/amd64", "{{json .Config.Labels}}": json.dumps({"fingerprint": "different" if mode == "mismatch" else "expected-fp"})}
    print(values[a[-1]])
else:
    entry = a[a.index("--entrypoint") + 1]
    print(("DejaVu Sans" if mode == "mismatch" else "Noto Sans CJK SC") if entry == "fc-match" else "available" if entry == "sh" else "Usage: dsh --profile web" if a[-2:] == ["web", "--help"] else "99" if mode == "mismatch" else "10" if entry == "pnpm" else "1.0")
''')
    docker.chmod(0o755)
    evidence = tmp_path / "evidence.json"
    setup = {
        "task_source_dir": str(repository), "task_source_commit": declared["commit"], "task_source_tree": declared["tree"], "task_lock_sha": declared["pnpm_lock_sha256"],
        "task_python": os.environ["HEP_PYTHON"], "task_evidence_file": str(evidence), "task_source_id": "business:fixture", "task_source_repository": "file://fixture",
        "task_package_manager": "pnpm@10", "task_node_base": "node@sha256:fixture", "task_image_tag": "runtime:fixture", "task_platform": "linux/amd64",
        "task_cli_version": "1.0", "task_pnpm_version": "10", "task_build_network": "default", "task_apt_mirror": "http://mirrors.aliyun.com/debian",
        "task_npm_registry": "https://npm.example/", "task_image_build_fingerprint": "expected-fp", "task_image_label_key": "fingerprint", "task_image_input_digests": "{}",
        "task_runtime_role": role,
        "task_node": os.environ["HEP_NODE"], "task_adapter_dir": str(SCRIPT.parent),
    }
    source = SCRIPT.read_text()
    body = "\n".join(f"{key}={shlex.quote(value)}" for key, value in setup.items()) + "\n" + source_recording(source) + "\n" + source[source.index("task_diagnostic_probe() {"):]
    calls = tmp_path / "calls.jsonl"
    result = subprocess.run(["bash", "-eu", "-c", body], env={**os.environ, "PATH": str(tmp_path) + os.pathsep + os.environ["PATH"], "PROBE_MODE": mode, "PROBE_CALLS": str(calls)}, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    report = json.loads(evidence.read_text())
    assert report["source_commit"] == actual["commit"]
    assert report["source_tree"] == actual["tree"]
    assert report["pnpm_lock_sha256"] == actual["pnpm_lock_sha256"]
    assert report["declared_source"] == declared
    assert report["runtime_role"] == role
    assert report["chromium_executable"] == ("/usr/bin/chromium" if role == "standalone" else None)
    assert report["diagnostic_status"] == ("pass" if matches else "warning")
    assert bool(report["warnings"]) == (not matches)
    if mode == "inspect-failure":
        assert report["local_image_id"] == "unknown"
    else:
        assert report["local_image_id"] == IMAGE_ID
    if not matches:
        assert "提醒" in result.stderr
    if mode == "stderr":
        assert "successful native probe warning" in result.stderr
        assert report["image_label_fingerprint"] == "expected-fp"
        assert report["dsh_cli_version"] == "1.0"
    runs = list(map(json.loads, calls.read_text().splitlines()))
    assert any("/usr/bin/chromium" in args[-1] for args in runs) == (role == "standalone")
    font_probe, = [args for args in runs if args[0] == "run" and args[args.index("--entrypoint") + 1] == "fc-match"]
    assert font_probe[-3:] == ["-f", r"%{family}\n", "sans-serif:lang=zh-cn"]
    expected_family = {"mismatch": "DejaVu Sans", "run-failure": "unknown"}.get(mode, "Noto Sans CJK SC")
    assert report["chinese_font_family"] == expected_family
    assert any(warning.startswith("中文字体探测结果") for warning in report["warnings"]) == (mode in {"mismatch", "run-failure"})
    for args in runs:
        if args[0] == "run":
            assert "--pull" in args and args[args.index("--pull") + 1] == "never"
            assert args[args.index("--network") + 1] == "none"
            assert ("runtime:fixture" if mode == "inspect-failure" else IMAGE_ID) in args


def test_actual_git_read_failure_still_returns_original_error(tmp_path):
    # 空 Git 仓保证 HEAD 读取失败，即使 pytest 临时目录位于其他仓内。
    git(tmp_path, "init", "-q")
    source = SCRIPT.read_text()
    body = f"task_source_dir={shlex.quote(str(tmp_path))}\ntask_source_commit=declared\ntask_source_tree=declared\ntask_lock_sha=declared\n" + source_recording(source)
    result = subprocess.run(["bash", "-eu", "-c", body], capture_output=True, text=True)
    native = subprocess.run(["git", "-C", str(tmp_path), "rev-parse", "HEAD"], capture_output=True, text=True)
    assert result.returncode == native.returncode != 0
    assert result.stderr == native.stderr
