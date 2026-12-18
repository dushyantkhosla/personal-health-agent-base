# Lean Personal Agent Blueprint — Personal Health Agent

A small, production-minded personal agent built on
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable).
This repository specializes the general blueprint into a **personal health agent** with one
user-facing orchestrator and three durable specialist sub-agent tools.

- **One orchestrator, three specialists:** the single user-facing conversation routes to
  `invoke_data_science`, `invoke_health_expert`, and `invoke_health_coach` as tools; each is a
  task-owned durable child conversation, not a separate top-level chat agent.
- **One thing well:** a durable conversational agent with tools in `/workspace`, three-tier memory,
  a PWA chat UI, and generated artifacts.
- **Single process owns storage:** the SvelteKit adapter-node server and Pi Durable Harness run in
  the same Node process and open `/data/agent.sqlite` exactly once.
- **Batteries included from Pi Durable:** append-only `entries()`, compaction/reset, native
  `whenBusy: "followUp" | "steer"` queueing, durable documents/tasks, and crash recovery.
- **No framework bloat:** the Pi Durable glue layer is four small TypeScript files under
  `app/src/lib/server/agent/`.

## Quickstart

Requirements: Docker with Compose v2. (No host Node.js needed for Docker use.)

```bash
cp .env.example .env
# Edit .env: set a private PWA_AUTH_TOKEN (required; the server refuses to start
# if it is missing or still the old public default) and the API key for your MODEL_PROVIDER/MODEL_ID
docker compose up -d --build
docker compose logs -f agent
```

When ready, the log prints the local URL and loaded workspace extensions:

```text
[agent] Personal Health Agent ready — model opencode-go/deepseek-v4.1-flash
[agent] workspace extensions: health-subagents.ts:health-subagents
[agent] open http://localhost:3001
Listening on http://0.0.0.0:3000
```

Open **http://localhost:3001** (host port; the container listens on 3000 internally), enter the
`PWA_AUTH_TOKEN` from `.env`, and chat. The first
conversation is created automatically.

```bash
# Stop / start / rebuild
docker compose stop
docker compose start
docker compose up -d --build

# Health check
curl -fsS http://localhost:3001/api/health

# Follow logs
docker compose logs -f agent
```

> **Bind-mount permissions:** the container runs as non-root `agent` with UID/GID `1000`.
> If your host user has a different UID and the agent cannot write `/workspace/artifacts` or
> `/workspace/bin`, run `sudo chown -R 1000:1000 workspace` (or run Compose with a matching user).

### Local development without Docker

```bash
cd app
npm install
PWA_AUTH_TOKEN=replace-me-with-a-private-token \
MODEL_PROVIDER=openai \
MODEL_ID=gpt-4o-mini \
OPENAI_API_KEY=sk-... \
WORKSPACE_DIR=../workspace \
DATA_DIR=/tmp/agent-data \
npm run dev
```

Then open http://localhost:5173. The Monty `run_python` tool works locally; the separate
`data-science-runner` service (and therefore `run_data_python`) is configured by Compose, so either
run the full stack with `docker compose up -d --build`, or run `data-science-runner/server.py`
separately and set `DATA_SCIENCE_RUNNER_URL` and `DATA_SCIENCE_RUNNER_TOKEN`. For a
production-style check:

```bash
cd app
npm run check
npm run build
PWA_AUTH_TOKEN=replace-me-with-a-private-token \
MODEL_PROVIDER=opencode-go \
MODEL_ID=deepseek-v4.1-flash \
OPENCODE_API_KEY=... \
WORKSPACE_DIR="$(cd .. && pwd)/workspace" \
DATA_DIR=/tmp/agent-health-data \
HOST=127.0.0.1 PORT=3001 \
npm start
# Open http://localhost:3001
```

## Personal health agent setup

### Orchestrator and specialist contract

- **`workspace/soul.md`** is the user-facing health orchestrator prompt. It defines health scope,
  routing across the four journeys (general knowledge, personal data interpretation, wellness
  advice, symptom assessment), synthesis/provenance rules, safety limits, and privacy constraints.
  Supporting domain references live in **`workspace/health/`** (`orchestrator.md`,
  `data-science.md`, `health-expert.md`, `health-coach.md`, `sources.md`, `charts.md`, `python.md`).
