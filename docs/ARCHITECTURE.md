# daytrace Architecture

## Overview
Zero-dependency Node.js (>=22.15) ESM Agent Skill (`SKILL.md` + `references/`) delivering two isolated outputs from one local work ledger: plain-language, deterministically checked company reports (`company/1` + `template/1`) and protected local weekly/monthly Markdown personal archives (`archive/1`).

## Module Map
- `SKILL.md` & `references/`: Lean progressive-disclosure instructions routing company reports (`brief --profile company` → `compose`) and personal archives (`archive write`), with on-demand `company.md`, `archive.md`, `sources.md`, `history.md`, `examples.md`.
- `scripts/daytrace.mjs`: Thin CLI entry (`brief`, `compose`, `archive`, `template`, `company`, `mode`, `sources`, `init`, `today`, `mark-sent`, `scan`, `note`, `confirm`, `ignore`, `correct`, `report`, `context`, `projects`, `find`, `export`, `books`) with contract exit codes (`0/2/3/4/5/6`).
- `src/core/brief.mjs`: Read-only `brief v3` builder + shared `collectReadOnlySources` across opt-in local adapters and `--events-file` JSONL.
- `src/core/company.mjs`: `company/1` brief & `compose` validator/renderer, pragmatic acceptance classification (`manual_accept_v1` / non-local `verified` / Orca online acceptance), `template/1` validator/store, deterministic safe fallback, and `safeMode` guard.
- `src/core/archive.mjs`: `archive/1` local weekly/monthly Markdown generator with full private+fact+evidence projection, deterministic output, state-hash hand-edit protection (`.candidate-<hash>.md`), atomic backup/rename, and symlink/UNC rejection.
- `src/core/ledger.mjs`: SQLite WAL ledger (schema v3) per book (`books/<id>/ledger.sqlite3`) with read-only `?immutable=1` open, `allowExternalExport`, `manual_accept_v1` acceptance revisions (auto-cleared on ordinary correction), tombstones, `project_context`, `checkpoints`, and `safeMode` settings.
- `src/core/service.mjs`: Use-case orchestration & book-level privacy enforcement.
- `src/core/privacy.mjs`, `src/core/noise.mjs`, `src/core/time.mjs`, `src/core/paths.mjs`, `src/core/reporter.mjs`: Privacy/injection stripping, worker folding, DST-safe time windows, paths, and legacy offline templates.
- `src/adapters/*.mjs`: Read-only source adapters (`git` default-on; `orca`, `codex`, `workbuddy`, `antigravity`, `dsh`, `claude-code` opt-in).
- `docs/dual-output-contract.md`, `evals/dual-v1.json`, `evals/bench.mjs`: Authoritative dual-output contract and 20-case deterministic/blind evaluation harness.

## Invariants
1. **Strict dual-output isolation**: Company profile never reads personal archives, private notes, or `personal` books, and fails closed if an existing ledger is unreadable.
2. **Deterministic guardrails on LLM output**: `compose` verifies fresh `asOf`/`digest`, blocks commit jargon, internal IDs, unbacked status inflation/metrics, and missing rollbacks/qualifiers, and renders final template sections.
3. **Hand-edit protection**: `archive write` never overwrites hand-edited, unknown, or gap-shrunk archives; it writes a `.candidate-<hash>.md` file instead.
4. **Zero runtime dependencies**: Node.js built-ins only (`node:sqlite`, `node:zlib`, `node:child_process`, `node:fs`, `node:crypto`).

## Verification
- `npm test` and `node evals/bench.mjs check --suite dual-v1`.
