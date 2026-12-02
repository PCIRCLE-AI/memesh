// ============================================================================
// AUTO-GENERATED from src/core/agent-scope-id.ts — DO NOT EDIT BY HAND.
// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)
//
// Claude Code hooks import this committed copy instead of dist/, so the
// always-on capture path survives a missing or stale dist/ while staying
// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.
// ============================================================================
export const AGENT_SCOPE_ID_MAX_LENGTH = 200;
export const HOST_CONFIG_MAX_BYTES = 64 * 1024;
const UNSAFE_SCOPE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
export function canonicalAgentScopeId(value) {
    return value.normalize('NFC').trim();
}
export function isFilesystemPathScopeId(value) {
    const v = canonicalAgentScopeId(value);
    if (v.startsWith('/') || v.startsWith('\\'))
        return true;
    return /^[A-Za-z]:[\\/]/.test(v);
}
export function lastPathSegment(value) {
    const segments = canonicalAgentScopeId(value).split(/[\\/]+/).filter((s) => s.length > 0);
    const last = segments[segments.length - 1];
    if (last === undefined)
        return null;
    if (/^[A-Za-z]:$/.test(last))
        return null;
    return last;
}
export function agentScopeIdRejection(field, value) {
    if (UNSAFE_SCOPE_CONTROL.test(value))
        return `${field} must not contain control or bidirectional-format characters.`;
    if (isFilesystemPathScopeId(value)) {
        const suggestion = lastPathSegment(value);
        const example = suggestion === null ? 'reviewer-agent' : suggestion;
        return `${field} must be a stable identifier, not a filesystem path (received ${JSON.stringify(canonicalAgentScopeId(value))}). `
            + `Use the name on its own, for example ${JSON.stringify(example)}.`;
    }
    return null;
}
export function sessionIdRejection(field, value) {
    const path = agentScopeIdRejection(field, value);
    if (path)
        return path;
    if (/[\u0080-\uffff]/.test(value)) {
        return `${field} must contain only ASCII characters: a session id is the UUID or thread id its host gives it `
            + `(received ${JSON.stringify(canonicalAgentScopeId(value))}).`;
    }
    return null;
}
export function projectScopeRejection(value) {
    if (value.trim() === '')
        return 'project must not be empty.';
    if (value.length > AGENT_SCOPE_ID_MAX_LENGTH)
        return `project must be at most ${AGENT_SCOPE_ID_MAX_LENGTH} characters.`;
    const absolute = agentScopeIdRejection('project', value);
    if (absolute)
        return absolute;
    if (/[\\/]/.test(value)) {
        return `project must be a stable name, not a path (received ${JSON.stringify(value)}). `
            + `Use the name on its own, for example ${JSON.stringify(lastPathSegment(value) ?? 'my-project')}.`;
    }
    return null;
}
