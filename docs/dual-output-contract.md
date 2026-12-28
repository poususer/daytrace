# daytrace Dual-Output Contract (`company/1`, `archive/1`, `template/1`)

Authoritative contract maintained by `daytrace` core CLI (`src/core/company.mjs`, `src/core/archive.mjs`, `scripts/daytrace.mjs`).

## Exit Codes (New Dual-Output Commands)
- `0`: Success (or empty reportable result with no error)
- `2`: Invalid arguments, date range, budget, template schema, or unknown project/source
- `3`: Privacy denial (`personal` book, `allowExternalExport: false`, `safeMode`, untrusted archive root/symlink)
- `4`: Stale proposal (`asOf` expired/future), `DIGEST_MISMATCH`, or archive `conflict` (hand-edited/protected target)
- `5`: Company proposal rejected by `compose` validator (returns `issues` + deterministic `fallbackBody`)
- `6`: Existing ledger unreadable (fail-closed for company profile) or filesystem failure

## 1. `company/1`
- **Brief (`brief --profile company`)**:
  - Output: `{ v: 1, kind: "company_brief", ruleVersion: "company/1", asOf, period, window, audience, reader, scopeRef, templateRef: { id, digest }, digest, cards: [{ ref, project, day, origin, sourceType, slot, maxStatus, mustKeep, summary, qualifier, nextStep }], coverage: { gaps, truncatedCards, excludedNonSelf, previousSessionCount }, capabilities }`.
  - Slot rules: `riskNext` (rollbacks/blockers, `mustKeep: true`), `accepted` (`manual_accept_v1`, non-local `verified` fact, or Orca done item with explicit online acceptance notes), `progress` (commits, local tests, decisions, active work). Non-self actors and `git.dirty` are excluded.
- **Compose (`compose --profile company --input -`)**:
  - Input: `{ v: 1, asOf, digest, items: [{ refs: string[], object: string, change: string }] }`.
  - Re-validates `asOf` freshness (<=10 min, not future), exact `digest` equality, ref validity, same-project/compatible-slot merges, single-line lengths, absence of commit prefixes/internal IDs/paths/secrets/filler/unbacked status claims/unbacked metrics, and mandatory coverage of all `mustKeep` cards.
  - Program deterministically attaches card qualifiers & next steps and renders final sections via bound template.
  - Output: `{ status: "approved"|"rejected", body: string|null, fallbackBody?: string, notices: string[], issues: [{ index, code, message }], capabilities }`.

## 2. `template/1`
- Schema: `{ v: 1, id: "^[a-z0-9][a-z0-9_-]{1,39}$", sections: [3 unique slots: accepted|progress|riskNext], maxItems: 1..20, maxChars: 120..4000 }`.
- Unrecognized fields, duplicate or missing slots, multiline titles, URLs/paths/scripts, or state-forging titles (`全部完成`, `已全部上线`, etc.) fail closed with exit code `2`.

## 3. `archive/1`
- Paths: `<archiveRoot>/<bookId>/weekly/<YYYY>/<startDay>_<endDay>.md` and `<archiveRoot>/<bookId>/monthly/<YYYY>/<YYYY-MM>.md`.
- Strictly local read-only ledger + live authorized scan (excludes `<archiveRoot>` itself); never invokes LLMs and never returns private Markdown body in `preview`/`list`/`write` JSON.
- State metadata in `<dataRoot>/archive-state/<key>.json` stores hashes & counts only (zero raw private text). Hand-edited files, unknown existing files, or source-gap shrinkage never overwrite the target; a `.candidate-<hash8>.md` file is written instead (`status: "conflict"`, exit code `4`).
