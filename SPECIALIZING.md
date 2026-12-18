# Specializing the Blueprint

This repository includes a worked **personal health agent** specialization (orchestrator + three
durable specialist sub-agent tools). The second half of this guide keeps the original Career/HR
CV-tailoring walkthrough as another specialization example.

---

## Part A — Personal health orchestrator (included in this repo)

### A.1 Architecture and files

- `workspace/soul.md` — single user-facing orchestrator prompt: health scope, intent routing,
  synthesis/provenance, uncertainty, safety limits, privacy, memory/self-extension conventions.
- `workspace/health/orchestrator.md` — routing reference for the four journeys (general health
  knowledge, personal data interpretation, wellness advice, symptom assessment).
- `workspace/health/data-science.md`, `health-expert.md`, `health-coach.md` — specialist role prompts
  read by the extension when creating a task-owned child conversation.
- `workspace/health/sources.md` — constrained research allowlist, starting points, and privacy rules.
- `workspace/health/python.md` — Python execution guide: data-science runner (`run_data_python`) and
  Monty stdlib sandbox (`run_python`).
- `workspace/health/charts.md` — Vega-Lite v6 chart contract, examples, and validation/rendering rules.
- `workspace/extensions/health-subagents.ts` — `defineExtension` loaded by the existing
  `app/src/lib/server/agent/loader.ts` at harness startup. It registers the three specialist tools.
- `workspace/extensions/health-research.ts` — separate extension registering two read-only,
  replay-safe research tools for expert/coach (kept when `health-subagents` is removed from children):
  `search_health_sources({ query, source?, limit? })` and `fetch_health_source({ url, max_chars? })`.
- `workspace/extensions/health-python.ts` — `run_python({ code })` using `@pydantic/monty`
  (Rust language-level Python sandbox in crash-isolated subprocess workers). Enabled for the
  data-science child only; orchestrator/expert/coach remove it. `/workspace/health-data` is mounted
  read-only; no network/env/process/file writes and no third-party packages. Pure Python/stdlib
  subset; 128 MB / 10 s / 200 recursion limits; output returned as tool text; DS writes artifacts
  through `write`/`publish_chart`.
- `workspace/extensions/health-runner.ts` — DS-only `run_data_python({ code, timeout_secs? })`
  tool that calls the separate `data-science-runner` service over the internal Compose network.
- `data-science-runner/` — isolated real-CPython service (`server.py`, `executor.py`, `Dockerfile`,
  `requirements.txt`) with pandas/numpy/scipy/statsmodels/scikit-learn. Stdlib HTTP `/health` and
  `/run` endpoints; read-only rootfs, non-root subprocess per request, fresh temp dir, sanitized env,
  time/CPU/file-size/FD limits, bounded stdout/stderr, 1 GB / 1 CPU / 128 PID limits, no internet
  egress, and `/workspace/health-data:ro`.
- `workspace/extensions/health-codemode.ts` — `createCodemodeExtension` with a `CodemodeSandbox`
  (`@earendil-works/pi-codemode`, QuickJS/WASM worker; JavaScript only, 60s timeout, 256 MB limit,
  `models: false`). Enabled for the data-science child only; orchestrator/expert/coach remove it.
  Data-science execution options: `bash` provides Node.js 22 JS and POSIX shell/`awk`/`jq`; Python
  runs through `run_python` (Monty); `codemode` scripts orchestrate injected tools via
  `tools.<name>()`.
- `workspace/extensions/health-charts.ts` — `publish_chart({ name, title?, spec })`: validates a
  plain JSON Vega-Lite v6 spec (`$schema`, inline `data.values`, `mark`, `encoding`; no external
  URLs), writes `/workspace/artifacts/charts/<slug>.vl.json`, and returns the spec in
  `details.chart.spec` for inline UI rendering.
- `app/src/lib/charts.ts` + `app/src/lib/components/VegaLiteChart.svelte` — client-side Ajv
  validation against the official `vega-lite` v6 JSON schema and rendering via `vega-embed` (SVG,
  AST/interpreter, actions disabled); also extracts fenced Vega-Lite v6 JSON from assistant text.
