#!/usr/bin/env python3
"""Run a VeroFlow test suite from the command line (used by Jenkins).

Runs every case of test_suites/<suite> N times through the backend API, then writes the same reports as the
dashboard (storage/suites/<suite_id>/: results.csv, summary.json, junit.xml, progress.json).
Exit code 0 = every verdict matched the expected verdict, 1 = at least one did not, 2 = could not run.

Run from the backend folder:
  python3 run_suite.py --suite habitica.json --apk ~/Downloads/habitica.apk --repeat 3
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from pipeline import suite_runner


def upload_apk(api, apk_path):
    boundary = uuid.uuid4().hex
    with open(apk_path, "rb") as f:
        data = f.read()
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{os.path.basename(apk_path)}\"\r\n"
            f"Content-Type: application/vnd.android.package-archive\r\n\r\n").encode() + data + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(f"{api}/upload-apk", data=body, method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return json.loads(r.read().decode())["path"]


def api_runner(api, timeout):
    def run(apk_path, instruction, test_data):
        body = urllib.parse.urlencode({"apk_path": apk_path, "instruction": instruction, "test_data": test_data}).encode()
        req = urllib.request.Request(f"{api}/run-test", data=body, method="POST",
                                     headers={"Content-Type": "application/x-www-form-urlencoded"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            return {"status": "error", "error": f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}"}
    return run


def main():
    ap = argparse.ArgumentParser(description="Run a VeroFlow test suite and measure verdict accuracy.")
    ap.add_argument("--suite", required=True, help="suite file name in test_suites/, e.g. habitica.json")
    ap.add_argument("--apk", required=True, help="APK to test")
    ap.add_argument("--repeat", type=int, default=1, help="runs per test case (default 1)")
    ap.add_argument("--only", default="", help="comma-separated case IDs (default: all)")
    ap.add_argument("--api", default=os.environ.get("VEROFLOW_API", "http://127.0.0.1:8000"), help="backend URL")
    ap.add_argument("--timeout", type=int, default=900, help="seconds per run (default 900)")
    a = ap.parse_args()

    suite_file = os.path.basename(a.suite)
    try:
        suite = suite_runner.load_suite(suite_file, a.only)
    except Exception as e:
        print(f"Cannot load suite: {e}"); sys.exit(2)
    apk_file = os.path.expanduser(a.apk)
    if not os.path.isfile(apk_file):
        print(f"APK not found: {apk_file}"); sys.exit(2)
    try:
        apk_path = upload_apk(a.api, apk_file)
    except Exception as e:
        print(f"Could not reach the VeroFlow backend at {a.api} ({e}). Start it first (./start_backend.sh)."); sys.exit(2)

    suite_id = "suite_" + time.strftime("%Y%m%d_%H%M%S")
    n = len(suite["cases"]) * a.repeat
    print(f"Suite: {suite.get('name', suite_file)} | {len(suite['cases'])} cases x {a.repeat} = {n} runs")
    print(f"Reports: {suite_runner.REPORTS_DIR}/{suite_id}\n", flush=True)

    base_run = api_runner(a.api, a.timeout)

    def run_and_print(apk, text, td):
        res = base_run(apk, text, td)
        case_id = text.splitlines()[0]
        print(f"  {case_id:<8} -> {(res.get('status') or 'error').upper():<7} {os.path.basename(res.get('run_folder') or '')}", flush=True)
        return res

    prog = suite_runner.run_suite_job(suite_file, apk_path, a.repeat, a.only, suite_id, run_and_print)
    s = prog.get("summary") or {}
    if prog.get("state") != "finished" or not s:
        print(f"\nSuite did not finish: {prog.get('error', 'unknown error')}"); sys.exit(2)
    acc = s.get("verdict_accuracy")
    print(f"\nVerdict accuracy: {s['correct']}/{s['runs'] - s['errors']}" + (f" = {acc:.1%}" if acc is not None else ""))
    print(f"False passes: {s['false_passes']} | False fails: {s['false_fails']} | Errors: {s['errors']}")
    print(f"Consistent cases: {s['consistent_cases']}/{s['cases']} | Mean run time: {s['mean_seconds']} s")
    sys.exit(0 if all(r["correct"] for r in prog["rows"]) else 1)


if __name__ == "__main__":
    main()
