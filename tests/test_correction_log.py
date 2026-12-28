"""AI 纠错记录的字段约束、去重、安全拒绝与写入失败行为。"""

from __future__ import annotations
import pytest
import re

import json
import shutil
import subprocess
import sys
import tempfile

from datetime import datetime
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / ".agents" / "skills" / "ai-correction-log" / "scripts" / "record_correction.py"
LOG_DIR = "AI纠错记录"


def valid_record(**overrides: object) -> dict:
    record = {
        "时间": "2026-09-17 10:30",
        "原提问要点": "新增输入时同步更新对应场景预置文档",
        "AI错误要点": "补充预置落到独立文件，未并入 flt.md；ins.md 未登记映射",
        "我的纠正要点": "补充输入必须同时更新对应场景预置文件并登记映射",
        "AI反思": "把生成物归属当成绕开理由，未先修生成逻辑",
        "根因": "未先解决脚本覆盖风险就选择绕行，并把无需新分支误当成无需登记",
        "改进方法": "新增内容先判定目标文件是否由脚本生成，若是先改生成逻辑再写内容",
        "标签": ["遗漏约束", "资产结构"],
    }
    record.update(overrides)
    return record


def run_record(repo: Path, record: dict | str, *extra: str, script: Path = SCRIPT, use_stdin: bool = False):
    payload = record if isinstance(record, str) else json.dumps(record, ensure_ascii=False)
    base = [sys.executable, str(script), "--repo", str(repo), *extra]
    if use_stdin:
        return subprocess.run(
            [*base, "--file", "-"], input=payload, text=True, capture_output=True, cwd=ROOT, check=False, timeout=60
        )
    return subprocess.run(
        [*base, "--json", payload], text=True, capture_output=True, cwd=ROOT, check=False, timeout=60
    )


def day_lines(repo: Path, day: str = "2026-09-17") -> list[dict]:
    path = repo / LOG_DIR / f"{day}.jsonl"
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


