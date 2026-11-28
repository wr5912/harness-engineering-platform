"""真实进程信号覆盖评测取消；外部实例边界使用隔离目录，不操作业务容器。"""
import pytest

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time



ADAPTER = Path(__file__).resolve().parent
PROBE = r'''
import importlib.util,json,os,signal,sys,time,types
from importlib.machinery import SourceFileLoader
from pathlib import Path
spec=importlib.util.spec_from_loader("evaluation",SourceFileLoader("evaluation",sys.argv[1]))
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base=Path(sys.argv[2]); mode=sys.argv[3]
os.environ.pop("DSH_EVAL_DSH_DEV",None)
signal.signal(signal.SIGTERM,m.request_cancellation)
agent=base/"business-agents/agents/basic"; run_id="run-11111111-1111-4111-8111-111111111111"; run=base/"evolution/runs"/run_id
cases=[{"case_id":"U-BASIC-001","inputs":["查询基础状态"],"expected_behavior":"展示基础状态"}]
contract={"source_kind":"business","source_id":"business:basic","agent_id":"basic","experiment_id":"basic","experiment_root":str(agent),"image":{"build_fingerprint":"fixture"}}
def initialize(*args, **kwargs):
    run.mkdir(parents=True)
    locked={"evaluation_cases":cases,"judge_contract":{"model_route":{"provider":"fixture","model":"fixture"}}}
    if binding:=kwargs.get("instance_runtime"):
        locked["runtime_image"]=binding["image"]
        locked["evaluation_instance"]={key:value for key,value in binding.items() if key!="image"}
    (run/"inputs.lock.json").write_text(json.dumps(locked))
    (run/"run.yaml").write_text("status: running\n")
    if mode=="initialize":
        (base/"ready").write_text("initializing")
        time.sleep(.3)
    return run_id
def start(*args):
    if mode.startswith("starting-"):
        (base/"ready").write_text("starting")
        program="import os,time;from pathlib import Path;Path("+repr(str(base/"startup.pid"))+").write_text(str(os.getpid()));time.sleep(60)"
        return m.run_process([sys.executable,"-c",program],timeout=70)
    (base/"instance-started").write_text("yes")
    return {"image_build_fingerprint":"fixture","image_tag":"fixture","image_id":"fixture","image_ref":"fixture","platform":"fixture","workspace_path":"/work/project"}
def instance_absent(name,*,repo):
    assert repo==base
    (base/"absence-checked").write_text(name)
    return mode=="starting-absent"
def driver(*args):
    assert args[3]["workspace_path"]=="/work/project"
    program="import os,time,sys,subprocess;from pathlib import Path;child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']);Path("+repr(str(base/"descendant.pid"))+").write_text(str(child.pid));Path("+repr(str(base/"driver.pid"))+").write_text(str(os.getpid()));time.sleep(60)"
    (base/"ready").write_text("driver")
    return m.run_process([sys.executable,"-c",program],timeout=70)
def stop(*args):
    (base/"cleanup-started").write_text("yes")
    time.sleep(.1)
    (base/"stopped").write_text("yes")
    return mode!="stop-failed"
def record(run_id,case_id,result): (run/"recorded.json").write_text(json.dumps(result))
def finalize(run_id,status): (run/"run.yaml").write_text("status: "+status+"\n")
g=m.execute.__globals__
catalog = {
    "case_ids": [cases[0]["case_id"]],
    "catalog": [{"case_id": cases[0]["case_id"], "fast": True}],
    "cases": {cases[0]["case_id"]: cases[0]},
}
def existing_identity(*_args):
    return {
        "instance_name": "existing",
        "instance_owned": False,
        "asset_status": {"current_digest": "sha256:" + "a" * 64},
        "generation": {"id": "b" * 64, "started_at": "2026-11-27T00:00:00Z"},
        "business_control": {
            "source_digest": "sha256:" + "a" * 64,
            "runtime_generation": "fixture-1",
            "identity_mode": "development",
            "access_mode": "anonymous",
        },
        "image_build_fingerprint": "sha256:" + "c" * 64,
        "image_tag": "fixture",
        "image_id": "sha256:" + "d" * 64,
        "image_ref": "sha256:" + "d" * 64,
        "platform": "linux/amd64",
        "workspace_path": "/work/project",
    }
g.update(
    REPO=base, runs_root=lambda repo: repo / "evolution/runs",
    selected_workspace_image=lambda *_: {}, resolve=lambda *a, **kw: contract,
    load_evaluation=lambda _path: catalog, dry_run_payload=lambda *a, **kw: {"missing_env_names": []},
    initialize_run=initialize, authentication_url=lambda *a: "http://127.0.0.1:1/",
    start_instance=start, run_driver=driver, stop_instance=stop, record_trial=record,
    instance_proven_absent=instance_absent,
    finalize_run=finalize, existing_instance_identity=existing_identity,
)
raise SystemExit(m.execute(types.SimpleNamespace(source="business:basic",case=[],mode="fast",executor="api",review="none",compare_to=None,dry_run=False,model=None,timeout_seconds=30,instance_name="existing" if mode=="existing" else None)))
'''


