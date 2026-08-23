"""
Request and response models.

These mirror the TypeScript interfaces the frontend sends (see
`web/src/lib/ai/provider.ts` and `web/src/lib/ai/context.ts`). They are deliberately
permissive on input — the frontend is the source of truth for the context shape and may
add fields — but strict on output, because the frontend re-validates every action anyway
and a malformed response is better caught here.

The output models double as the JSON schema for structured outputs: the same Pydantic
class is handed to `client.messages.parse(output_format=...)`, so the model is
constrained to emit exactly this shape rather than free text we then have to parse.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

# ── inbound ────────────────────────────────────────────────────────────────


class Passthrough(BaseModel):
    """Accepts and preserves any extra keys the frontend adds."""

    model_config = ConfigDict(extra="allow")


class ChatTurn(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatRequest(Passthrough):
    message: str
    context: dict[str, Any]
    history: list[ChatTurn] = Field(default_factory=list)
    measurements: dict[str, Any] | None = None
    model: str | None = None


class AnalyzeMixRequest(Passthrough):
    context: dict[str, Any]
    focus: dict[str, Any]
    master: dict[str, Any] | None = None
    per_track: list[dict[str, Any]] = Field(default_factory=list, alias="perTrack")
    model: str | None = None


class AnalyzeArrangementRequest(Passthrough):
    context: dict[str, Any]
    sections: list[dict[str, Any]] = Field(default_factory=list)
    model: str | None = None


class GenerateRequest(Passthrough):
    context: dict[str, Any]
    kind: Literal["chords", "bassline", "drums", "melody", "arpeggio"]
    track_id: str = Field(alias="trackId")
    start: float = 0.0
    bars: int = 8
    prompt: str = ""
    model: str | None = None


class ExplainRequest(Passthrough):
    context: dict[str, Any]
    topic: str
    measurement: dict[str, Any] | None = None
    track_id: str | None = Field(default=None, alias="trackId")
    model: str | None = None


# ── outbound ───────────────────────────────────────────────────────────────
#
# Every field below is required and `additionalProperties` is closed, because
# structured outputs needs a closed schema. Optional-looking fields use explicit
# nullable types instead of being omitted.


class Measurement(BaseModel):
    model_config = ConfigDict(extra="forbid")

    label: str
    value: float | None
    unit: str
    source: Literal["measured", "derived", "unavailable"]


class Finding(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    severity: Literal["info", "warn", "critical"]
    title: str
    detail: str
    measurements: list[Measurement]
    actions: list[dict[str, Any]]
    confidence: Literal["measured", "heuristic", "insufficient-data"]
    trackIds: list[str]


class ChatResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str
    actions: list[dict[str, Any]]
    findings: list[Finding]
    intent: str


class ReportResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str
    summary: str
    findings: list[Finding]
    limitations: list[str]


class GeneratedNote(BaseModel):
    model_config = ConfigDict(extra="forbid")

    start: float
    duration: float
    pitch: int
    velocity: int


class GenerateResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str
    notes: list[GeneratedNote]
    description: str


class ExplainResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str


class HealthResponse(BaseModel):
    status: str
    model: str
    provider: str
    detail: str
