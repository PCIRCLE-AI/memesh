#!/usr/bin/env node
//
// Hook-core generator (F5 mirror, step B)
// =======================================
//
// Claude Code hooks (`scripts/hooks/*.js`) must run the always-on capture path
// even when `dist/` is absent (plugin-marketplace `--ignore-scripts`) or stale
// (source pull before build). Historically that forced a 965-line hand-mirror
// of `src/core` inside `_shared.js`, which drifted and shipped the P0 FTS bug.
//
// `src/core/paths.ts` and `src/storage/fts-index.ts` are runtime-LEAF modules:
// paths.ts imports only node builtins; fts-index.ts has only a type-only import.
// So `tsc` already emits SELF-CONTAINED JS for them (no relative imports). This
// script copies those compiled leaf modules to `scripts/hooks/_generated/`,
// committed and shipped in the tarball. Hooks import the committed copy — it is
// version-locked to its own install (no cross-version staleness) and present
// even when the rest of `dist/` is not (it lives next to the hooks, not in dist/).
//
// The copy is deterministic (same TS + tsconfig → same JS + fixed banner), so a
// `git diff --exit-code` in CI fails when a maintainer edits the core source but
// forgets to regenerate. That, plus the behavioural parity test
// (`tests/hooks/mirror-parity.test.ts`), makes mirror drift structurally caught.
//
// Wired into `npm run build` AFTER `tsc` and BEFORE `generate-skills-manifest`
// (so the manifest hashes the fresh generated files). Also runnable standalone:
//
//   node scripts/generate-hook-core.mjs
//

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { builtinModules } from 'node:module';

// A runtime-leaf module may import ONLY node builtins — those resolve next to
// the hooks even when dist/ and node_modules are absent. Anything else (a
// relative sibling or an external package) makes the verbatim copy unsafe.
const NODE_BUILTINS = new Set(builtinModules);

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = resolve(root, 'scripts/hooks/_generated');

