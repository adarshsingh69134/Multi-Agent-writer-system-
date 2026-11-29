"""
FastAPI app for the Multi-Agent Report Writer System (4 agents).

Agents / workflow steps
  1. Researcher   (researcher_node)  plans key questions, searches web + arXiv
  2. Writer       (writer_node)      writes the report, revises from feedback
  3. Reviewer     (reviewer_node)    scores it; sends it back to the Writer or passes
  4. Final Editor (final_node)       combines notes, papers, draft and review into the final report

Run:  python app.py
  or: uvicorn app:app --reload --port 8000
Needs: pip install fastapi uvicorn

backend.py exposes:
  run_report_stream(topic, user_settings) -> generator of (event, data) pairs
  get_checkpointer(), get_cache_checkpointer(), make_state_key()

Endpoints
  GET  /health                       liveness check
  GET  /api/agents                   the four agents and their order
  GET  /api/reports/stream?topic=... Server-Sent Events, one event per agent step
  POST /api/reports                  runs the whole workflow, returns the final state
  GET  /api/reports/{topic}          loads a saved state
  GET  /                             serves index.html (plus /style.css, /script.js, /tracker.js, /tracker.css)

SSE events
  start     {"topic": ...}
  progress  {"node", "agent", "step", "total_steps", "message", "round", "update"}
  done      {"state": ..., "report": <final markdown>, "review": <reviewer text>}
            (report = final_report from the Final Editor, or the last draft if that step failed)
  error     {"message": ...}
"""

from contextlib import asynccontextmanager
import json
import logging
import re
import os
from pathlib import Path
from typing import Any, Dict, Iterator

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field

from backend import (
    get_cache_checkpointer,
    get_checkpointer,
    make_state_key,
    run_report_stream,
)

logger = logging.getLogger("app")

HOST = os.environ.get("HOST", "127.0.0.1")  # set HOST=0.0.0.0 in production/Render
PORT = int(os.environ.get("PORT", 8000))
BASE_DIR = Path(__file__).resolve().parent

# The four agents, in workflow order. Keys match the node names in backend.py.
AGENTS: Dict[str, Dict[str, Any]] = {
    "researcher_node": {"agent": "Researcher", "step": 1, "role": "Plans key questions and gathers sources"},
    "writer_node": {"agent": "Writer", "step": 2, "role": "Writes and revises the report"},
    "reviewer_node": {"agent": "Reviewer", "step": 3, "role": "Scores the draft and returns feedback"},
    "final_node": {"agent": "Final Editor", "step": 4, "role": "Combines all information into the final report"},
}
TOTAL_STEPS = len(AGENTS)


@asynccontextmanager
async def lifespan(_: FastAPI):
    yield
    # Clean up cached DB/Redis connections when the server stops
    try:
        get_checkpointer().close()
    except Exception:
        pass
    try:
        get_cache_checkpointer().close()
    except Exception:
        pass


app = FastAPI(title="Multi-Agent Report Writer", version="3.0.0", lifespan=lifespan)

# Lets the plain HTML frontend call the API from another origin or port.
# Tighten allow_origins before any real deployment.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# ----------------------------------------------------------------------------
# Schema
# ----------------------------------------------------------------------------
class ReportRequest(BaseModel):
    topic: str = Field(..., min_length=3, max_length=300)
    report_length: str = "detailed"  # short | detailed | comprehensive
    tone: str = "professional"


# ----------------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------------
def sse(event: str, data: Any) -> str:
    """Format one Server-Sent Event."""
    payload = json.dumps(data, default=str, ensure_ascii=False)
    return f"event: {event}\ndata: {payload}\n\n"


def settings_from(report_length: str, tone: str) -> Dict[str, str]:
    length = report_length.strip().lower()
    if length not in {"short", "detailed", "comprehensive"}:
        length = "detailed"
    return {"report_length": length, "tone": tone.strip() or "professional"}


def describe_step(node: str, changes: Any) -> Dict[str, Any]:
    """Add agent name, step number and a readable message to a progress event."""
    info = AGENTS.get(node, {"agent": node, "step": 0})
    changes = changes if isinstance(changes, dict) else {}
    revision_round = changes.get("revision_round")

    if changes.get("error"):
        message = f"{info['agent']} failed: {changes['error']}"
    elif node == "researcher_node":
        message = "Researcher finished gathering sources"
    elif node == "writer_node":
        message = f"Writer finished draft {revision_round}" if revision_round else "Writer finished a draft"
    elif node == "reviewer_node":
        message = "Reviewer finished scoring the draft"
    elif node == "final_node":
        message = "Final Editor finished the combined report"
    else:
        message = f"{info['agent']} finished"

    return {
        "node": node,
        "agent": info["agent"],
        "step": info["step"],
        "total_steps": TOTAL_STEPS,
        "message": message,
        "round": revision_round,
        "update": changes,
    }
