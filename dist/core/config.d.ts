export { SESSION_LIMIT_MIN, SESSION_LIMIT_MAX, isSessionLimitInRange } from './session-limit.js';
export interface MeMeshConfig {
    autoCapture?: boolean;
    sessionLimit?: unknown;
    autoUpdate?: 'off' | 'patch' | 'minor' | 'major';
    updateCheck?: boolean;
    promptRecall?: boolean;
    setupCompleted?: boolean;
    briefing?: unknown;
}
export declare const RETIRED_CONFIG_KEYS: readonly ["llm", "llmFallbacks", "embedder", "language", "transcriptMining"];
export type RetiredConfigKey = typeof RETIRED_CONFIG_KEYS[number];
export { CONFIG_FILE_MAX_BYTES } from './config-document.js';
export type ConfigReadState = 'ok' | 'absent' | 'unreadable';
export interface ConfigReadResult {
    config: MeMeshConfig;
    state: ConfigReadState;
}
export declare function findRetiredConfigKeys(raw: object): RetiredConfigKey[];
export declare function readConfigResult(): ConfigReadResult;
export declare function readConfig(): MeMeshConfig;
export declare class ConfigUnreadableError extends Error {
    constructor(p: string);
}
export declare function updateConfig(partial: Partial<MeMeshConfig>): MeMeshConfig;
export declare function updateConfigInDir(dir: string, partial: Partial<MeMeshConfig>): MeMeshConfig;
export declare function getConfigDir(): string;
export declare function getConfigPath(): string;
//# sourceMappingURL=config.d.ts.map