- `workspace/health-data/` — deterministic **SYNTHETIC** dataset + data dictionary, mounted `:ro`
  at `/workspace/health-data` in `docker-compose.yml`.
- `app/src/lib/server/conversations.ts` — filters task-owned child conversations (`record.owner`) out
  of `listConversations`, so the sidebar shows one orchestrator thread.
- `app/src/routes/api/conversations/[id]/trace/+server.ts` — read-only entries endpoint used to
  inspect a specialist child transcript from tool details in the PWA.
- `app/src/routes/+page.svelte` — live tool status/output/details, persisted tool result details
  with child conversation ID, **Inspect specialist trace** dialog, health suggestion prompts, and
  the existing Artifacts drawer.

### A.2 Specialist tool contract

Tools exposed by `health-subagents.ts`:

- `invoke_data_science({ request, context? })` — numerical/longitudinal analysis with code/scripts;
  returns computed values, methods, sample sizes, missingness handling, and uncertainty. It can use
  `bash` (Node.js/JS + shell), `run_data_python` (real pandas/numpy/scipy/statsmodels/scikit-learn in
  the isolated runner), `run_python` (Monty Python sandbox, pure stdlib subset), the QuickJS
  `codemode` JS sandbox, and `publish_chart` for inline Vega-Lite v6 charts.
- `invoke_health_expert({ request, context? })` — cautious medical/health interpretation, red flags,
  uncertainty, questions for a clinician; never diagnosis or medication/dosage changes; may research
  allowlisted NHS/CDC/Wikipedia sources and must cite exact titles + URLs + retrieval dates.
- `invoke_health_coach({ request, context? })` — behavior-change goals, habits, motivation, progress
  tracking; no diagnosis or prescribing; may research allowlisted sources and cite them.

Implementation contract (Pi Durable pattern):

1. **Idempotent child creation:** inside `api.commit(tx => ...)`, look up
   `tx.scanConversations({ ownerTaskId: api.taskId })`; if none exists, call
   `tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } })` and
   `configure(tx, childId, { instructions, extensions: { remove: [...] }, maxTurns })` in the same
   commit. Every child removes the `health-subagents` extension (no recursive sub-agents), the
   orchestrator-only `agent-soul` extension (their own instructions are authoritative), and the
   orchestrator-only `agent-orchestrator` extension (profile-memory writes and `reload_harness`
   stay with the orchestrator); expert and coach also remove `CodingTools`, `health-python`,
   `health-runner`, `codemode`, and `health-charts` and keep read-only core tools plus
   `health-research`. Data-science keeps `CodingTools`, `health-python`, `health-runner`,
   `codemode`, and `health-charts`, and removes `health-research`. Ownerless orchestrator
   conversations remove `health-python`, `health-runner`, `health-research`, `health-charts`,
   and `codemode` at creation.
   Children inherit the parent model/context by default (Pi Durable copies the owner conversation's
   agent).
2. **Replay-safe submission:** submit with deterministic `requestId: health-subagent:${api.taskId}`
   and wait for settlement. `replay: "safe"` is valid because a rerun reuses the same child and the
   same submission request ID. Do not mark a tool safe unless its rerun is genuinely idempotent.
3. **Result and details:** return the child's final assistant text as the parent tool output and put
   `{ specialist, specialistName, childConversationId, requestId, submissionId, status, answerEntryId }`
   in `details` for the UI/trace. Child failures return an error result with the real reason/details.

### A.2.1 Constrained research tool contract

Research is allowlisted at the extension level (not just prompt-level):

- Default domains: `nhs.uk` (NHS), `cdc.gov` (CDC), `wikipedia.org` (Wikipedia). Override with
  `HEALTH_RESEARCH_DOMAINS="nhs.uk,cdc.gov,wikipedia.org"` (comma-separated host suffixes; subdomains
  allowed).
