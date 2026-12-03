#!/usr/bin/env node

// Lesson guards — PreToolUse hook for Bash (G1).
//
// A guard is a failure-lesson a human promoted (via the dream proposal
// queue) to speak at the moment its mistake is about to repeat: a regex
// over the command about to run. This hook is the Bash evaluation point;
// the Edit/Write point lives inside pre-edit-recall, which is already
// wired to that matcher.
//
// Contract, in order of importance:
//   1. NEVER block or slow the user's work: every failure path is a
//      silent pass (with a stderr trace), and v1 guards only WARN — the
//      warning is additionalContext, exit code stays 0.
//   2. The guard message is memory content — attacker-influenced in the
//      general case — so it is fenced by buildReferenceContext exactly
//      like every other injection path.
//   3. Every fire is counted (metadata.guard.fires): a guard that never
//      fires or fires constantly is a review item, and the count is what
//      surfaces it.

import { existsSync } from 'fs';
import {
  buildReferenceContext,
  emitPreToolUseContext,
  getDbPath,
  HOOK_BUSY_TIMEOUT_MS,
  loadActiveGuards,
  matchingGuards,
  guardWarningLines,
  recordGuardFires,
  hookCaughtReason,
  hookErrorReason,
  SKIP_REASONS,
  recordHookOutcome,
  openMemeshDb,
  hookNodeProblem,
  NODE_TOO_OLD_REASON,
} from './_shared.js';

const dbPath = getDbPath();

// See post-commit.js for why every exit path leaves a record (#327). This
// hook never writes a MEMORY. It bumps the guard-fire counter and injects a
// warning, so its outcome is `notified`, not `wrote`: doctor's `writes`
// answers "is memory capture still alive", and counting a printed warning
// there inflated the numerator of the one signal that question has. A run of
// skips here is normal, and the record exists to distinguish "no guard
// matched" from "never ran".
let payload = null;
function record(outcome, reason, entity) {
  recordHookOutcome(process.env, { hook: 'guard-check', outcome, reason, entity, payload });
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', async () => {
  try {
    const data = JSON.parse(input);
    payload = data;
    const command = data?.tool_input?.command;
    if (!command || typeof command !== 'string') {
      record('skipped', SKIP_REASONS.noBashCommand);
      return;
    }
    if (hookNodeProblem('guard-check')) {
      record('error', NODE_TOO_OLD_REASON);
      return;
    }
    if (!existsSync(dbPath)) {
      record('skipped', SKIP_REASONS.noDatabaseForGuards);
      return;
    }

    // `readOnly`, not `readonly`: node:sqlite ignores the lowercase
    // spelling and hands back a WRITABLE handle. This hook only reads;
    // the fire counter opens its own writable handle for the one UPDATE.
    const db = openMemeshDb(dbPath, { readOnly: true });
    // MemeshDatabase's constructor always sets busy_timeout to the 30s that
    // is correct for the CLI/MCP/HTTP writers; this hook's own budget
    // (hooks.json) is 5s, so left alone a contended lock outlives the hook.
    db.pragma(`busy_timeout = ${HOOK_BUSY_TIMEOUT_MS}`);
    let matches;
    let guardReadError = null;
    let guardCloseError = null;
    try {
      // A guard whose stored pattern no longer compiles is recorded, not
      // skipped in silence (#523): the outcome names the lesson so the
      // owner can see which guard stopped firing and why.
      matches = matchingGuards(loadActiveGuards(db, 'Bash', (err) => { guardReadError = err; }), 'Bash', command, (guard, err) =>
        record('error', `guard skipped: ${hookCaughtReason(err)}`, `lesson:${guard.lessonId}`));
    } finally {
      try { db.close(); } catch (err) { guardCloseError = err; }
    }
    // #560: an unreadable guard store is not "no guard matched" — every guard
    // has stopped, and the record must say so.
    if (guardReadError) {
      try { process.stderr.write(`[memesh guard-check] guards could not be read: ${guardReadError?.message || guardReadError}\n`); } catch {}
      record('error', `guards unreadable: ${hookErrorReason(guardReadError)}`);
      return;
    }
    if (!matches || matches.length === 0) {
      if (guardCloseError) throw guardCloseError;
      record('skipped', SKIP_REASONS.noGuardMatched);
      return;
    }

    await emitPreToolUseContext(buildReferenceContext(guardWarningLines(matches, 'Bash')));
    if (guardCloseError) {
      try { process.stderr.write(`[memesh guard-check] ${guardCloseError?.message || guardCloseError}\n`); } catch {}
      record('error', hookErrorReason(guardCloseError));
    }
    record('notified', undefined, `guard-fires:${matches.length}`);
    recordGuardFires(dbPath, matches.map((g) => g.lessonId));
  } catch (err) {
    // Never crash Claude Code, but trace — a silent break here means
    // every accepted guard stops firing and nothing reports it.
    try { process.stderr.write(`[memesh guard-check] ${err?.message || err}\n`); } catch {}
    record('error', hookErrorReason(err));
  }
});
