"""标准 Runtime 的中文字体随镜像交付；实际字体/渲染结果由新镜像验收。"""
from pathlib import Path
import subprocess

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


def test_verification_compose_uses_the_actual_image_id():
    source = (ADAPTER / 'verify-load.sh').read_text()
    start = source.index('task_image_ref=')
    reference = '\n'.join(source[start:].splitlines()[:2])
    image_id = 'sha256:' + '2' * 64
    result = subprocess.run(['bash', '-eu', '-c', f'task_image_tag=fixture\ntask_image_id={image_id}\n' + reference + '\nprintf "%s\\n" "$DSH_IMAGE_TAG"'], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == image_id
