"""Runtime configuration, read from the environment."""

from __future__ import annotations

import os
from dataclasses import dataclass, field

DEFAULT_MODEL = "claude-opus-5"


def _csv(name: str, default: str) -> list[str]:
    return [item.strip() for item in os.getenv(name, default).split(",") if item.strip()]


@dataclass(frozen=True)
class Settings:
    model: str = os.getenv("HEADROOM_MODEL", DEFAULT_MODEL)
    max_tokens: int = int(os.getenv("HEADROOM_MAX_TOKENS", "16000"))
    effort: str = os.getenv("HEADROOM_EFFORT", "high")
    request_timeout: float = float(os.getenv("HEADROOM_TIMEOUT", "120"))

    # Which provider backs the endpoints. "claude" needs credentials; "echo" is a
    # dependency-free stub used by the test suite and for wiring checks.
    provider: str = os.getenv("HEADROOM_PROVIDER", "claude")

    cors_origins: list[str] = field(
        default_factory=lambda: _csv(
            "HEADROOM_CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"
        )
    )

    @property
    def has_credentials(self) -> bool:
        """
        An unset ANTHROPIC_API_KEY does not mean there are no credentials — the SDK
        also resolves ANTHROPIC_AUTH_TOKEN and `ant auth login` profiles. Treat this
        as a hint for the health endpoint, never as a gate on making requests.
        """
        return bool(os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN"))


settings = Settings()
