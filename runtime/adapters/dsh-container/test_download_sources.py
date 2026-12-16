"""统一环境与镜像构建实际子进程使用同一下载源，默认 APT 有限后备。"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


ADAPTER = Path(__file__).resolve().parent
ENVIRONMENT = ADAPTER.parents[2] / "platform/runtime-env.sh"
ALIYUN = "http://mirrors.aliyun.com/debian"
OFFICIAL = "http://deb.debian.org/debian"


def clean_environment(tmp_path):
    (tmp_path / "platform").mkdir()
    for name in ("paths.mts", "paths-cli.mts"):
        shutil.copyfile(ENVIRONMENT.with_name(name), tmp_path / "platform" / name)
    env = {key: value for key, value in os.environ.items() if not key.startswith(("HEP_", "HARNESS_", "PIP_", "npm_", "NPM_", "pnpm_", "PNPM_", "COREPACK_"))}
    env.update(PATH="/usr/bin:/bin", HARNESS_PROGRAM_ROOT=str(tmp_path), HEP_NODE=os.environ["HEP_NODE"])
    return env


@pytest.mark.parametrize("chosen,expected_npm,expected_pip", [
    ({}, "https://registry.npmmirror.com", "https://mirrors.aliyun.com/pypi/simple/"),
    ({"npm_config_registry": "https://npm.example/", "PIP_INDEX_URL": "https://pip.example/simple"}, "https://npm.example/", "https://pip.example/simple"),
    ({"NPM_CONFIG_REGISTRY": "https://npm-upper.example/", "COREPACK_NPM_REGISTRY": "https://ignored.example/"}, "https://npm-upper.example/", "https://mirrors.aliyun.com/pypi/simple/"),
    ({"COREPACK_NPM_REGISTRY": "https://corepack.example/"}, "https://corepack.example/", "https://mirrors.aliyun.com/pypi/simple/"),
    ({"pnpm_config_registry": "https://pnpm.example/"}, "https://pnpm.example/", "https://mirrors.aliyun.com/pypi/simple/"),
    ({"PNPM_CONFIG_REGISTRY": "https://pnpm-upper.example/"}, "https://pnpm-upper.example/", "https://mirrors.aliyun.com/pypi/simple/"),
    ({"HEP_NPM_REGISTRY": "https://chosen.example/", "npm_config_registry": "https://other.example/", "HEP_PIP_INDEX_URL": "https://chosen-pip.example/simple", "PIP_INDEX_URL": "https://other-pip.example/simple"}, "https://chosen.example/", "https://chosen-pip.example/simple"),
])
def test_environment_exports_sources_to_real_child_process(tmp_path, chosen, expected_npm, expected_pip):
    env = clean_environment(tmp_path)
    env.update(chosen, PIP_NO_INDEX="1")
    result = subprocess.run(["bash", "-eu", "-c", '. "$1"; "$HEP_NODE" -e "console.log(JSON.stringify(process.env))"', "sources", str(ENVIRONMENT)], env=env, text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    inherited = json.loads(result.stdout)
    for name in ("HEP_NPM_REGISTRY", "npm_config_registry", "NPM_CONFIG_REGISTRY", "pnpm_config_registry", "PNPM_CONFIG_REGISTRY", "COREPACK_NPM_REGISTRY"):
        assert inherited[name] == expected_npm
    assert inherited["HEP_PIP_INDEX_URL"] == inherited["PIP_INDEX_URL"] == expected_pip
    assert inherited["HEP_APT_MIRROR"] == ALIYUN
    assert inherited["PIP_NO_INDEX"] == "1"


@pytest.mark.parametrize("selected,failed,expected,attempts", [
    ("", "", 0, [ALIYUN]),
    ("", ALIYUN, 0, [ALIYUN, OFFICIAL]),
    ("", "all", 1, [ALIYUN, OFFICIAL]),
    ("1", ALIYUN, 1, [ALIYUN]),
    ("", "build", 37, [ALIYUN]),
])
def test_build_preflight_falls_back_only_for_default_and_forwards_sources(tmp_path, selected, failed, expected, attempts):
    source = (ADAPTER / "build-image.sh").read_text()
    start = source.index("printf 'hep: 正在核验基础镜像与软件源")
    end = source.index('\n"$task_node" "$task_repo_dir/platform/deploy/standard-runtime-cli.mts"', start)
    docker = tmp_path / "docker"
    docker.write_text('#!/bin/bash\nif [ "$1" = run ]; then printf "%s\\n" "${@: -1}" >> "$ATTEMPTS"; [ "$FAIL_MIRROR" != all ] && [ "${@: -1}" != "$FAIL_MIRROR" ]; else printf "%s\\n" "$@" > "$BUILD_ARGS"; if [ "$FAIL_MIRROR" = build ]; then echo "native build failure" >&2; exit 37; fi; fi\n')
    docker.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "ATTEMPTS": str(tmp_path / "attempts"), "BUILD_ARGS": str(tmp_path / "args"), "FAIL_MIRROR": failed}
    setup = f'''task_platform=linux/arm64
task_build_network=default
task_node_base=node@sha256:fixture
task_build_base=$task_node_base
task_runtime_role=standalone
task_adapter_dir="$1"
task_apt_mirror={ALIYUN}
task_apt_mirror_selected="$2"
task_npm_registry=https://npm.example/
task_pip_index_url=https://pip.example/simple
task_source_dir=source
task_standalone_dir=standalone
task_source_commit=commit
task_lock_sha=sha
task_cli_version=version
task_package_manager=pnpm@10
task_image_label_key=fingerprint
task_image_build_fingerprint=fixed
task_image_tag=runtime:fixture
'''
    result = subprocess.run(["bash", "-eu", "-c", setup + source[start:end], "preflight", str(ADAPTER), selected], env=env, capture_output=True, text=True)
    assert result.returncode == expected, result.stderr
    assert (tmp_path / "attempts").read_text().splitlines() == attempts
    args_file = tmp_path / "args"
    if expected == 1:
        assert not args_file.exists()
    else:
        args = args_file.read_text().splitlines()
        assert args[args.index("--target") + 1] == "standalone"
        assert f"DSH_APT_MIRROR={attempts[-1]}" in args
        assert "DSH_NPM_REGISTRY=https://npm.example/" in args
        assert "DSH_PIP_INDEX_URL=https://pip.example/simple" in args
        if expected == 37:
            assert "native build failure" in result.stderr


@pytest.mark.parametrize("mirror,security", [(ALIYUN, "http://mirrors.aliyun.com/debian-security"), (OFFICIAL, "http://deb.debian.org/debian-security"), ("http://mirrors.tuna.tsinghua.edu.cn/debian", "http://deb.debian.org/debian-security")])
def test_apt_source_rewrite_retains_signed_metadata_validation(tmp_path, mirror, security):
    sources = tmp_path / "debian.sources"
    sources.write_text("Types: deb\nURIs: http://deb.debian.org/debian\nSuites: bookworm bookworm-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: http://deb.debian.org/debian-security\nSuites: bookworm-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n")
    script = (ADAPTER / "apt-mirror.sh").read_text().replace("task_sources=/etc/apt/sources.list.d/debian.sources", 'task_sources="$TEST_SOURCES"')
    apt = tmp_path / "apt-get"
    apt.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$APT_ARGS"\nexit "${APT_STATUS:-0}"\n')
    apt.chmod(0o755)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "TEST_SOURCES": str(sources), "APT_ARGS": str(tmp_path / "apt-args")}
    result = subprocess.run(["sh", "-eu", "-s", "--", mirror], input=script, env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    content = sources.read_text()
    assert f"URIs: {mirror}\n" in content and f"URIs: {security}\n" in content
    assert content.count("Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg") == 2
    assert "Suites: bookworm-security" in content
    args = (tmp_path / "apt-args").read_text()
    assert "APT::Update::Error-Mode=any" in args
    assert "AllowInsecure" not in args and "Check-Valid-Until=false" not in args
    # Dockerfile 的两层会对同一源文件调用本脚本；第二次仍要更新、校验索引。
    (tmp_path / "apt-args").unlink()
    repeated = subprocess.run(["sh", "-eu", "-s", "--", mirror], input=script, env=env, capture_output=True, text=True)
    assert repeated.returncode == 0, repeated.stderr
    assert sources.read_text() == content
    assert (tmp_path / "apt-args").read_text() == args
    failed_update = subprocess.run(["sh", "-eu", "-s", "--", mirror], input=script, env={**env, "APT_STATUS": "100"}, capture_output=True, text=True)
    assert failed_update.returncode == 100
    for changed, diagnostic in [
        (content.replace(f"URIs: {mirror}\n", "URIs: http://unexpected.invalid/debian\n"), "match neither Debian originals nor selected mirrors"),
        (content.replace("Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg", "Signed-By: /tmp/other.gpg", 1), "must retain both Debian archive keyring"),
    ]:
        sources.write_text(changed)
        (tmp_path / "apt-args").unlink(missing_ok=True)
        rejected = subprocess.run(["sh", "-eu", "-s", "--", mirror], input=script, env=env, capture_output=True, text=True)
        assert rejected.returncode == 1
        assert diagnostic in rejected.stderr
        assert not (tmp_path / "apt-args").exists()


def test_final_image_installs_from_selected_npm_and_pip_sources():
    runtime = (ADAPTER / "Dockerfile").read_text().split("FROM ${DSH_NODE_BASE}")[-1]
    assert 'npm ci --omit=dev --registry="$DSH_NPM_REGISTRY" --cache /var/cache/hep-npm --prefer-offline' in runtime
    assert 'pip install --index-url "$DSH_PIP_INDEX_URL" --cache-dir /var/cache/hep-pip --require-hashes' in runtime
    assert "ARG PIP_NO_INDEX" in runtime
    assert "registry.npmmirror.com" not in runtime


@pytest.mark.parametrize("cached,hash_key,expected", [
    (None, "SHA256", "download"),
    (b"verified content", "SHA256", "reuse"),
    (b"corruptd content", "SHA256", "download"),
    (b"verified content", "MD5Sum", "reject"),
])
def test_apt_reuses_only_archives_matching_the_signed_index(tmp_path, cached, hash_key, expected):
    sources = tmp_path / "debian.sources"
    sources.write_text("URIs: http://deb.debian.org/debian\n"
                       "Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\n"
                       "URIs: http://deb.debian.org/debian-security\n"
                       "Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg\n")
    cache = tmp_path / "archives"
    cache.mkdir()
    package = cache / "hello_1.0_amd64.deb"
    if cached is not None:
        package.write_bytes(cached)
    script = (ADAPTER / "apt-mirror.sh").read_text().replace(
        "task_sources=/etc/apt/sources.list.d/debian.sources", 'task_sources="$TEST_SOURCES"'
    ).replace("task_cache=/var/cache/hep-apt-archives", 'task_cache="$TEST_CACHE"')
    apt = tmp_path / "apt-get"
    apt.write_text("""#!/bin/sh
