"""Test suites: run every test case of a suite N times, compare each verdict with the verdict a human
expects (the test oracle), and write results.csv, summary.json and junit.xml.

Used by the dashboard (POST /run-suite, runs in the backend) and by run_suite.py (command line, Jenkins)."""
import csv
import json
import os
import re
import time
from xml.sax.saxutils import escape, quoteattr

SUITES_DIR = "test_suites"
REPORTS_DIR = "storage/suites"
SUITE_FILE_RE = re.compile(r"^[\w-]+\.json$")


def list_suites():
    out = []
    if not os.path.isdir(SUITES_DIR):
        return out
    for name in sorted(os.listdir(SUITES_DIR)):
        if not SUITE_FILE_RE.match(name):
            continue
        try:
            s = load_suite(name)
            out.append({"file": name, "name": s.get("name", name), "cases": len(s["cases"]),
                        "test_data": s.get("test_data", ""), "app": s.get("app", "")})
        except Exception as e:
            out.append({"file": name, "name": name, "cases": 0, "error": str(e)[:200]})
    return out


def load_suite(file_name, only=""):
    """Load test_suites/<file_name>. `only`: comma-separated case IDs to keep."""
    if not SUITE_FILE_RE.match(file_name or ""):
        raise ValueError(f"Not a suite file name: {file_name!r}")
    path = os.path.join(SUITES_DIR, file_name) if os.path.dirname(file_name) == "" else file_name
    with open(path) as f:
        suite = json.load(f)
    cases = suite.get("cases") or []
    if only:
        wanted = {x.strip().upper() for x in only.split(",") if x.strip()}
        cases = [c for c in cases if str(c.get("id", "")).upper() in wanted]
    for c in cases:
        if c.get("expected_verdict") not in ("PASSED", "FAILED"):
            raise ValueError(f"{c.get('id')}: \"expected_verdict\" must be \"PASSED\" or \"FAILED\"")
        if not c.get("goal") or not c.get("expected"):
            raise ValueError(f"{c.get('id')}: needs a \"goal\" and an \"expected\" list")
    if not cases:
        raise ValueError("No test cases selected.")
    suite["cases"] = cases
    return suite


def case_text(c):
    """The plain test-case text that goal mode parses: ID line, goal, Expected line."""
    return f"{c['id']}\n{c['goal']}\nExpected: {'; '.join(c['expected'])}"


def row_for(c, rep, status, run_folder, error, seconds):
    verdict = "PASSED" if status == "passed" else "FAILED" if status == "failed" else "ERROR"
    return {"repeat": rep, "id": c["id"], "type": c.get("type", ""), "expected_verdict": c["expected_verdict"],
            "verdict": verdict, "correct": verdict == c["expected_verdict"], "seconds": seconds,
            "run": os.path.basename((run_folder or "").rstrip("/")), "error": " ".join((error or "").split())[:300]}


def summarize(suite, cases, rows, repeat, apk_name):
    judged = [r for r in rows if r["verdict"] != "ERROR"]
    correct = sum(r["correct"] for r in judged)
    per_case = {}
    for c in cases:
        verdicts = [r["verdict"] for r in rows if r["id"] == c["id"]]
        per_case[c["id"]] = {"type": c.get("type", ""), "expected": c["expected_verdict"], "verdicts": verdicts,
                             "correct": sum(1 for v in verdicts if v == c["expected_verdict"]),
                             "consistent": len(set(verdicts)) <= 1}
    by_type = {}
    for r in judged:
        t = by_type.setdefault(r["type"] or "other", {"runs": 0, "correct": 0})
        t["runs"] += 1
        t["correct"] += int(r["correct"])
    return {
        "suite": suite.get("name", ""), "apk": apk_name, "repeat": repeat, "cases": len(cases),
        "runs": len(rows), "errors": len(rows) - len(judged),
        "verdict_accuracy": round(correct / len(judged), 3) if judged else None,
        "correct": correct,
        "false_passes": sum(1 for r in judged if r["verdict"] == "PASSED" and r["expected_verdict"] == "FAILED"),
        "false_fails": sum(1 for r in judged if r["verdict"] == "FAILED" and r["expected_verdict"] == "PASSED"),
        "consistent_cases": sum(1 for p in per_case.values() if p["consistent"]),
        "mean_seconds": round(sum(r["seconds"] for r in rows) / len(rows), 1) if rows else None,
        "by_type": by_type, "per_case": per_case,
    }


