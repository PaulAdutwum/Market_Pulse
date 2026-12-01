# Market Pulse

**A market and macro-risk intelligence platform.** Market Pulse pulls equity, options and macro/tariff-event data into one PostgreSQL-backed system. It serves that data through a REST API and a Next.js dashboard, and exposes it to AI agents through a **Model Context Protocol (MCP) server**, so an assistant like Claude Code or Cursor can query live market data with typed, read-only tools.

This README covers how the system works and also *why* it is built this way: the decisions, the trade-offs, and the bugs we found and fixed along the way.

---

## Table of contents

1. [Why this exists](#why-this-exists)
2. [Project status](#project-status)
3. [Architecture](#architecture)
4. [How it works](#how-it-works)
5. [MCP: letting AI agents query Market Pulse](#mcp-letting-ai-agents-query-market-pulse)
6. [Tech stack](#tech-stack)
7. [Getting started](#getting-started)
8. [API reference](#api-reference)
9. [Testing](#testing)
10. [Engineering log: decisions and reasoning](#engineering-log-decisions-and-reasoning)
11. [Bugs found and fixed](#bugs-found-and-fixed)
12. [Benchmarks](#benchmarks)
13. [Design trade-offs and known limitations](#design-trade-offs-and-known-limitations)
14. [Roadmap](#roadmap)

---

## Why this exists

Watching market risk means juggling many sources: price feeds, options chains, volatility, earnings, and macro events such as tariff announcements. Each source has its own API, format and update speed. Market Pulse tackles three problems:

| Problem | What Market Pulse does about it |
|---|---|
| **Fragmented data.** Prices, options and macro events live in different APIs with different schemas. | An ingestion layer normalizes everything into one relational model in PostgreSQL. |
| **Slow interpretation.** A human has to connect "tariff on semiconductors" to "my NVDA exposure". | Structured tools (e.g. `compute_portfolio_exposure`) and a bounded AI agent do the joining and write a brief. |
| **Opaque AI output.** LLM summaries are hard to trust or debug. | Every agent run is traced (which tools it called, latency per step, retries) and the trace is viewable in the UI. |

The project started as a tariff tracker (*Tariff Warfront*). It is being upgraded into a general market-risk system. The tariff-event data model stays and becomes one input among several.

---

## Project status

The upgrade happens in five milestones, each reviewed and merged on its own so working code is never broken. **This table is the source of truth for what exists today.** Anything marked *planned* is described in this README as a design, not a finished feature.

| # | Milestone | Status |
|---|---|---|
| 1 | Codebase audit, `market-pulse` rename, healthchecked Docker stack with Redis | ✅ **Done** |
| 2 | MCP server (`ai-service/mcp_server.py`) with four typed, read-only tools | 🔜 Planned |
| 3 | Multi-step tool-calling agent with execution traces stored in Postgres and shown in the UI | 🔜 Planned |
| 4 | Batch upserts, Redis read-through cache, load-test benchmark, CI | 🔜 Planned |
| 5 | Final README with measured benchmark results | 🔜 Planned |

---

## Architecture

### System overview

```
 ┌───────────────────────────────┐                ┌───────────────────────────┐
 │ frontend :3000 (Next.js)      │                │ Claude Code / Cursor      │
 │ dashboard, trace drawer (M3)  │                │ (any MCP client)          │
 └───────┬────────────────┬──────┘                └─────────────┬─────────────┘
         │ HTTP           │ HTTP                                │ MCP over stdio
         ▼                ▼                                     ▼
 ┌───────────────┐ ┌──────────────────┐             ┌───────────────────────────┐
 │ backend :4000 │ │ ai-service :8000 │             │ MCP server (M2)           │
 │ NestJS+Prisma │ │ FastAPI          │             │ 4 typed, read-only tools  │
 │ REST, /health │ │ agent runner (M3)│             │                           │
 └──┬───────┬──┬─┘ └────────┬─────────┘             └─────────────┬─────────────┘
    │       │  │            │                                     │
    │       │  └────────────┴──────────────────┬──────────────────┘
    │       │                                  │ SQL
    ▼       ▼                                  ▼
 ┌───────┐ ┌─────────┐            ┌──────────────────────┐     ┌──────────────────┐
 │ Redis │ │ MongoDB │            │ PostgreSQL           │     │ ETL ingestion    │     External APIs
 │ cache │ │ news    │            │ source of truth      │◀────┤ batch upserts    │◀────  market data,
 └───────┘ └─────────┘            │ events, prices,      │     │ (M4)             │       options chains,
                                  │ agent traces (M3)    │     └──────────────────┘       macro / tariff
                                  └──────────────────────┘
```

### The same picture as a diagram (renders on GitHub)

```mermaid
flowchart LR
    subgraph External["External data"]
        MKT[Market data / options chains]
        MACRO[Macro & tariff events]
    end

    subgraph Core["Market Pulse"]
        ETL[Ingestion / ETL]
        PG[(PostgreSQL)]
        RD[(Redis cache)]
        MG[(MongoDB news)]
        BE[backend<br/>NestJS + Prisma]
        AI[ai-service<br/>FastAPI]
        MCP[MCP server<br/>FastMCP]
    end

    FE[Next.js dashboard]
    AGENTS[Claude Code / Cursor]

    MKT --> ETL
    MACRO --> ETL
    ETL --> PG
    BE --> PG
    BE --> RD
    BE --> MG
    AI --> PG
    MCP --> PG
    FE --> BE
    FE --> AI
    AGENTS -- "MCP (stdio)" --> MCP
```

### Services

| Service | Port | Language | Responsibility |
|---|---|---|---|
| `frontend` | 3000 | TypeScript / Next.js 14 | Dashboard, tariff explorer, trends, reports |
| `backend` | 4000 | TypeScript / NestJS 11 + Prisma 6 | REST API, data model, scheduled ingestion, health reporting |
| `ai-service` | 8000 | Python 3.11 / FastAPI | AI briefs, the agent runner (M3), the MCP server (M2) |
| `postgres` | 5432 | PostgreSQL 16 | Source of truth for all structured data |
| `redis` | 6379 | Redis 7 | Cache only (capped memory, LRU eviction, no persistence) |
| `mongo` | 27017 | MongoDB 7 | News articles (to be merged into Postgres in M4) |
| `pgadmin`, `mongo-express` | 5050, 8081 | n/a | Optional admin UIs (`--profile tools`) |

---

## How it works

### 1. Startup is ordered by health, not by `sleep`

Each container declares a **healthcheck**, and each dependent service waits for `condition: service_healthy`. A service doesn't start until the services it needs are actually accepting work, not just running.

```mermaid
flowchart LR
    PG[postgres<br/>pg_isready] --> BE
    MG[mongo<br/>mongosh ping] --> BE
    RD[redis<br/>redis-cli ping] --> BE
    PG --> AI
    RD --> AI
    BE[backend<br/>GET /health] --> FE[frontend<br/>GET /]
    AI[ai-service<br/>GET /health] --> FE
```

**Why it matters:** previously `depends_on` only waited for containers to *start*. The backend could boot before Postgres accepted connections and crash, and `deploy.sh` covered for it with `sleep 10`. Now `docker compose up --wait` returns only when the whole stack is healthy, and fails loudly if it isn't.

### 2. `/health` checks the real dependencies

The backend's `GET /health` sends a real query to each dependency in parallel:

| Dependency | Probe | Timeout |
|---|---|---|
| Postgres | `SELECT 1` through Prisma | 1.5 s |
| MongoDB | `admin().ping()` | 1.5 s |
| Redis | `PING` | 1.5 s |

It returns **200** when all three answer. Otherwise it returns **503** with a per-dependency report, so whoever is debugging sees *which* dependency failed and why:

```json
{
  "status": "degraded",
  "dependencies": {
    "postgres": { "status": "up",   "latencyMs": 2 },
    "mongo":    { "status": "up",   "latencyMs": 2 },
    "redis":    { "status": "down", "latencyMs": 1,
                  "error": "Stream isn't writeable and enableOfflineQueue options is false" }
  }
}
```

That output came from a real run: we stopped Redis while the backend was running, watched `/health` flip to 503 at once, then restarted Redis and saw it return to 200 without restarting the backend.

**Why fail fast:** the Redis client is configured with `enableOfflineQueue: false`. Without that, commands sent during an outage are queued in memory and requests hang until they time out. A cache that hangs is worse than having no cache.

### 3. Data model

Prisma owns the schema (`backend/prisma/schema.prisma`), and migrations live in `backend/prisma/migrations/`. The container runs `prisma migrate deploy` before starting. That command is idempotent: it applies only migrations that haven't run yet.

Core tables: `TariffEvent` (source/target country, sector, rate, dates, AI impact score), `Country`, `Sector`, `SectorData`, `Stock`, `StockPrice`, `StockMarket`, `StockImpact`, `NewsArticle`, `User`, `Alert`, `SavedSearch`, `Report`.

---

## MCP: letting AI agents query Market Pulse

> **Status: designed, being built in Milestone 2.** This section explains what MCP is, how Market Pulse will use it, and exactly how you will connect to it. The connection config works as soon as `ai-service/mcp_server.py` lands.

### What MCP is, in one paragraph

The **Model Context Protocol** is an open standard for connecting AI assistants to tools and data. An MCP **server** publishes a list of tools, each with a name, a description and a JSON schema for its inputs. An MCP **client** (Claude Code, Cursor, Claude Desktop and others) starts the server, reads the tool list, and lets the model call those tools during a conversation. Think of it as a USB port for AI: you write the integration once and any compliant client can use it.

### Why Market Pulse has an MCP server

Without MCP, asking an assistant "how exposed is my portfolio to the new semiconductor tariffs?" gets you either a guess from training data or a copy-paste session. With MCP, the assistant calls our tools, gets **current numbers from our database**, and reasons over them. Market Pulse becomes a data source any agent can use, not just a website.

### The four tools

Every tool is **read-only** and has **strict Pydantic v2 schemas** for both input and output. Failures come back as structured error objects, never as stack traces.

| Tool | Input | Returns |
|---|---|---|
| `get_equity_snapshot` | `ticker: str` | Last price, intraday change %, volume, and a `data_as_of` timestamp so the agent knows how fresh the data is |
| `get_options_volatility_metrics` | `ticker: str` | Implied-volatility skew (OTM put IV minus OTM call IV), put/call volume ratio, unusual-flow flags |
| `query_macro_tariff_events` | `sector: str \| None`, `limit: int = 10` | Normalized tariff/macro events from Postgres, newest first |
| `compute_portfolio_exposure` | `tickers: list[str]`, `weights: list[float]` | Weighted volatility plus event sensitivity (how many recent events touch each holding's sector) |

### How a call flows

```mermaid
sequenceDiagram
    actor You
    participant Client as Claude Code / Cursor
    participant MCP as mcp_server.py (FastMCP)
    participant PG as PostgreSQL
    participant MD as Market data source

    You->>Client: "How exposed is NVDA/AAPL 60/40 to tariff news?"
    Client->>MCP: list_tools()
    MCP-->>Client: 4 tools + JSON schemas
    Client->>MCP: query_macro_tariff_events(sector="Semiconductors")
    MCP->>PG: SELECT … ORDER BY effective_date DESC LIMIT 10
    PG-->>MCP: rows
    MCP-->>Client: validated JSON (Pydantic)
    Client->>MCP: compute_portfolio_exposure(["NVDA","AAPL"], [0.6,0.4])
    MCP->>MD: prices / implied vol
    MCP->>PG: events by sector
    MCP-->>Client: weighted vol + event sensitivity
    Client-->>You: Answer grounded in live numbers
```

### Connecting it (once Milestone 2 ships)

The server uses the **stdio** transport: the client launches it as a subprocess and talks to it over stdin/stdout. No port is opened and there is no network auth to configure.

**Claude Code.** Either run this one command from the repo root:

```bash
claude mcp add market-pulse \
  --env DATABASE_URL=postgresql://postgres:postgres@localhost:5432/market_pulse \
  -- python ai-service/mcp_server.py
```

…or commit a project-scoped `.mcp.json` at the repo root, so everyone who clones the repo gets the server:

```json
{
  "mcpServers": {
    "market-pulse": {
      "command": "python",
      "args": ["ai-service/mcp_server.py"],
      "env": {
        "DATABASE_URL": "postgresql://postgres:postgres@localhost:5432/market_pulse"
      }
    }
  }
}
```

**Cursor.** Put the same JSON in `.cursor/mcp.json`.

**Check that it's connected.** In Claude Code, run `/mcp`. `market-pulse` should be listed with 4 tools. Then ask something like *"Use market-pulse to list the 5 most recent tariff events for Semiconductors."*

**Prerequisite:** Postgres must be reachable from your machine. `docker compose up -d postgres` publishes it on `localhost:5432`.

### Safety design

| Risk | Guardrail |
|---|---|
| The agent changes data | Every tool is read-only. The database role used by the MCP server will have only `SELECT` access. |
| The agent sends bad arguments | Pydantic validates input before any query runs. Mismatched `tickers`/`weights` lengths and weights that don't sum to 1 are rejected. |
| A slow database or API stalls the agent | Each tool has a timeout and returns `{"error": {"code": "TIMEOUT", ...}}` rather than hanging. |
| SQL injection | Queries are parameterized. Tool inputs never reach SQL as strings. |
| Stale data presented as live | Every response carries a `data_as_of` timestamp. |

---

## Tech stack

| Layer | Technology | Why this choice |
|---|---|---|
| Frontend | Next.js 14, TypeScript, Tailwind CSS, Chart.js | Server rendering, typed components, quick charting |
| API | NestJS 11, Prisma 6 | Structured modules and dependency injection; a typed database client generated from one schema |
| AI / MCP | Python 3.11, FastAPI, Pydantic v2, MCP Python SDK (M2) | The official MCP SDK is Python-first, and Pydantic gives runtime-validated schemas |
| Primary store | PostgreSQL 16 | Relational joins (events ↔ sectors ↔ stocks), `ON CONFLICT` upserts |
| Cache | Redis 7 | Sub-millisecond reads for hot endpoints, TTL-based expiry |
| News store | MongoDB 7 | Legacy, scheduled to merge into Postgres |
| Infrastructure | Docker Compose with healthchecks | One-command reproducible stack |
| Testing | Jest (backend), pytest (ai-service) | Native test runners for each language |

---

## Getting started

### Prerequisites

- **Docker Desktop** (for the full stack), *or*
- Node.js 20+, Python 3.11+, plus local Postgres, Redis and MongoDB (to run the services directly)

### Option A: everything in Docker (recommended)

```bash
git clone https://github.com/PaulAdutwum/Market_Pulse.git market-pulse
cd market-pulse

docker compose up --build --wait     # returns once every service is healthy
docker compose ps                    # every service should show "(healthy)"

curl localhost:4000/health           # dependency report
open http://localhost:3000           # dashboard
open http://localhost:4000/api/docs  # Swagger UI
```

Optional admin UIs: `docker compose --profile tools up -d` starts pgAdmin on `:5050` and mongo-express on `:8081`.

### Option B: run the app code on your host (hot reload)

```bash
docker compose up -d postgres mongo redis      # datastores only

cd backend
cp .env.example .env
npm ci
npx prisma migrate deploy                      # create tables
cd ..

python3 -m venv .venv && source .venv/bin/activate
pip install -r ai-service/requirements-dev.txt

cd frontend && npm ci && cd ..

./start-services.sh                            # tmux: backend / ai-service / frontend
```

### Production

```bash
cp .env.example .env    # fill in POSTGRES_PASSWORD, JWT_SECRET, API_URL
./deploy.sh             # builds, starts, and waits until everything is healthy
```

In production the datastores aren't published to the host, every service has `restart: unless-stopped`, and missing required secrets stop `docker compose` immediately (`${VAR:?message}`) instead of starting with empty values.

---

## API reference

Interactive docs are at **`http://localhost:4000/api/docs`** (Swagger).

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Dependency health: 200 or 503 with per-dependency status |
| GET | `/api/tariffs` | Tariff events. Filters: `sourceCountry`, `targetCountry`, `sector`, `startDate`, `endDate`, `limit`, `offset` |
| GET | `/api/tariffs/:id` | One tariff event with countries, sector and stock impacts |
| GET | `/api/tariffs/impact/sectors` | Average tariff rate and event count per sector |
| GET | `/api/tariffs/impact/countries` | Imposed/received tariff stats per country |
| GET | `/api/tariffs/timeline` | Recent events for timeline charts |
| POST/PUT/DELETE | `/api/tariffs[/:id]` | Admin/analyst writes (JWT; see [limitations](#design-trade-offs-and-known-limitations)) |
| GET | `/news`, `/news/:id`, `/news/search`, `/news/trending` | News articles (MongoDB) |
| GET | `ai-service :8000 /health` | ai-service liveness |
| GET | `ai-service :8000 /api/tariffs/{product_code}` | Combined tariff lookup |

---

## Testing

```bash
# backend: unit tests + type check
cd backend && npx jest && npx tsc --noEmit

# ai-service: tests + lint
cd ai-service && python -m pytest -q && ruff check .
```

| Suite | What it covers | Count |
|---|---|---|
| `backend/src/app.controller.spec.ts` | `/health` returns 200 when everything is up and 503 with the report when any dependency is down | 3 |
| `backend/src/health/health.service.spec.ts` | Probe up/down/timeout paths; a degraded report names the failing dependency | 5 |
| `ai-service/tests/test_health_and_dates.py` | `/health`; lookback-window dates across year boundaries, leap days and month ends | 6 |

Beyond the unit tests, Milestone 1 was checked by booting the compiled backend against **real** Postgres, Redis and MongoDB instances, applying the migration, calling `/health` and `/api/tariffs`, and stopping and restarting Redis while it ran.

---

## Engineering log: decisions and reasoning

Each entry records what we chose, what we considered, and why.

### Keep NestJS for the API rather than rewriting it in FastAPI

The original plan assumed a FastAPI backend. The audit showed the API is **NestJS + Prisma** with about 1,100 lines of working service code. Rewriting it would have thrown away tested logic for no user-visible benefit. Instead:
- **TypeScript (NestJS)** serves the REST API and owns the schema through Prisma.
- **Python (FastAPI)** hosts the AI work (agent, MCP server), where the official MCP SDK and Pydantic are strongest.

The trade-off is two languages to maintain, which is a realistic pattern: each language is used where its ecosystem is strongest.

### Untrack generated code

`backend/generated/prisma/` (20.1 MB, including a **macOS-only** query-engine binary) was committed. That's wrong in two ways: generated code goes stale whenever the schema changes, and a macOS binary can't run in a Linux container. The Prisma client is now generated into `node_modules` at build time (`npx prisma generate` in the Dockerfile), so it always matches both the schema and the platform.

### Migrations instead of "the database will figure it out"

There were no migrations, so a fresh Postgres had **no tables** and every query would fail. `0001_init` was generated from the schema with `prisma migrate diff --from-empty`, and the container applies it on startup with `migrate deploy`. That command is safe to run on every boot because it skips migrations that were already applied.

### One Prisma client, not one per module

`PrismaService` was listed as a provider in both `AppModule` and `TariffsModule`. In NestJS each listing creates **its own instance**, which means two separate connection pools to the same database. A single `@Global()` `PrismaModule` gives the app exactly one pool.

### Redis as a cache, never a store

Redis runs with persistence off (`--save "" --appendonly no`), a memory cap (`--maxmemory 128mb`) and `allkeys-lru` eviction. That makes it physically impossible for Redis to become a second source of truth or grow without bound. Losing Redis costs speed, never data.

### Remove unused dependencies

| Change | Before | After |
|---|---|---|
| Backend npm packages (`package-lock.json` entries) | 1,115 | 950 |
| ai-service Python requirements | 21 | 6 |

The ai-service pinned `torch`, `prophet`, `xgboost`, `transformers` and `scikit-learn`, and **none of them was imported anywhere**. They added gigabytes to the image and minutes to every build. The backend shipped GraphQL/Apollo, TypeORM and `pg`, also unused (Prisma talks to Postgres directly). Dependencies are added back only when code actually imports them.

```mermaid
xychart-beta
    title "Backend npm packages installed"
    x-axis ["Before M1", "After M1"]
    y-axis "Packages" 0 --> 1200
    bar [1115, 950]
```

```mermaid
xychart-beta
    title "ai-service Python requirements"
    x-axis ["Before M1", "After M1"]
    y-axis "Requirements" 0 --> 25
    bar [21, 6]
```

### Dev images run the same way as production images

The old dev compose mounted the source folder over `/app` in each container. That **hid the `dist/` and `.next/` folders built inside the image**, so `npm run start` / `start:prod` had nothing to run. Dev compose now runs the built images exactly as production does. Hot reload lives in `start-services.sh` (app code on the host, datastores in Docker). It's one way to run each thing, with no hidden differences.

---

## Bugs found and fixed

Each was found during the Milestone 1 audit and confirmed by reproducing it before fixing it.

| # | Symptom | Root cause | Fix | Verified by |
|---|---|---|---|---|
| 1 | Backend crashed on boot: `@prisma/client did not initialize yet` | The schema generated the client to `generated/prisma`, but the code imported `@prisma/client` | Generate to the default location, untrack `generated/` | Backend boots against real Postgres |
| 2 | Backend crashed on boot: `Query root type must be provided` | `GraphQLModule` was registered but the code had **zero resolvers** | Removed GraphQL (unused) | Backend boots; all routes map |
| 3 | Date-range filters ignored `startDate` | `...{effectiveDate:{gte}}` followed by `...{effectiveDate:{lte}}`: the second spread **overwrote** the first | `effectiveDateRange()` helper merges both bounds; used at all 5 call sites | Type check; ranged query returns 200 |
| 4 | Type errors hidden | The code had been compiled against an empty, ungenerated Prisma stub, so `tsc` "passed" without checking any Prisma types | Real client plus `Prisma.TariffEventWhereInput` annotations | `tsc --noEmit` clean |
| 5 | `/health` always said "connected" | Hard-coded response | Real parallel probes with timeouts; 503 when degraded | Unit tests, plus stopping Redis live |
| 6 | `calculate_start_date("6m")` crashed from January to June | `end_date.replace(month=month - 6)` produces month ≤ 0 | `pd.DateOffset(months=…)` | 5 parametrized tests (year boundary, leap day, month end) |
| 7 | `calculate_start_date("1y")` crashed on Feb 29 | `replace(year=year - 1)` gives Feb 29 in a non-leap year | Same as #6 | Leap-day test case |
| 8 | Docker images could contain host `node_modules` | `.gitignore` excluded `.dockerignore`, so none existed and `COPY . .` copied everything | Per-service `.dockerignore`, removed from `.gitignore` | Files present and tracked |
| 9 | `start-services.sh` started only the backend | `cd backend && … &` then `cd ai-service` ran relative to the wrong directory | Each service runs in its own subshell with absolute paths | `bash -n`; code review |
| 10 | `deploy.sh` broke on quoted `.env` values | `export $(cat .env \| xargs)` splits on spaces and keeps quotes | `set -a; source .env; set +a`, plus `--wait` instead of `sleep 10` | `bash -n` |
| 11 | Two database connection pools | `PrismaService` provided in two modules | Global `PrismaModule` | Boot log shows one `PrismaModule` |
| 12 | Backend image wouldn't run NestJS 11 | Dockerfile used Node 18; NestJS 11 requires Node ≥ 20 | `node:20-alpine` + `openssl` for Prisma | n/a (Docker not available on the dev machine) |
| 13 | Frontend container port mismatch | Dockerfile `EXPOSE 3001`, app listens on 3000 | `EXPOSE 3000`, explicit `PORT`/`HOSTNAME` | n/a |

---

## Benchmarks

**No benchmark numbers are published yet, on purpose.** Milestone 4 adds `scripts/benchmark_pipeline.py` (asyncio + httpx, 1,000 requests against the local Docker stack, reporting P50/P95/P99 latency and requests per second). This table will be filled **only** from real runs of that script, together with the hardware and settings used.

| Endpoint | Cache | P50 | P95 | P99 | Req/s |
|---|---|---|---|---|---|
| *pending Milestone 4* | | | | | |

---

## Design trade-offs and known limitations

**Things that are true today and that we're not hiding:**

- **The frontend still renders mock data.** `frontend/src/services/apiService.ts` returns `mockData.ts` instead of calling the API. Wiring it to the real endpoints is part of Milestones 3 and 4.
- **The AI endpoints are placeholders.** `/api/summarize`, `/api/predict-impact` and `/api/recommendations` return fixed responses. Milestone 3 replaces summarization with the traced, tool-calling agent.
- **JWT-protected writes don't work yet.** The guards reference a Passport `jwt` strategy that was never registered, so `POST/PUT/DELETE /api/tariffs` currently error. Read endpoints are unaffected.
- **Scheduled ingestion isn't wired up.** `ScheduledTasksService` exists but isn't registered in any module, and it uses mock data with row-by-row inserts. Milestone 4 replaces it with batched `INSERT … ON CONFLICT DO UPDATE`.
- **There is lint debt.** The original backend has about 390 ESLint/Prettier findings, mostly formatting and `any` usage in the older services. New code is lint-clean. CI (Milestone 4) will enforce lint on all files.
- **Two databases.** MongoDB holds only news, and Postgres already has a `NewsArticle` table. Consolidating removes a service, a healthcheck and a failure mode.

**Design trade-offs we chose deliberately:**

| Decision | Benefit | Cost |
|---|---|---|
| `/health` fails if *any* dependency is down | Docker and load balancers get an honest signal | A Redis outage marks the backend unhealthy even though reads could fall back to Postgres. Revisit once the cache has a fallback path (M4). |
| Migrations run on container start | No manual step; fresh databases just work | With several backend replicas, they'd race to migrate. At that scale, move it to a one-off job. |
| No bind mounts in dev compose | Dev behaves exactly like prod | No hot reload in Docker; use `start-services.sh` for that. |
| MCP over stdio (planned) | No port, no auth surface, works with every client | One server process per client session. HTTP transport would be needed for a shared remote server. |
| Cache with TTL expiry (planned) | Simple, and stale data is bounded by the TTL | Readers can see data up to one TTL old. Writes will also delete the affected keys to narrow that window. |

---

## Roadmap

- [x] **M1** Audit, rename, healthchecked stack, Redis, real `/health`, migrations, 13 bug fixes
- [ ] **M2** `mcp_server.py`: 4 read-only FastMCP tools, Pydantic I/O, timeouts, structured errors, `.mcp.json`
- [ ] **M3** `agent_runner.py`: bounded tool-calling loop (max 4 hops), `MarketBriefSchema` validation with retry, `agent_execution_traces` table, `GET /api/v1/traces/{trace_id}`, trace drawer in the UI
- [ ] **M4** Batch upserts, Redis read-through cache with invalidation, `scripts/benchmark_pipeline.py`, full pytest/Jest suites, GitHub Actions CI
- [ ] **M5** Benchmark results and final documentation pass

---

## License

See [LICENSE](LICENSE).