class TestCorrectionLog:
    def test_append_creates_day_file_with_fixed_fields(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            completed = run_record(repo, valid_record())
            assert (completed.returncode) == (0), completed.stderr
            summary = json.loads(completed.stdout)
            assert (summary["status"]) == ("appended")
            path = repo / LOG_DIR / "2026-09-17.jsonl"
            assert (path.is_file())
            lines = path.read_text(encoding="utf-8").splitlines()
            assert (len(lines)) == (1)
            row = json.loads(lines[0])
            assert (list(row)) == (["时间", "原提问要点", "AI错误要点", "我的纠正要点", "AI反思", "根因", "改进方法", "标签"])
            assert (row["标签"]) == (["遗漏约束", "资产结构"])

    def test_stdin_input_and_time_override(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            completed = run_record(repo, valid_record(), "--time", "2026-09-18 09:05", use_stdin=True)
            assert (completed.returncode) == (0), completed.stderr
            assert ((repo / LOG_DIR / "2026-09-18.jsonl").is_file())

    def test_time_is_auto_filled_when_omitted(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            record = valid_record()
            del record["时间"]
            completed = run_record(repo, record)
            assert (completed.returncode) == (0), completed.stderr
            day = datetime.now().strftime("%Y-%m-%d")
            path = repo / LOG_DIR / f"{day}.jsonl"
            assert (path.is_file()), completed.stderr
            row = json.loads(path.read_text(encoding="utf-8").splitlines()[0])
            assert re.search(r"^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$", row["时间"])

    def test_same_correction_is_written_once_per_day(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            assert (run_record(repo, valid_record()).returncode) == (0)
            second = run_record(repo, valid_record(时间="2026-09-17 11:00"))
            assert (second.returncode) == (0), second.stderr
            assert (json.loads(second.stdout)["status"]) == ("skipped-duplicate")
            assert (len(day_lines(repo))) == (1)

    def test_distinct_corrections_append_to_same_day_file(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            assert (run_record(repo, valid_record()).returncode) == (0)
            other = valid_record(**{"AI错误要点": "另一处错误点", "我的纠正要点": "另一条修正要求"})
            assert (run_record(repo, other).returncode) == (0)
            assert (len(day_lines(repo))) == (2)

    def test_missing_required_field_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            record = valid_record()
            del record["根因"]
            completed = run_record(repo, record)
            assert (completed.returncode) == (2)
            assert ("缺少必填字段") in (completed.stderr)
            assert not ((repo / LOG_DIR).exists())

    def test_extra_field_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            completed = run_record(repo, valid_record(备注="多余"))
            assert (completed.returncode) == (2)
            assert ("字段不膨胀") in (completed.stderr)

    def test_overlong_value_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            completed = run_record(repo, valid_record(**{"AI错误要点": "错" * 201}))
            assert (completed.returncode) == (2)
            assert ("超过 200 字上限") in (completed.stderr)

    def test_placeholder_and_multiline_values_are_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            assert (run_record(repo, valid_record(根因="N/A")).returncode) == (2)
            completed = run_record(repo, valid_record(**{"AI反思": "第一行\n第二行"}))
            assert (completed.returncode) == (2)
            assert ("压成一行") in (completed.stderr)

    def test_invalid_time_is_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            completed = run_record(repo, valid_record(时间="2026/09/17 10:30"))
            assert (completed.returncode) == (2)
            assert ("YYYY-MM-DD HH:MM") in (completed.stderr)

    def test_labels_are_optional_and_capped(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            record = valid_record()
            del record["标签"]
            assert (run_record(repo, record).returncode) == (0)
            assert ("标签") not in (day_lines(repo)[0])
            too_many = valid_record(标签=[f"t{index}" for index in range(6)])
            completed = run_record(repo, too_many)
            assert (completed.returncode) == (2)
            assert ("标签最多 5 个") in (completed.stderr)

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_likely_secret_is_rejected_without_writing(self, case_index_1) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            cases = (valid_record(**{'AI错误要点': '把 api_key: abcdef1234567890 写进了回复'}), valid_record(**{'我的纠正要点': 'Authorization: Bearer abcdefghijklmnop1234'}), valid_record(**{'改进方法': '不要回显 https://user:passw0rd@example.com/path'}))
            (index, record) = tuple(enumerate(cases))[case_index_1]
            completed = run_record(repo, record)
            assert completed.returncode == 3, completed.stdout
            assert '疑似敏感信息' in completed.stderr
            assert 'abcdef1234567890' not in completed.stderr
            assert not (repo / LOG_DIR).exists()

    def test_corrupt_day_file_is_reported_not_silently_appended(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            path = repo / LOG_DIR / "2026-09-17.jsonl"
            path.parent.mkdir(parents=True)
            path.write_text("{not json}\n", encoding="utf-8")
            completed = run_record(repo, valid_record())
            assert (completed.returncode) == (4)
            assert ("不是合法 JSON") in (completed.stderr)
            assert (path.read_text(encoding="utf-8")) == ("{not json}\n")

    def test_write_failure_is_reported(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            repo = Path(temp)
            (repo / LOG_DIR / "2026-09-17.jsonl").mkdir(parents=True)
            completed = run_record(repo, valid_record())
            assert (completed.returncode) == (4)
            assert ("记录路径被目录或链接占用") in (completed.stderr)

    def test_repo_root_is_inferred_from_script_location(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            installed = Path(temp) / "repo" / ".agents" / "skills" / "ai-correction-log" / "scripts"
            installed.mkdir(parents=True)
            script = installed / "record_correction.py"
            shutil.copy2(SCRIPT, script)
            completed = subprocess.run(
                [sys.executable, str(script), "--json", json.dumps(valid_record(), ensure_ascii=False)],
                text=True,
                capture_output=True,
                cwd=temp,
                check=False,
                timeout=60,
            )
            assert (completed.returncode) == (0), completed.stderr
            assert ((Path(temp) / "repo" / LOG_DIR / "2026-09-17.jsonl").is_file())
