// ============================================================================
// AUTO-GENERATED from src/core/guards.ts — DO NOT EDIT BY HAND.
// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)
//
// Claude Code hooks import this committed copy instead of dist/, so the
// always-on capture path survives a missing or stale dist/ while staying
// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.
// ============================================================================
import { Script } from 'node:vm';
export const GUARD_TOOLS = new Set(['Bash', 'Edit', 'Write']);
export const GUARD_BENIGN_PROBES = [
    'ls',
    'git status',
    'git diff',
    'npm test',
    'echo ok',
    'cd ..',
    'src/index.ts',
];
const PATTERN_MIN = 6;
const PATTERN_MAX = 200;
const MESSAGE_MAX = 280;
const GUARD_EXAMPLE_MAX = 1024;
const GUARD_EXAMPLE_COUNT_MAX = 12;
const GUARD_INPUT_MAX = 64 * 1024;
const GUARD_MATCH_TIMEOUT_MS = 25;
const GUARD_MATCH_TOTAL_TIMEOUT_MS = 100;
export class GuardMatchError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
        this.name = 'GuardMatchError';
    }
}
const GUARD_TEST_SCRIPT = new Script('new RegExp(pattern, "i").test(input)', {
    filename: 'memesh-guard-match.vm',
});
function unboundedQuantifierAt(pattern, index) {
    const character = pattern[index];
    if (character === '*' || character === '+')
        return index + 1;
    if (character !== '{')
        return null;
    const match = /^\{\d+,\}/.exec(pattern.slice(index));
    return match ? index + match[0].length : null;
}
function hasUnboundedRepeatedGroup(pattern) {
    let escaped = false;
    let inCharacterClass = false;
    for (let index = 0; index < pattern.length; index++) {
        const character = pattern[index];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (character === '\\') {
            escaped = true;
            continue;
        }
        if (inCharacterClass) {
            if (character === ']')
                inCharacterClass = false;
            continue;
        }
        if (character === '[') {
            inCharacterClass = true;
            continue;
        }
        if (character === ')') {
            const end = unboundedQuantifierAt(pattern, index + 1);
            if (end !== null) {
                return true;
            }
            continue;
        }
    }
    return false;
}
function guardedTest(pattern, input, timeout) {
    return GUARD_TEST_SCRIPT.runInNewContext({ pattern, input }, { timeout }) === true;
}
function isVmTimeout(error) {
    return typeof error === 'object' && error !== null
        && 'code' in error && error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
}
export function validateGuardSpec(spec) {
    const errors = [];
    const s = spec;
    if (!s || typeof s !== 'object')
        return ['guard spec is not an object'];
    if (typeof s.tool !== 'string' || !GUARD_TOOLS.has(s.tool)) {
        errors.push(`tool must be one of ${[...GUARD_TOOLS].join('/')}`);
    }
    if (typeof s.pattern !== 'string' || s.pattern.length < PATTERN_MIN || s.pattern.length > PATTERN_MAX) {
        errors.push(`pattern must be a string of ${PATTERN_MIN}–${PATTERN_MAX} chars`);
        return errors;
    }
    const pattern = s.pattern;
    try {
        new RegExp(pattern, 'i');
    }
    catch (err) {
        return [...errors, `pattern does not compile: ${err instanceof Error ? err.message : String(err)}`];
    }
    if (hasUnboundedRepeatedGroup(pattern)) {
        return [...errors, 'pattern repeats a group without a maximum — it can make hooks unresponsive'];
    }
    const testExample = (input) => {
        try {
            return guardedTest(pattern, input, GUARD_MATCH_TIMEOUT_MS);
        }
        catch {
            errors.push('pattern takes too long to validate safely');
            return null;
        }
    };
    const emptyMatch = testExample('');
    if (emptyMatch === null)
        return errors;
    if (emptyMatch)
        errors.push('pattern matches the empty string — it would fire on everything');
    for (const probe of GUARD_BENIGN_PROBES) {
        const probeMatch = testExample(probe);
        if (probeMatch === null)
            return errors;
        if (probeMatch)
            errors.push(`pattern matches the benign input "${probe}" — too broad to be a guard`);
    }
    if (typeof s.message !== 'string' || s.message.trim().length === 0 || s.message.length > MESSAGE_MAX) {
        errors.push(`message must be a non-empty string of at most ${MESSAGE_MAX} chars`);
    }
    const rawMatches = Array.isArray(s.should_match) ? s.should_match : [];
    const rawNonMatches = Array.isArray(s.should_not_match) ? s.should_not_match : [];
    if (rawMatches.length > GUARD_EXAMPLE_COUNT_MAX || rawNonMatches.length > GUARD_EXAMPLE_COUNT_MAX) {
        return [...errors, `should_match and should_not_match allow at most ${GUARD_EXAMPLE_COUNT_MAX} examples each`];
    }
    const matches = rawMatches.filter((x) => typeof x === 'string');
    const nonMatches = rawNonMatches.filter((x) => typeof x === 'string');
    if (matches.some((example) => example.length > GUARD_EXAMPLE_MAX) || nonMatches.some((example) => example.length > GUARD_EXAMPLE_MAX)) {
        errors.push(`guard examples must be at most ${GUARD_EXAMPLE_MAX} chars`);
    }
    if (matches.length < 2) {
        errors.push('should_match needs at least 2 example inputs');
    }
    if (nonMatches.length < 2) {
        errors.push('should_not_match needs at least 2 example inputs');
    }
    for (const ex of matches) {
        if (ex.length > GUARD_EXAMPLE_MAX)
            continue;
        const matched = testExample(ex);
        if (matched === null)
            return errors;
        if (!matched)
            errors.push(`should_match example does not match: "${ex.slice(0, 80)}"`);
    }
    for (const ex of nonMatches) {
        if (ex.length > GUARD_EXAMPLE_MAX)
            continue;
        const matched = testExample(ex);
        if (matched === null)
            return errors;
        if (matched)
            errors.push(`should_not_match example matches: "${ex.slice(0, 80)}"`);
    }
    return errors;
}
export function matchingGuards(guards, tool, haystack, onInvalid = () => { }) {
    const out = [];
    if (typeof haystack !== 'string' || haystack.length === 0)
        return out;
    const deadline = Date.now() + GUARD_MATCH_TOTAL_TIMEOUT_MS;
    if (haystack.length > GUARD_INPUT_MAX) {
        const guard = guards.find((candidate) => candidate.tool === tool && (candidate.action === 'warn' || candidate.action === 'block'));
        if (guard)
            onInvalid(guard, new GuardMatchError('input_too_long'));
        return out;
    }
    const cachedMatches = new Map();
    for (const g of guards) {
        if (g.tool !== tool)
            continue;
        if (g.action !== 'warn' && g.action !== 'block')
            continue;
        if (Date.now() >= deadline) {
            onInvalid(g, new GuardMatchError('match_budget_exhausted'));
            break;
        }
        try {
            if (g.pattern.length > PATTERN_MAX || hasUnboundedRepeatedGroup(g.pattern)) {
                throw new GuardMatchError('unsafe_pattern');
            }
            let matched = cachedMatches.get(g.pattern);
            if (matched === undefined) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) {
                    onInvalid(g, new GuardMatchError('match_budget_exhausted'));
                    break;
                }
                matched = guardedTest(g.pattern, haystack, Math.min(GUARD_MATCH_TIMEOUT_MS, remaining));
                cachedMatches.set(g.pattern, matched);
            }
            if (matched)
                out.push(g);
        }
        catch (err) {
            if (isVmTimeout(err)) {
                onInvalid(g, new GuardMatchError('match_timeout'));
            }
            else {
                onInvalid(g, err);
            }
        }
    }
    return out;
}
export function guardFromMetadata(lessonId, metadata) {
    if (!metadata)
        return null;
    try {
        const meta = JSON.parse(metadata);
        const g = meta?.guard;
        if (!g || g.enabled !== true)
            return null;
        if (typeof g.tool !== 'string' || typeof g.pattern !== 'string' || typeof g.message !== 'string')
            return null;
        return {
            lessonId,
            tool: g.tool,
            pattern: g.pattern,
            message: g.message,
            action: typeof g.action === 'string' ? g.action : 'warn',
        };
    }
    catch {
        return null;
    }
}
