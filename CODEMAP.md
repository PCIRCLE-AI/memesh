# CODEMAP

**Version**: 4.13.2

A navigation map for the codebase: *"I want to change X — which file?"* For the
design rationale behind these modules see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md);
for the public API surface see [`docs/api/API_REFERENCE.md`](docs/api/API_REFERENCE.md).

---

## Start here (entry points)

| You run… | Entry point |
|---|---|
| `memesh <cmd>` (CLI) | `src/transports/cli/cli.ts` |
| `memesh-mcp` (MCP stdio server) | `src/mcp/server.ts` → `src/transports/mcp/handlers.ts` |
| `memesh-http` (HTTP REST server) | `src/transports/http/server.ts` |
| `memesh-host-claude` | `src/host-runtime/claude.ts` |
| `memesh serve` (HTTP REST) | `src/transports/http/server.ts` |
| Claude Code hooks | `scripts/hooks/*.js` (wired in `hooks/hooks.json`) |

Memory CRUD flows share `src/core/operations.ts`. Conversation messaging uses `src/core/conversation-messages.ts` and the
transport and native wake paths listed below.

---

## Directory map

```
src/
├── core/            # framework-agnostic business logic (no transport deps, except `schema-export.ts`, which imports `src/transports/schemas.ts`)
├── db.ts            # SQLite open/handle + auto-decay (schema + migrations live in storage/schema.ts)
├── knowledge-graph.ts  # Entity CRUD, relations, FTS5 search, access tracking
├── storage/         # schema.ts (schema + migrations) · sqlite.ts (driver) · conflicts.ts · fts-index.ts / entity-index.ts (contentless-FTS5) · entity-write.ts / memory-mutation.ts (write kernel + guards) · graph-repairs.ts
├── transports/      # cli/ · http/ · mcp/ (+ schemas.ts = shared Zod validation)
├── host-adapters/   # Claude Channel and native conversation wake paths
├── host-runtime/    # Claude conversation Channel entry and lifecycle
├── mcp/             # stdio server (NOTE: server lives here, handlers in transports/mcp/)
scripts/hooks/       # Claude/Codex hook entrypoints + shared/generated helpers
tests/               # vitest (forks pool) — mirrors src/ layout
benchmarks/longmemeval/  # public LongMemEval-S evidence (REPRODUCE.md)
benchmarks/token/        # token-usage measurability verdict + frozen benchmark contract (CONTRACT.md)
docs/                # ARCHITECTURE.md, api/API_REFERENCE.md
```

---

## Feature → file index

### Recall / search
- Ranking / scoring weights → `src/core/scoring.ts` (`rankEntities`)
- FTS5 query + access tracking → `src/knowledge-graph.ts`
- Shared filters, search and conflict detection → `src/core/operations.ts` (`recallWithConflicts`, backed by `recallEnhanced`)
- MCP and CLI recall size limit, memory bodies, conflict warnings and omitted details → `src/core/recall-agent-view.ts`
- Project-scoped decision and lesson topics in work-pattern reports → `src/core/patterns.ts`, using `src/core/project-scope.ts`

### Write flows (remember / forget / learn / pin)
- remember / forget / learn / **setPinned** → `src/core/operations.ts`
- Structured lessons → `src/core/lesson-engine.ts`
- Commit capture, worktree checks and deferred writes → `scripts/hooks/post-commit.js`; capture outcomes → `src/core/capture-liveness.ts`
- Import metadata and archived-entry reporting → `src/core/operations.ts` (`importMemories`)

### Agent-assisted work packages + human review
- Calendar-cluster or visible-transcript package preparation and strict submission → `src/core/dreamer.ts` (`executeWorkPackage`)
- Package input is bounded, redacted, and treated as untrusted; submission stages one proposal rather than applying it
- Proposal list/detail/accept/reject → `src/core/dreamer.ts`; accept/reject authority remains human
- Transcript paths are server-resolved and never enter the package or API contract

### Project identity + tags
- `getProjectName()` (git-remote-slug → repo-root → cwd-basename, cached) → `src/core/paths.ts`
  (build-generated as `scripts/hooks/_generated/core-paths.js`, then imported by `_shared.js`)
