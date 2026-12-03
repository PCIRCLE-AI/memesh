import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const EVAL_FLAG = /^(-e|-p|-pe|--eval|--print)(=|$)/;
export function isMainModule(moduleUrl, entryPath = process.argv[1], execArgv = process.execArgv) {
    if (!entryPath || entryPath === '-')
        return false;
    if (execArgv.some(arg => EVAL_FLAG.test(arg)))
        return false;
    const modulePath = fileURLToPath(moduleUrl);
    const typedPath = path.resolve(entryPath);
    if (typedPath === modulePath)
        return true;
    const resolvedPath = realpathSync(typedPath);
    if (resolvedPath === modulePath)
        return true;
    if (statSync(resolvedPath).isDirectory()) {
        return realpathSync(createRequire(moduleUrl).resolve(resolvedPath)) === modulePath;
    }
    return false;
}
export function executedEntryPath(moduleUrl, entryPath = process.argv[1]) {
    return entryPath ?? fileURLToPath(moduleUrl);
}
//# sourceMappingURL=is-main-module.js.map