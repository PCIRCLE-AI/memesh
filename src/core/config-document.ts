import fs from 'node:fs';

/** A settings document is deliberately small; larger input is not configuration. */
export const CONFIG_FILE_MAX_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 8 * 1024;

export type ConfigDocumentRead =
  | { kind: 'ok'; text: string }
  | { kind: 'too_large' };

/**
 * Read a config through one descriptor in small chunks. At most one byte
 * beyond the cap is requested, so concurrent growth cannot create an
 * unbounded allocation or read.
 */
export function readConfigDocument(path: string): ConfigDocumentRead {
  let fd: number | null = null;
  try {
    fd = fs.openSync(path, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const bytes = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, CONFIG_FILE_MAX_BYTES + 1 - total));
      const count = fs.readSync(fd, bytes, 0, bytes.length, null);
      if (count === 0) return { kind: 'ok', text: Buffer.concat(chunks).toString('utf8') };
      total += count;
      if (total > CONFIG_FILE_MAX_BYTES) return { kind: 'too_large' };
      chunks.push(bytes.subarray(0, count));
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