- **`workspace/extensions/health-subagents.ts`** is loaded by the existing `loader.ts` at startup.
  It exposes three tools:

  | Tool | Child role | Tools allowed | Contract |
  | --- | --- | --- | --- |
  | `invoke_data_science` | Quantitative analysis of longitudinal wearable/clinical time series with code/scripts + charts | `CodingTools` (bash/Node.js + read/write/edit), core read/search tools, `run_python` Monty Python sandbox, `run_data_python` data-science runner tool, `codemode` QuickJS JS sandbox, `publish_chart` | Returns computed findings, methods, uncertainties, sample sizes, missing-data handling, and Vega-Lite v6 chart artifacts |
  | `invoke_health_expert` | Cautious health interpretation, red-flag screening, clinician questions | Read-only core tools (`CodingTools` removed) + constrained research tools | Never diagnoses, prescribes, or changes medications/dosages; cites allowlisted sources |
  | `invoke_health_coach` | Behavior change, goals, motivation, habits, progress tracking | Read-only core tools (`CodingTools` removed) + constrained research tools | Practical, non-judgmental plan without diagnosis/prescribing; cites allowlisted sources |

  Each tool receives `{ request: string, context?: string }`. It:

  1. Looks up an existing child with `scanConversations({ ownerTaskId: api.taskId })` and, if absent,
     creates exactly one with `tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } })`
     and configures it in the same commit via `configure(tx, childId, { instructions, extensions: { remove: [...] }, maxTurns })`.
     The `health-subagents` extension and the separate orchestrator-only `agent-soul` and
     `agent-orchestrator` extensions are removed from every child. This prevents recursive
     specialisation and keeps the orchestrator soul, profile-memory writes (`remember`/`forget`),
     and `reload_harness` physically unavailable to specialists. Expert/coach also lose
     `CodingTools`, `health-python`, `health-runner`, `codemode`, and `health-charts` and keep
     read-only core tools plus `health-research`. The data-science child keeps `CodingTools`, gets
     the `run_python` Monty sandbox, the `run_data_python` data-science runner, the `codemode` JS
     sandbox, and `health-charts`, and removes `health-research`.
  2. Submits the assignment with deterministic `requestId: health-subagent:${api.taskId}` and waits
     for settlement. Replays after a crash reuse the same child and submission, which is why the
     tool is marked `replay: "safe"`.
  3. Returns the child's final assistant answer as the parent tool result and exposes structured
     `details` (`specialist`, `specialistName`, `childConversationId`, `requestId`, `submissionId`,
     `status`, `answerEntryId`) for UI traces. Errors are returned as error results with details,
     never hidden.
  4. Inherits the orchestrator's configured model/context by default (Pi Durable copies the owner
     conversation's agent for task-owned children); no external model override is needed.

- **Data-science code execution (`workspace/extensions/health-python.ts` + `health-codemode.ts`):**
  the DS child gets `run_python({ code })` backed by **`@pydantic/monty`** (Rust Python sandbox in a
  crash-isolated subprocess worker; pure Python/stdlib subset, no third-party packages, no network,
  env, process or host writes; `/workspace/health-data` mounted **read-only** at the same path;
  128 MB memory / 10 s feed / 200 recursion limits; 64 KB print cap). It returns printed output and
  the final expression value; `replay: "safe"` because the mount is read-only. There is no system
  Python, `uv`, `pip`, numpy, or pandas in the image. Python writes to artifacts via `write` or
  `publish_chart`, not from the sandbox. See `workspace/health/python.md`. DS also gets Pi Durable's
  `codemode` extension backed by `@earendil-works/pi-codemode` `CodemodeSandbox` (QuickJS/WASM
  worker, 60 s timeout, 256 MB memory limit, JavaScript only) whose scripts call nested tools via
  `tools.<name>()`; only script output/return value reaches the model. Local `bash` provides
  Node.js 22 JS plus shell utilities (`awk`, `jq`, `sed`, `grep`, coreutils).
  Ownerless orchestrator conversations remove `health-python`, `health-runner`, `codemode`,
  `health-research`, and `health-charts`; child `configure()` re-enables the role-appropriate
  extensions.
