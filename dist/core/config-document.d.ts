export declare const CONFIG_FILE_MAX_BYTES: number;
export type ConfigDocumentRead = {
    kind: 'ok';
    text: string;
} | {
    kind: 'too_large';
};
export declare function readConfigDocument(path: string): ConfigDocumentRead;
//# sourceMappingURL=config-document.d.ts.map