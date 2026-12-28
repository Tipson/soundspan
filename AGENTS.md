# AGENTS.md

Repository contract for soundspan.

## Quick Start

1. Read this file for repo rules and conventions.
2. See [CONTRIBUTING.md](CONTRIBUTING.md) for build, test, and PR workflow.
3. If your agent runtime provides AWM, see [.awm/AGENTS-AWM.md](.awm/AGENTS-AWM.md) for the enhanced workflow. If you are unaware or unsure of what AWM is, do not read the file.
4. If using Claude, also read [CLAUDE.md](CLAUDE.md).
5. Read [Shared project knowledge](docs/knowledge/README.md), then its [generated project status](docs/knowledge/PROJECT_STATUS.md), state and decisions before choosing work. Fetch current refs and inspect context changes before relying on a stale branch. Keep accepted context changes in the same PR as the code they describe; keep code, deployment and device evidence distinct.

## Shared Project Context

- `docs/knowledge/` is the shared context for this fork. Start with its README, [generated project status](docs/knowledge/PROJECT_STATUS.md), STATE, DECISIONS and ROADMAP; use WORKFLOW for task ownership and updates. [project-map.json](docs/knowledge/project-map.json) is the machine-readable component and dependency registry.
- Read the relevant area README and code as well. Shared notes supplement this contract; they do not override user instructions or grant permission to deploy, resume paused work, change access, or operate on production data.
- Work on one active branch and one PR into `dev` per workstream; follow-ups and fixes go into that same branch instead of opening a new branch per fix. The owner integrates accepted work through a `dev` → `main` PR. See `CONTRIBUTING.md`. Never infer deployed state from a merge alone.
- When a component or dependency changes, or the owner states that something depends on something, update [project-map.json](docs/knowledge/project-map.json) and regenerate [PROJECT_STATUS.md](docs/knowledge/PROJECT_STATUS.md) with `npm run project:status` in the same PR.
- The Forgejo branch-push verification workflow and its separate build/deployment boundary are described in [the runner design](docs/designs/forgejo-soundspan-runner.md).
- Update the affected knowledge document in the same PR when a behavior, accepted decision, task state or verification boundary changes. Retain dated evidence in `docs/release-notes/`; do not turn historical or proposed work into current facts.
- Commit only shareable project context. Credentials, private endpoints/configuration, raw user logs, local Obsidian settings and machine-specific state stay outside Git.

## Source Of Truth

- Follow this file first.
- `CLAUDE.md` and `.claude/awm-broker/**` are tool-specific companions. If they disagree with this file, this file wins.

## Coding Standards & Handbook

