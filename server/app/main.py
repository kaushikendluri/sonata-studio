"""
Headroom AI service.

Implements exactly the contract `web/src/lib/ai/providers/http.ts` calls. Point the app
at this service in Settings › AI (provider "HTTP endpoint") and every AI request goes
through here instead of the browser's local analysis engine.

What this service is NOT responsible for: measuring audio. Measurement happens in the
browser, where the audio actually lives, and arrives here as data. That keeps the
guarantee that measurements are real regardless of which provider answers.
"""

from __future__ import annotations

import logging

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from .collab import room_stats, router as collab_router
from .config import settings
from .providers.base import Provider, ProviderError
from .providers.echo import EchoProvider
from .schemas import (
    AnalyzeArrangementRequest,
    AnalyzeMixRequest,
    ChatRequest,
    ChatResponse,
    ExplainRequest,
    ExplainResponse,
    GenerateRequest,
    GenerateResponse,
    HealthResponse,
    ReportResponse,
)

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("headroom")

app = FastAPI(title="Headroom AI service", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type"],
)


def _build_provider() -> Provider:
    if settings.provider == "echo":
        return EchoProvider()
    try:
        from .providers.claude import ClaudeProvider

        return ClaudeProvider()
    except ImportError:
        log.warning("anthropic SDK is not installed — falling back to the echo stub")
        return EchoProvider()


provider: Provider = _build_provider()

# the collaboration relay is independent of the AI provider — it works with no credentials
app.include_router(collab_router)


@app.exception_handler(ProviderError)
async def _provider_error(_request, exc: ProviderError):  # type: ignore[no-untyped-def]
    from fastapi.responses import JSONResponse

    return JSONResponse(status_code=exc.status, content={"detail": exc.message})


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    rooms = room_stats()
    detail = await provider.health()
    if rooms:
        peers = sum(rooms.values())
        detail += f" · {peers} peer(s) in {len(rooms)} collab room(s)"
    return HealthResponse(
        status="ok",
        model=settings.model,
        provider=provider.name,
        detail=detail,
    )


@app.post("/ai/chat", response_model=ChatResponse)
async def chat(req: ChatRequest) -> ChatResponse:
    if not req.message.strip():
        raise HTTPException(status_code=400, detail="message is empty")
    return await provider.chat(
        message=req.message,
        context=req.context,
        history=[t.model_dump() for t in req.history],
        measurements=req.measurements,
        model=req.model,
    )


@app.post("/ai/analyze-mix", response_model=ReportResponse)
async def analyze_mix(req: AnalyzeMixRequest) -> ReportResponse:
    if req.master is None:
        # The client always measures before calling; a missing master measurement means
        # something went wrong upstream, and guessing would defeat the whole design.
        return ReportResponse(
            title="Mix analysis",
            summary="No measurements were supplied, so there is nothing to analyse.",
            findings=[],
            limitations=["The client did not send a rendered measurement of the mix."],
        )
    return await provider.analyze_mix(
        context=req.context,
        focus=req.focus,
        master=req.master,
        per_track=req.per_track,
        model=req.model,
    )


@app.post("/ai/analyze-arrangement", response_model=ReportResponse)
async def analyze_arrangement(req: AnalyzeArrangementRequest) -> ReportResponse:
    if not req.sections:
        return ReportResponse(
            title="Arrangement analysis",
            summary=(
                "No sections are marked in this project, so there is nothing to "
                "compare. Mark at least a verse and a chorus on the timeline."
            ),
            findings=[],
            limitations=["Arrangement analysis needs named sections."],
        )
    return await provider.analyze_arrangement(
        context=req.context, sections=req.sections, model=req.model
    )


@app.post("/ai/generate", response_model=GenerateResponse)
async def generate(req: GenerateRequest) -> GenerateResponse:
    if not 1 <= req.bars <= 32:
        raise HTTPException(status_code=400, detail="bars must be between 1 and 32")
    return await provider.generate(
        context=req.context,
        kind=req.kind,
        track_id=req.track_id,
        start=req.start,
        bars=req.bars,
        prompt=req.prompt,
        model=req.model,
    )


@app.post("/ai/explain", response_model=ExplainResponse)
async def explain(req: ExplainRequest) -> ExplainResponse:
    if not req.topic.strip():
        raise HTTPException(status_code=400, detail="topic is empty")
    return await provider.explain(
        context=req.context,
        topic=req.topic,
        measurement=req.measurement,
        track_id=req.track_id,
        model=req.model,
    )
