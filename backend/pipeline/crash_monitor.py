"""Detect app crashes during a test: Java crashes, native crashes and ANRs (app not responding).

Android writes crash reports to a separate log buffer ("crash"). We clear it before the test and read it
after, so anything in it happened during this run. ANRs are read from the "events" buffer (am_anr).
"""
import glob
import os
import re
import subprocess


def _adb(serial, args, timeout=20):
    cmd = ["adb"] + (["-s", serial] if serial else []) + list(args)
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout


def clear(serial):
    """Empty the crash buffer before a test (failures are ignored: detection is best effort)."""
    try:
        _adb(serial, ["logcat", "-b", "crash", "-c"])
    except Exception:
        pass


def apk_package(apk_path):
    """Package name of an APK, read with the SDK's aapt2/aapt. None when no aapt is installed."""
    roots = [os.environ.get("ANDROID_HOME"), os.environ.get("ANDROID_SDK_ROOT"), os.path.expanduser("~/Android/Sdk")]
    tools = []
    for r in filter(None, roots):
        tools += sorted(glob.glob(os.path.join(r, "build-tools", "*", "aapt2")), reverse=True)
        tools += sorted(glob.glob(os.path.join(r, "build-tools", "*", "aapt")), reverse=True)
    for tool in tools:
        try:
            if tool.endswith("aapt2"):
                out = subprocess.run([tool, "dump", "packagename", apk_path], capture_output=True, text=True, timeout=30).stdout.strip()
                if re.match(r"^[A-Za-z][\w.]+$", out):
                    return out
            else:
                out = subprocess.run([tool, "dump", "badging", apk_path], capture_output=True, text=True, timeout=30).stdout
                m = re.search(r"package: name='([^']+)'", out)
                if m:
                    return m.group(1)
        except Exception:
            continue
    return None


def parse_crashes(crash_text, events_text="", package=None):
    """Split the crash buffer into crash reports and keep those of `package` (all of them if unknown)."""
    blocks, cur = [], None
    for line in crash_text.splitlines():
        starts = ("FATAL EXCEPTION" in line or "*** *** ***" in line
                  or (re.search(r"Fatal signal \d+", line) and (cur is None or cur["kind"] != "native crash")))
        if starts:
            if cur:
                blocks.append(cur)
            cur = {"kind": "java crash" if "FATAL EXCEPTION" in line else "native crash", "lines": []}
        if cur is not None:
            cur["lines"].append(line.rstrip())
    if cur:
        blocks.append(cur)

    reports = []
    for b in blocks:
        text = "\n".join(b["lines"])
        proc = None
        m = (re.search(r"Process: ([\w.]+)", text) or re.search(r">>> ([\w.:]+) <<<", text)
             or re.search(r"Cmdline: ([\w.:]+)", text))
        if m:
            proc = m.group(1).split(":")[0]
        if package and proc != package and package not in text:
            continue
        if b["kind"] == "java crash":
            exc = ""
            for l in b["lines"]:
                m2 = re.search(r"((?:[A-Za-z_]\w*\.)+\w*(?:Exception|Error)\b.*)$", l)
                if m2 and "\tat " not in l and " at " not in l[:40]:
                    exc = m2.group(1)
                    break
            summary = exc.strip() or "Java exception"
        else:
            sig = re.search(r"signal (\d+) \((SIG\w+)\)(?:, code \d+ \((\w+)\))?", text)
            summary = f"signal {sig.group(1)} ({sig.group(2)}" + (f", {sig.group(3)}" if sig and sig.group(3) else "") + ")" if sig else "native crash"
            frame = next((l for l in b["lines"] if re.search(r"#\d+ pc ", l) and "(" in l and "libc.so" not in l), "")
            fm = re.search(r"\(([^()]+)\)\s*(\(BuildId.*)?$", frame)
            if fm:
                summary += f" in {fm.group(1).strip()}"
        reports.append({"kind": b["kind"], "process": proc or package or "unknown", "summary": summary[:300],
                        "lines": b["lines"][:60]})

    for line in events_text.splitlines():
        if "am_anr" in line and (package is None or package in line):
            pm = re.search(r"am_anr\s*:\s*\[[^,]*,[^,]*,([\w.]+),[^,]*,(.*)\]", line)
            reports.append({"kind": "ANR", "process": pm.group(1) if pm else (package or "unknown"),
                            "summary": ("App not responding: " + pm.group(2).strip()) if pm else "App not responding",
                            "lines": [line.rstrip()]})
    return reports


def collect(serial, package=None, run_dir=None):
    """Read the crash and events buffers. Returns {"detected": bool, ...} and writes crash.log when found."""
    try:
        crash_text = _adb(serial, ["logcat", "-d", "-b", "crash"])
        events_text = _adb(serial, ["logcat", "-d", "-b", "events", "-s", "am_anr"])
    except Exception as e:
        return {"detected": False, "checked": False, "note": f"crash log not readable: {e}"}
    reports = parse_crashes(crash_text, events_text, package)
    if not reports:
        return {"detected": False, "checked": True}
    first = reports[0]
    if run_dir:
        try:
            with open(os.path.join(run_dir, "crash.log"), "w") as f:
                for r in reports:
                    f.write(f"=== {r['kind']} in {r['process']}: {r['summary']}\n" + "\n".join(r["lines"]) + "\n\n")
        except Exception:
            pass
    return {"detected": True, "checked": True, "kind": first["kind"], "process": first["process"],
            "summary": first["summary"], "count": len(reports), "log_file": "crash.log"}
