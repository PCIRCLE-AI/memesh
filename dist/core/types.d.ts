export declare const BEHAVIOURAL_RELATION_TYPES: {
    readonly supersedes: "archives the target entity — use it when this memory replaces an older one";
    readonly contradicts: "flags both memories as a conflict every time either is recalled — use it when two memories cannot both be true";
};
export type BehaviouralRelationType = keyof typeof BEHAVIOURAL_RELATION_TYPES;
export declare const AUTO_CAPTURE_TAG = "source:auto-capture";
export declare const NAMESPACES: readonly ["personal", "team", "global"];
export type Namespace = (typeof NAMESPACES)[number];
export type MergeStrategy = 'skip' | 'overwrite' | 'append';
export type LessonSeverity = 'critical' | 'major' | 'minor';
export type EntityStatus = 'active' | 'archived';
export interface Entity {
    id: number;
    name: string;
    title?: string | null;
    type: string;
    created_at: string;
    metadata?: Record<string, unknown>;
    observations: string[];
    tags: string[];
    relations?: Relation[];
    archived_relations_omitted?: number;
    archived?: boolean;
    match?: {
        source: 'keyword';
        relevance: number;
    };
    access_count?: number;
    last_accessed_at?: string;
    recall_hits?: number;
    recall_misses?: number;
    confidence?: number;
    namespace: 'personal' | 'team' | 'global' | string;
}
export interface Relation {
    from: string;
    to: string;
    type: string;
}
export interface CreateEntityInput {
    name: string;
    type: string;
    observations?: string[];
    tags?: string[];
    metadata?: Record<string, unknown>;
    namespace?: string;
}
import type { ProjectScope } from './project-scope.js';
export type { ProjectScope };
export interface SearchOptions {
    tag?: string;
    projectScope?: ProjectScope;
    scopeRelations?: boolean;
    limit?: number;
    includeArchived?: boolean;
    namespace?: string;
    countAsAccess?: boolean;
}
export interface RememberInput {
    name?: string;
    type?: string;
    note?: string;
    replace?: boolean;
    reinforceConfidence?: boolean;
    title?: string;
    observations?: string[];
    why?: string;
    tags?: string[];
    relations?: Array<{
        to: string;
        type: string;
    }>;
    namespace?: string;
    trustOverride?: 'trusted' | 'untrusted';
    provenanceOverride?: Record<string, unknown>;
    sourceHost?: string;
    project?: string | null;
    projectIsDefault?: boolean;
    currentProject?: string;
    projectIds?: readonly string[];
}
export interface RecallInput {
    ids?: number[];
    query?: string;
    tag?: string;
    limit?: number;
    include_archived?: boolean;
    namespace?: string;
    cross_project?: boolean;
    projectScope?: ProjectScope;
}
export interface ForgetInput {
    name: string;
    observation?: string;
    project?: string | null;
    projectIds?: readonly string[];
}
export interface RememberResult {
    stored: boolean;
    entityId: number;
    name: string;
    title: string | null;
    type: string;
    observations: number;
    tags: number;
    relations: number;
    superseded?: string[];
    relationErrors?: string[];
    retagged?: {
        from: string;
        to: string;
    };
    relationsCreated?: Array<{
        to: string;
        type: string;
    }>;
    movedFromNamespace?: string;
    replaced?: boolean;
    derived?: {
        name: string;
        type: string;
        title: string;
        observations: string[];
    };
}
export interface ForgetResult {
    archived?: boolean;
    name?: string;
    message?: string;
    observation_removed?: boolean;
    observation?: string;
    remaining_observations?: number;
    entity_found?: boolean;
}
export interface ExportInput {
    tag?: string;
    namespace?: string;
    limit?: number;
}
export interface ExportResult {
    version: string;
    exported_at: string;
    entity_count: number;
    truncated?: boolean;
    entities: Array<{
        name: string;
        type: string;
        title?: string | null;
        namespace: string;
        created_at?: string;
        status?: string;
        metadata?: Record<string, unknown>;
        observations: string[];
        tags: string[];
        relations: Array<{
            to: string;
            type: string;
        }>;
    }>;
}
export interface ImportInput {
    data: ExportResult;
    namespace?: string;
    merge_strategy: MergeStrategy;
    restore_archived?: boolean;
}
export interface ImportResult {
    imported: number;
    overwritten: number;
    skipped: number;
    appended: number;
    kept_archived: number;
    restored: number;
    trusted: number;
    archived_imported: number;
    dropped_metadata: {
        not_importable: number;
        invalid: number;
        existing_entity: number;
    };
    errors: string[];
    skipped_relations: string[];
}
export interface LearnInput {
    error: string;
    fix: string;
    root_cause?: string;
    prevention?: string;
    severity?: LessonSeverity;
    sourceHost?: string;
    project?: string | null;
}
export interface LearnResult {
    learned: boolean;
    name: string;
    type: string;
}
export type EntityRow = {
    id: number;
    name: string;
    title: string | null;
    type: string;
    created_at: string;
    metadata: string | null;
    status: EntityStatus;
    access_count: number;
    last_accessed_at: string | null;
    confidence: number;
    recall_hits: number;
    recall_misses: number;
    namespace: string;
};
export type CountRow = {
    c: number;
};
export type PragmaColumnRow = {
    cid: number;
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
};
//# sourceMappingURL=types.d.ts.map