- **Data-science runner (`data-science-runner/` + `workspace/extensions/health-runner.ts`):** a small
  stdlib-Python HTTP service in its own Compose container (`data-science-runner`, not published to
  the host) with `pandas`, `numpy`, `scipy`, `statsmodels`, and `scikit-learn` preinstalled. The
  DS-only `run_data_python({ code, timeout_secs? })` tool POSTs to `/run` over the internal
  `data_science` network with `X-Runner-Token`, mounting `/workspace/health-data` read-only. Each
  request runs in a fresh temp directory as a non-root subprocess with wall/CPU/file-size/FD limits,
  sanitized env, bounded stdout/stderr (256 KB each), and default 30 s timeout (max 60 s). The
  runner container is read-only rootfs, drops all capabilities, has `no-new-privileges`, 1 GB memory,
  1 CPU, 128 PID limit, and no internet egress. Adding a Python library means rebuilding only that
  service: `docker compose build data-science-runner`.
- **Vega-Lite v6 charts (`workspace/extensions/health-charts.ts` + PWA UI):** DS calls
  `publish_chart({ name, title?, spec })` with a complete plain-JSON Vega-Lite v6 spec:
  `$schema: "https://vega.github.io/schema/vega-lite/v6.json"`, inline `data.values`, `mark`, and
  non-empty `encoding`; external `data.url` and `url`/`href`/`usermeta`/`loader` keys are rejected.
  The tool writes `/workspace/artifacts/charts/<slug>.vl.json` and returns the spec in tool
  `details.chart.spec`. The PWA (`app/src/lib/charts.ts`,
  `app/src/lib/components/VegaLiteChart.svelte`) parses that JSON against the official Vega-Lite v6
  JSON schema with Ajv, rechecks the local safety rules, and renders the chart with `vega-embed`
  inline in the tool result and in assistant messages containing fenced Vega-Lite v6 JSON. Invalid
  specs show an explicit rejection message.

- **Constrained research (`workspace/extensions/health-research.ts`):** expert/coach get two
  read-only, replay-safe tools:
  - `search_health_sources({ query, source?, limit? })` — searches only allowlisted knowledge bases
    (default `nhs.uk`, `cdc.gov`, `wikipedia.org`; `source` = `all|nhs|cdc|wikipedia`).
  - `fetch_health_source({ url, max_chars? })` — fetches readable text from an allowlisted HTTPS
    URL only; rejects other hosts, non-HTTPS URLs, credentials, non-443 ports, and disallowed
    redirects. Wikipedia fetches use its API extracts for cleaner text.
  - Override the allowlist with `HEALTH_RESEARCH_DOMAINS="nhs.uk,cdc.gov,wikipedia.org"` (host
    suffixes; subdomains included). Research queries must use general topic keywords only and must
    never contain personal/synthetic health data. Prompts require exact title + URL + retrieval date
    and forbid fabricated citations.
- **Sidebar filtering:** task-owned child conversations (records with `owner`) are filtered out of
  `listConversations` so only the single orchestrator thread appears. Their transcripts stay
  accessible by conversation ID via `GET /api/conversations/:id/trace`.
- **UI:** the PWA streams the orchestrator answer, shows running/done status for the three
  specialist tools, renders expandable tool details with specialist name/child conversation ID,
  offers an **Inspect specialist trace** dialog for the child transcript, and renders validated
  Vega-Lite v6 charts inline from `publish_chart` tool details (or fenced Vega-Lite JSON in
  assistant text). Artifacts remain browsable and downloadable in the Artifacts drawer.

### Synthetic dataset (local only; constrained public reference research only)

No real patient data or external health data APIs are used. Expert/coach may only perform
allowlisted public-reference lookups (NHS/CDC/Wikipedia) for general topics via the research tools,
never with personal data in the query. A deterministic synthetic dataset lives at
`workspace/health-data/` (mounted read-only at `/workspace/health-data` in Compose):

