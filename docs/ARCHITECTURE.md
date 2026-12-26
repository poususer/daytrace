# daytrace Architecture

## Overview
Zero-dependency Node.js (>=22.15) ESM Agent Skill (`SKILL.md` + `references/`) backed by a local-first CLI (`scripts/daytrace.mjs`), SQLite work ledger, and deterministic eval fixtures (`evals/`).

## Module Map
- `SKILL.md` & `references/`: Lean progressive-disclosure skill instructions (`brief`-first zero-confirmation drafting, on-demand `sources.md` / `history.md` / `examples.md`).
- `scripts/daytrace.mjs`: Thin CLI entry (`brief`, `sources`, `init`, `today`, `mark-sent`, `scan`, `note`, `confirm`, `ignore`, `correct`, `report`, `context`, `projects`, `find`, `export`, `books`).
- `src/core/brief.mjs`: Read-only, zero-confirmation, byte-budgeted drafting brief builder (`buildDraftBrief`) combining reportable confirmed facts, opt-in live scans, optional `--events-file` JSONL, tombstones/ignores, and sleep-gap separation without writing to SQLite.
- `src/core/paths.mjs`: Platform data root (`%LOCALAPPDATA%\daytrace`, Application Support, XDG), `DAYTRACE_HOME` override, path canonicalization.
- `src/core/time.mjs`: DST-safe local day/week/month intervals, timestamp normalization, and `detectSleepGapBoundary`.
- `src/core/privacy.mjs`: Pre-ingestion path exclusion, deterministic boundary-aware local path stripping (`stripLocalPaths`), secret/PII redaction, prompt-injection stripping.
- `src/core/noise.mjs`: Classifier separating direct sessions, Orca-dispatched workers (folded while preserving valid CWDs), and utility noise.
- `src/core/ledger.mjs`: SQLite WAL ledger (schema v3) per book (`books/<id>/ledger.sqlite3`) with `allowExternalExport` book guard, idempotent `confirmObservation`, tombstones, `fact_revisions`, versioned `project_context`, daily `checkpoints`, and stale report tracking.
- `src/core/service.mjs`: Use-case orchestration, opt-in `sources` management (`listAvailableSources` / `setSourceEnabled`), book-level external export guards, and ledger workflows.
- `src/core/reporter.mjs`: Unified offline/pack planner (`prepareReportPlan`), stripping private `work_item` titles from external outputs, supporting `reader=general|handoff` and Pack v1/v2.
- `src/adapters/*.mjs`: Read-only source adapters (`git` enabled by default with strict unknown-author attribution; `orca`, `codex`, `workbuddy`, `antigravity`, `dsh`, `claude-code` opt-in).
- `evals/`: Synthetic isolated evaluation prompts (`evals.json`) and fixtures (`fixtures/`) for skill benchmarking.

## Invariants
1. **Read-only drafting**: `brief` never writes to SQLite or external tool DBs; missing/locked/corrupt sources degrade gracefully into `gaps`.
2. **Privacy before LLM**: `personal` books and `allowExternalExport: false` books are blocked from `brief`, `report --format pack`, `today --view shareable`, and external audiences; private `work_item` titles never leak into external reports.
3. **Trace ≠ Fact ≠ Report**: Live evidence supports conservative first-turn drafting without auto-confirming into durable facts; repeated `confirmObservation` is idempotent; Git commits without configured self identity are marked `actor: "unknown"`.
4. **Zero runtime dependencies**: Only Node.js built-ins (`node:sqlite`, `node:zlib`, `node:child_process`, `node:fs`, `node:crypto`).

## Verification
- Run full test suite: `npm test` (isolated temp dirs with synthetic Git repos, SQLite WAL DBs, zstd archives, and eval fixtures).