set -eu
case " $* " in
  *' update ') printf '%s\n' update >> "$TEST_LOG" ;;
  *' --print-uris '*)
    test "${1:-}" = -qq
    printf '%s\n' plan >> "$TEST_LOG"
    printf "'http://deb.debian.org/hello.deb' hello_1.0_amd64.deb 16 %s\n" "$TEST_HASH"
    ;;
  *' install '*)
    test "$2" = "Dir::Cache::archives=$TEST_CACHE"
    if [ -f "$TEST_CACHE/hello_1.0_amd64.deb" ]; then
      printf '%s\n' reuse >> "$TEST_LOG"
    else
      printf '%s\n' download >> "$TEST_LOG"
    fi
    ;;
  *) exit 99 ;;
esac
""")
    apt.chmod(0o755)
    log = tmp_path / "apt.log"
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "TMPDIR": str(tmp_path),
           "TEST_SOURCES": str(sources), "TEST_CACHE": str(cache), "TEST_LOG": str(log),
           "TEST_HASH": f"{hash_key}:{hashlib.sha256(b'verified content').hexdigest()}"}
    result = subprocess.run(["sh", "-eu", "-s", "--", OFFICIAL, "hello"], input=script, env=env,
                            text=True, capture_output=True)
    calls = log.read_text().splitlines()
    if expected == "reject":
        assert result.returncode == 1
        assert calls == ["update", "plan"]
    else:
        assert result.returncode == 0, result.stderr
        assert calls == ["update", "plan", expected]
        assert package.exists() is (expected == "reuse")