// Each entry: compiled leaf module (source of truth) → committed hook copy.
const SOURCES = [
  { from: 'dist/core/windows-permissions.js', to: 'windows-permissions.js', src: 'src/core/windows-permissions.ts' },
  { from: 'dist/core/public-network-context.js', to: 'public-network-context.js', src: 'src/core/public-network-context.ts' },
  { from: 'dist/network/roster.js', to: 'network-roster.js', src: 'src/network/roster.ts' },
  { from: 'dist/network/identity.js', to: 'network-identity.js', src: 'src/network/identity.ts' },
  { from: 'dist/network/types.js', to: 'network-types.js', src: 'src/network/types.ts' },
  { from: 'dist/core/conversation-messages.js', to: 'conversation-messages.js', src: 'src/core/conversation-messages.ts' },
  { from: 'dist/core/conversation-message-migration.js', to: 'conversation-message-migration.js', src: 'src/core/conversation-message-migration.ts' },
  { from: 'dist/core/paths.js', to: 'core-paths.js', src: 'src/core/paths.ts' },
  { from: 'dist/core/capture-flag.js', to: 'capture-flag.js', src: 'src/core/capture-flag.ts' },
  // Config parsing is shared with SessionStart so its bounded-file policy
  // cannot drift from the CLI/MCP reader.
  { from: 'dist/core/config-document.js', to: 'config-document.js', src: 'src/core/config-document.ts' },
  { from: 'dist/core/transcript-lines.js', to: 'transcript-lines.js', src: 'src/core/transcript-lines.ts' },
  { from: 'dist/core/title.js', to: 'title.js', src: 'src/core/title.ts' },
  { from: 'dist/core/work-topology.js', to: 'work-topology.js', src: 'src/core/work-topology.ts' },
  // Which memories a project's reads may see: the graph's recall and the briefing's
  // shared pools use these fragments (the hooks' briefing pools import them from here).
  { from: 'dist/core/project-scope.js', to: 'project-scope.js', src: 'src/core/project-scope.ts' },
  { from: 'dist/core/task-state.js', to: 'task-state.js', src: 'src/core/task-state.ts' },
  { from: 'dist/storage/memory-mutation.js', to: 'memory-mutation.js', src: 'src/storage/memory-mutation.ts' },
  { from: 'dist/core/repo-state.js', to: 'repo-state.js', src: 'src/core/repo-state.ts' },
  { from: 'dist/core/continuation.js', to: 'continuation.js', src: 'src/core/continuation.ts' },
  { from: 'dist/core/guards.js', to: 'guards.js', src: 'src/core/guards.ts' },
  { from: 'dist/core/time-utils.js', to: 'time-utils.js', src: 'src/core/time-utils.ts' },
  // Bash-captured edited paths, and the filter that keeps a non-path-shaped
  // token (a shell variable, a flag, a sed/regex fragment) from becoming a
  // `file:` tag (#495).
  { from: 'dist/core/bash-edited-paths.js', to: 'bash-edited-paths.js', src: 'src/core/bash-edited-paths.ts' },
  // Recipient-id validation: the hooks refuse a path-shaped MEMESH_RECIPIENT
  // by the same rule the `message` tool applies.
  { from: 'dist/core/agent-scope-id.js', to: 'agent-scope-id.js', src: 'src/core/agent-scope-id.ts' },
  // The capture-liveness verdict (issue #327): SessionStart must reach the
  // same "capture has gone quiet" verdict `memesh doctor` reaches, and a hook
  // cannot import src/. One definition, mirrored, or the banner and the
  // report would disagree about whether the memory layer is alive.
  { from: 'dist/core/capture-liveness.js', to: 'capture-liveness.js', src: 'src/core/capture-liveness.ts' },
  // The one update-status resolver (issue #308): SessionStart, UserPromptSubmit,
  // the Stop-hook updater and `memesh status` must agree on what "an update
  // is available", "just upgraded" and "check failed" mean.
  { from: 'dist/core/update-notice.js', to: 'update-notice.js', src: 'src/core/update-notice.ts' },
  { from: 'dist/core/semver.js', to: 'semver.js', src: 'src/core/semver.ts' },
  // The citation contract remains mirrored with the installed hook modules.
  // Explicit `install-hooks`, not SessionStart, owns writes to Claude rules.
  { from: 'dist/core/citation-rule.js', to: 'citation-rule.js', src: 'src/core/citation-rule.ts' },
  // The durable-memory index (#323): SessionStart and `briefing` must render
  // the same index under the same frozen caps, so the builder is mirrored.
  { from: 'dist/core/briefing-index.js', to: 'briefing-index.js', src: 'src/core/briefing-index.ts' },
  // The briefing's memory selection (M2-a): SessionStart and `briefing` run
  // the same pool selection and ranking, so the module is mirrored instead of
  // the hook issuing its own SQL. scoring.ts is its import-free ranking.
  { from: 'dist/core/briefing-pools.js', to: 'briefing-pools.js', src: 'src/core/briefing-pools.ts' },
  { from: 'dist/core/scoring.js', to: 'scoring.js', src: 'src/core/scoring.ts' },
  // The prompt-time recall (UserPromptSubmit): the hook and the replay script
  // run the same scoring, so what a grader replays is what the hook injects.
  { from: 'dist/core/prompt-recall.js', to: 'prompt-recall.js', src: 'src/core/prompt-recall.ts' },
  // What is brought into context unasked: the session-start recent
  // index, its out-of-date filter and the scope prompt-time recall shares.
  { from: 'dist/core/recent-index.js', to: 'recent-index.js', src: 'src/core/recent-index.ts' },
  // The briefing-level policy (#360): SessionStart and `briefing` must agree
  // on what `minimal` / `standard` / `full` include, so the ONE policy table
  // is mirrored rather than re-decided per hook.
  { from: 'dist/core/briefing-level.js', to: 'briefing-level.js', src: 'src/core/briefing-level.ts' },
  // The sessionLimit policy (#431): SessionStart must resolve the same
  // effective value (and report the same reason when it had to clamp or
  // fall back) that `config list`/`config get` and the HTTP config routes
  // reason about, so the range, the clamp and the fall-back live in ONE
  // leaf instead of a hand mirror.
  { from: 'dist/core/session-limit.js', to: 'session-limit.js', src: 'src/core/session-limit.ts' },
  // The session handoff: the Stop hook that writes it, session-start (which
  // keeps it out of its pools) and pre-edit recall must agree on its type, its
  // entity name and its cleaning rules, so they are one mirrored leaf.
  { from: 'dist/core/session-handoff.js', to: 'session-handoff.js', src: 'src/core/session-handoff.ts' },
  // How a Codex rollout row reads (a tool request, an assistant message): the
  // session summary, the remember nudge and the handoff must agree on it, so
  // there is one definition and the hooks load this copy.
  { from: 'dist/core/host-transcript.js', to: 'host-transcript.js', src: 'src/core/host-transcript.ts' },
  // When a process started, as `ps` prints it with the locale and time zone pinned: the one implementation the update lock, the
  // registry of running hosts and the Claude launcher check all use (a second copy would drift, and one of them did).
  { from: 'dist/core/process-identity.js', to: 'process-identity.js', src: 'src/core/process-identity.ts' },
  // The Codex session principal decision (#474 follow-up, cross-host
  // discovery): SessionStart needs the SAME identity `codex-session.ts`
  // registers with the router under, or the hook's address line and the
  // router's actual registration could name two different principals for
  // the same session.
  { from: 'dist/core/codex-session-principal.js', to: 'codex-session-principal.js', src: 'src/core/codex-session-principal.ts' },
  // The permission rule (#520): hooks create and open the same data folder
  // and database as core, so they must remove only group/other access and
  // give the sidecars the database's owner bits exactly as core does.
  { from: 'dist/core/file-mode.js', to: 'file-mode.js', src: 'src/core/file-mode.ts' },
  { from: 'dist/storage/fts-index.js', to: 'fts-index.js', src: 'src/storage/fts-index.ts' },
  // The entity write kernel: the hooks' captureEntity and core's createEntity
  // perform the same row / observations / tags / FTS write through it.
  { from: 'dist/storage/entity-write.js', to: 'entity-write.js', src: 'src/storage/entity-write.ts' },
  { from: 'dist/storage/agent-network-schema.js', to: 'agent-network-schema.js', src: 'src/storage/agent-network-schema.ts' },
  { from: 'dist/storage/schema.js', to: 'schema.js', src: 'src/storage/schema.ts' },
  // The SQLite driver. A leaf by construction — it imports `node:module` and
  // nothing else — and the hooks need the identical `MemeshDatabase` the rest
  // of memesh writes through, or the two would open the same file with
  // different transaction semantics.
  { from: 'dist/storage/sqlite.js', to: 'sqlite.js', src: 'src/storage/sqlite.ts' },
];

