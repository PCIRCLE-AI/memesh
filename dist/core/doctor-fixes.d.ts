export declare const CLAUDE_RELEASE_FILES: readonly ["scripts/hooks/session-start.js", "dist/core/auto-update.js"];
export interface RetiredConfigCleanupResult {
    changed: boolean;
    removed: string[];
    backupPath: string | null;
    configPath: string;
}
export declare function removeRetiredConfigKeys(): RetiredConfigCleanupResult;
export interface PluginRefreshResult {
    host: 'claude-code' | 'codex';
    command: string;
    exitCode: number;
    output: string;
    restartRequired: true;
}
export declare function isDoctorFixPermissionError(error: unknown): boolean;
export declare function pluginHostFromDoctorCheck(check: {
    params?: Record<string, string | number>;
}): 'claude-code' | 'codex';
export declare function currentPluginCacheHost(packageRoot: string, packageVersion: string, check: {
    id: string;
    params?: Record<string, string | number>;
}): 'claude-code' | 'codex' | null;
export declare function startPluginCacheReinstall(packageRoot: string, host: 'claude-code' | 'codex'): PluginRefreshResult;
export declare function refreshPluginCache(packageRoot: string, host: 'claude-code' | 'codex'): PluginRefreshResult;
//# sourceMappingURL=doctor-fixes.d.ts.map