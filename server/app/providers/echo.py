"""
Dependency-free stub provider.

Exists so the service can be started and its wiring exercised without credentials or
network access (`HEADROOM_PROVIDER=echo`). It reports honestly that it is a stub and
proposes nothing — it must never look like a working analysis, because a plausible
fake here would be exactly the failure mode this project is built to avoid.
"""

from __future__ import annotations

from typing import Any

from ..schemas import ChatResponse, ExplainResponse, GenerateResponse, ReportResponse
from .base import Provider

STUB_NOTE = (
    "This response came from the `echo` stub provider, which does no analysis. "
    "Set HEADROOM_PROVIDER=claude with credentials configured, or switch the app back to "
    "the local analysis engine in Settings › AI."
)


class EchoProvider(Provider):
    name = "echo"

    async def health(self) -> str:
        return "stub provider — no model is being called"

    async def chat(self, *, message: str, context: dict[str, Any], **_: Any) -> ChatResponse:
        return ChatResponse(
            text=(
                f"Received: {message!r} for project "
                f"{context.get('name', 'unknown')!r}.\n\n{STUB_NOTE}"
            ),
            actions=[],
            findings=[],
            intent="stub",
        )

    async def analyze_mix(self, **_: Any) -> ReportResponse:
        return ReportResponse(
            title="Mix analysis unavailable",
            summary=STUB_NOTE,
            findings=[],
            limitations=["No analysis was performed."],
        )

    async def analyze_arrangement(self, **_: Any) -> ReportResponse:
        return ReportResponse(
            title="Arrangement analysis unavailable",
            summary=STUB_NOTE,
            findings=[],
            limitations=["No analysis was performed."],
        )

    async def generate(self, *, kind: str, **_: Any) -> GenerateResponse:
        return GenerateResponse(
            text=f"No {kind} was generated. {STUB_NOTE}",
            notes=[],
            description="stub provider",
        )

    async def explain(self, *, topic: str, **_: Any) -> ExplainResponse:
        return ExplainResponse(text=f"Cannot explain {topic!r}. {STUB_NOTE}")