def compute_scores(report: str, review_text: str) -> Dict[str, Any]:
    """Review score (x/10 from the reviewer text) and a rough source score (0-100)."""
    review = None
    m = re.search(r"(\d+(?:\.\d+)?)\s*/\s*10", review_text or "")
    if m:
        review = float(m.group(1))

    body, refs, in_refs = [], [], False
    for line in (report or "").splitlines():
        if re.match(r"^#{1,6}\s", line):
            in_refs = bool(re.search(r"references|sources|bibliograph", line, re.I))
            continue
        (refs if in_refs else body).append(line)

    ref_lines = [l for l in refs if re.match(r"^\s*(?:[-*]\s*)?\[?\d+[\].)]\s+", l)]
    trust = None
    if ref_lines:
        with_link = sum(1 for l in ref_lines if re.search(r"https?://", l))
        ref_nums = {int(re.search(r"\d+", l).group()) for l in ref_lines}
        cited = {int(n) for n in re.findall(r"\[(\d+)\]", "\n".join(body))}
        link_ratio = with_link / len(ref_lines)
        match_ratio = (len(cited & ref_nums) / len(cited)) if cited else 0.0
        trust = round(100 * link_ratio * match_ratio)
    return {"review": review, "trust": trust}


def sse_events(topic: str, settings: Dict[str, str]) -> Iterator[str]:
    """Wrap backend.run_report_stream() as SSE text."""
    try:
        for event, data in run_report_stream(topic.strip(), settings):
            if event == "progress":
                yield sse("progress", describe_step(data.get("node", ""), data.get("update")))
            elif event == "done":
                state = data.get("state", {})
                report = state.get("final_report") or state.get("draft", "")
                review = (state.get("feedback") or {}).get("overall_score", "")
                yield sse("done", {
                    "state": state,
                    "report": report,
                    "review": review,
                    "scores": compute_scores(report, review),
                })
            else:
                yield sse(event, data)
    except Exception as exc:  # keep the browser informed instead of dropping the stream
        logger.exception("Streaming failed")
        yield sse("error", {"message": str(exc)})


# ----------------------------------------------------------------------------
# Routes
# ----------------------------------------------------------------------------
@app.get("/health")
def health() -> Dict[str, str]:
    return {"status": "ok"}


@app.get("/api/agents")
def list_agents() -> Dict[str, Any]:
    """The agents in workflow order (useful for building the progress bar)."""
    return {
        "total_steps": TOTAL_STEPS,
        "agents": [{"node": node, **info} for node, info in AGENTS.items()],
    }


@app.get("/api/reports/stream")
def stream_report(
    topic: str = Query(..., min_length=3, max_length=300),
    report_length: str = "detailed",
    tone: str = "professional",
):
    """SSE endpoint. Frontend: new EventSource('/api/reports/stream?topic=...')"""
    return StreamingResponse(
        sse_events(topic, settings_from(report_length, tone)),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",  # stops proxies from buffering the stream
        },
    )


@app.post("/api/reports")
def create_report(req: ReportRequest) -> Dict[str, Any]:
    """Non-streaming version: waits for the whole workflow, returns the final state."""
    final_state = None
    for event, data in run_report_stream(
        req.topic.strip(),
        settings_from(req.report_length, req.tone),
    ):
        if event == "error":
            raise HTTPException(status_code=500, detail=data.get("message", "Workflow failed"))
        if event == "done":
            final_state = data.get("state")
    if final_state is None:
        raise HTTPException(status_code=500, detail="Workflow ended without a result")
    return final_state


@app.get("/api/reports/{topic}")
def get_saved_report(
    topic: str,
    report_length: str = "detailed",
    tone: str = "professional",
) -> Dict[str, Any]:
    settings = settings_from(report_length, tone)
    key = make_state_key(topic, settings)

    cache_cp = get_cache_checkpointer()
    cp = get_checkpointer()

    saved = cache_cp.load_state(key) or cp.load_state(key)
    if not saved:
        # Fallback for legacy rows keyed by bare topic
        saved = cp.load_state(topic.strip())
    if not saved:
        raise HTTPException(status_code=404, detail="No saved report for this topic")
    return saved


@app.get("/style.css", include_in_schema=False)
def serve_css():
    css_file = BASE_DIR / "style.css"
    if not css_file.exists():
        raise HTTPException(status_code=404, detail="style.css not found")
    return FileResponse(css_file, media_type="text/css")


@app.get("/script.js", include_in_schema=False)
def serve_js():
    js_file = BASE_DIR / "script.js"
    if not js_file.exists():
        raise HTTPException(status_code=404, detail="script.js not found")
    return FileResponse(js_file, media_type="application/javascript")


@app.get("/tracker.js", include_in_schema=False)
def serve_tracker_js():
    f = BASE_DIR / "tracker.js"
    if not f.exists():
        raise HTTPException(status_code=404, detail="tracker.js not found")
    return FileResponse(f, media_type="application/javascript")


@app.get("/tracker.css", include_in_schema=False)
def serve_tracker_css():
    f = BASE_DIR / "tracker.css"
    if not f.exists():
        raise HTTPException(status_code=404, detail="tracker.css not found")
    return FileResponse(f, media_type="text/css")


@app.get("/", include_in_schema=False)
def home():
    for filename in ("index.html", "frontend.html", "frontend_old.html"):
        page = BASE_DIR / filename
        if page.exists():
            return FileResponse(page)
    raise HTTPException(status_code=404, detail="index.html not found next to app.py")


# ----------------------------------------------------------------------------
# Start the server with:  python app.py
# ----------------------------------------------------------------------------
if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app:app", host=HOST, port=PORT, reload=True)