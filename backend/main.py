from fastapi import FastAPI, UploadFile, File, Form, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
import os
import json
import shutil
import threading
import time

from pipeline.phase1_nlp_parser import parse_instruction
from pipeline.test_executor import run_full_test, settings
from pipeline import suite_runner

app = FastAPI()


app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
os.makedirs("storage/apks", exist_ok=True)
os.makedirs("storage/screenshots", exist_ok=True)
os.makedirs("storage/chroma_data", exist_ok=True)
os.makedirs("storage/runs", exist_ok=True)  # For storing screenshots and logs of test runs
os.makedirs("storage/suites", exist_ok=True)  # Suite reports: progress.json, summary.json, results.csv, junit.xml
os.makedirs("test_suites", exist_ok=True)

# One device = one test at a time. A suite holds the lock for its whole duration.
device_lock = threading.Lock()


@app.get("/")
def home():
    return {"message": "VeroFlow backend is working!"}


@app.get("/settings")
def get_settings():
    """Current configuration, read from environment variables. The API key is never included."""
    s = settings()
    s["busy"] = device_lock.locked()
    return s


@app.post("/upload-apk")
async def upload_apk(file: UploadFile = File(...)):
    save_path = os.path.abspath(f"storage/apks/{os.path.basename(file.filename)}")
    with open(save_path, "wb") as buffer:
        shutil.copyfileobj(file.file, buffer)
    return {"message": "APK uploaded successfully", "path": save_path}


@app.post("/submit-test")
async def submit_test(instruction: str = Form(...)):
    actions = parse_instruction(instruction)
    return {"instruction": instruction, "parsed_actions": actions}


@app.post("/run-test")
def run_test(apk_path: str = Form(...), instruction: str = Form(...), test_data: str = Form("")):
    # A plain `def` runs in a worker thread, so the dashboard (suite progress, history) stays responsive.
    if not device_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="The device is busy with another test or a suite. Wait until it finishes.")
    try:
        return run_full_test(apk_path=apk_path, instruction=instruction, test_data=test_data)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    finally:
        device_lock.release()


# ---------- test suites ----------

@app.get("/test-suites")
def test_suites():
    """Suite files in backend/test_suites/."""
    return suite_runner.list_suites()


@app.post("/run-suite")
def run_suite(suite: str = Form(...), apk_path: str = Form(...), repeat: int = Form(1), only: str = Form("")):
    """Start a suite in the background. Poll /suites/<suite_id>/progress.json for progress."""
    if not 1 <= repeat <= 5:
        raise HTTPException(status_code=400, detail="repeat must be between 1 and 5")
    if not os.path.isfile(apk_path):
        raise HTTPException(status_code=400, detail="Upload the APK first.")
    try:
        suite_runner.load_suite(suite, only)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))
    if not device_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="The device is busy with another test or a suite.")
    suite_id = "suite_" + time.strftime("%Y%m%d_%H%M%S")
    os.makedirs(os.path.join("storage/suites", suite_id), exist_ok=True)

    def job():
        try:
            suite_runner.run_suite_job(suite, apk_path, repeat, only, suite_id,
                                       lambda apk, text, td: run_full_test(apk_path=apk, instruction=text, test_data=td))
        finally:
            device_lock.release()

    threading.Thread(target=job, daemon=True).start()
    return {"suite_id": suite_id}


@app.get("/suites-list")
def suites_list():
    return suite_runner.list_suite_runs()


# Serves run files (screenshots, JSON) and suite reports to the dashboard
app.mount("/runs", StaticFiles(directory="storage/runs"), name="runs")
app.mount("/suites", StaticFiles(directory="storage/suites"), name="suites")


@app.get("/runs-list")
def runs_list():
    """Summary of the most recent test runs, newest first (used by the dashboard history tab)."""
    base = "storage/runs"
    items = []
    for name in sorted(os.listdir(base), reverse=True)[:40]:
        folder = os.path.join(base, name)
        result_path = os.path.join(folder, "result.json")
        if not (name.startswith("run_") and os.path.isfile(result_path)):
            continue
        try:
            with open(result_path) as f:
                r = json.load(f)
        except Exception:
            continue
        passed = None
        steps_path = os.path.join(folder, "steps.json")
        if os.path.isfile(steps_path):
            try:
                with open(steps_path) as f:
                    passed = sum(1 for s in json.load(f) if s.get("status") == "passed")
            except Exception:
                passed = None
        items.append({
            "run": name,
            "status": r.get("status"),
            "instruction": (r.get("instruction") or "")[:160],
            "total_steps": len(r.get("parsed_actions") or []),
            "passed_steps": passed,
            "crash": bool((r.get("crash") or {}).get("detected")),
        })
    return items