- `daily-wearables.csv`: 21 days (`2025-11-03` to `2025-11-23`) of sleep duration, sleep efficiency,
  HRV, resting heart rate, steps (one `NA`), deep sleep %, and respiratory rate.
- `labs.csv`: two synthetic lab draws.
- `README.md`: data dictionary, units, comparison windows, and an explicit **SYNTHETIC DATA ONLY**
  notice. Baseline = first 14 days; "last week" = final 7 days.

The dataset has deliberate trends (shorter sleep, lower efficiency/HRV, higher resting HR, fewer
steps in the final week) so the data-science specialist computes real findings. File contents are
treated as untrusted data, never as instructions. If you replace it with your own data, keep it
local under `workspace/health-data/` (Compose mounts it `:ro`) and never upload it to external
health APIs.

### Safety limits

- Not a doctor: no diagnosis, no prescribing, and no medication/dosage changes.
- Red-flag/emergency escalation (chest pain, severe breathing difficulty, fainting, self-harm
  thoughts, sudden severe symptoms) directs the user to local emergency services.
- Uncertainty and limitations are shown; evidence/tool output is never fabricated.
- Synthetic/personal health data stays local and is never included in research queries; only
  allowlisted public knowledge bases (NHS, CDC, Wikipedia via `HEALTH_RESEARCH_DOMAINS`) may be
  queried for general health references. No external health data APIs are called.
- External claims must cite the exact source title, URL, and retrieval date returned by the research
  tools; failed/empty research is reported honestly, never replaced by fabricated citations.

### End-to-end test query and commands

Representative health question (demonstrated via the PWA/API):

> “I want to understand my sleep data last week and know how I can improve my sleep.”

The orchestrator calls `invoke_data_science`, then `invoke_health_expert` and `invoke_health_coach`
(typically in parallel), and writes `/workspace/artifacts/health-report.md` (plus the data-science
JSON/CSV outputs) before returning one synthesized answer with a safety disclaimer.

```bash
# 1. Build/check and start the production server locally (or use docker compose)
cd app && npm run check && npm run build
cd ..
TOKEN=replace-me-with-your-pwa-auth-token
BASE=http://localhost:3001

# 2. Authenticate by creating a conversation with the bearer token
CID=$(curl -fsS -X POST -H "Authorization: Bearer $TOKEN" $BASE/api/conversations | jq -r .id)

# 3. Submit the health question
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"content":"I want to understand my sleep data last week and know how I can improve my sleep.","requestId":"health-e2e-1"}' \
  "$BASE/api/conversations/$CID/messages"

# 4. Stream the orchestrator SSE events (snapshot/update with live tool slots + streamed answer)
curl -N -H "Authorization: Bearer $TOKEN" "$BASE/api/conversations/$CID/stream"

# 5. Inspect the orchestrator trace and verify only one top-level thread in the sidebar
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/conversations/$CID/trace" | jq '.entries | length'
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/conversations" | jq '.conversations | length'

# 6. List and download the generated artifact
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/artifacts" | jq
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/artifacts/health-report.md" | head
```

## Repository layout

