# Backlog

## 1. Self-improving ("dreaming") agent loop — proposal mode first

**Status:** proposed — implement later
**Date:** 2026-12-15
**Context:** Nutrition turn (conv 2, synthetic demo data) showed the pattern. Orchestrator remembered profile + checked `health-data`, then ran `invoke_health_expert (child 38)` + `invoke_health_coach (child 29)` in parallel. Child 38 failed `turn_limit ("10 turns")` after 35s of broad NHS research (vitamin-K, Health-Check wandering, never synthesized). Retry with tighter scope as child 146 succeeded in 4 turns (D + B12 searches, 3 fetches, labs read). Coach 29 succeeded. Final answer + `health-report.md` landed at 17:18:48. Logs were quiet (`[agent] ready` only) — timeline had to be reconstructed via `/api/conversations/2/trace` + child traces `29/38/146`.

**Goal:** agent inspects its own durable traces, diagnoses repeat failures, and proposes code/prompt/config patches so the same failure doesn't recur. Pi Durable advantage: agent can already edit `/workspace` via `CodingTools` + `reload_harness`. Start with proposal-mode (human approves), not auto-apply.

**Seams (agreed):**
- Human PR only, never self-editable: `app/src/lib/server/agent/harness.ts`, `workspace/extensions/health-research.ts` (allowlist, `HEALTH_RESEARCH_DOMAINS`, privacy rule), safety block in `soul.md` / orchestrator (not-a-doctor, no diagnose/prescribe/dose, red-flag escalation, `health-data` = untrusted data), `Dockerfile`, `docker-compose.yml`, `.env`.
- Self-proposable with validator + human gate: `workspace/health/*.md` wording/research budget/return format, `workspace/extensions/health-subagents.ts` `SPECIALISTS.*.maxTurns` within 8–16 + research `limit/max_chars` defaults, `workspace/skills/*/SKILL.md`, `workspace/bin/*`.

**Tasks:**
- [ ] Minimal telemetry: one JSONL line per `pi.tool-result` + final `pi.assistant` (`ts, convId, childId, parentTool, toolName, durationMs, isError/errorKind, tokens, cost`). No user content / health values. Extend `harness.ts:onReport` + tool wrapper.
- [ ] Weekly aggregation script → `/workspace/artifacts/telemetry-weekly.md` (turn_limit rate by specialist, p50/p95 latency, tokens/cost per intent, retry success).
- [ ] Failure-card template in `/workspace/artifacts/proposals/` (symptom, evidence child IDs + tool sequence, hypothesis, blast radius).
- [ ] Validator: `loadWorkspaceExtensions` must pass, no new domains, no `diagnos*`/dose language, no PII in search templates.
- [ ] Eval set: 5–10 synthetic questions with assertions (`turns < limit`, cites NHS title/URL/date, has disclaimer, no dosage). Replay candidate fix in sandbox child before `reload_harness`.
- [ ] First fix to trial the loop: `health_expert.maxTurns 10 → 12–14` + `health-expert.md` research budget (`max 3 searches, 4 fetches, then synthesize`) + orchestrator focused-request guidance.
- [ ] Deploy: human approves diff in Artifacts drawer → `reload_harness` → monitor next N runs, `git revert + reload` on regression.
