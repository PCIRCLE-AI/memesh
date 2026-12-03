import type { MemeshDatabase } from './storage/sqlite.js';
export type { Entity, Relation, CreateEntityInput, SearchOptions } from './core/types.js';
import type { Entity, Relation, CreateEntityInput, SearchOptions } from './core/types.js';
import type { ProjectScope } from './core/project-scope.js';
export interface SearchResult {
    entities: Entity[];
    fallback: 'index_out_of_date' | null;
    matchStrategy: TermMatchStrategy | 'recent' | 'no_searchable_terms' | 'index_query_error';
}
type TermMatchStrategy = 'any_term' | 'all_terms' | 'fallback_any_term';
export interface RelationView {
    scope?: ProjectScope;
    namespace?: string;
    includeArchived?: boolean;
}
export declare function isMetadataObject(value: unknown): value is Record<string, unknown>;
export declare class KnowledgeGraph {
    private db;
    constructor(db: MemeshDatabase);
    private storedMetadata;
    private storedText;
    updateEntityMetadata(name: string, updater: (currentMetadata: Record<string, unknown>) => Record<string, unknown> | null | undefined): void;
    createEntity(name: string, type: string, opts?: {
        observations?: string[];
        tags?: string[];
        metadata?: Record<string, unknown>;
        namespace?: string;
        title?: string | null;
        trustOverride?: 'trusted' | 'untrusted';
        reinforceConfidence?: boolean;
    }): number;
    private createEntityInner;
    createEntitiesBatch(entities: CreateEntityInput[]): void;
    createRelation(fromName: string, toName: string, relationType: string): void;
    getEntity(name: string): Entity | null;
    getEntitiesByIds(ids: number[], opts?: {
        includeArchived?: boolean;
        namespace?: string;
        tag?: string;
        projectScope?: ProjectScope;
        relations?: RelationView;
    }): Entity[];
    getRelations(entityName: string): Relation[];
    search(query?: string, opts?: SearchOptions): Entity[];
    private relationViewFor;
    searchWithFacts(query?: string, opts?: SearchOptions): SearchResult;
    private scanActiveRows;
    trackAccess(entityIds: number[]): void;
    findConflicts(entityNames: string[]): string[];
    listRecent(limit?: number, includeArchived?: boolean, namespace?: string, countAsAccess?: boolean, offset?: number, relations?: RelationView): Entity[];
    listByType(type: string, limit?: number, includeArchived?: boolean, namespace?: string, offset?: number): Entity[];
    listByProject(project: string, limit?: number, includeArchived?: boolean, namespace?: string, offset?: number): Entity[];
    private listRecentInScope;
    private listRecentByTag;
    clearEntityData(name: string, { preserveProject }?: {
        preserveProject?: boolean | undefined;
    }): void;
    archiveEntity(name: string): {
        archived: boolean;
        name?: string;
        previousStatus?: string;
    };
    removeObservation(entityName: string, observationContent: string): {
        removed: boolean;
        remainingObservations: number;
        entityFound: boolean;
    };
    deleteEntity(name: string): {
        deleted: boolean;
    };
    private parseMetadata;
    private rebuildFts;
}
//# sourceMappingURL=knowledge-graph.d.ts.map