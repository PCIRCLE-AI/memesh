// ============================================================================
// AUTO-GENERATED from src/core/capture-liveness.ts — DO NOT EDIT BY HAND.
// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)
//
// Claude Code hooks import this committed copy instead of dist/, so the
// always-on capture path survives a missing or stale dist/ while staying
// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.
// ============================================================================
export const HOOK_OUTCOMES_FILENAME = 'hook-outcomes.jsonl';
export const HOOK_OUTCOMES_PER_HOOK = 20;
export const HOOK_OUTCOMES_NOT_TRIGGERED_PER_HOOK = 5;
function windowKeep(entries, maxTriggered, maxNotTriggered) {
    const keep = new Array(entries.length).fill(false);
    const seen = new Map();
    for (let i = entries.length - 1; i >= 0; i--) {
        const { hook, triggered } = entries[i];
        const counts = seen.get(hook) ?? { t: 0, n: 0 };
        seen.set(hook, counts);
        if (triggered) {
            if (++counts.t <= maxTriggered)
                keep[i] = true;
        }
        else if (++counts.n <= maxNotTriggered) {
            keep[i] = true;
        }
    }
    return keep;
}
export function isTriggeredRecord(record) {
    if (record.outcome !== 'skipped' || record.reason === undefined)
        return true;
    return !(NOT_TRIGGERED_SKIP_REASONS[record.hook] ?? []).includes(record.reason);
}
function readHookOutcomeLines(raw) {
    const entries = [];
    for (const line of raw.split('\n')) {
        const record = parseHookOutcomeLine(line);
        if (record)
            entries.push({ hook: record.hook, triggered: isTriggeredRecord(record), record, line });
    }
    return entries;
}
export const HOOK_OUTCOMES_ROTATE_BYTES = 64 * 1024;
export function serializeHookOutcome(record) {
    return `${JSON.stringify(record)}\n`;
}
export function trimHookOutcomeLines(raw, max = HOOK_OUTCOMES_PER_HOOK, maxBytes = HOOK_OUTCOMES_ROTATE_BYTES) {
    const records = readHookOutcomeLines(raw);
    const keep = windowKeep(records, max, HOOK_OUTCOMES_NOT_TRIGGERED_PER_HOOK);
    let kept = records.filter((_, i) => keep[i]).map((r) => r.line);
    let bytes = kept.reduce((n, line) => n + utf8Length(line) + 1, 0);
    if (bytes > maxBytes) {
        const budget = maxBytes / 2;
        const fit = [];
        bytes = 0;
        for (let i = kept.length - 1; i >= 0; i--) {
            const size = utf8Length(kept[i]) + 1;
            if (size > budget)
                continue;
            if (bytes + size > budget)
                break;
            fit.push(kept[i]);
            bytes += size;
        }
        kept = fit.reverse();
    }
    return kept.length ? `${kept.join('\n')}\n` : '';
}
function utf8Length(text) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c < 0x80)
            n += 1;
        else if (c < 0x800)
            n += 2;
        else if (c >= 0xd800 && c <= 0xdbff) {
            n += 4;
            i++;
        }
        else
            n += 3;
    }
    return n;
}
export const SILENT_HOOK_MIN_RUNS = 5;
export const CAPTURE_HOOKS = [
    'messages',
    'post-commit',
    'session-summary',
    'pre-edit-recall',
    'user-prompt-intent',
    'guard-check',
    'session-start',
    'note-ingest',
    'stop-message-gate',
    'codex-plan-activity',
    'codex-busy-message-notice',
    'prompt-recall',
];
const RETIRED_HOOKS = new Set(['pre-compact', 'decision-nudge', 'remember-nudge']);
export const FAIL_ELIGIBLE_HOOKS = ['session-summary'];
export const SILENT_ELIGIBLE_HOOKS = ['post-commit', 'session-summary'];
export const SKIP_REASONS = {
    messageIdentityUnavailable: 'conversation-identity-unavailable',
    messageNoPending: 'no-pending-messages',
    notBash: 'not a Bash tool call',
    notGitCommit: 'not a git commit command',
    commitLineMissing: 'a git commit ran but printed no commit line',
    commitHeadBaseline: 'recorded the repository HEAD baseline; no history was backfilled',
    commitHeadUnchanged: 'a commit-like command completed but repository HEAD did not change',
    commitOtherWorktree: 'the git command targeted a different repository or worktree',
    commitTargetUnknown: 'the git command target could not be confirmed as this worktree',
    noteIngestLocked: 'the database was locked, so changed notes will be retried on the next Stop',
    noiseMaintenanceLocked: 'the database was locked, so session-start maintenance was deferred',
    commitHeadUnresolvable: 'a commit-like command ran but repository HEAD could not be resolved',
    commitsAlreadyProcessed: 'all commits in this range were already processed',
    alreadyCaptured: 'this session was already captured',
    payloadTooLarge: 'payload exceeded the stdin byte cap',
    toolNameAbsent: 'tool_name absent in payload',
    notDecisionTool: 'not a decision-shaped tool call',
    noSessionId: 'no usable session_id in the payload',
    noRecallSessionRecord: 'no usable injection record for this session — recall use was not counted',
    noEligibleRecallRows: 'no timestamped assistant or tool rows since injection — recall use was not counted',
    alreadyNudged: 'already nudged for this tool in this session',
    noBashCommand: 'no Bash command in the payload',
    noDatabaseForGuards: 'no database yet — nothing to guard against',
    noGuardMatched: 'no active guard matched this command',
    autoCaptureOff: 'auto-capture is turned off',
    notesLeftForNextRun: 'more note files changed than one run reads, so the rest are read at the next Stop',
    commitsLeftForNextRun: 'more commits arrived than one run records; the rest are left for the next run',
    commitsNotStoredWriteFailed: 'a commit was not stored after repeated write failures',
    forgottenMessageNotStoredAgain: 'a message that had already been forgotten was not stored again',
    messagesNotStoredWriteFailed: 'messages were not stored because the write kept failing',
    noteTooLarge: 'a note file was larger than the size limit and was not imported',
    noteNoFrontmatter: 'a note file had no header block and was not imported',
    noteTooManyObservations: 'a note file had more observations than the limit and was not imported',
    noteIsSymlink: 'a note file was a symbolic link and was not imported',
    noteOtherNotImported: 'a note file was not imported for another recorded reason',
    transcriptReadTimeout: 'the transcript could not be read within the hook\'s time, so its tool calls are not recorded',
    busyNoticeNotCodex: 'not Codex',
    busyNoticeNoSessionId: 'no usable session_id',
    busyNoticeSessionMismatch: 'session_id_mismatch',
    busyNoticeNoRecipient: 'no recipient or database',
    busyNoticeLockHeld: 'session reminder lock held',
    busyNoticeNothingWaiting: 'no waiting messages',
    notCodexPlanEvent: 'not a valid Codex plan event',
    planActivityRecorded: 'activity state recorded; no notification',
    planActivityCleared: 'invalid or failed plan cleared',
    commitCwdAbsent: 'data.cwd absent — cannot resolve project or repo',
    hashNotACommit: 'the hash is not a commit in this repository',
    noSessionOrTranscript: 'neither session_id nor transcript_path in the payload',
    emptyStdin: 'empty stdin',
    cwdAbsent: 'cwd absent in payload — cannot resolve project',
    memoryDirOtherProject: 'the memory folder belongs to the project the session started in, not the one of its cwd',
    projectLineNoCwd: 'no usable session cwd — the project line was not shown',
    notAgenticLoop: 'not an agentic loop',
    transcriptPathAbsent: 'transcript_path absent',
    transcriptGone: 'the transcript file named by the payload is gone',
    tooLittleActivity: 'too little activity in the session to be worth saving',
    noRuleMatched: 'no rule matched (no edited file and fewer than 20 tool calls)',
    allMatchedEntitiesArchived: 'every rule that matched targeted an entity the user forget-archived',
    captureTargetArchived: 'capture target is archived',
    toolInputAbsent: 'tool_input absent in payload',
    noFilePath: 'no file_path in the tool input',
    noDatabaseForRecall: 'no database yet — nothing to recall',
    nothingToRecall: 'no guard matched and nothing to recall for this file',
    recallThrottled: 'no guard matched and recall for this file is throttled: this session already looked at it',
    candidateWindowTruncated: 'more candidates may exist than the search window examined',
    noMessageWaiting: 'no message was waiting for this session',
    promptTooLarge: 'the prompt is larger than the hook accepts',
    promptEmpty: 'the prompt held no text',
    promptRecallOff: 'prompt recall is turned off (promptRecall is false)',
    promptIsConversationMessage: 'the prompt is a MeMesh conversation message for this Codex session',
    promptNoTerms: 'the prompt held no word distinctive enough to search for',
    promptNoMatch: 'no stored memory matched the prompt strongly enough',
    promptStale: 'the memories that matched look out of date (a newer decision on the same topic, or a waiting status)',
    promptAlreadyShown: 'the memories that matched were already shown in this session',
    noMemoryDir: 'no Claude Code memory directory for this project',
    noNoteChanged: 'no note file changed since the last ingestion',
    noteIngesterNotBuilt: 'the note ingester is not built (dist/core/note-ingest.js is missing)',
    noteNothingNew: 'note files were read and nothing new needed storing',
    noteFilesRefused: 'note files were refused and nothing was stored',
    noTranscript: 'no transcript to read',
    trivialTurn: 'trivial turn — too few tool calls since the last Stop',
    noDecisionMove: 'no decision-shaped move since the last Stop',
    memoryWritten: 'a memory was written since the last Stop',
    noteFileChanged: 'a note file changed since the last Stop',
    noAssistantText: 'the Stop payload and the transcript held no assistant message',
    notClaudeCodeHost: 'this Stop is not running under Claude Code',
    noRecipientForGate: 'no recipient could be resolved for this session',
    noDatabaseForMessageGate: 'no database yet — nothing to check for waiting messages',
    nothingWaitingForGate: 'no messages are waiting for the resolved recipient',
    alreadyBlockedForGate: 'every waiting message id was already blocked for in this session',
    sessionLauncherNotFound: 'session_launcher_not_found: no claude process found above this hook (no ps, or not under Claude Code)',
    sessionLauncherSubagent: 'session_launcher_subagent: a subagent SessionStart does not change its session mapping',
    sessionLauncherNoDatabase: 'session_launcher_no_database: no database file yet — this session is not recorded for its claude process',
    clearAliasNoPrevious: 'clear_alias_no_previous: no earlier session recorded for this claude process',
    clearAliasPidReused: 'clear_alias_pid_reused: the recorded process had the same pid but a different start time',
    clearAliasAlreadyLinked: 'clear_alias_already_linked: one of these session ids is already aliased',
    clearAliasNoTable: 'clear_alias_no_table: the database has no alias tables yet (not migrated)',
    clearAliasInvalidInput: 'clear_alias_invalid_input: no usable session_id in the SessionStart payload',
};
const KNOWN_SKIP_REASONS = new Set(Object.values(SKIP_REASONS));
export const UNRECOGNISED_REASON = 'unrecognised reason';
export function renderableSkipReason(reason) {
    if (reason === undefined)
        return 'unspecified';
    return KNOWN_SKIP_REASONS.has(reason) ? reason : UNRECOGNISED_REASON;
}
export function isGitCommitCommand(command) {
    for (const _ of commitInvocations(command))
        return true;
    return false;
}
function* commitInvocations(command) {
    const start = /\\[\s\S]|'[^']*(?:'|$)|"(?:[^"\\]|\\[\s\S])*(?:"|$)|((?:^|[\s;&|(`/])git)(?=\s)/g;
    let m;
    while ((m = start.exec(command)) !== null) {
        if (!m[1])
            continue;
        const offset = m.index + m[0].length;
        const walk = commitFollowsGit(command, offset);
        if (walk.commit)
            yield { offset, end: walk.end, dirs: walk.dirs };
        if (walk.end > start.lastIndex)
            start.lastIndex = walk.end;
    }
}
const VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const COMMIT_END = /[\s;&|)`]/;
const COMMIT_SUBCOMMANDS = ['commit', 'merge', 'cherry-pick', 'revert'];
export function gitCommitOperation(command) {
    const invocations = [...commitInvocations(command)];
    if (invocations.length !== 1)
        return null;
    const { end } = invocations[0];
    return COMMIT_SUBCOMMANDS.find((operation) => command.slice(end - operation.length, end) === operation) ?? null;
}
function commitFollowsGit(s, i) {
    let dirs = [];
    for (;;) {
        const afterSpace = skipSpace(s, i);
        if (afterSpace === i)
            return { commit: false, end: i, dirs };
        i = afterSpace;
        const subcommand = COMMIT_SUBCOMMANDS.find((candidate) => s.startsWith(candidate, i));
        if (subcommand) {
            const next = s[i + subcommand.length];
            return { commit: next === undefined || COMMIT_END.test(next), end: i + subcommand.length, dirs };
        }
        if (s[i] !== '-')
            return { commit: false, end: i, dirs };
        const optionEnd = tokenEnd(s, i);
        const option = s.slice(i, optionEnd);
        i = optionEnd;
        if (VALUE_OPTIONS.has(option)) {
            const valueStart = skipSpace(s, i);
            if (valueStart === i || valueStart >= s.length)
                return { commit: false, end: valueStart, dirs };
            i = valueEnd(s, valueStart);
            const value = s.slice(valueStart, i);
            if (option === '-C') {
                const dir = literalShellPath(value);
                if (dir === null || (i < s.length && !/\s/.test(s[i])))
                    dirs = null;
                else
                    dirs?.push(dir);
            }
            if (option === '-c' && /(?:core\.worktree|include)/i.test(value))
                dirs = null;
        }
        if (/^--(?:git-dir|work-tree|namespace|config-env)(?:=|$)/.test(option) || /^-C./.test(option))
            dirs = null;
    }
}
function literalShellPath(word) {
    if (/^'[^'\r\n]*'$/.test(word))
        return word.slice(1, -1);
    if (/^"[^"\\$`\r\n]*"$/.test(word))
        return word.slice(1, -1);
    return /^[\p{L}\p{N}_.:/-]+$/u.test(word) ? word : null;
}
export function gitCommitDirectorySteps(command) {
    const invocations = [...commitInvocations(command)];
    if (invocations.length === 0)
        return [];
    const first = invocations[0].offset;
    const prefix = command.slice(0, first - 3);
    if (/\bGIT_(?:DIR|WORK_TREE|COMMON_DIR)=/.test(command))
        return null;
    let base = [];
    if (/(?:^|[\s;&|()])(?:cd|pushd|popd)(?=\s)/.test(prefix)) {
        const cd = /^\s*cd[ \t]+('[^'\r\n]*'|"[^"\r\n]*"|[^\s"';&|()]+)[ \t]*&&\s*(?:[^\s;&|()]+\/)?$/.exec(prefix);
        const dir = cd ? literalShellPath(cd[1]) : null;
        if (!dir || dir.startsWith('-'))
            return null;
        base = [dir];
    }
    const targets = [];
    for (const [i, invocation] of invocations.entries()) {
        if (invocation.dirs === null)
            return null;
        if (i > 0 && /[;&|\n]\s*(?:cd|pushd|popd)(?=\s)/.test(command.slice(invocations[i - 1].end, invocation.offset)))
            return null;
        targets.push([...base, ...invocation.dirs]);
    }
    return targets;
}
function skipSpace(s, i) {
    while (i < s.length && /\s/.test(s[i]))
        i++;
    return i;
}
function tokenEnd(s, i) {
    while (i < s.length && !/\s/.test(s[i]))
        i++;
    return i;
}
function valueEnd(s, i) {
    const quote = s[i];
    if (quote === '"' || quote === "'") {
        const close = s.indexOf(quote, i + 1);
        return close === -1 ? s.length : close + 1;
    }
    return tokenEnd(s, i);
}
export const NOT_TRIGGERED_SKIP_REASONS = {
    'post-commit': [SKIP_REASONS.notBash, SKIP_REASONS.notGitCommit, SKIP_REASONS.commitOtherWorktree, SKIP_REASONS.commitTargetUnknown],
    'session-summary': [SKIP_REASONS.alreadyCaptured, SKIP_REASONS.noSessionId, SKIP_REASONS.noRecallSessionRecord, SKIP_REASONS.noEligibleRecallRows, SKIP_REASONS.noAssistantText],
    'session-start': [SKIP_REASONS.noSessionId, SKIP_REASONS.noiseMaintenanceLocked],
    'note-ingest': [SKIP_REASONS.noNoteChanged, SKIP_REASONS.noteIngestLocked],
    'remember-nudge': [SKIP_REASONS.trivialTurn, SKIP_REASONS.noDecisionMove],
};
export const UNCLASSIFIED_SKIP_HOOKS = [
    'messages',
    'pre-edit-recall',
    'user-prompt-intent',
    'guard-check',
    'stop-message-gate',
    'codex-plan-activity',
    'codex-busy-message-notice',
    'prompt-recall',
];
export const NEVER_RAN_GRACE_HOURS = 72;
export function parseHookOutcomes(raw, limit = HOOK_OUTCOMES_PER_HOOK) {
    if (!raw)
        return { hooks: {} };
    const entries = readHookOutcomeLines(raw);
    const keep = windowKeep(entries, limit, HOOK_OUTCOMES_NOT_TRIGGERED_PER_HOOK);
    const hooks = {};
    entries.forEach(({ hook, record }, i) => {
        if (!keep[i])
            return;
        (hooks[hook] ?? (hooks[hook] = [])).push(record);
    });
    return { hooks };
}
export function parseHookOutcomeLine(line) {
    const trimmed = line.trim();
    if (!trimmed)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    }
    catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object')
        return null;
    const rec = parsed;
    if (typeof rec.hook !== 'string' || (!CAPTURE_HOOKS.includes(rec.hook) && !RETIRED_HOOKS.has(rec.hook)))
        return null;
    if (typeof rec.at !== 'string')
        return null;
    if (rec.outcome !== 'wrote' && rec.outcome !== 'skipped'
        && rec.outcome !== 'notified' && rec.outcome !== 'error')
        return null;
    const record = {
        hook: rec.hook,
        at: rec.at,
        host: rec.host === 'claude-code' || rec.host === 'codex' ? rec.host : 'unknown',
        outcome: rec.outcome,
    };
    const reason = typeof rec.reason === 'string' ? sanitizeRecordText(rec.reason) : '';
    if (reason)
        record.reason = reason;
    if (typeof rec.run === 'string' && /^[0-9a-f]{8,64}$/.test(rec.run))
        record.run = rec.run;
    const entity = typeof rec.entity === 'string' ? sanitizeRecordText(rec.entity) : '';
    if (entity)
        record.entity = entity;
    if (typeof rec.count === 'number' && Number.isSafeInteger(rec.count) && rec.count >= 0)
        record.count = rec.count;
    return record;
}
export const RECORD_TEXT_MAX = 200;
export function sanitizeRecordText(text) {
    return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, RECORD_TEXT_MAX);
}
export function summarizeHookOutcomes(file) {
    const order = [...CAPTURE_HOOKS];
    const names = Object.keys(file.hooks).sort((a, b) => {
        const ai = order.indexOf(a);
        const bi = order.indexOf(b);
        if (ai !== bi)
            return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
        return a.localeCompare(b);
    });
    return names.map((hook) => summarizeOne(hook, file.hooks[hook] ?? []));
}
const FIXED_ERROR_REASONS = new Set([
    'malformed stdin JSON',
    'captureEntity did not land the write',
    'the transcript could not be read',
    SKIP_REASONS.transcriptReadTimeout,
    'the host closed stdout before the nudge could be written',
    'the database stayed locked past the hook busy timeout',
    'stdout: host closed the pipe before the block reason was delivered',
]);
export function renderableErrorReason(reason) {
    if (typeof reason !== 'string')
        return 'an unlabelled error';
    if (FIXED_ERROR_REASONS.has(reason))
        return reason;
    if (/^(?:[a-z][a-z -]{0,30}: )?uncaught [A-Za-z][\w-]{0,39}$/.test(reason))
        return reason;
    const step = /^([a-z][a-z-]{0,30}): /.exec(reason);
    return step ? `${step[1]}: …` : 'an unlabelled error';
}
export const RECENT_ERROR_RUNS = 5;
const NOT_STORED_REASONS = new Map([
    [SKIP_REASONS.commitsLeftForNextRun, 'commit(s)'],
    [SKIP_REASONS.commitsNotStoredWriteFailed, 'commit(s)'],
    [SKIP_REASONS.forgottenMessageNotStoredAgain, 'message(s)'],
    [SKIP_REASONS.messagesNotStoredWriteFailed, 'message(s)'],
    [SKIP_REASONS.noteTooLarge, 'note file(s)'],
    [SKIP_REASONS.noteNoFrontmatter, 'note file(s)'],
    [SKIP_REASONS.noteTooManyObservations, 'note file(s)'],
    [SKIP_REASONS.noteIsSymlink, 'note file(s)'],
    [SKIP_REASONS.noteOtherNotImported, 'note file(s)'],
    [SKIP_REASONS.notesLeftForNextRun, 'note file(s)'],
    [SKIP_REASONS.noteFilesRefused, 'note file(s)'],
]);
function summarizeOne(hook, records) {
    let writes = 0;
    let skips = 0;
    let errors = 0;
    let lastRunAt = null;
    let firstTriggeredAt = null;
    let lastWriteAt = null;
    let lastEntity = null;
    let notifies = 0;
    let lastNotifiedAt = null;
    let lastSkipReason = null;
    let lastErrorAt = null;
    let lastErrorReason = null;
    const skipCounts = new Map();
    const hosts = new Set();
    const notStored = new Map();
    const lockedRuns = new Set();
    for (const [i, r] of records.entries()) {
        hosts.add(r.host);
        if (lastRunAt === null || r.at >= lastRunAt)
            lastRunAt = r.at;
        const triggered = isTriggeredRecord(r);
        if (triggered && r.outcome === 'skipped' && r.reason !== undefined && NOT_STORED_REASONS.has(r.reason)) {
            const total = notStored.get(r.reason) ?? { records: 0, count: null, unknownCount: 0 };
            total.records++;
            if (r.count === undefined)
                total.unknownCount++;
            else
                total.count = (total.count ?? 0n) + BigInt(r.count);
            notStored.set(r.reason, total);
        }
        if (r.outcome === 'error' && /^(?:[a-z][a-z -]{0,30}: )?(?:uncaught )?MEMESH_DB_LOCKED$/.test(r.reason ?? '')) {
            lockedRuns.add(r.run ?? `#${i}`);
        }
        if (triggered) {
            if (firstTriggeredAt === null || r.at < firstTriggeredAt)
                firstTriggeredAt = r.at;
        }
        if (r.outcome === 'wrote') {
            writes++;
            if (lastWriteAt === null || r.at >= lastWriteAt) {
                lastWriteAt = r.at;
                lastEntity = r.entity ?? null;
            }
        }
        else if (r.outcome === 'notified') {
            notifies++;
            if (lastNotifiedAt === null || r.at >= lastNotifiedAt)
                lastNotifiedAt = r.at;
        }
        else if (r.outcome === 'skipped') {
            skips++;
            lastSkipReason = r.reason === undefined ? null : renderableSkipReason(r.reason);
            if (triggered) {
                const key = renderableSkipReason(r.reason);
                skipCounts.set(key, (skipCounts.get(key) ?? 0) + 1);
            }
        }
        else {
            errors++;
            if (lastErrorAt === null || r.at >= lastErrorAt) {
                lastErrorAt = r.at;
                lastErrorReason = renderableErrorReason(r.reason);
            }
        }
    }
    let dominantSkipReason = null;
    let dominantSkipCount = 0;
    for (const [reason, count] of skipCounts) {
        if (count > dominantSkipCount) {
            dominantSkipCount = count;
            dominantSkipReason = reason;
        }
    }
    const runKey = (r, i) => r.run ?? `#${i}`;
    const runs = new Set(records.map(runKey)).size;
    const triggeredRuns = new Set(records.map((r, i) => (isTriggeredRecord(r) ? runKey(r, i) : null)).filter((k) => k !== null)).size;
    const triggeredByRun = new Map();
    records.forEach((r, i) => {
        if (!isTriggeredRecord(r))
            return;
        const key = runKey(r, i);
        const run = triggeredByRun.get(key) ?? { at: r.at, error: false };
        if (r.at > run.at)
            run.at = r.at;
        if (r.outcome === 'error')
            run.error = true;
        triggeredByRun.set(key, run);
    });
    const recentErrors = [...triggeredByRun.values()]
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
        .slice(0, RECENT_ERROR_RUNS)
        .filter((run) => run.error).length;
    return {
        hook,
        runs,
        triggeredRuns,
        writes,
        skips,
        errors,
        lastRunAt,
        firstTriggeredAt,
        lastWriteAt,
        lastEntity,
        notifies,
        lastNotifiedAt,
        lastSkipReason,
        dominantSkipReason,
        dominantSkipCount,
        lastErrorAt,
        lastErrorReason,
        recentErrors,
        notStored: [...notStored].map(([reason, total]) => ({ ...total, reason, unit: NOT_STORED_REASONS.get(reason), count: total.count?.toString() ?? null })),
        lockedRuns: lockedRuns.size,
        hosts: [...hosts].sort(),
        silent: SILENT_ELIGIBLE_HOOKS.includes(hook)
            && triggeredRuns >= SILENT_HOOK_MIN_RUNS
            && writes === 0,
    };
}
export function summarizeTypeTrends(rows) {
    return rows
        .map((r) => ({ ...r, stopped: r.prev7 > 0 && r.last7 === 0 && r.type !== 'session-insight' && r.type !== 'session-summary' }))
        .sort((a, b) => a.type.localeCompare(b.type));
}
export function captureLivenessVerdict(input) {
    const withRecords = new Set(input.hooks.filter((h) => h.runs > 0).map((h) => h.hook));
    const graceOver = input.measuringHours !== null &&
        input.measuringHours !== undefined &&
        input.measuringHours > NEVER_RAN_GRACE_HOURS;
    const deadHooks = graceOver
        ? (input.neverRanHooks ?? []).filter((h) => FAIL_ELIGIBLE_HOOKS.includes(h) && !withRecords.has(h)).sort()
        : [];
    const silent = input.hooks.filter((h) => h.silent).sort((a, b) => b.triggeredRuns - a.triggeredRuns);
    const stoppedTypes = input.types.filter((t) => t.stopped);
    const erroring = input.hooks.filter((h) => h.recentErrors > 0 && !RETIRED_HOOKS.has(h.hook))
        .sort((a, b) => b.recentErrors - a.recentErrors || b.errors - a.errors);
    let status = 'PASS';
    if (deadHooks.length > 0)
        status = 'FAIL';
    else if (silent.length > 0 || stoppedTypes.length > 0 || erroring.length > 0)
        status = 'PASS_WITH_CONCERNS';
    return { status, silentHook: silent[0] ?? null, erroringHook: erroring[0] ?? null, stoppedTypes, deadHooks };
}
export function captureLivenessNotice(verdict) {
    if (verdict.status === 'PASS')
        return null;
    if (verdict.deadHooks.length > 0) {
        const hook = verdict.deadHooks[0];
        return `memesh: the ${hook} hook has never run — \`memesh doctor\` for the reason`;
    }
    const erroring = verdict.erroringHook;
    if (erroring) {
        return `memesh: the ${erroring.hook} hook recorded errors in its recent runs — \`memesh doctor\` for the reason`;
    }
    const hook = verdict.silentHook;
    if (hook) {
        const since = (hook.firstTriggeredAt ?? '').slice(0, 10) || 'install';
        return `memesh: ${hook.hook} ran ${hook.triggeredRuns} times since ${since} and wrote nothing — \`memesh doctor\` for the reason`;
    }
    const stopped = verdict.stoppedTypes[0];
    if (stopped) {
        return `memesh: nothing of type ${stopped.type} was captured this week (${stopped.prev7} last week) — \`memesh doctor\` for the reason`;
    }
    return null;
}
export const GRACE_SESSIONS = 3;
export const GRACE_HOURS = 24;
export function parseGraceState(raw) {
    if (!raw)
        return null;
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object')
        return null;
    const rec = parsed;
    if (typeof rec.version !== 'string' || typeof rec.firstSeenAt !== 'string')
        return null;
    const sessions = typeof rec.sessions === 'number' && Number.isFinite(rec.sessions) ? rec.sessions : 0;
    return { version: rec.version, firstSeenAt: rec.firstSeenAt, sessions };
}
export function advanceGraceState(previous, version, nowMs) {
    if (!previous || previous.version !== version) {
        return { version, firstSeenAt: new Date(nowMs).toISOString(), sessions: 1 };
    }
    return { ...previous, sessions: previous.sessions + 1 };
}
export function graceInEffect(state, nowMs) {
    if (state.sessions <= GRACE_SESSIONS)
        return true;
    const startedMs = Date.parse(state.firstSeenAt);
    if (!Number.isFinite(startedMs))
        return false;
    return nowMs - startedMs < GRACE_HOURS * 60 * 60 * 1000;
}
export function detectHookHost(payload, env = {}, options = {}) {
    if (env.MEMESH_HOOK_HOST === 'claude-code' || env.MEMESH_HOOK_HOST === 'codex') {
        return env.MEMESH_HOOK_HOST;
    }
    if (env.CODEX_SANDBOX || env.CODEX_PLUGIN_ROOT)
        return 'codex';
    const codexPluginRoot = options.pluginRootIsHookRoot
        ?? (!env.CLAUDE_PLUGIN_ROOT || env.CLAUDE_PLUGIN_ROOT === env.PLUGIN_ROOT);
    if (env.PLUGIN_ROOT && codexPluginRoot)
        return 'codex';
    if (env.CLAUDE_PLUGIN_ROOT || env.CLAUDE_PROJECT_DIR || env.CLAUDECODE)
        return 'claude-code';
    if (env.CODEX_HOME)
        return 'codex';
    if (env.PLUGIN_ROOT && options.pluginRootIsHookRoot === false)
        return 'unknown';
    if (payload && typeof payload === 'object') {
        if (typeof payload.transcript_path === 'string' || typeof payload.hook_event_name === 'string') {
            return 'claude-code';
        }
    }
    return 'unknown';
}
