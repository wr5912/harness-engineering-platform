"""当前业务 Git 来源与独立数据根的评测夹具。"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def isolated_environment():
    previous = dict(os.environ)
    selected = {key: previous[key] for key in ("HEP_NODE", "HARNESS_NODE", "HEP_PYTHON", "HARNESS_PYTHON", "HEP_PNPM", "HARNESS_DSH_ENTRY", "HEP_DSH", "HEP_LFX_PYTHON") if key in previous}
    with tempfile.TemporaryDirectory(prefix="evaluation-test-home-") as home:
        home_path = Path(home)
        service_root = home_path / "platform-service"
        service_root.mkdir()
        # 使用真实 CLI，并在没有现场配置的临时服务根中解析模型与存储。
        (service_root / "platform").symlink_to(ROOT / "platform", target_is_directory=True)
        for key in tuple(os.environ):
            if key.startswith(("HEP_", "HARNESS_", "DSH_", "XDG_")) or re.search(r"(?:_API_KEY|_TOKEN)$", key):
                os.environ.pop(key)
        os.environ.update(selected)
        os.environ.update(HOME=home, HARNESS_PROGRAM_ROOT=str(ROOT),
                          HARNESS_MANAGER_DSH_HOME=str(home_path / "manager"),
                          HARNESS_PLATFORM_SERVICE_ROOT=str(service_root))
        try:
            yield
        finally:
            os.environ.clear()
            os.environ.update(previous)


def git(root: Path, *arguments: str) -> str:
    result = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", *arguments], cwd=root, text=True, capture_output=True, check=True)
    return result.stdout.strip()


def create_business_agent(root: Path, agent_id: str = "example-agent", evaluation: str | None = None) -> Path:
    business = root / "business-agents"
    agent = business / "agents" / agent_id
    for path in ("dsh/workspace", f"dsh/presets/{agent_id}", "dsh/managed"):
        (agent / path).mkdir(parents=True, exist_ok=True)
    (agent / "harness.yaml").write_text(f'''schema_version: '1.0'
agent: {{id: {agent_id}, name: 固定评测助手}}
loadable_assets:
  workspace: dsh/workspace
  preset_root: dsh/presets
  managed_root: dsh/managed
  preset_id: {agent_id}
  preset_file: {agent_id}/agent.cordis.yml
  profile_patch: dsh/managed/base.patch.yml
credential_environment_keys: []
''')
    (agent / "dsh/workspace/AGENTS.md").write_text("# 固定测试角色\n\n只核对固定示例资料。\n")
    (agent / "dsh/workspace/.env").write_bytes((ROOT / "runtime/adapters/dsh-container/verification-home-controls/locked-bootstrap.env").read_bytes())
    (agent / f"dsh/presets/{agent_id}/agent.cordis.yml").write_text("[]\n")
    (agent / "dsh/managed/base.patch.yml").write_text("[]\n")
    (agent / "evaluation.md").write_text(evaluation or "# 评测\n\n## 固定场景\n\n#### U-EXAMPLE-001 固定输入\n\n**用户输入**\n\n> 最小输入。\n\n**预期**\n\n观察与输入一致。\n")
    (business / "manifest.yaml").write_text(f"schema_version: 1\nagents:\n- {{agent_id: {agent_id}, path: agents/{agent_id}, status: active, evaluation_path: agents/{agent_id}/evaluation.md}}\n")
    (root / "config").mkdir(exist_ok=True)
    (root / "config/repositories.json").write_text(json.dumps({"schemaVersion": 1, "repositories": [{"id": "business-agents", "path": str(business)}]}))
    if not (business / ".git").exists():
        git(business, "init", "-b", "main")
        git(business, "config", "user.name", "Fixture")
        git(business, "config", "user.email", "fixture@example.invalid")
    git(business, "add", ".")
    git(business, "commit", "--allow-empty", "-m", "固定业务测试来源")
    os.environ.update(HARNESS_ASSET_ROOT=str(root), HARNESS_BUSINESS_AGENTS_ROOT=str(business))
    return agent