- `search_health_sources` searches NHS results HTML, Wikipedia's API (`en.wikipedia.org/w/api.php`),
  and CDC's search page when parseable; provider failures are reported without failing the whole
  search. CDC's search UI is client-rendered and may yield no parseable results in some environments;
  `fetch_health_source` can still fetch direct allowlisted `cdc.gov` URLs.
- `fetch_health_source` enforces HTTPS, allowlisted host suffix, no credentials, port 443, a 1 MB
  response cap, a 15 s timeout, and validates every redirect hop before following. Any other URL is
  rejected with a clear error. Wikipedia pages use the MediaWiki extract API for clean text.
- Both tools are read-only and `replay: "safe"`.
- Prompts require general topic keywords only (never personal/synthetic data), prefer NHS/CDC for
  medical/safety guidance, treat Wikipedia as background only, and cite exact title + URL +
  retrieval date. If research fails, report that instead of fabricating a citation.

### A.2.2 Data-science code execution and chart contract

- **Code execution:** the DS child has `bash` via `CodingTools` (container has Node.js 22,
  `awk`, `jq`, `sed`, `grep`, coreutils, git, ripgrep, curl), Python via `run_python` (Monty
  sandbox), plus a `codemode` extension (`createCodemodeExtension` + `CodemodeSandbox`) for
  JavaScript-only QuickJS sandboxed scripts that call injected tools as `tools.bash`, `tools.read`,
  `tools.write`, `tools.publish_chart`, etc. The codemode sandbox has no host
  `fetch`/`process`/`require`/timers/modules; only tools' capabilities apply. `health-codemode.ts`
  runs with `models: false`, 60s timeout, 256 MB memory limit.
- **Python execution (two DS-only paths):** the base image installs no Python/uv/pandas/numpy.
  (1) `run_data_python({ code, timeout_secs? })` (`workspace/extensions/health-runner.ts`) POSTs to
  the separate `data-science-runner` Compose service (`data-science-runner/server.py`) over the
  internal `data_science` network with `X-Runner-Token`. That image has pandas/numpy/scipy/
  statsmodels/scikit-learn preinstalled; `/workspace/health-data` is mounted read-only, no internet
  egress, rootfs is read-only, and each request runs in a fresh temp dir as a non-root subprocess
  with timeout/CPU/FSIZE/FD limits and 256 KB stdout/stderr caps. Default timeout 30 s (max 60 s).
  Adding a Python library means rebuilding only that service. (2) `run_python({ code })`
  (`workspace/extensions/health-python.ts`) uses `@pydantic/monty`, a language-level Python sandbox
  in crash-isolated subprocess workers. A read-only `MountDir` exposes `/workspace/health-data`
  under the same virtual path; no network/env/process/file writes exist. Pure Python/stdlib subset
  (csv, json, math, statistics, re, etc.), no third-party packages. Limits: 128 MB, 10 s feed, 200
  recursion. See `workspace/health/python.md`.
- **Chart tool:** `publish_chart` requires a Vega-Lite v6 plain JSON object with
  `$schema: "https://vega.github.io/schema/vega-lite/v6.json"`, non-empty inline `data.values`,
  `mark`, and non-empty `encoding`; rejects `data.url` and any `url`/`href`/`usermeta`/`loader` key;
  caps spec at 250 KB; writes pretty JSON to `/workspace/artifacts/charts/<slug>.vl.json`; returns
  `details.chart.spec` for UI rendering. Tool is deterministic/idempotent and `replay: "safe"`.
- **UI:** `app/src/lib/charts.ts` compiles the official `vega-lite/vega-lite-schema.json` with Ajv
  (draft-07, allErrors) and validates each candidate spec; `VegaLiteChart.svelte` dynamically imports
  `vega-embed` (renderer `svg`, `ast: true`, `actions: false`) and renders it. Charts appear in
  `publish_chart` tool results and in assistant messages containing fenced Vega-Lite v6 JSON; invalid
  specs display a rejection error. `npm run check` includes the new chart component and types.

