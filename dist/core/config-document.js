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
//# sourceMappingURL=config-document.js.map