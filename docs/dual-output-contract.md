# daytrace Dual-Output Contract (`company/1`, `archive/1`, `template/1`)

Authoritative contract maintained by `daytrace` core CLI (`src/core/company.mjs`, `src/core/archive.mjs`, `src/core/brief.mjs`, `scripts/daytrace.mjs`).

## Exit Codes (New Dual-Output Commands)
- `0`: Success (or empty reportable result with no error)
- `2`: Invalid arguments, date range, budget, template schema, or unknown project/source
- `3`: Privacy denial (`personal` book, `allowExternalExport: false`, `safeMode`, untrusted archive root/symlink)
- `4`: Stale proposal (`asOf` expired/future), `DIGEST_MISMATCH`, or archive `conflict` (hand-edited/protected target)
- `5`: Company proposal rejected by `compose` validator (returns `issues` + deterministic `fallbackBody`)
- `6`: Existing ledger unreadable (fail-closed for company profile) or filesystem failure

## 1. `company/1`
- **Brief (`brief --profile company`)**:
  - Output: `{ v: 1, kind: "company_brief", ruleVersion: "company/1", asOf, period, window, audience, reader, scopeRef, templateRef: { id, digest, maxItems, maxChars }, digest, cards: [{ ref, project?, day, origin, sourceType, slot, maxStatus, mustKeep?, summary, qualifier?, nextStep? }], coverage: { gaps, truncatedCards, excludedNonSelf, previousSessionCount }, capabilities }`.
  - Lean card payload omits empty/default `project: null`, `mustKeep: false`, `qualifier: null`, `nextStep: null` fields and uses project-fair round-robin ordering inside the `progress` evidence tier so one busy project cannot starve other projects under `--max-bytes`.
  - `templateRef.maxItems` reports the effective limit for the current period (`Math.min(template.maxItems, 5)` for `day`; `template.maxItems` for `week`/`month`).
  - Slot rules (deterministic structured classification):
    - `riskNext` (`mustKeep: true`): facts with `stage: "rolled_back" | "blocked"`, events with structured `status: "rolled_back" | "blocked"`, or Git `revert:` commits.
    - `accepted`: explicit `manual_accept_v1` (`note/correct --accept`), events with `status: "accepted"`, or Orca `(done)` items whose closure remark explicitly notes online/production smoke pass.
    - `progress`: all other verified/decided/committed/in-progress records. Non-self actors and `git.dirty` are excluded.
- **Compose (`compose --profile company --input -|<file.json>`)**:
  - Input (UTF-8 BOM tolerated): `{ v: 1, asOf, digest, items: [{ refs: string[], object: string, change: string }] }`.
  - **Hard structural & privacy boundaries enforced in code**: `asOf` freshness (<=10 min, not future), exact `digest` equality, non-empty proposal on non-empty brief, ref validity, same-project/compatible-slot merges, single-line lengths, ASCII conventional commit prefix & internal ID blocking, privacy/path/secret isolation, mandatory coverage of all `mustKeep` cards, deterministic `[已回滚]` / `[风险/阻塞]` status anchoring, mandatory attachment of confirmed-fact & non-accepted qualifiers/next-steps (while omitting purely positive DevOps closure logs on `accepted` evidence cards), and non-truncating fallback.
  - **Zero brittle Chinese NLP regexes**: Chinese phrasing quality, tone, filler avoidance, metric honesty, and semantic nuance are owned entirely by the LLM (`SKILL.md`) and human review, not hardcoded Chinese wordlists.
  - Output: `{ status: "approved"|"rejected", body: string|null, fallbackBody?: string, notices: string[], issues: [{ index, code, message }], capabilities }`.

## 2. `template/1`
- Schema: `{ v: 1, id: "^[a-z0-9][a-z0-9_-]{1,39}$", sections: [3 unique slots: accepted|progress|riskNext], maxItems: 1..20, maxChars: 120..4000 }`.
- Unrecognized fields, duplicate or missing slots, non-integer limits, multiline titles, or unsafe injection/URL/path payloads (`<script`, `javascript:`, `http(s)://`, `file://`, drive paths, `{{`, `${`) fail closed with exit code `2`. User-owned Chinese section wording is not censored.

## 3. `archive/1`
- Paths: `<archiveRoot>/<bookId>/weekly/<YYYY>/<startDay>_<endDay>.md` and `<archiveRoot>/<bookId>/monthly/<YYYY>/<YYYY-MM>.md`.
- Strictly local read-only ledger + live authorized scan (excludes `<archiveRoot>` itself); never invokes LLMs and never returns private Markdown body in `preview`/`list`/`write` JSON.
- State metadata in `<dataRoot>/archive-state/<key>.json` stores hashes & counts only (zero raw private text). Hand-edited files, unknown existing files, or source-gap shrinkage never overwrite the target; a `.candidate-<hash8>.md` file is written instead (`status: "conflict"`, exit code `4`).
