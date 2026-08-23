"""
Contract verification for the AI endpoints.

Run:  python -m tests.test_api        (from the server/ directory, venv active)

Runs against the `echo` provider, so it needs no credentials and no network. What it
checks is the contract `web/src/lib/ai/providers/http.ts` depends on: that each endpoint
exists, accepts the exact payload the client sends (camelCase aliases included), and
returns the exact shape the client parses — plus that the guard rails hold, notably that
an analysis with no measurements refuses rather than inventing one.
"""

from __future__ import annotations

import json
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any

import uvicorn

from app.main import app

PASSED = 0
FAILED = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global PASSED, FAILED
    print(f"  {'pass' if ok else 'FAIL'} {name}{f' — {detail}' if detail else ''}")
    if ok:
        PASSED += 1
    else:
        FAILED += 1


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def post(port: int, path: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            return e.code, json.loads(body)
        except json.JSONDecodeError:
            return e.code, {"raw": body.decode(errors="replace")}


# the context object the client actually sends, trimmed to what the server reads
CONTEXT = {
    "projectId": "prj_1",
    "name": "Test",
    "bpm": 120,
    "timeSignature": "4/4",
    "key": "C Major",
    "tracks": [{"id": "trk_1", "name": "Bass", "role": "bass"}],
    "sections": [],
    "selection": {"kind": "none", "description": "nothing selected"},
    "unmeasured": [],
}

MEASUREMENT = {
    "start": 0,
    "end": 10,
    "lufs": -14.2,
    "truePeakDb": -1.1,
    "peakDb": -1.5,
    "rmsDb": -18.0,
    "crestDb": 16.5,
    "silent": False,
    "caveats": [],
    "spectrum": [],
    "energyCurve": [],
    "energyCurveHz": 20,
    "clippedRatio": 0,
    "stereoCorrelation": 0.4,
    "loudnessRangeLu": 7.0,
    "shortTermMaxLufs": -12.0,
    "trackId": None,
}


def main() -> int:
    port = free_port()
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)

    print(f"\nAI endpoint contract (127.0.0.1:{port})")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as r:
            status, health = r.status, json.loads(r.read())
        check("GET /health responds", status == 200)
        check(
            "health names the model and provider",
            {"status", "model", "provider", "detail"} <= health.keys(),
            str(sorted(health.keys())),
        )

        # ── chat ──
        status, body = post(
            port,
            "/ai/chat",
            {"message": "why is this muddy?", "context": CONTEXT, "history": [], "measurements": None},
        )
        check("POST /ai/chat accepts the client payload", status == 200, str(status))
        check(
            "chat returns text, actions, findings and intent",
            {"text", "actions", "findings", "intent"} <= body.keys(),
            str(sorted(body.keys())),
        )
        check("chat actions is a list", isinstance(body.get("actions"), list))

        status, body = post(port, "/ai/chat", {"message": "  ", "context": CONTEXT})
        check("an empty chat message is rejected", status == 400, str(status))

        # ── mix analysis ──
        status, body = post(
            port,
            "/ai/analyze-mix",
            {
                "context": CONTEXT,
                "focus": {"start": 0, "end": 10, "label": "whole project"},
                "master": MEASUREMENT,
                "perTrack": [{"trackId": "trk_1", "trackName": "Bass", "measurement": MEASUREMENT}],
            },
        )
        check("POST /ai/analyze-mix accepts camelCase perTrack", status == 200, str(status))
        check(
            "mix analysis returns a report shape",
            {"title", "summary", "findings", "limitations"} <= body.keys(),
            str(sorted(body.keys())),
        )

        # the guard rail that matters most: no measurements means no analysis
        status, body = post(
            port,
            "/ai/analyze-mix",
            {"context": CONTEXT, "focus": {"start": 0, "end": 10}, "master": None, "perTrack": []},
        )
        check("mix analysis without measurements still returns 200", status == 200, str(status))
        check(
            "it refuses to analyse rather than inventing findings",
            body.get("findings") == [] and len(body.get("limitations", [])) > 0,
            json.dumps(body)[:120],
        )

        # ── arrangement ──
        status, body = post(
            port, "/ai/analyze-arrangement", {"context": CONTEXT, "sections": []}
        )
        check("arrangement analysis with no sections returns 200", status == 200, str(status))
        check(
            "it says sections are required instead of guessing",
            body.get("findings") == [] and "section" in body.get("summary", "").lower(),
            body.get("summary", "")[:80],
        )

        # ── generate ──
        status, body = post(
            port,
            "/ai/generate",
            {"context": CONTEXT, "kind": "chords", "trackId": "trk_1", "start": 0, "bars": 8, "prompt": "dark"},
        )
        check("POST /ai/generate accepts the client payload", status == 200, str(status))
        check(
            "generate returns text, notes and description",
            {"text", "notes", "description"} <= body.keys(),
            str(sorted(body.keys())),
        )

        status, _ = post(
            port,
            "/ai/generate",
            {"context": CONTEXT, "kind": "chords", "trackId": "trk_1", "bars": 500},
        )
        check("an out-of-range bar count is rejected", status == 400, str(status))

        status, _ = post(
            port,
            "/ai/generate",
            {"context": CONTEXT, "kind": "polka", "trackId": "trk_1", "bars": 8},
        )
        check("an unknown generation kind is rejected", status == 422, str(status))

        # ── explain ──
        status, body = post(
            port,
            "/ai/explain",
            {"context": CONTEXT, "topic": "what is crest factor", "measurement": MEASUREMENT, "trackId": "trk_1"},
        )
        check("POST /ai/explain accepts the client payload", status == 200, str(status))
        check("explain returns text", isinstance(body.get("text"), str) and body["text"])

        # ── the stub must never look like real analysis ──
        status, body = post(
            port, "/ai/chat", {"message": "analyse my mix", "context": CONTEXT}
        )
        check(
            "the stub provider identifies itself as a stub",
            "stub" in body.get("text", "").lower(),
            body.get("text", "")[:90],
        )
    finally:
        server.should_exit = True
        thread.join(timeout=5)

    print(f"\n{PASSED}/{PASSED + FAILED} checks passed")
    if FAILED:
        print(f"{FAILED} FAILED")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
