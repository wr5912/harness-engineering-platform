"""标准镜像构建沿用已生效代理，并选择能实际访问宿主代理的网络。"""
import os
from pathlib import Path
import subprocess

import pytest


SCRIPT = Path(__file__).with_name("build-image.sh")


@pytest.mark.parametrize("proxies,expected", [
    ({}, "default"),
    ({"http_proxy": "http://127.0.0.1:7897"}, "host"),
    ({"HTTPS_PROXY": "http://localhost:7897"}, "host"),
    ({"https_proxy": "http://[::1]:7897"}, "host"),
    ({"HTTP_PROXY": "http://127.4.3.2:7897"}, "host"),
    ({"https_proxy": "http://10.0.1.2:7897"}, "default"),
    ({"HTTPS_PROXY": "http://127.example:7897"}, "default"),
    ({"HTTP_PROXY": ""}, "default"),
])
def test_build_network_uses_actual_proxy_address(proxies, expected):
    source = SCRIPT.read_text()
    selection = source[source.index('if [[ -z "$task_build_network" ]]'):source.index("for task_command in git docker;")]
    env = {key: value for key, value in os.environ.items() if key.lower() not in {"http_proxy", "https_proxy"}}
    env.update(proxies)
    node = os.environ["HEP_NODE"]
    result = subprocess.run(["bash", "-eu", "-c", 'task_node="$1"\ntask_build_network=""\n' + selection + '\nprintf "%s" "$task_build_network"', "test-build-network", node], env=env, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout == expected


def test_explicit_host_network_is_preserved():
    source = SCRIPT.read_text()
    selection = source[source.index('if [[ -z "$task_build_network" ]]'):source.index("for task_command in git docker;")]
    result = subprocess.run(["bash", "-eu", "-c", 'task_node=/nonexistent\ntask_build_network=host\n' + selection + '\nprintf "%s" "$task_build_network"'], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout == "host"
