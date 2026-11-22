"""标准 Runtime 的中文字体随镜像交付；实际字体/渲染结果由新镜像验收。"""
from pathlib import Path
import subprocess

import pytest


ADAPTER = Path(__file__).resolve().parent


def test_runtime_installs_chinese_fonts_and_fontconfig_in_final_image():
    dockerfile = (ADAPTER / "Dockerfile").read_text()
    runtime, targets = dockerfile.split("FROM runtime-common AS managed", maxsplit=1)
    runtime = runtime.split("FROM ${DSH_NODE_BASE} AS runtime-common", maxsplit=1)[1]
    managed, standalone = targets.split("FROM runtime-common AS standalone", maxsplit=1)
    assert "install -y --no-install-recommends fontconfig fonts-noto-cjk" in runtime
    assert "chromium" not in runtime + managed
    assert "install -y --no-install-recommends chromium" in standalone
    assert "chromium --version" in standalone
    assert "USER node" in standalone
    assert "fc-cache -f" in runtime
    assert "fc-match -f '%{family}\\n' 'sans-serif:lang=zh-cn'" in runtime
    assert "grep -Eq 'Noto.*CJK'" in runtime
    # 系统包声明只属于 Dockerfile；目标安装传递完整镜像，不依赖宿主字体挂载。
    assert "/usr/share/fonts" not in runtime


@pytest.mark.parametrize("family", ["Noto Sans CJK SC", "DejaVu Sans"])
def test_build_font_diagnostic_uses_the_actual_image_offline(tmp_path, family):
    source = (ADAPTER / "build-image.sh").read_text()
    start = source.index('task_zh_font_family="$(')
    end = source.index('\n\n', start)
    diagnostic = source[start:end]
    helper = source[source.index('task_diagnostic_probe() {'):source.index('\ntask_image_id=')]
    reference = next(line for line in source.splitlines() if line.startswith('task_image_ref='))
    image_id = 'sha256:' + '1' * 64
    fake = tmp_path / "docker"
    fake.write_text('#!/bin/sh\nprintf "%s\\n" "$*" > "$FONT_ARGS"\nprintf "%s\\n" "$FONT_FAMILY"\n')
    fake.chmod(0o755)
    import os
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "FONT_ARGS": str(tmp_path / "args"), "FONT_FAMILY": family}
    result = subprocess.run(["bash", "-eu", "-c", f'task_platform=linux/amd64\ntask_image_tag=fixture\ntask_image_id={image_id}\n' + helper + '\n' + reference + '\n' + diagnostic], env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    args = (tmp_path / "args").read_text()
    assert "run --pull never" in args
    assert f"--network none --entrypoint fc-match {image_id}" in args
    assert "sans-serif:lang=zh-cn" in args
    assert '"chinese_font_family": sys.argv[21]' in source


def test_verification_compose_uses_the_actual_image_id():
    source = (ADAPTER / 'verify-load.sh').read_text()
    start = source.index('task_image_ref=')
    reference = '\n'.join(source[start:].splitlines()[:2])
    image_id = 'sha256:' + '2' * 64
    result = subprocess.run(['bash', '-eu', '-c', f'task_image_tag=fixture\ntask_image_id={image_id}\n' + reference + '\nprintf "%s\\n" "$DSH_IMAGE_TAG"'], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == image_id
