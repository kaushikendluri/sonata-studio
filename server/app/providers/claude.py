"""
Claude-backed provider.

Uses structured outputs (`client.messages.parse(output_format=...)`) so responses are
constrained to the Pydantic shapes in `schemas.py` rather than free text we would have
to parse and repair. The frontend still re-validates every action it receives — this is
belt and braces, and deliberately so, because the client cannot trust any server.

Model note: `claude-opus-5` runs adaptive thinking by default, so `thinking` is not
passed explicitly. `budget_tokens` does not exist on this model and would 400.
"""

from __future__ import annotations

import json
import logging
from typing import Any, TypeVar

import anthropic
from pydantic import BaseModel

from ..config import settings
from .. import prompts
from ..schemas import (
    ChatResponse,
    ExplainResponse,
    GenerateResponse,
    ReportResponse,
)
from .base import Provider, ProviderError

log = logging.getLogger(__name__)

T = TypeVar("T", bound=BaseModel)


def _compact(value: Any) -> str:
    """Deterministic JSON so identical project state produces an identical cache prefix."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)


class ClaudeProvider(Provider):
    name = "claude"

    def __init__(self, model: str | None = None) -> None:
        self.model = model or settings.model
        self._client = anthropic.AsyncAnthropic(timeout=settings.request_timeout)

    # ── plumbing ───────────────────────────────────────────────────────────

    async def _parse(
        self,
        *,
        system: str,
        user: str,
        output_format: type[T],
        model: str | None = None,
    ) -> T:
        try:
            response = await self._client.messages.parse(
                model=model or self.model,
                max_tokens=settings.max_tokens,
                # The system prompt is constant per endpoint, so it sits at a stable
                # cache prefix; the per-request project context follows it.
                system=[
                    {
                        "type": "text",
                        "text": system,
                        "cache_control": {"type": "ephemeral"},
                    }
                ],
                messages=[{"role": "user", "content": user}],
                output_format=output_format,
            )
        except anthropic.AuthenticationError as exc:
            raise ProviderError(
                "Anthropic rejected the credentials. Set ANTHROPIC_API_KEY, or run "
                "`ant auth login`.",
                status=502,
            ) from exc
        except anthropic.RateLimitError as exc:
            retry_after = exc.response.headers.get("retry-after", "60")
            raise ProviderError(
                f"Rate limited by the Anthropic API. Retry after {retry_after}s.",
                status=429,
            ) from exc
        except anthropic.APIStatusError as exc:
            raise ProviderError(
                f"Anthropic API error {exc.status_code}: {exc.message}",
                status=502 if exc.status_code >= 500 else 400,
            ) from exc
        except anthropic.APIConnectionError as exc:
            raise ProviderError(
                "Could not reach the Anthropic API — check network connectivity.",
                status=503,
            ) from exc

        if response.stop_reason == "refusal":
            detail = getattr(response, "stop_details", None)
            category = getattr(detail, "category", None) if detail else None
            raise ProviderError(
                f"The model declined this request{f' ({category})' if category else ''}.",
                status=422,
            )

        parsed = response.parsed_output
        if parsed is None:
            raise ProviderError("The model returned no parseable output.", status=502)
        return parsed

    # ── endpoints ──────────────────────────────────────────────────────────

    async def health(self) -> str:
        return "ready" if settings.has_credentials else "no credentials detected in env"

    async def chat(
        self,
        *,
        message: str,
        context: dict[str, Any],
        history: list[dict[str, str]],
        measurements: dict[str, Any] | None,
        model: str | None,
    ) -> ChatResponse:
        parts = [f"PROJECT\n{_compact(context)}"]
        if measurements:
            parts.append(f"MEASUREMENTS\n{_compact(measurements)}")
        else:
            parts.append(
                "MEASUREMENTS\nnone — no audio was rendered or measured for this "
                "request. Do not characterise how anything sounds."
            )
        if history:
            turns = "\n".join(f"{t['role']}: {t['content']}" for t in history[-8:])
            parts.append(f"RECENT CONVERSATION\n{turns}")
        parts.append(f"USER\n{message}")

        return await self._parse(
            system=prompts.CHAT_SYSTEM,
            user="\n\n".join(parts),
            output_format=ChatResponse,
            model=model,
        )

    async def analyze_mix(
        self,
        *,
        context: dict[str, Any],
        focus: dict[str, Any],
        master: dict[str, Any] | None,
        per_track: list[dict[str, Any]],
        model: str | None,
    ) -> ReportResponse:
        user = "\n\n".join(
            [
                f"PROJECT\n{_compact(context)}",
                f"ANALYSED RANGE\n{_compact(focus)}",
                f"MEASUREMENTS — FULL MIX\n{_compact(master)}",
                f"MEASUREMENTS — PER TRACK\n{_compact(per_track)}",
            ]
        )
        return await self._parse(
            system=prompts.MIX_ANALYSIS_SYSTEM,
            user=user,
            output_format=ReportResponse,
            model=model,
        )

    async def analyze_arrangement(
        self,
        *,
        context: dict[str, Any],
        sections: list[dict[str, Any]],
        model: str | None,
    ) -> ReportResponse:
        user = "\n\n".join(
            [
                f"PROJECT\n{_compact(context)}",
                f"MEASUREMENTS — PER SECTION\n{_compact(sections)}",
            ]
        )
        return await self._parse(
            system=prompts.ARRANGEMENT_ANALYSIS_SYSTEM,
            user=user,
            output_format=ReportResponse,
            model=model,
        )

    async def generate(
        self,
        *,
        context: dict[str, Any],
        kind: str,
        track_id: str,
        start: float,
        bars: int,
        prompt: str,
        model: str | None,
    ) -> GenerateResponse:
        user = "\n\n".join(
            [
                f"PROJECT\n{_compact(context)}",
                f"WRITE\n{kind} for track {track_id}, {bars} bars, "
                f"starting at {start:.3f}s on the timeline",
                f"STEER\n{prompt or '(no additional direction)'}",
            ]
        )
        return await self._parse(
            system=prompts.GENERATE_SYSTEM,
            user=user,
            output_format=GenerateResponse,
            model=model,
        )

    async def explain(
        self,
        *,
        context: dict[str, Any],
        topic: str,
        measurement: dict[str, Any] | None,
        track_id: str | None,
        model: str | None,
    ) -> ExplainResponse:
        parts = [f"PROJECT\n{_compact(context)}"]
        if measurement:
            parts.append(f"MEASUREMENTS\n{_compact(measurement)}")
        else:
            parts.append("MEASUREMENTS\nnone — answer generally, and say so.")
        if track_id:
            parts.append(f"ABOUT TRACK\n{track_id}")
        parts.append(f"QUESTION\n{topic}")

        return await self._parse(
            system=prompts.EXPLAIN_SYSTEM,
            user="\n\n".join(parts),
            output_format=ExplainResponse,
            model=model,
        )
