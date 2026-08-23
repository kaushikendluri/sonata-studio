"""Provider interface, mirroring `web/src/lib/ai/provider.ts` on the server side."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

from ..schemas import ChatResponse, ExplainResponse, GenerateResponse, ReportResponse


class ProviderError(Exception):
    """A failure the client should be told about verbatim, with an HTTP status."""

    def __init__(self, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


class Provider(ABC):
    name: str

    @abstractmethod
    async def health(self) -> str: ...

    @abstractmethod
    async def chat(
        self,
        *,
        message: str,
        context: dict[str, Any],
        history: list[dict[str, str]],
        measurements: dict[str, Any] | None,
        model: str | None,
    ) -> ChatResponse: ...

    @abstractmethod
    async def analyze_mix(
        self,
        *,
        context: dict[str, Any],
        focus: dict[str, Any],
        master: dict[str, Any] | None,
        per_track: list[dict[str, Any]],
        model: str | None,
    ) -> ReportResponse: ...

    @abstractmethod
    async def analyze_arrangement(
        self,
        *,
        context: dict[str, Any],
        sections: list[dict[str, Any]],
        model: str | None,
    ) -> ReportResponse: ...

    @abstractmethod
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
    ) -> GenerateResponse: ...

    @abstractmethod
    async def explain(
        self,
        *,
        context: dict[str, Any],
        topic: str,
        measurement: dict[str, Any] | None,
        track_id: str | None,
        model: str | None,
    ) -> ExplainResponse: ...