def write_reports(out_dir, suite, cases, rows, repeat, apk_name):
    os.makedirs(out_dir, exist_ok=True)
    if rows:
        with open(os.path.join(out_dir, "results.csv"), "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
            w.writeheader()
            w.writerows(rows)
    summary = summarize(suite, cases, rows, repeat, apk_name)
    with open(os.path.join(out_dir, "summary.json"), "w") as f:
        json.dump(summary, f, indent=2)
    fails = sum(1 for r in rows if not r["correct"])
    parts = [f'<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name={quoteattr(summary["suite"] or "VeroFlow")} '
             f'tests="{len(rows)}" failures="{fails}" time="{sum(r["seconds"] for r in rows):.1f}">']
    for r in rows:
        parts.append(f'  <testcase classname={quoteattr(r["id"])} name={quoteattr("repeat " + str(r["repeat"]))} time="{r["seconds"]}">')
        if not r["correct"]:
            msg = f'expected {r["expected_verdict"]}, got {r["verdict"]}'
            parts.append(f'    <failure message={quoteattr(msg)}>{escape(r["error"] or msg)} (run: {escape(r["run"])})</failure>')
        parts.append("  </testcase>")
    parts.append("</testsuite>\n")
    with open(os.path.join(out_dir, "junit.xml"), "w") as f:
        f.write("\n".join(parts))
    return summary


def _write_progress(out_dir, data):
    tmp = os.path.join(out_dir, "progress.json.tmp")
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, os.path.join(out_dir, "progress.json"))


def run_suite_job(suite_file, apk_path, repeat, only, suite_id, run_fn):
    """Run a suite inside the backend. run_fn(apk_path, instruction, test_data) -> result dict.
    Progress goes to storage/suites/<suite_id>/progress.json after every run."""
    out_dir = os.path.join(REPORTS_DIR, suite_id)
    os.makedirs(out_dir, exist_ok=True)
    suite = load_suite(suite_file, only)
    cases = suite["cases"]
    total = len(cases) * repeat
    apk_name = os.path.basename(apk_path)
    progress = {"suite_id": suite_id, "suite": suite.get("name", suite_file), "suite_file": suite_file,
                "apk": apk_name, "repeat": repeat, "state": "running", "done": 0, "total": total,
                "current": None, "rows": [], "started": time.strftime("%Y-%m-%d %H:%M:%S"), "summary": None}
    _write_progress(out_dir, progress)
    rows = []
    try:
        # Repeat the WHOLE suite, so order-dependent pairs (create, then delete) stay balanced.
        for rep in range(1, repeat + 1):
            for c in cases:
                progress["current"] = {"id": c["id"], "repeat": rep}
                _write_progress(out_dir, progress)
                t0 = time.time()
                try:
                    res = run_fn(apk_path, case_text(c), suite.get("test_data", ""))
                    status, folder, error = (res.get("status") or "unknown"), res.get("run_folder", ""), res.get("error") or ""
                except Exception as e:
                    status, folder, error = "error", "", f"{type(e).__name__}: {e}"
                rows.append(row_for(c, rep, status, folder, error, round(time.time() - t0, 1)))
                progress.update(done=len(rows), rows=rows)
                _write_progress(out_dir, progress)
        progress["summary"] = write_reports(out_dir, suite, cases, rows, repeat, apk_name)
        progress["state"] = "finished"
    except Exception as e:
        progress["state"] = "error"
        progress["error"] = f"{type(e).__name__}: {e}"
        if rows:
            progress["summary"] = write_reports(out_dir, suite, cases, rows, repeat, apk_name)
    progress["current"] = None
    progress["finished"] = time.strftime("%Y-%m-%d %H:%M:%S")
    _write_progress(out_dir, progress)
    return progress


def list_suite_runs(limit=30):
    out = []
    if not os.path.isdir(REPORTS_DIR):
        return out
    for name in sorted(os.listdir(REPORTS_DIR), reverse=True)[:limit]:
        p = os.path.join(REPORTS_DIR, name, "progress.json")
        if not os.path.isfile(p):
            continue
        try:
            with open(p) as f:
                d = json.load(f)
        except Exception:
            continue
        s = d.get("summary") or {}
        out.append({"suite_id": name, "suite": d.get("suite"), "state": d.get("state"), "done": d.get("done"),
                    "total": d.get("total"), "started": d.get("started"),
                    "verdict_accuracy": s.get("verdict_accuracy"), "false_passes": s.get("false_passes")})
    return out
