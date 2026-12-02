// ============================================================================
// AUTO-GENERATED from src/core/session-limit.ts — DO NOT EDIT BY HAND.
// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)
//
// Claude Code hooks import this committed copy instead of dist/, so the
// always-on capture path survives a missing or stale dist/ while staying
// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.
// ============================================================================
import { describeInvalidValue } from './briefing-level.js';
export const SESSION_LIMIT_MIN = 1;
export const SESSION_LIMIT_MAX = 100;
export const SESSION_LIMIT_DEFAULT = 10;
export function isSessionLimitInRange(n) {
    return Number.isInteger(n) && n >= SESSION_LIMIT_MIN && n <= SESSION_LIMIT_MAX;
}
function classify(n) {
    if (!Number.isInteger(n))
        return 'invalid';
    if (isSessionLimitInRange(n))
        return 'valid';
    return n > SESSION_LIMIT_MAX ? 'above' : 'below';
}
function causeText(kind) {
    if (kind === 'above')
        return `above max ${SESSION_LIMIT_MAX}`;
    if (kind === 'below')
        return `below min ${SESSION_LIMIT_MIN}`;
    return 'not a whole number';
}
function shortCauseText(kind) {
    if (kind === 'above')
        return `above ${SESSION_LIMIT_MAX}`;
    if (kind === 'below')
        return `below ${SESSION_LIMIT_MIN}`;
    return 'not a whole number';
}
function envDisplayValue(envRaw, parsed) {
    return Number.isNaN(parsed) ? envRaw : String(parsed);
}
export function resolveSessionLimit(envRaw, configValue) {
    const adjustments = [];
    if (envRaw !== undefined) {
        const n = Number(envRaw);
        const kind = classify(n);
        if (kind === 'valid')
            return { value: n, effectiveSource: 'env', adjustments: [] };
        adjustments.push({
            source: 'env',
            raw: JSON.stringify(envRaw),
            displayValue: envDisplayValue(envRaw, n),
            cause: causeText(kind),
            shortCause: shortCauseText(kind),
        });
        if (kind === 'above')
            return { value: SESSION_LIMIT_MAX, effectiveSource: 'env', adjustments };
    }
    if (configValue !== undefined) {
        const numeric = typeof configValue === 'number' ? configValue : NaN;
        const kind = classify(numeric);
        if (kind === 'valid')
            return { value: numeric, effectiveSource: 'config', adjustments };
        const displayValue = typeof configValue === 'number' ? String(configValue) : describeInvalidValue(configValue);
        adjustments.push({
            source: 'config',
            raw: displayValue,
            displayValue,
            cause: causeText(kind),
            shortCause: shortCauseText(kind),
        });
        if (kind === 'above')
            return { value: SESSION_LIMIT_MAX, effectiveSource: 'config', adjustments };
    }
    return { value: SESSION_LIMIT_DEFAULT, effectiveSource: 'default', adjustments };
}
