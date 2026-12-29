# daytrace Architecture

## Overview
Zero-dependency Node.js (>=22.15) ESM Agent Skill (`SKILL.md` + `references/`) delivering two isolated outputs from one local work ledger: plain-language, deterministically guarded company reports (`company/1` + `template/1`) and protected local weekly/monthly Markdown personal archives (`archive/1`).

## Module Map
- `SKILL.md` & `references/`: Progressive-disclosure instructions routing company reports (`brief --profile company` → `compose`) and personal archives (`archive write`), with on-demand `company.md`, `archive.md`, `sources.md`, `history.md`, `examples.md`.
- `scripts/daytrace.mjs`: Thin CLI entry (`brief`, `compose`, `archive`, `template`, `company`, `mode`, `sources`, `init`, `today`, `mark-sent`, `scan`, `note`, `confirm`, `ignore`, `correct`, `report`, `context`, `projects`, `find`, `export`, `books`) with contract exit codes (`0/2/3/4/5/6`) and UTF-8 BOM tolerance.
- `src/core/brief.mjs`: Shared read-only snapshot collector (`collectBriefSnapshot`, `collectReadOnlySources`, `DaytraceError`, windowing, sleep-gap splitting, tombstone suppression, project-scope & subject resolution) plus `brief v3` builder.
- `src/core/company.mjs`: `company/1` brief (lean cards, `templateRef` limits, project-fair round-robin) & `compose` deterministic structural validator/renderer, structured slot classification (`manual_accept_v1` / `status: "accepted"` / Orca online smoke pass), `template/1` validator/store, non-truncating risk fallback, and `safeMode` guard.
- `src/core/archive.mjs`: `archive/1` local weekly/monthly Markdown generator with full private+fact+evidence projection, deterministic output, state-hash hand-edit protection (`.candidate-<hash>.md`), atomic backup/rename, and symlink/UNC rejection.
- `src/core/ledger.mjs`: SQLite WAL ledger (schema v3) per book (`books/<id>/ledger.sqlite3`) with read-only `?immutable=1` open, `allowExternalExport`, `manual_accept_v1` acceptance revisions (auto-cleared on ordinary correction), tombstones, `project_context`, `checkpoints`, and `safeMode` settings.
- `src/core/service.mjs`: Use-case orchestration & book-level privacy enforcement.
- `src/core/privacy.mjs`, `src/core/noise.mjs`, `src/core/time.mjs`, `src/core/paths.mjs`, `src/core/reporter.mjs`: Privacy/injection stripping, worker folding, DST-safe time windows, paths, and offline report/pack templates (pure structural checks, zero Chinese NLP regexes).
- `src/adapters/*.mjs`: Read-only source adapters (`git` default-on; `orca`, `codex`, `workbuddy`, `antigravity`, `dsh`, `claude-code` opt-in).
- `docs/dual-output-contract.md`, `evals/dual-v1.json`, `evals/trigger-evals.json`, `evals/bench.mjs`: Authoritative dual-output contract, 20-case deterministic suite, 20-query trigger eval set, and blind comparison harness.

## Invariants
1. **Strict dual-output isolation**: Company profile never reads personal archives, private notes, or `personal` books, and fails closed (`exit 6`) if an existing ledger is unreadable.
2. **Deterministic structural guardrails (zero Chinese NLP regexes)**: `compose` verifies fresh `asOf`/`digest`, ref/slot/project validity, ASCII commit prefixes, internal IDs, source paths/secrets, mandatory `mustKeep` coverage with `[已回滚]`/`[风险/阻塞]` anchoring, and confirmed/non-accepted qualifiers; Chinese phrasing quality belongs solely to the LLM + `SKILL.md`.
3. **Hand-edit protection**: `archive write` never overwrites hand-edited, unknown, or gap-shrunk archives; it writes a `.candidate-<hash>.md` file instead (`exit 4`).
4. **Zero runtime dependencies**: Node.js built-ins only (`node:sqlite`, `node:zlib`, `node:child_process`, `node:fs`, `node:crypto`).

## Verification
- `node --check scripts/daytrace.mjs`, `npm test`, `node evals/bench.mjs check --suite dual-v1`, `node evals/bench.mjs triggers`, `gitleaks dir . --no-banner`.