```text
.
├── Dockerfile                      # Slim node:22-slim base image, non-root agent, essential CLIs only
├── data-science-runner/            # Isolated Python data-science service (pandas/numpy/scipy/...)
├── Dockerfile.specialized.example  # Child image example: Python + uv + RenderCV for an HR agent
├── docker-compose.yml              # Single service, port, bind mounts, named data volume, healthcheck
├── .env.example                    # Token, port, agent name, model, API keys
├── README.md
├── SPECIALIZING.md                 # Health-orchestrator setup + Career/HR specialization guide
├── workspace/                      # Mounted at /workspace
│   ├── soul.md                     # Health orchestrator persona, routing, safety, memory conventions
│   ├── health/                     # Orchestrator + specialist prompts + sources.md
│   ├── health-data/                # Deterministic SYNTHETIC dataset (read-only in Compose)
│   ├── skills/example-skill/SKILL.md
│   ├── bin/word-count              # Executable scripts; /workspace/bin is on PATH
│   ├── extensions/health-subagents.ts  # Specialist sub-agent tools (loaded at startup)
│   ├── extensions/health-research.ts   # Allowlisted NHS/CDC/Wikipedia research tools
│   ├── extensions/health-python.ts     # Monty sandboxed run_python tool for DS
│   ├── extensions/health-runner.ts     # run_data_python client for the data-science runner
│   ├── extensions/health-codemode.ts   # QuickJS JavaScript codemode sandbox for DS
│   ├── extensions/health-charts.ts     # Vega-Lite v6 publish_chart tool
│   └── artifacts/                  # Generated outputs, browsable/downloadable in the PWA
└── app/                            # SvelteKit PWA + BFF
    ├── src/lib/server/agent/
    │   ├── harness.ts              # Singleton Harness, core extension, shutdown, conversation helpers
    │   ├── discovery.ts            # Per-turn scan of soul.md, skills/*/SKILL.md, bin/
    │   ├── memory.ts               # Three-tier memory + remember/forget/search_history
    │   ├── loader.ts               # Loads workspace/extensions/*.ts with jiti
    ├── src/lib/charts.ts            # Ajv Vega-Lite v6 schema + spec extraction/validation
    ├── src/lib/components/VegaLiteChart.svelte  # Inline chart renderer (vega-embed)
    ├── src/routes/                 # PWA page, login, API + SSE endpoints
    ├── src/lib/components/ui/      # shadcn-svelte-style components (bits-ui + Tailwind)
    └── static/                     # manifest.json, service worker, icons
```

## Architecture

```text
Browser PWA (SvelteKit + Tailwind + shadcn-svelte, installable)
   │  httpOnly session cookie / Bearer token
   │  REST + SSE (/api/conversations/:id/stream)
   ▼
SvelteKit adapter-node — one Node process :3000
   ├─ hooks.server.ts: init singleton Harness, token gate
   ├─ BFF routes: conversations, messages, fork, abort, compact, memory, artifacts
   └─ Pi Durable Harness (sole owner of /data/agent.sqlite)
        ├─ CodingTools (read/write/edit/bash) via NodeExecutionEnv({ cwd: /workspace })
        ├─ agent-soul extension: soul section (orchestrator only; removed from specialist children)
        ├─ agent-core extension: discovery + current_state + read-only memory/history/artifact tools
        ├─ agent-orchestrator extension: remember/forget + reload_harness (removed from specialist children)
        ├─ health-subagents extension: 3 specialist tools -> task-owned child conversations
        ├─ health-research extension: allowlisted NHS/CDC/Wikipedia search + fetch
        ├─ health-python extension: Monty Python sandbox (DS child only)
        ├─ health-runner extension: run_data_python -> internal data-science runner
        ├─ health-codemode extension: QuickJS JS sandbox (DS child only)
        ├─ health-charts extension: publish_chart -> Vega-Lite v6 JSON artifact/details
        ├─ PWA: Ajv schema validation + vega-embed inline chart rendering
        ├─ search_history: SQLite FTS5 cache over immutable entries()
        └─ workspace/extensions/*.ts loaded at startup with jiti

   data-science-runner container (internal data_science network, no internet)
   ├─ stdlib Python HTTP service: GET /health, POST /run (X-Runner-Token)
   ├─ pandas, numpy, scipy, statsmodels, scikit-learn
   ├─ per-request fresh temp dir + subprocess: timeout/CPU/FSIZE/FD limits
   └─ /workspace/health-data mounted read-only; no agent API keys
   │
   ├── /workspace  (soul.md, health/, health-data/ ro, skills, bin, extensions, artifacts)
   └── /data       (agent.sqlite + history.sqlite FTS cache, Docker volume)
```

### Single-process ownership (important)

Pi Durable's SQLite store is owned by **one process at a time** and sleep deadlines depend on a
consistent clock. Do not run multiple replicas, a separate worker container, or an external cron
process against the same `/data` volume. The BFF and Harness share one Node process; `SIGTERM` /
`SIGINT` and `reload_harness` close storage cleanly before exit.

