# Sonata Studio — AI service

Optional backend. The web app is fully functional without it: its default provider is a
local analysis engine that runs in the browser. This service exists so a hosted model can
answer the same requests instead.

> **Status: written, not executed.** Python was not available on the machine this was
> built on, so this service has never been run. The contract it implements is exercised
> from the client side, but treat the code itself as unverified — expect to fix
> something on first run.

## What it does

It implements exactly the six endpoints `web/src/lib/ai/providers/http.ts` calls:

| Endpoint | Purpose |
|---|---|
| `GET /health` | liveness + which model and provider are configured |
| `POST /ai/chat` | conversational request, with project context and measurements |
| `POST /ai/analyze-mix` | mix review from measured per-track and master data |
| `POST /ai/analyze-arrangement` | section-by-section arrangement review |
| `POST /ai/generate` | write MIDI in the project's key and tempo |
| `POST /ai/explain` | tutor answers, grounded in measurements when available |

## What it deliberately does not do

**It never measures audio.** All measurement happens in the browser, where the audio
actually is, and arrives here as data in the request body. That is what keeps the
project's central guarantee — that every number shown to a user was measured from their
real audio — true regardless of which provider answers. A model here is asked to
*interpret* measurements, never to produce them, and `app/prompts.py` spends most of its
length enforcing that.

Structured outputs (`client.messages.parse`) constrain responses to the Pydantic shapes
in `app/schemas.py`. The client still re-validates every action it receives through its
own safety validator before anything touches a project — this service is not trusted.

## Running it

```bash
cd server
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -e .

export ANTHROPIC_API_KEY=sk-ant-...                    # or: ant auth login
uvicorn app.main:app --reload --port 8000
```

Then in the web app: **Settings › AI › Provider → HTTP endpoint**, endpoint
`http://localhost:8000`. The status line there will tell you whether it connected.

To check the wiring without credentials or network access:

```bash
SONATA_PROVIDER=echo uvicorn app.main:app --port 8000
```

The echo provider answers every endpoint with an explicit "this is a stub, no analysis
was performed" — it never fabricates a plausible-looking result.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | Credentials. `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile also work. |
| `SONATA_MODEL` | `claude-opus-5` | Model id. |
| `SONATA_PROVIDER` | `claude` | `claude` or `echo`. |
| `SONATA_MAX_TOKENS` | `16000` | Output cap per request. |
| `SONATA_TIMEOUT` | `120` | Request timeout, seconds. |
| `SONATA_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated allowed origins. |

## Not implemented here

Accounts, project sync, real-time collaboration and a Postgres/Redis layer are described
in `../ARCHITECTURE.md` as future work. They are not stubbed in this service, because a
stubbed auth endpoint that always returns success is worse than no auth endpoint at all.