- List / merge / rename `project:*` tags → `src/core/project-tags.ts` (backs `memesh kg rename-project`)
- Find plain project tags that share their name with a project id (doctor's `project-identity-split`) → `src/core/project-identity-split.ts`
- Heuristic relation backfill (orphan connector) → `src/core/kg-backfill.ts`

### Config / self-update
- Stated task state over HTTP → `GET /v1/task-state` in `src/transports/http/server.ts` → `src/core/task-state-store.ts`
- Config read/write → `src/core/config.ts`; bounded document reads → `src/core/config-document.ts`
- Path resolution (explicit `MEMESH_DIR` / `MEMESH_DB_PATH` overrides, then HOME defaults) → `src/core/paths.ts`
- `memesh doctor` health check + real probes → `src/core/doctor.ts`; bundled MCP diagnostic child → `src/transports/cli/doctor-message-probe.ts`
- What every entry point says about updates (just-upgraded receipt, failed check) → `src/core/update-notice.ts`; the MCP first-call and CLI stderr notice → `src/core/update-entrypoint.ts`
  (build-generated as `scripts/hooks/_generated/update-notice.js` for the SessionStart / UserPromptSubmit / Stop hooks)
- npm version checks and install-channel detection → `src/core/version-check.ts`, `src/core/install-channel.ts`
- Automatic updates, npm-global installation and rollback verification → `src/core/auto-update.ts`; background entry → `scripts/hooks/auto-update-runner.mjs`

### Durable local agent messaging + active-host delivery
- Message storage, audit and retention → `src/core/conversation-messages.ts`
- Eligible local session wakeup → `src/host-adapters/conversation-wake.ts`
- Shared MCP / CLI four-action dispatcher → `src/transports/conversation-messaging.ts`
- Claude Channel and native wake support → `src/host-adapters/`
- Claude conversation Channel entry → `src/host-runtime/`
- Operator contract → `docs/platforms/agent-messaging.md`

### Native memory editor

- Claude Mod → `hooks/native-memory.js` (terminal forms and Desktop pane inputs)
- Codex native forms → `src/transports/mcp/handlers.ts` (`remember`)
- Shared editing → `src/core/native-memory-editor.ts`
- Memory writes and saved history → `src/core/operations.ts`, `src/core/replaced-history.ts`
- HTTP remains API-only; the standalone Dashboard and HTML fallback are removed.

### Hook commands (`hooks/hooks.json`)
| Command | Fires on | Does |
|---|---|---|
| `session-start.js` | SessionStart | inject project context and update notices; start background updates when enabled |
| `messages.js` | SessionStart / UserPromptSubmit | register the host conversation, output pending message batches, and record delivery after output succeeds |
| `pre-edit-recall.js` | PreToolUse Edit/Write | inject file-relevant memories; also evaluates accepted lesson guards on the content being written |
| `guard-check.js` | PreToolUse Bash | enforce accepted lesson guards before risky repeats |
| `session-summary.js` | Stop | captures the last assistant reply for later conversation tails; note ingestion (`_stop-notes`) |
| `stop-message-gate.js` | Stop | Claude-Code-only: block the stop once per waiting agent-message id (#468) |
| `post-commit.js` | PostToolUse Bash | git commit tracking |
| `user-prompt-intent.js` | UserPromptSubmit | captures redacted user prompts when automatic capture is on |
| `prompt-recall.js` | UserPromptSubmit | inject up to two eligible keyword-search results with titles, content and `[mem:id]`, within a shared 4096 UTF-8 byte rendered block |

`scripts/hooks/_shared.js`, `_claude-channel.js`, `_clear-alias.js` and `_stop-notes.js`
are helpers, not hook commands. Conversation hooks bind the actual host session and read complete pending messages from `messages.db`; successful output records delivery. Opening context reads eligible project conversation tails. Channel push is optional. `scripts/hooks/auto-update-runner.mjs` is started in the background by the SessionStart hook (and by `memesh serve`) unless
automatic updates are off, and by `memesh update` when asked by hand; there is no consent step. It is not registered in the manifest.

---

### Codex hooks

The [Codex manifest](.codex-plugin/plugin.json) also runs:

- `codex-plan-activity.js` before and after Bash and after `update_plan`. It records plan activity and shell checkpoints for [continuation](src/core/continuation.ts).
- `codex-busy-message-notice.js` after Bash to surface pending messages during a busy turn.

## Core modules (navigation map)

| File | One line |
|---|---|
| `src/index.ts` | Package root export: the Anthropic memory-tool adapter |
| `src/mcp/tools.ts` | Back-compat shim re-exporting `src/transports/mcp/handlers.ts` |
| `src/transports/http/retired-routes.ts` | Routes that answer 410 Gone on purpose, with their messages |
| `src/transports/mcp/project-context.ts` | Which project an MCP call belongs to when it names none |
| `src/core/export-signature.ts` | Export signatures and the owner-private signing-key reader |
| `src/host-runtime/entry.ts` | Shared startup error handling for the Claude Channel entry |
| `src/core/agent-scope-id.ts` | Canonical form + validation of message scope ids |
| `src/core/briefing.ts`, `src/core/briefing-pools.ts` | Assembled work topology for agents without hooks; shared memory selection |
| `src/core/capture-liveness.ts` | Verdict on whether automatic capture has gone quiet |
| `src/core/session-handoff.ts` | Extract and render assistant replies for conversation tails |
| `src/core/task-state.ts`, `src/core/task-state-store.ts` | One "where we are" per project; its storage |
| `src/core/work-topology.ts` | Which memories are the work; one-line rendering |
| `src/core/memory-tool.ts` | Anthropic `memory_20250818` adapter over the graph |
| `src/core/note-ingest.ts` | Turn a directory of note files into memories |
| `src/core/recall-agent-view.ts` | Agent-facing recall output (MCP / CLI `--json`) |
| `src/core/replaced-history.ts` | Previous versions a replaced memory keeps |
| `src/core/product-improvements.ts` | Product-improvement proposals (redacted, bounded) |
| `src/core/doctor-fixes.ts` | Doctor fix that removes retired config keys, with backup |
| `src/core/doctor-journey.ts` | Install journey: store, search, send, read back through the packaged CLI in a throwaway folder; its saved result |
| `src/core/database-diagnosis.ts` | Why the database will not open, and the one fix to print |
| `src/core/transcript-source.ts` | Read-only, project-scoped transcript discovery |
| `src/core/project-attribution.ts` | Which project a memory belongs to (pure functions) |

---

## Request path (a `recall` call, any transport)

```
transport (cli/http/mcp) → validate (transports/schemas.ts, Zod)
  → operations.recallWithConflicts() → recallEnhanced()
    → knowledge-graph FTS5 → scoring.rankEntities()
      → conflict detection (storage/conflicts.ts) → result
```

CLI and MCP use `recallForAgent()` for the bounded response. HTTP uses the shared search and conflict result directly.

---

## Tests & docs

- Tests: `tests/` mirrors `src/`. Run `node scripts/run-tests-isolated.mjs` (throwaway HOME; forks pool, one worker).
  Cross-hook contract gate: `tests/hooks/hook-output-contract.test.ts` (validates every hook's stdout against the real Claude Code contract).
- Local live checks live in `scripts/qa/live-journey.mjs`. Use `--core-only` for
  isolated product journeys or `--conversation-pair` for prompt-driven Claude
  and Codex delivery. The full host matrix is defined in `scripts/lib/live-journey-contract.mjs`.
- Platform and Node.js checks → [CI workflow](.github/workflows/ci.yml). Static release checks run once; runtime checks retain the platform matrix. [Mutation audit](.github/workflows/mutation-audit.yml) samples whether tests catch deliberately incorrect behavior.
- Packaged installation and upgrade → `scripts/smoke-packed-artifact.mjs`, `scripts/smoke-packed-upgrade.mjs`. Upgrade paths come from the registry and the candidate version via `scripts/lib/upgrade-matrix.mjs`.
- Publish and verify → `scripts/finish-release.mjs`, [npm publish workflow](.github/workflows/publish-npm.yml), `scripts/qa/post-release.mjs`. See [Cutting a Release](CONTRIBUTING.md#cutting-a-release) for the required evidence and commands.
- Version anchors that must agree on a bump: `package.json`, both root entries in `package-lock.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `CHANGELOG.md`, `CODEMAP.md`, `docs/ARCHITECTURE.md`, and `docs/api/API_REFERENCE.md`. Run `npm run build` after to regenerate `dist/skills-manifest.json`.