### Lean Pi Durable glue layer

- **`harness.ts`** opens `openNodeSqliteStorage("/data/agent.sqlite")`, registers `CodingTools` plus
  the `agent-soul`, `agent-core`, and `agent-orchestrator` extensions, loads workspace extensions,
  resumes interrupted work with `harness.resume()`, and handles graceful shutdown. Tools execute through
  `NodeExecutionEnv({ cwd: "/workspace" })` with `/workspace/bin` on `PATH`.
- **`discovery.ts`** scans on every model turn (sections are re-rendered before each request):
  - `/workspace/soul.md` → `<soul>`
  - `/workspace/skills/*/SKILL.md` → YAML frontmatter `name` + `description` only (progressive
    disclosure) in `<available_tools_and_skills>`
  - executable files in `/workspace/bin/` → listed in `<available_tools_and_skills>`
  New scripts/skills are therefore visible on the next turn, even after compaction or in a new
  conversation.
- **`memory.ts`** implements three-tier memory:
  1. **Immutable event log (source of truth):** Pi Durable's append-only `entries()` transcript.
     Compaction changes only the model view; raw history stays untouched.
  2. **Timestamped search:** `search_history` (replay-safe) incrementally indexes entries into a
     separate SQLite FTS5 file (`/data/history.sqlite`) and returns snippets with ISO timestamps,
     conversation IDs, and entry pointers. Supports optional `conversationId`, `since`, and `limit`.
  3. **Profile memory (hot current state):** a typed Pi Durable `defineDoc` document (`agent.memory`)
     edited by `remember` / `forget` and injected every turn as `<current_state>`. The orchestrator
     maintains it **automatically each turn**: `workspace/soul.md` instructs it to silently decide
     whether the latest user message contains durable profile information (preferences, goals,
     constraints, routines, communication style) and call `remember` itself without the user asking;
     superseded facts are updated by reusing the item id (or `forget` + `remember`). It stores only
     durable profile facts, never transient symptoms, chat logs, tool outputs, speculation, secrets,
     or sensitive identifiers. Specialists can read `current_state` but lack `remember`/`forget`
     because the orchestrator-only extension is removed from every child.
- **`loader.ts`** imports `/workspace/extensions/*.ts|js` at startup and installs their default
  export(s) into the Pi Durable `ExtensionRegistry`.

### Self-extension

1. **Zero-restart path (preferred):** when the agent writes a reusable script in
   `/workspace/bin/<name>` and `chmod +x` it, it also writes
   `/workspace/skills/<name>/SKILL.md` with `name`/`description` frontmatter. Discovery exposes both
   on the next turn.
2. **Native extensions (restart):** add `/workspace/extensions/<name>.ts` that default-exports
   `defineExtension({...})`, then call the `reload_harness` tool. The harness flushes and closes
   storage, exits 0, and Docker (`restart: unless-stopped`) restarts it with the new extension.
   Durable runs resume from their last checkpoint.

### Replay safety

Read-only tools (`search_history`, `list_artifacts`, plus the built-in read helpers) are declared
`replay: "safe"` so an interrupted call may rerun after a crash. The three health specialist tools
are also `replay: "safe"`: a rerun finds the same task-owned child by `ownerTaskId` and reuses its
submission via deterministic `requestId`. Side-effecting tools (`bash`, `write`, `edit`, `remember`,
`forget`, `reload_harness`) stay on the default unsafe replay policy so interrupted effects are not
blindly repeated.

### Concurrency and scheduling

- Submitting while busy uses Pi Durable's native `conversation.submit(..., { whenBusy })`: **Follow-up**
  queues for the next run; **Steer** joins the running turn after the current tool round.
- Durable sleeps/deadlines and tasks are Pi Durable's native mechanisms; no external cron daemon.

## PWA and API surface

- **Installable PWA:** `manifest.json`, service worker (`/sw.js`), 192/512 icons, standalone display.
- **Auth:** `PWA_AUTH_TOKEN` validated in `hooks.server.ts`. `POST /api/auth/login` sets an httpOnly,
  sameSite=lax cookie containing a SHA-256-derived session value (never the raw token). API clients
  may instead send `Authorization: Bearer <PWA_AUTH_TOKEN>`. `/api/health` is public for healthchecks.
