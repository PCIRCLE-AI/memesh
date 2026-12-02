import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const EVAL_FLAG = /^(-e|-p|-pe|--eval|--print)(=|$)/;

/**
 * Whether an ES module is the file Node was asked to execute.
 *
 * Node realpaths the module URL but preserves the typed argv path, so compare
 * both the typed and resolved paths. A path that should name an entry module
 * but cannot be resolved is an invocation error, not evidence of an import.
 */
export function isMainModule(
  moduleUrl: string,
  entryPath = process.argv[1],
  execArgv = process.execArgv,
): boolean {
  if (!entryPath || entryPath === '-') return false;
  if (execArgv.some(arg => EVAL_FLAG.test(arg))) return false;

  const modulePath = fileURLToPath(moduleUrl);
  const typedPath = path.resolve(entryPath);
  if (typedPath === modulePath) return true;

  const resolvedPath = realpathSync(typedPath);
  if (resolvedPath === modulePath) return true;
  if (statSync(resolvedPath).isDirectory()) {
    // Node accepts a package directory as its entry point (for example, node .).
    return realpathSync(createRequire(moduleUrl).resolve(resolvedPath)) === modulePath;
  }
  return false;
}

/** The typed entry path is occasionally passed to a child process. */
export function executedEntryPath(moduleUrl: string, entryPath = process.argv[1]): string {
  return entryPath ?? fileURLToPath(moduleUrl);
}