def alive(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().split()
        return fields[2] != "Z"
    except FileNotFoundError:
        return False


class TestEvaluationCancellation:
    @pytest.fixture(autouse=True)
    def cleanup_request(self, request):
        self.pytest_request = request

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_invalid_and_expired_deadlines_stop_before_source_or_runtime_access(self, case_index_1):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (deadline, cancelled) = tuple((('invalid', False), ('2020-01-01T00:00:00Z', True)))[case_index_1]
            completed = subprocess.run([sys.executable, str(ADAPTER / 'dsh-eval'), '--repo', str(root), '--source', 'business:basic'], env={**os.environ, 'HARNESS_EVAL_DEADLINE_AT': deadline}, capture_output=True, text=True, timeout=10)
            assert completed.returncode == 2, completed.stderr
            assert json.loads(completed.stdout).get('cancelled', False) == cancelled
            assert not (root / 'evolution').exists()

    def test_preflight_failure_never_claims_existing_instance_stopped(self):
        completed = subprocess.run([
            sys.executable, str(ADAPTER / "dsh-eval"), "--source", "business:basic",
            "--instance-name", "existing",
        ], env={**os.environ, "HARNESS_EVAL_DEADLINE_AT": "invalid"}, capture_output=True, text=True, timeout=10)
        assert (completed.returncode) == (2), completed.stderr
        result = json.loads(completed.stdout)
        assert not (result["instance_stopped"])
        assert not (result["instance_owned"])
        assert (result["cleanup_complete"])

    def probe(self, mode):
        temporary = tempfile.TemporaryDirectory(prefix="dsh-eval-cancel-test-")
        self.pytest_request.addfinalizer(temporary.cleanup)
        base = Path(temporary.name)
        script = base / "probe.py"
        script.write_text(PROBE)
        process = subprocess.Popen([sys.executable, str(script), str(ADAPTER / "dsh-eval"), str(base), mode],
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.pytest_request.addfinalizer(lambda: process.kill() if process.poll() is None else None)
        deadline = time.monotonic() + 5
        while not (base / "ready").exists():
            if process.poll() is not None:
                pytest.fail(process.communicate()[1])
            assert (time.monotonic()) < (deadline)
            time.sleep(.01)
        if mode != "initialize":
            pid_file = base / ("startup.pid" if mode.startswith("starting-") else "driver.pid")
            while not pid_file.exists() or not pid_file.read_text():
                assert (time.monotonic()) < (deadline)
                time.sleep(.01)
        process.send_signal(signal.SIGTERM)
        if mode not in ("initialize", "existing", "starting-absent"):
            while not (base / "cleanup-started").exists():
                assert (time.monotonic()) < (deadline)
                time.sleep(.01)
            process.send_signal(signal.SIGTERM)
        stdout, stderr = process.communicate(timeout=10)
        assert (process.returncode) == (2), stderr
        return base, json.loads(stdout)

    def test_sigterm_stops_driver_then_seals_cancelled_run(self):
        base, result = self.probe("driver")
        assert ((base / "stopped").exists())
        assert not (alive(int((base / "driver.pid").read_text())))
        assert not (alive(int((base / "descendant.pid").read_text())))
        assert ((base / "evolution/runs/run-11111111-1111-4111-8111-111111111111/run.yaml").read_text()) == ("status: cancelled\n")
        assert (result["cancelled"])
        assert (result["instance_stopped"])

    def test_cancel_existing_instance_cleans_driver_without_stopping_instance(self):
        base, result = self.probe("existing")
        assert not ((base / "instance-started").exists())
        assert not ((base / "stopped").exists())
        assert not (alive(int((base / "driver.pid").read_text())))
        assert not (alive(int((base / "descendant.pid").read_text())))
        assert (result["cancelled"])
        assert not (result["instance_stopped"])
        assert not (result["instance_owned"])
        assert (result["cleanup_complete"])
        execution = json.loads((base / "evolution/runs/run-11111111-1111-4111-8111-111111111111/execution.json").read_text())
        assert (execution["status"]) == ("cancelled")
        assert not (execution["instance_owned"])
        assert (execution["cleanup_complete"])

    def test_cancel_during_run_initialization_preserves_id_and_never_starts_instance(self):
        base, result = self.probe("initialize")
        assert not ((base / "instance-started").exists())
        assert (result["run_id"]) == ("run-11111111-1111-4111-8111-111111111111")
        assert (result["cancelled"])
        assert ((base / "evolution/runs/run-11111111-1111-4111-8111-111111111111/run.yaml").read_text()) == ("status: cancelled\n")

    @pytest.mark.parametrize("state", ["absent", "registered"])
    def test_cancel_during_unconfirmed_start_stops_only_when_absence_not_proven(self, state):
        base, result = self.probe(f"starting-{state}")
        assert not (base / "instance-started").exists()
        assert not alive(int((base / "startup.pid").read_text()))
        assert (base / "absence-checked").read_text().startswith("basic-eval-")
        assert (base / "stopped").exists() == (state == "registered")
        assert result["instance_owned"] and result["instance_stopped"] and result["cleanup_complete"]
        assert result["cancelled"]
        execution = json.loads((base / "evolution/runs/run-11111111-1111-4111-8111-111111111111/execution.json").read_text())
        assert execution["status"] == "cancelled"
        assert execution["failure_reason"] == "evaluation-interrupted"

    def test_unconfirmed_instance_stop_is_failed_not_successful_cancel(self):
        base, result = self.probe("stop-failed")
        assert not (result["instance_stopped"])
        assert not (result["cleanup_complete"])
        assert ((base / "evolution/runs/run-11111111-1111-4111-8111-111111111111/run.yaml").read_text()) == ("status: failed\n")