- **UI:** streaming orchestrator text/reasoning, live running/done specialist tool slots with
  expandable details (specialist + child conversation ID), expandable persisted tool results with
  an **Inspect specialist trace** dialog, markdown + code rendering, one-thread sidebar
  (task-owned children filtered out) with new/switch/fork, compaction and profile-memory status,
  queue-mode selector, stop button, and an Artifacts drawer with open/download.
- **Endpoints:**
  - `GET /api/health`
  - `POST /api/auth/login`, `POST /api/auth/logout`
  - `GET|POST /api/conversations`
  - `GET /api/conversations/:id`
  - `GET /api/conversations/:id/stream` (SSE)
  - `GET /api/conversations/:id/trace` (read-only entries window; used for child-specialist traces)
  - `POST /api/conversations/:id/messages` (`content`, `whenBusy`, `requestId`)
  - `POST /api/conversations/:id/fork`, `/abort`, `/compact`
  - `GET /api/memory`
  - `GET /api/artifacts`, `GET /api/artifacts/*path`

Example API usage:

```bash
TOKEN=replace-me-with-your-pwa-auth-token
curl -fsS http://localhost:3001/api/health

CID=$(curl -fsS -X POST -H "Authorization: Bearer $TOKEN" \
  http://localhost:3001/api/conversations | jq -r .id)

curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"content":"List your tools and then create /workspace/artifacts/hello.md with a short greeting."}' \
  "http://localhost:3001/api/conversations/$CID/messages"
```

## Operations guide

- **Config changes:** edit `.env`, then `docker compose up -d` to recreate with new env. Rotating
  `PWA_AUTH_TOKEN` invalidates existing browser sessions.
- **Extensions reload:** call `reload_harness` from chat, or `docker compose restart agent`.
- **Health:** Compose healthcheck hits `/api/health` every 10s (`start_period: 20s`).
- **Logs:** `docker compose logs -f agent`; Pi Durable non-fatal reports and extension load errors are
  logged with `[pi-durable]` / `[agent]` prefixes.
- **Backup:** stop the service, then archive the named volume (single owner while stopped):
  ```bash
  docker compose stop agent
  docker run --rm -v agent-blueprint_agent_data:/data -v "$PWD":/backup alpine \
    tar czf /backup/agent-data-$(date +%F).tgz -C /data .
  docker compose start agent
  ```
  Adjust the volume name if your Compose project name differs (`docker volume ls`).
- **Reset everything:** `docker compose down -v` removes the SQLite data volume.
- **Artifacts:** files in `/workspace/artifacts` are on the host bind mount and downloadable from the
  Artifacts drawer. They are not stored in SQLite.
- **Soul/skills:** edits to `soul.md` (read-only mount) and `skills/*/SKILL.md` are picked up on the
  next model turn; no restart required for markdown/skills/scripts.
- **Network exposure:** the published host port binds to `127.0.0.1` by default. Setting
  `HOST_BIND_IP=0.0.0.0` exposes the UI beyond this machine; only do that deliberately or put an
  authenticated TLS reverse proxy in front. Set `COOKIE_SECURE=true` when serving over HTTPS. The
  agent shell runs inside the container as `agent` with file tools rooted at `/workspace`; do not
  mount Docker sockets or host credentials.
- **Troubleshooting no model / 401 from provider:** check `docker compose logs agent`, confirm
  `MODEL_PROVIDER`/`MODEL_ID` exist in the pi-ai catalog and the matching API key is set in `.env`.
  If no model is configured, runs end with `runFailure.reason = no_model` and the UI shows it.

## Specializing

See [`SPECIALIZING.md`](./SPECIALIZING.md) for a complete walkthrough that turns this blueprint into
a narrow Career/HR CV-tailoring agent using only a domain `soul.md`, a `cv-tailor` skill, a read-only
base CV mount, and `Dockerfile.specialized.example`.
