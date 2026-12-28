"""真实慢启动子进程必须收到全部输入，且轮询继续排空输出。"""
import pytest

import hashlib
from pathlib import Path
import sys


sys.path.insert(0, str(Path(__file__).resolve().parent))
from scenario_analysis import run_cancellable_process


class TestCancellableProcessInput:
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