- The canonical external engineering-standards baseline for soundspan is the [coding-handbook](https://github.com/BonzTM/coding-handbook) repo (local sibling checkout at `~/git/coding-handbook` when available).
- All contributors and AI agents — including any tools they drive (e.g. codex) — must follow the handbook's language module for the code they touch:
    - `typescript/` for TS/JS (backend, frontend, packages)
    - `python/` for the `services/**` sidecars
- Precedence, so this composes with the rules below:
    1. This AGENTS.md and its repository-specific rules win.
    2. Then the coding-handbook language module.
    3. Then general industry best practice.

    Handbook guidance that conflicts with an explicit rule in this file defers to this file.

- The handbook is the baseline the codebase's enterprise-standards refactor was aligned to; new work must not regress below it.

## Working Rules

- **Read before edit.** Read the full relevant source before making changes. Do not guess at file contents or structure.
- **Smallest safe change.** Make the minimum change that solves the problem. Preserve existing style and conventions. Do not refactor adjacent code, add unsolicited features, or "improve" what wasn't asked for.
- **TDD for executable changes.** For code, schema, or behavior changes, write or update a failing test first, then implement until it passes. Deviations require explicit user approval. Non-executable work (docs, config review, planning, workflow governance) is exempt.
- **No invented requirements.** Do not invent product requirements, compatibility guarantees, or migration behavior when the repo does not define them. Surface the decision and wait for direction.
- **Target tests while iterating.** Run only the files and suites relevant to the current change during development, then run the full backend `test:coverage` gate once before opening a PR.
- **Prefer small, reviewable changes** over broad cleanup.
- **Git over per-fix folders.** Continue in the active branch/PR and its assigned checkout; do not open a new worktree, clone, or per-fix release directory for each fix. Release artifacts are tied to a Git revision, not to a new folder.

## Repository-Specific Rules

- **Action density:** keep music-detail toolbars focused on playback, shuffle, and a single secondary-actions entry. Move collection management into a labelled, accessible sheet instead of shrinking tap targets or wrapping several button groups. Check narrow mobile and desktop layouts, long Russian labels, busy states, and Back/Escape behavior when changing these surfaces.

- **API boundary:** Use `frontend/lib/api.ts` as the frontend API boundary. No direct `fetch` calls from components.
- **Backend config:** Read env through `backend/src/config.ts`.
- **Database access:** Prefer Prisma for all DB access. Raw SQL (`$queryRaw`/`$executeRaw`) is permitted **only** for the classes of query Prisma cannot express, namely:
    - **pgvector similarity / ANN** — ivfflat probe tuning and `<=>`/`<->` distance ordering over embedding columns (e.g. `backend/src/utils/annQuery.ts`, `backend/src/services/trackEmbeddings.ts`, `backend/src/services/hybridSimilarity.ts`).
    - **PostgreSQL full-text search** — `tsvector`/`to_tsquery`/`ts_rank` ranking (e.g. `backend/src/services/search.ts`).
    - **Row-level & advisory locking** — `FOR UPDATE SKIP LOCKED` job claiming and `pg_advisory_*` locks (e.g. `backend/src/routes/downloads.ts`, worker claim loops).

    Constraints on any permitted raw SQL: use Prisma tagged-template `$queryRaw`/`$executeRaw` so every value is bound as a parameter; **never** `$queryRawUnsafe`/`$executeRawUnsafe` with interpolated external input (dynamic identifiers must come from code-owned allowlists); back it with a behavioral test against real PostgreSQL, not a source-text assertion (see Testing below). Anything a Prisma query can express — plain filters, counts, existence checks — must use Prisma, not raw SQL.

- **Logging helpers:** Use shared logging helpers in runtime code, and scope logs with `logger.child("Scope")` rather than ad hoc `[bracket-tag]` message prefixes so scope is a structured field:
    - frontend: `frontend/lib/logger.ts`
    - backend: `backend/src/utils/logger.ts`
    - python sidecars: `services/common/logging_utils.py`
- **Naming & placement conventions:** `camelCase` TypeScript source files; one route module per mounted prefix under `backend/src/routes/` (indexed in `backend/src/routes/README.md`); frontend domain modules live under `frontend/features/<domain>/` and are indexed in `frontend/features/README.md`; scheduled/background processors belong in `backend/src/workers/`. Known drift (colocated vs. tree tests, `components/vibe` placement) is documented in the relevant README rather than silently tolerated — follow the README when extending an area.
- **File-size advisory:** `scripts/ci/check-file-size.mjs` scans non-test production source under `backend/src`, the frontend `app`/`components`/`features`/`hooks`/`lib` trees, Python files under `services`, and each package's `src` tree. It reports files over 3,000 lines and growth beyond the frozen per-file baseline, but the report is informational and does not block a PR. Lower or remove baseline entries as files are split.
- **Changelog:** Keep `CHANGELOG.md` updated for user-visible or behavior-changing work in the same PR; it is the readable product change history. Integration pushes to `dev` or `main` fail when behavior-visible files change without an added entry.
- **Testing conventions:** Assert on **behavior**, not source text. The source-scraping `*Contract` suites that `readFileSync` a module and `.toContain(...)` a code snippet are **deprecated**: do not add new tests of that shape, and replace an existing one with a behavioral test whenever you touch the code it guards.
- **Docs are timeless:** documentation describes released code as it exists now. No point-in-time framing — "since X.Y.Z", "new/recently", "now/no longer" change-voice, version-scoped or date-stamped headings, issue-number provenance in operator-facing prose. The only exceptions are `docs/UPGRADING*.md` and `docs/release-notes/`, which are inherently point-in-time. Fold new content into each document's timeless structure. Design docs under `docs/designs/` carry a `Status:` marker (`design phase` / `shipped` / `shipped (partial: ...)` / `superseded`) kept current as work lands.
- **Env vars ship on every surface:** a new environment variable lands in one PR across the code default, `.env.example`, `docker-compose.yml` (every backend-code service), `docker-compose.aio.yml`, the Helm chart (values + workload templates + chart README; null default, emit-only-when-set), and `docs/ENVIRONMENT_VARIABLES.md` — plus `ENV_CATEGORIES` in `backend/src/utils/envWriter.ts` when AIO-settings-relevant. `scripts/ci/check-env-docs.mjs` enforces docs + deployment-surface parity as a ratchet: fix or baseline-justify, never ignore.
- **Documentation coverage:** Exported TypeScript symbols, runtime Python modules, and implemented OpenAPI routes should remain fully documented when touched. **Exemption:** the Subsonic-compatible `/rest` surface (`backend/src/routes/subsonic/`, re-exported through `backend/src/routes/subsonic.ts`) is contract-documented in [`docs/OPENSUBSONIC_COMPATIBILITY.md`](docs/OPENSUBSONIC_COMPATIBILITY.md) instead of per-endpoint OpenAPI annotations; keep that document current in lieu of `@openapi` blocks for `/rest`.
- **Storage:** SQLite at `.awm/context.db` by default. Configure `AWM_PG_DSN` for multi-agent coordination.

## Local Setup & Pre-PR Verification

There is **no root install** — `backend/`, `frontend/`, and `packages/media-metadata-contract/` are each installed and built on their own. A PR is gated by the CI checks in the table below; reproduce all of them locally before pushing.

### Prerequisites

- **Node.js ≥ 24** — the custom frontend proxy requires Node 24 and every Node-based image and CI job runs Node 24. Match the `.nvmrc` locally.
- **npm 9+** — each package commits its own lockfile; use `npm ci` for reproducible installs.
- **Python 3.13+** — only when changing the `services/**` sidecars (the tidal-streamer toolchain's `tiddl` dependency requires Python >=3.13; ruff/mypy still check Python 3.11 semantics via `pyproject.toml`).

### First-time setup (from the repo root)

```bash
# One command: installs + builds the shared contract FIRST (the backend
# depends on it via a `file:` path that npm symlinks at install time, so
# its dist/ must exist), then installs both apps.
npm run setup        # npm run setup:ci for lockfile-exact installs

# Node version: `.nvmrc` pins 24 for local dev; `engines` in every
# package declares the same Node 24 floor.
```

Equivalent manual sequence (what `npm run setup` runs):

```bash
npm --prefix packages/media-metadata-contract install
npm --prefix packages/media-metadata-contract run build
npm --prefix backend install
npm --prefix frontend install
```

> Gotcha: if the backend reports `Cannot find module '@soundspan/media-metadata-contract'`, the contract's `dist/` doesn't exist yet (the symlinked package is present but unbuilt). Build it with `npm --prefix packages/media-metadata-contract run build`.

### Reproduce the CI gates locally (run before every PR)

**`npm run verify:ci`** (from the repo root) reproduces every CI gate, including the Python gates (requires Python 3.13+ with each sidecar's `requirements-test.txt` and `services/requirements-quality.txt` installed). When you are not touching `services/**`, **`npm run verify`** runs the Node + Helm subset. Per-gate equivalents:

| CI job (`quality-visibility.yml`) | Blocking?   | Local command                                                                                                   | Catches                                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend Tests + Coverage          | Enforcement | `npm run verify:backend`                                                                                        | backend Jest unit/runtime tests + coverage; summary gate defaults: 94% lines, 83% branches, 93% functions, 93% statements                                                                                                                                                                                                                                                                                  |
| Frontend Quality Visibility       | Visibility  | Non-typecheck part of `npm run verify:frontend`: frontend `lint` + `build` + `test:coverage` + `test:component` | ESLint, Next build, targeted unit coverage, and component tests                                                                                                                                                                                                                                                             |
| Python Sidecar Tests (matrix)     | Visibility  | `npm run verify:python`                                                                                         | pytest suites for the four `services/*` sidecars plus the root AIO image-hardening suite                                                                                                                                                                                                                                    |
| Python Quality                    | Enforcement | `npm run verify:python-quality`                                                                                 | ruff lint, ruff format check, mypy (+ tidal-streamer standalone)                                                                                                                                                                                                                                                            |
| Enforcement Gates                 | Enforcement | `npm run verify:gates`                                                                                          | route-error canonicalization + self-test, source-file-size checker self-test, environment-variable documentation/deployment parity ratchet + self-test, npm override staleness + self-test, Dockerfile hygiene, infrastructure/release helper tests, project status/dependency registry checks, frontend hardcoded-hex baseline, OpenAPI route sync, and repo-wide Prettier format check; the actual source-file-size report is advisory in CI, while local `verify:gates` also runs the infrastructure/release helper tests that the CI enforcement job does not currently run |
| Backend Typecheck                 | Enforcement | `npm --prefix backend exec -- tsc --noEmit`                                                                     | backend TypeScript checking                                                                                                                                                                                                                                                                                                 |
| Frontend Typecheck                | Enforcement | `npm --prefix frontend run typecheck` (also part of `verify:frontend`)                                          | complete frontend source/test TypeScript checking                                                                                                                                                                                                                                                                           |
| Helm Chart Visibility             | Visibility  | `npm run verify:helm`                                                                                           | chart lint + render assertions                                                                                                                                                                                                                                                                                              |

**Backend Tests + Coverage**, **Backend Typecheck**, **Frontend Typecheck**, **Enforcement Gates**, **Enforcement Gates Build**, and **Python Quality** are blocking jobs (no `continue-on-error`). **Backend PostgreSQL Integration**, **Frontend Quality Visibility**, **Python Sidecar Tests**, and **Helm Chart Visibility** allow failures by default; `CI_NON_BLOCKING_TEST_VISIBILITY=false` makes those jobs blocking. Required status checks in branch protection are configured separately.

The backend coverage-summary gate defaults to enabled (`CI_ENFORCE_TEST_GATE=true`), with minimums of 94% lines, 83% branches, 93% functions, and 93% statements. Repository variables `COVERAGE_LINE_MIN`, `COVERAGE_BRANCH_MIN`, `COVERAGE_FUNCTION_MIN`, and `COVERAGE_STATEMENT_MIN` override those defaults. `CI_ENFORCE_TEST_GATE=false` disables the summary threshold gate; it does not make backend test failures non-blocking. `BACKEND_COVERAGE_MAX_WORKERS` defaults to `6`.

Notes:

- **The frontend has two type-check gates.** `next build` checks the Next build graph (`app/`, `lib/`, `components/`, `hooks/`, `features/`), while `npm run typecheck` checks the complete frontend TypeScript project, including standalone `tests/**` files, without reusing incremental state. `npm run lint` and the `node --test`/`tsx` runners transpile without type-checking.
- **Frontend component tests:** run `npm --prefix frontend run test:component` or `npm --prefix frontend run test:component:coverage`. Both commands require Node.js 24 from `.nvmrc` and fail fast with upgrade guidance on an older runtime.
- **RAM:** iterate with `npm --prefix backend test -- <file>`; the backend Jest configuration uses the measured six-worker ceiling for the required full `test:coverage` run before opening a PR.
- **No Node ≥ 24 handy?** Type-checking still requires the repository's supported Node/npm toolchain and installed frontend dependencies; use `npm --prefix frontend run typecheck` for the standalone gate.

## Verification Evidence Protocol

- Run the verification command. Read the COMPLETE output. Do not assume success.
- Prefix all evidence claims with `verify:` (e.g., "verify: backend-build exit 0, 0 errors").
- Never use: "should work", "probably fine", "looks correct", "appears to pass".
- Evidence is stale after any subsequent code change. Re-verify after edits.
- If verification fails, fix the issue OR report the failure honestly. Never claim success.

## Debugging Protocol

1. **Investigate**: Read full error output. Reproduce the issue. Trace data flow.
2. **Analyze**: Compare to working code. Identify what changed.
3. **Hypothesize**: Form ONE specific root-cause hypothesis.
4. **Implement**: Apply targeted fix. Verify root cause resolved, not symptoms masked.
5. **Escalate**: If 3 consecutive fix attempts fail, stop. Document what was tried and why each failed. Ask the user before continuing.

## Definition of Done

Before reporting completion, confirm ALL:

- Requested change implemented; behavior explained (what, where, why).
- Verification passed for code/config/schema changes (paste evidence with `verify:` prefix).
- Tests added or updated for behavioral changes.
- `CHANGELOG.md` updated for behavior-visible changes.
- No scope expansion beyond original request.
- Documentation updated for new/changed exports, routes, or schemas.
