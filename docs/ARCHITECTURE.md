# daytrace Architecture

## Overview
Zero-dependency Node.js (>=22.15) ESM package providing a local-first work ledger CLI (`scripts/daytrace.mjs`) and cross-agent Skill (`SKILL.md`).

## Module Map
- `scripts/daytrace.mjs`: Thin CLI entry (`init`, `today`, `scan`, `note`, `confirm`, `ignore`, `correct`, `report`, `find`, `export`, `books`) with human text and `--json` output.
- `src/core/paths.mjs`: Platform-standard local data root (`%LOCALAPPDATA%\daytrace` on Windows, Application Support on macOS, XDG on Linux), `DAYTRACE_HOME` override, path canonicalization (`\\?\` stripping, Git root lookup).
- `src/core/time.mjs`: DST-safe local calendar day half-open intervals, week/month ranges, multi-unit timestamp normalization, and zero-config `detectSleepGapBoundary` (overnight-weighted sleep gap detector).
- `src/core/privacy.mjs`: Pre-ingestion path exclusion, private key dropping, token/PII redaction, prompt-injection/control-char stripping.
- `src/core/noise.mjs`: Shared classifier separating direct user sessions, Orca-dispatched workers (folded by default while preserving valid project CWDs for Git discovery), and automated utility/temp runs (dropped completely).
- `src/core/ledger.mjs`: Single-source-of-truth SQLite (`node:sqlite` WAL, schema v3) per book (`books/<id>/ledger.sqlite3`), transactional ingestion with idempotent `(source_id, object_key, generation)` uniqueness, tombstones, fact revisions, versioned `project_context` phrases (effective-date lookup, disable, full privacy revoke), daily submission `checkpoints` (watermark + undo), strict same-project `--work-id` checks, visibility-matched prior baseline queries, stale report tracking, 30-day pending observation pruning.
- `src/core/service.mjs`: Use-case orchestration across adapters, auto-discovery of Git repos from agent CWDs, confirmation/correction workflows, `today --view local|shareable`, strict project scoping, `personal + pack` privacy guard, and search.
- `src/core/reporter.mjs`: Single unified report planner (`prepareReportPlan`) shared by offline templates (`wechat`, `feishu`, `personal`) and sanitized model packs (`v1` & `v2`), supporting `--reader general|handoff`, holding back subject-less ambiguous facts to author check items, and preserving full qualifiers without tail truncation.
- `src/adapters/*.mjs`: Read-only defensive source adapters (`orca`, `codex`, `workbuddy`, `antigravity`, `dsh`, `claude-code`, `git`).

## Invariants
1. **Read-only on external sources**: Adapters never write to external tool databases or Git indexes; schema mismatches or locks degrade gracefully with explicit `gapCode`.
2. **Trace ≠ Fact ≠ Report**: Unconfirmed observations never enter external reports; weekly/monthly reports always rebuild from confirmed `fact_revisions` rather than recursively summarizing prior reports.
3. **Privacy before LLM**: Excluded paths are dropped before DB write; external model packs strip local filesystem paths and private notes.
4. **Zero runtime dependencies**: Only Node.js built-ins (`node:sqlite`, `node:zlib`, `node:child_process`, `node:fs`, `node:crypto`).

## Verification
- Run full test suite: `npm test` (uses isolated temp dirs with real Git repos, real SQLite WAL DBs, and real zstd archives).