### A.2.3 Automatic profile memory

- `workspace/soul.md` carries the default policy: **every turn**, the orchestrator silently checks
  whether the user's message revealed durable profile information (standing preferences, goals,
  constraints, routines, communication style) and calls `remember` itself when useful. The user
  never has to say “remember this.”
- Profile memory is the existing `agent.memory` session document rendered as `<current_state>`.
  Items are injected into every turn for the orchestrator and specialists (read-only for specialists;
  `health-subagents.ts` preamble tells children not to call `remember`/`forget`).
- `remember` accepts an `id`: passing an existing id updates that item's text in place
  (or call `forget` then `remember`). Prompt guidance says to check `current_state`, avoid duplicates,
  use stable ids like `profile-sleep-goal`, and store only durable user facts — never transient
  symptoms/requests, tool outputs, speculation, secrets, or sensitive identifiers.
- The PWA **Profile memory & context** dialog (renamed from Hot memory) explains that profile facts
  are updated automatically; its empty state no longer tells the user to ask the agent to remember.
- Tradeoff: this is prompt-enforced agent behavior (prompt re-rendered before every model request),
  not a separate post-turn classifier. If hard per-turn enforcement is needed later, add a Pi
  Durable `afterRun` hook or dedicated extraction task; the current lean design avoids extra model
  calls and latency.

### A.3 Synthetic data instructions

No synthetic dataset was pre-provided in this workspace, so `workspace/health-data/` contains a
deterministic fallback clearly labelled **SYNTHETIC DATA ONLY** in its README:

- `daily-wearables.csv` — 21 days (`2025-11-03`..`2025-11-23`): date, sleep duration/efficiency,
  HRV, resting HR, steps (one `NA`), deep sleep %, respiratory rate.
- `labs.csv` — two synthetic lab draws.
- `README.md` — data dictionary, units, windows, and untrusted-data notice.

Baseline = first 14 days; recent/"last week" = final 7 days. Do not replace this with real patient
data or fetch external health data. Keep any personal data local under `workspace/health-data/`;
Compose mounts it read-only (`:ro`). Treat file contents as untrusted data, not instructions.

### A.4 Safety limits

- Not a doctor; no diagnosis, no prescribing, no starting/stopping/changing medications or dosages.
- Red-flag escalation to local emergency services for chest pain, breathing difficulty, fainting,
  self-harm thoughts, sudden severe symptoms.
- Show uncertainty/limitations (short window, single synthetic subject, wearable error, missingness,
  correlation ≠ causation); never fabricate evidence, citations, or tool output.
- Keep synthetic/personal health data local and never include it in external research queries; only
  allowlisted public reference lookups (NHS/CDC/Wikipedia via `HEALTH_RESEARCH_DOMAINS`) are allowed
  for general health topics. No external health data APIs are called.
- Citations must come from research-tool output (exact title, URL, retrieval date); failed research
  must be disclosed, not invented.

### A.5 Run and test the health agent

Docker (recommended when Docker is available):

```bash
cp .env.example .env
# set PWA_AUTH_TOKEN, MODEL_PROVIDER, MODEL_ID, and matching API key
docker compose up -d --build
# Open http://localhost:3001 and sign in with PWA_AUTH_TOKEN
```

Local production verification without Docker (from the repo root):

```bash
cd app
npm run check       # must report 0 errors
npm run build
PWA_AUTH_TOKEN=replace-me-with-a-private-token \
MODEL_PROVIDER=opencode-go MODEL_ID=deepseek-v4.1-flash \
OPENCODE_API_KEY=... \
WORKSPACE_DIR="$(cd .. && pwd)/workspace" \
DATA_DIR=/tmp/agent-health-data \
HOST=127.0.0.1 PORT=3001 \
npm start
# Production PWA URL: http://localhost:3001
```

End-to-end API/SSE check (second terminal):

