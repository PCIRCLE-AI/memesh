// ============================================================================
// AUTO-GENERATED from src/core/config-document.ts — DO NOT EDIT BY HAND.
// Regenerate with: npm run build  (scripts/generate-hook-core.mjs)
//
// Claude Code hooks import this committed copy instead of dist/, so the
// always-on capture path survives a missing or stale dist/ while staying
// byte-locked to core — eliminating the hand-mirror drift behind the P0 FTS bug.
// ============================================================================
import fs from 'node:fs';
export const CONFIG_FILE_MAX_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 8 * 1024;
export function readConfigDocument(path) {
    let fd = null;
    try {
        fd = fs.openSync(path, 'r');
        const chunks = [];
        let total = 0;
        for (;;) {
            const bytes = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, CONFIG_FILE_MAX_BYTES + 1 - total));
            const count = fs.readSync(fd, bytes, 0, bytes.length, null);
            if (count === 0)
                return { kind: 'ok', text: Buffer.concat(chunks).toString('utf8') };
            total += count;
            if (total > CONFIG_FILE_MAX_BYTES)
                return { kind: 'too_large' };
            chunks.push(bytes.subarray(0, count));
        }
    }
    finally {
        if (fd !== null)
            fs.closeSync(fd);
    }
}
