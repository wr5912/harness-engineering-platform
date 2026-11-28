"""真实慢启动子进程必须收到全部输入，且轮询继续排空输出。"""
import pytest

import hashlib
from pathlib import Path
import subprocess
import sys


sys.path.insert(0, str(Path(__file__).resolve().parent))
from scenario_analysis import run_cancellable_process


class TestCancellableProcessInput:
    def test_startup_work_budget_starts_after_admission(self):
        program = ("import sys,time;time.sleep(.6);"
                   "print('dsh-dev startup stage: prepare', file=sys.stderr, flush=True);"
                   "time.sleep(.45);print('ready')")
        result = run_cancellable_process([sys.executable, "-c", program], timeout=.8, startup_queue_seconds=3)
        assert result.returncode == 0
        assert result.stdout == "ready\n"

    @pytest.mark.parametrize(("stage", "queue", "work", "expected"), [
        ("host-startup-lock", .5, 3, .5),
        ("prepare", 3, .5, .5),
    ])
    def test_startup_budget_retains_last_phase_on_timeout(self, stage, queue, work, expected):
        program = ("import sys,time;"
                   "print('dsh-dev startup stage: '+sys.argv[1], file=sys.stderr, flush=True);time.sleep(20)")
        with pytest.raises(subprocess.TimeoutExpired) as failure:
            run_cancellable_process([sys.executable, "-c", program, stage], timeout=work, startup_queue_seconds=queue)
        assert failure.value.timeout == expected
        assert failure.value.stderr == f"dsh-dev startup stage: {stage}\n".encode()

    def test_large_input_survives_polling_during_slow_start(self):
        payload = "完整评测输入\n" * 32768
        polls = []
        program = (
            "import hashlib,sys,time;time.sleep(.5);"
            "sys.stdout.write('x'*131072);sys.stdout.flush();"
            "print(hashlib.sha256(sys.stdin.buffer.read()).hexdigest())"
        )
        result = run_cancellable_process(
            [sys.executable, "-c", program], input_text=payload, timeout=5,
            on_poll=lambda: polls.append(True),
        )
        assert (result.returncode) == (0), result.stderr
        assert (result.stdout) == ("x" * 131072 + hashlib.sha256(payload.encode()).hexdigest() + "\n")
        assert (len(polls)) >= (3)

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_empty_input_reaches_eof_with_and_without_polling(self, case_index_1):
        for payload in (None, ''):
            callback = tuple((None, lambda : None))[case_index_1]
            result = run_cancellable_process([sys.executable, '-c', 'import sys;print(repr(sys.stdin.read()))'], input_text=payload, timeout=5, on_poll=callback)
            assert (result.returncode, result.stdout, result.stderr) == (0, "''\n", '')