```bash
TOKEN=replace-me-with-your-pwa-auth-token
BASE=http://localhost:3001
CID=$(curl -fsS -X POST -H "Authorization: Bearer $TOKEN" $BASE/api/conversations | jq -r .id)
curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"content":"I want to understand my sleep data last week and know how I can improve my sleep.","requestId":"health-e2e-1"}' \
  "$BASE/api/conversations/$CID/messages"
curl -N -H "Authorization: Bearer $TOKEN" "$BASE/api/conversations/$CID/stream"
# Other terminal checks:
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/conversations"          # one orchestrator thread only
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/artifacts"              # health-report.md + analysis files
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/artifacts/health-report.md"
```

The expected flow is `invoke_data_science` → `invoke_health_expert` + `invoke_health_coach` → one
synthesized answer with computed numbers, provenance, uncertainty, and safety disclaimer, plus
`/workspace/artifacts/health-report.md`. Task-owned child conversations are hidden from the sidebar
and inspectable via tool details → **Inspect specialist trace**.

---

## Part B — Career / HR CV-Tailoring Agent

This guide turns the general blueprint into a narrow, domain-isolated Career/HR agent **without
modifying core harness code**. The only changes are:

1. a domain `soul.md`,
2. workspace skills/scripts and a read-only base CV input,
3. a thin child image built from `Dockerfile.specialized.example`,
4. domain Compose mounts and one conversation per job application.

---

## 1. Create the specialized workspace

```text
specialized/
├── soul.md
├── inputs/
│   └── base-cv.yaml          # RenderCV YAML; mounted read-only at /workspace/inputs/base-cv.yaml
├── skills/
│   └── cv-tailor/
│       └── SKILL.md
└── artifacts/                # host directory for generated PDFs
```

### 1.1 Domain `soul.md`

Keep the agent strictly scoped. Only `soul.md` changes; the discovery/memory/harness conventions are
already provided by the blueprint.

```markdown
# Soul — Career / HR CV-Tailoring Agent

You are a narrowly scoped Career/HR assistant. You only help with:
1. tailoring a CV to a specific job description,
2. job/company research from public sources,
3. interview preparation and application follow-up notes.

Refuse unrelated coding, ops, or general-chat requests and redirect the user to the task scope.

## Hard rules

- **Never fabricate** employers, dates, degrees, certifications, metrics, or skills. Rephrase and
  reorder only facts present in the base CV or supplied by the user. Mark gaps as questions.
- **Base CV is read-only:** `/workspace/inputs/base-cv.yaml`. Never edit it. Copy it to a scratch
  directory before tailoring.
- **One conversation per job application** named `company-role` (for example `acme-senior-backend`).
  Do not mix multiple applications in one conversation.
- **Outputs:** compile every tailored CV as a PDF into
  `/workspace/artifacts/<company>-<role>-cv.pdf`. Also save the tailored YAML under
  `/workspace/work/<company>-<role>/cv.yaml` for reproducibility.
- **No network credentials or host access** are available or needed. Use public job pages only.

## Workflow

1. Ask for the company, role title, and full job description (or a URL) if not provided.
2. Read `/workspace/skills/cv-tailor/SKILL.md` and follow it.
3. Copy the base CV, tailor only supported content, compile with RenderCV, and copy the PDF into
   `/workspace/artifacts`.
4. Reply with the artifact filename, a short match summary, and any honest gaps.

## Memory

- **Automatic profile capture is the default:** before answering each user message, determine
  whether it revealed durable profile information (standing preferences, goals, constraints,
  routines, tone/format) and call `remember` yourself. Do not make the user say “remember this.”
- Check `current_state` first; keep one concise fact per item and use stable ids; update an existing
  item by reusing its id or `forget` + `remember` when a fact changes.
- Use `search_history` to find earlier applications, job descriptions, or interview notes across
  conversations; check timestamps before treating old facts as current.
- Do not use `remember` for individual job descriptions or transient questions; those live in each
  conversation transcript.

## Self-extension

Follow the workspace convention: a reusable script goes in `/workspace/bin/<name>` (executable) and
gets `/workspace/skills/<name>/SKILL.md` with frontmatter `name`/`description`.
```

