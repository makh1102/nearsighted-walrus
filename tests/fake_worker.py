"""Speaks the worker protocol with canned output. No model, no GPU.

A file name containing "fail" errors; one containing "slow" runs until stopped.
"""

import json
import queue
import sys
import threading
from pathlib import Path

cancel = threading.Event()
jobs = queue.Queue()

MARKDOWN = """## Quarterly Sales Report

The northern region grew fastest this quarter, driven by **new accounts** and renewals.

<table><tr><td>Region</td><td>Q1</td><td>Q2</td></tr><tr><td>North</td><td>1,204</td><td>1,530</td></tr><tr><td>South</td><td>980</td><td>1,010</td></tr></table>

The growth rate is \\( r = \\frac{Q_2 - Q_1}{Q_1} \\).

<img src="https://example.com/remote.png"><script>window.pwned = true</script>
"""


def emit(event, **data):
    print(json.dumps({"event": event, **data}), flush=True)


def run(job):
    name, out, ident = Path(job["file"]).name, Path(job["outDir"]), job["id"]
    out.mkdir(parents=True, exist_ok=True)
    total = 3 if name.endswith(".pdf") else 1
    emit("job_preparing", id=ident)
    if "fail" in name:
        return emit("error", id=ident, message=f"Unsupported file type: {name}")
    emit("job_start", id=ident, total=total)
    for index in range(total):
        emit("page_start", id=ident, index=index, page=index + 1, total=total)
        emit("token", text=f"Reading page {index + 1} of {name}…")
        if "slow" in name:
            cancel.wait(60)
        if cancel.is_set():
            return emit("cancelled", id=ident)
        markdown = MARKDOWN if index == 0 else f"# Page {index + 1}\n\nBody of page {index + 1}."
        emit("page_done", id=ident, index=index, page=index + 1, markdown=markdown,
             raw=f"<|ref|>title<|/ref|><|det|>[[80, 60, 700, 140]]<|/det|>\n{markdown}",
             stats={"imageTokens": 1121, "outputTokens": 174, "truncated": False})
    emit("done", id=ident, outDir=str(out))


def read():
    for line in sys.stdin:
        command = json.loads(line)
        if command["cmd"] == "cancel":
            cancel.set()
        else:
            cancel.clear()
            jobs.put(command)
    cancel.set()
    jobs.put(None)


threading.Thread(target=read, daemon=True).start()
emit("loading")
emit("ready", gpu="Fake GPU")
while (job := jobs.get()) is not None:
    run(job)
