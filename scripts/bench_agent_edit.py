"""Exercise native model transport, staged edits and all three gates on a synthetic project."""
import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

SOURCE = "def daytime_limit() -> int:\n    return 12\n\ndef evening_limit() -> int:\n    return 12\n"
EXPECTED = SOURCE.replace("evening_limit() -> int:\n    return 12", "evening_limit() -> int:\n    return 19")
TEST = """import unittest
from limits import daytime_limit, evening_limit

class Limits(unittest.TestCase):
    def test_values(self):
        self.assertEqual((daytime_limit(), evening_limit()), (12, 19))
"""


def run(root, profile, model):
    from contract import WorkOrder
    from engine import WorkOrderStateMachine
    from service.runner import build_adapter, RunnerOpts

    project = root / "project"
    project.mkdir(parents=True)
    target = project / "limits.py"
    target.write_text(SOURCE, encoding="utf8")
    (project / "test_limits.py").write_text(TEST, encoding="utf8")
    order = WorkOrder("check", "只把 evening_limit 的返回值改为 19，保持 daytime_limit 的行为。",
                      str(project), target.name, "test_limits.py")
    adapter = build_adapter(RunnerOpts(adapter=profile, model=model))
    started = time.monotonic()
    result = WorkOrderStateMachine(adapter, order, staging_root=str(root / "stage"),
                                   runlog_dir=str(root / "logs"), commit=False, verbose=False).run()
    staged = Path(result.staging) / target.name
    exact = staged.is_file() and staged.read_text(encoding="utf8") == EXPECTED
    original = target.read_text(encoding="utf8") == SOURCE
    gates = [(g["gate"], g["ok"]) for g in order.gate_results]
    accepted = [("gate_syntax", True), ("gate_type", True), ("gate_test", True)]
    return dict(model=model, passed=result.status == "done" and gates[-3:] == accepted and exact and original,
                status=result.status, seconds=round(time.monotonic()-started, 2), exact=exact, original=original,
                gates=gates, questions=[q[:800] for q in order.questions], error=result.error[:350])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("models", nargs="+", metavar="PROFILE=MODEL")
    args = parser.parse_args()
    pairs = [item.partition("=") for item in args.models]
    if any(not profile or not model for profile, _, model in pairs):
        parser.error("pass each model as PROFILE=MODEL")
    with tempfile.TemporaryDirectory(prefix="anvil-live-edit-", ignore_cleanup_errors=True) as tmp:
        root = Path(tmp)
        os.environ["LOCAL_IDE_RUNTIME"] = str(root / "runtime")
        from anvil import configure
        configure()
        from core.paths import ensure_core_on_path
        ensure_core_on_path()
        passed = True
        for i, (profile, _, model) in enumerate(pairs):
            row = run(root / str(i), profile, model)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            passed = passed and row["passed"]
        sys.exit(0 if passed else 1)