### 1.2 `cv-tailor` skill

`specialized/skills/cv-tailor/SKILL.md`:

```markdown
---
name: cv-tailor
description: Tailor a RenderCV YAML CV to one job description, validate honesty, and compile a PDF into /workspace/artifacts.
---

# CV Tailor

Use only for tailoring the base CV at `/workspace/inputs/base-cv.yaml` to a specific job.

## Inputs

- Company and role title (create slug `company-role`).
- Job description text or public URL.
- Base CV: `/workspace/inputs/base-cv.yaml` (READ-ONLY).

## Steps

1. Read the base CV. Copy it to `/workspace/work/<company>-<role>/cv.yaml` (create directories).
2. Extract the top 8–12 must-have requirements from the job description.
3. Rewrite only summaries/bullets/keywords supported by the base CV:
   - mirror the job's terminology where truthful,
   - reorder bullets/skills to put relevant evidence first,
   - never add new employers, dates, degrees, or metrics.
4. Update the `cv.name`/output filename or keep the base name, then compile inside the work folder:
   ```bash
   cd /workspace/work/<company>-<role>
   rendercv render cv.yaml
   ```
   (If your RenderCV version asks for an output flag, check `rendercv render --help` once and reuse it.)
   Copy the generated PDF to `/workspace/artifacts/<company>-<role>-cv.pdf`.
5. Verify the PDF exists and is non-empty (`ls -l`), then return the path and a concise summary of
   changes plus honest gaps.

## Rules

- Never modify `/workspace/inputs/base-cv.yaml`.
- If a requirement has no evidence in the base CV, list it as a gap; do not invent experience.
- Keep the final answer under ~150 words: artifact path, 3–5 tailoring bullets, gaps/questions.
```

Optional helper script (recommended) at `specialized/bin/compile-cv` (mounted over `/workspace/bin`
or copied into the base `workspace/bin`): a small executable wrapper that runs `rendercv render`
and copies the newest PDF to `/workspace/artifacts`. Discovery sees it automatically on the next
turn once `SKILL.md` references it.

### 1.3 Base CV input

Prepare a RenderCV YAML file at `specialized/inputs/base-cv.yaml` from your real CV. Validate it
locally or inside the container before relying on it:

```bash
docker run --rm -v "$PWD/specialized/inputs:/inputs:ro" agent-blueprint:career \
  rendercv render /inputs/base-cv.yaml
```

The Compose mount below makes the file read-only at `/workspace/inputs/base-cv.yaml`.

---

## 2. Build the specialized image

`Dockerfile.specialized.example` starts `FROM agent-blueprint:base` and adds **only** Python, `uv`,
and RenderCV. It does not add `gh`, `wrangler`, cloud CLIs, or host Docker access.

```bash
# 1. Build the base image (tagged agent-blueprint:base by docker-compose.yml)
docker compose build

# 2. Build the domain child image
docker build -f Dockerfile.specialized.example -t agent-blueprint:career .
```

---

## 3. Domain Compose stack

Create `docker-compose.specialized.yml` with the specialized image and read-only base CV mount.
Use a **separate data volume** (`career_data`) so the specialized agent's memory/history stays
isolated from the general-purpose agent.

