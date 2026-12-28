"""从任意工作目录装载同目录研究工具；不依赖临时 PYTHONPATH。"""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