// A copied module may import ANOTHER copied module (schema.js needs
// time-utils' timestamp parse and fts-index's insertFtsRow). Those relative
// specifiers are rewritten to the sibling's _generated filename — everything
// in _generated/ sits in one flat directory. The map is derived from SOURCES:
// the compiled specifier is the dist-relative path from the importer's dist
// directory to the imported module.
const REWRITES = new Map();
for (const target of SOURCES) {
  // e.g. dist/core/time-utils.js → '../core/time-utils.js' (from dist/storage/)
  //                                './time-utils.js'        (from dist/core/)
  const bare = target.from.replace(/^dist\//, ''); // core/time-utils.js
  REWRITES.set(`./${bare.split('/').pop()}`, `./${target.to}`);
  REWRITES.set(`../${bare}`, `./${target.to}`);
}

function banner(srcPath) {
  return [
    '// ============================================================================',
    `// AUTO-GENERATED from ${srcPath} — DO NOT EDIT BY HAND.`,
    '// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)',
    '//',
    '// Claude Code hooks import this committed copy instead of dist/, so the',
    '// always-on capture path survives a missing or stale dist/ while staying',
    '// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.',
    '// ============================================================================',
    '',
  ].join('\n');
}

function generate() {
  mkdirSync(outDir, { recursive: true });
  for (const { from, to, src } of SOURCES) {
    const fromPath = resolve(root, from);
    let code;
    try {
      code = readFileSync(fromPath, 'utf8');
    } catch (err) {
      console.error(`generate-hook-core: cannot read ${from} — run \`tsc\` first. (${err.message})`);
      process.exit(2);
    }
    // Guard the leaf invariant: every import in the copied module must resolve
    // to a node builtin OR to another copied leaf (rewritten to its _generated
    // sibling). Anything else — a relative import outside the SOURCES set or an
    // external package — means the source stopped being self-contained, so the
    // copy would break at hook runtime where dist/ and node_modules may be
    // absent. Matches `import ... from 'spec'` AND bare `import 'spec'` (spans
    // newlines for multi-line specifier lists via the newline-inclusive [^;]
    // class).
    // Two forms, because a leaf can leave the leaf set either way and only
    // one was checked. The static form is `import ... from 'spec'` (and bare
    // `import 'spec'`); the DYNAMIC form is `import('spec')`, which is a
    // runtime call the static regex cannot see. A copied module reaching for
    // `await import('../db.js')` would pass this gate and then throw at hook
    // runtime, where `dist/` and `node_modules` may not exist at all — the
    // exact failure the gate was written to prevent.
    //
    // Only a LITERAL dynamic specifier is checkable. A computed one
    // (`import(somePath)`) cannot be resolved here, and it is refused rather
    // than waved through: a leaf that computes its imports is not a leaf.
    const importRe = /^\s*import\b\s*(?:[^;]*?\bfrom\s+)?['"]([^'"]+)['"]/gm;
    const dynamicRe = /\bimport\s*\(\s*(?:(['"])([^'"]+)\1)?/g;
    const specs = [];
    let imp;
    while ((imp = importRe.exec(code)) !== null) specs.push(imp[1]);
    let dyn;
    while ((dyn = dynamicRe.exec(code)) !== null) {
      if (dyn[2] === undefined) {
        console.error(
          `generate-hook-core: ${from} uses a dynamic import with a computed specifier. ` +
          `${src} must stay a runtime-leaf module, and a computed import cannot be checked ` +
          `against the leaf set — make the specifier a string literal or drop the import.`,
        );
        process.exit(1);
      }
      specs.push(dyn[2]);
    }
    for (const spec of specs) {
      const isBuiltin = spec.startsWith('node:') || NODE_BUILTINS.has(spec);
      if (!isBuiltin && !REWRITES.has(spec)) {
        const kind = spec.startsWith('.') ? 'a relative import' : 'an external package';
        console.error(
          `generate-hook-core: ${from} imports '${spec}' (${kind}). ` +
          `${src} must stay a runtime-leaf module (node builtins or other SOURCES leaves only) ` +
          `to be copied verbatim next to the hooks. Drop the dependency, add its module to ` +
          `SOURCES, or bundle it instead of copying.`,
        );
        process.exit(1);
      }
    }
    // Rewrite cross-leaf specifiers to their flat _generated siblings.
    for (const [fromSpec, toSpec] of REWRITES) {
      code = code.split(`'${fromSpec}'`).join(`'${toSpec}'`).split(`"${fromSpec}"`).join(`"${toSpec}"`);
    }
    // Strip the tsc sourceMappingURL footer — the .map isn't copied alongside.
    code = code.replace(/\n?\/\/# sourceMappingURL=.*\s*$/, '\n');
    writeFileSync(resolve(outDir, to), banner(src) + code, 'utf8');
  }
  // Derived from SOURCES, not restated: a hand-written list next to the real
  // one is the drift this whole generator exists to eliminate.
  console.log(`✓ generated scripts/hooks/_generated/{${SOURCES.map((s) => s.to.replace(/\.js$/, '')).join(',')}}.js from dist/ leaf modules`);
}

generate();