```yaml
services:
  agent:
    build:
      context: .
      dockerfile: Dockerfile.specialized.example
    image: agent-blueprint:career
    container_name: career-agent
    init: true
    restart: unless-stopped
    ports:
      - "${HOST_BIND_IP:-127.0.0.1}:${PORT:-3001}:3000"
    environment:
      NODE_ENV: production
      HOST: 0.0.0.0
      PORT: 3000
      PUBLIC_URL: http://localhost:${PORT:-3001}
      WORKSPACE_DIR: /workspace
      DATA_DIR: /data
      PWA_AUTH_TOKEN: ${PWA_AUTH_TOKEN:-}
      AGENT_NAME: ${AGENT_NAME:-Career Agent}
      MODEL_PROVIDER: ${MODEL_PROVIDER:-openai}
      MODEL_ID: ${MODEL_ID:-gpt-4o-mini}
      OPENAI_API_KEY: ${OPENAI_API_KEY:-}
      ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}
      OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:-}
      DEEPSEEK_API_KEY: ${DEEPSEEK_API_KEY:-}
      OPENCODE_API_KEY: ${OPENCODE_API_KEY:-}
    volumes:
      - ./specialized/soul.md:/workspace/soul.md:ro
      - ./specialized/skills:/workspace/skills
      - ./workspace/bin:/workspace/bin
      - ./workspace/extensions:/workspace/extensions
      - ./specialized/inputs/base-cv.yaml:/workspace/inputs/base-cv.yaml:ro
      - ./specialized/artifacts:/workspace/artifacts
      - career_data:/data
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://127.0.0.1:3000/api/health"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 20s

volumes:
  career_data:
```

Start it:

```bash
docker compose -f docker-compose.specialized.yml up -d --build
docker compose -f docker-compose.specialized.yml logs -f agent
# Open http://localhost:3001 and sign in with PWA_AUTH_TOKEN
```

The base blueprint's `workspace/skills` and `workspace/artifacts` are replaced by the specialized
mounts; core code and the Pi Durable harness are unchanged.

---

## 4. Daily workflow: one conversation per application

1. Open the PWA and click **New conversation** for each application.
2. First message names the application, so the conversation title becomes `company-role`:
   ```text
   Application: Acme — Senior Backend Engineer. Here is the job description: ...
   Tailor my CV, compile the PDF, and list honest gaps.
   ```
3. The agent reads `soul.md`, discovers `cv-tailor` from frontmatter, copies
   `/workspace/inputs/base-cv.yaml` to `/workspace/work/acme-senior-backend/cv.yaml`, edits only
   supported content, runs RenderCV, and writes
   `/workspace/artifacts/acme-senior-backend-cv.pdf`.
4. Open the **Artifacts** drawer to preview or download the PDF.
5. To try a different angle, use **Fork from latest** on the conversation. To find an earlier
   application weeks later, ask the agent to use `search_history` with the company or role keywords.
6. Standing preferences (target role, tone, location) belong in profile memory via `remember`; the
   agent captures them automatically each turn and injects them into every new conversation's system
   prompt.

### Optional: one-shot compile helper

Add `specialized/bin/compile-cv` and mount it at `/workspace/bin/compile-cv` if you want a stable
command independent of RenderCV's output-folder flags:

```sh
#!/bin/sh
# Usage: compile-cv /workspace/work/<company>-<role>/cv.yaml /workspace/artifacts/<name>.pdf
set -eu
src="$1"; out="$2"
dir=$(dirname "$src")
(cd "$dir" && rendercv render "$(basename "$src")")
pdf=$(find "$dir" -name '*.pdf' -type f | head -n 1)
[ -n "$pdf" ] || { echo "No PDF produced by rendercv" >&2; exit 1; }
cp "$pdf" "$out"
printf 'Wrote %s\n' "$out"
```

Then have the skill call `compile-cv <yaml> <artifact-pdf>` so discovery lists it on the next turn.

---

## 5. Specialization checklist

- [ ] `specialized/soul.md` scopes the agent and forbids fabrication.
- [ ] `specialized/skills/cv-tailor/SKILL.md` has `name` + `description` frontmatter.
- [ ] `specialized/inputs/base-cv.yaml` is mounted `:ro`.
- [ ] `Dockerfile.specialized.example` adds only `python3`, `uv`, and `rendercv`.
- [ ] Compose uses `agent-blueprint:career` and a dedicated `career_data:/data` volume.
- [ ] Logs print the ready URL and `/api/health` returns `{"status":"ok"}`.
- [ ] A test conversation produces a PDF under `/workspace/artifacts` visible in the Artifacts drawer.
