import { createHash } from 'node:crypto';
import { findConflicts, trackAccess } from './storage/conflicts.js';
import { indexedObservationText, joinIndexedObservations, tokenizeQuery, renderMatchExpression, foldForExactMatch, registerFoldFunction, SQL_FOLD_FUNCTION, } from './storage/fts-index.js';
const EXACT_MATCH_FIRST = `(${SQL_FOLD_FUNCTION}(e.name) = ? OR ${SQL_FOLD_FUNCTION}(COALESCE(e.title, '')) = ?) DESC`;
import { computeSignalScore } from './core/signal-scorer.js';
import { dropEntityFromIndexes } from './storage/entity-index.js';
import { ftsIndexIsCurrent } from './storage/schema.js';
import { addTags, appendObservations, insertOrGetEntity, reindexEntityFts, runEntityWrite } from './storage/entity-write.js';
import { canonicalEntityType } from './core/work-topology.js';
import { noProjectTag, projectScopeFilter } from './core/project-scope.js';
import { releaseCompressedRecord } from './core/compression-ledger.js';
import { KNOWN_ERROR_PATTERNS, MIN_NAME_PROJECT_LENGTH, PROJECT_TAG_PREFIX } from './core/project-attribution.js';
import { addsNewText, besideRefusal, clearPartsOfKey, metadataRefusal, redactTextValues, redactTitleAndObservations, redactVersionText, textsIn } from './core/paths.js';
const isGuardWithPattern = (guard) => guard !== null && typeof guard === 'object' && typeof guard.pattern === 'string';
function redactMetadataForStore(next, stored, sameCall = []) {
    const storedHistory = stored?.replaced_history;
    const incoming = next.replaced_history;
    const kept = new Map();
    if (Array.isArray(storedHistory))
        for (const entry of storedHistory)
            kept.set(JSON.stringify(entry), entry);
    const fresh = withoutGuardPattern({
        ...next,
        ...(Array.isArray(incoming)
            ? { replaced_history: incoming.filter((entry) => !kept.has(JSON.stringify(entry))).map(redactVersionText) }
            : {}),
    });
    const known = textsIn(stored);
    const keptText = [...textsIn(withoutGuardPattern(next))].filter((text) => known.has(text));
    const refusal = metadataRefusal(fresh, known, [...keptText, ...sameCall]);
    if (refusal !== undefined) {
        throw new Error(`MeMesh did not store this memory: ${refusal}.`);
    }
    const redacted = redactTextValues(next, new Set(['guard', ...(Array.isArray(incoming) ? ['replaced_history'] : [])]));
    if (redacted.guard !== undefined) {
        const guard = redacted.guard;
        redacted.guard = redactTextValues(redacted.guard, new Set(typeof guard?.pattern === 'string' ? ['pattern'] : []));
    }
    const out = !Array.isArray(incoming) ? redacted : {
        ...redacted,
        replaced_history: redacted.replaced_history.map((entry) => {
            const key = JSON.stringify(entry);
            return kept.has(key) ? kept.get(key) : redactVersionText(entry);
        }),
    };
    if (addsNewText(fresh, known))
        return out;
    const cleared = clearPartsOfKey(withoutGuardPattern(out));
    return isGuardWithPattern(out.guard) ? { ...cleared, guard: { ...cleared.guard, pattern: out.guard.pattern } } : cleared;
}
const withoutGuardPattern = (metadata) => isGuardWithPattern(metadata.guard) ? { ...metadata, guard: { ...metadata.guard, pattern: undefined } } : metadata;
const MAX_QUERY_TERMS = 32;
function buildMatchExpression(db, query) {
    const terms = tokenizeQuery(query);
    if (terms.length === 0)
        return null;
    return renderMatchExpression(dropUbiquitousTerms(db, terms).slice(0, MAX_QUERY_TERMS));
}
function buildRecallMatchExpressions(db, query) {
    const broad = buildMatchExpression(db, query);
    if (!broad)
        return null;
    if (tokenizeQuery(query).length < 3) {
        return { strict: broad, broad };
    }
    return { strict: broad.replaceAll(' OR ', ' '), broad };
}
function likeTerm(term) {
    return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}
function archivedLikeTerms(db, query) {
    const terms = tokenizeQuery(query);
    const kept = (terms.length > 1 ? dropUbiquitousTerms(db, terms) : terms).slice(0, MAX_QUERY_TERMS);
    if (kept.length === 0)
        return [likeTerm(foldScanText(query))];
    return kept.map(term => likeTerm(foldScanText(term)));
}
const UBIQUITOUS_TERM_FRACTION = 0.5;
const MIN_ROWS_FOR_DF_GUARD = 25;
function activeEntityCount(db) {
    return db.prepare("SELECT count(*) AS c FROM entities WHERE status = 'active'").get().c;
}
const MAX_DF_LOOKUP_TERMS = 256;
const LATIN_FOLDABLE = /^[\p{Script=Latin}\p{M}\p{N}]+$/u;
function fold(term) {
    const lower = term.toLowerCase();
    if (!LATIN_FOLDABLE.test(lower))
        return lower;
    return lower.normalize('NFD').replace(/\p{M}/gu, '');
}
function foldScanText(text) {
    return text.normalize('NFC').toLowerCase().replace(/\p{Script=Latin}/gu, letter => {
        const decomposed = letter.normalize('NFD');
        return /^[a-z]\p{M}$/u.test(decomposed) ? decomposed[0] : letter;
    });
}
const SQL_SCAN_FOLD = 'memesh_scan_fold';
const scanFoldRegistered = new WeakSet();
function registerScanFold(db) {
    if (scanFoldRegistered.has(db))
        return;
    db.function(SQL_SCAN_FOLD, { deterministic: true }, value => typeof value === 'string' ? foldScanText(value) : value);
    scanFoldRegistered.add(db);
}
function dropUbiquitousTerms(db, terms) {
    if (terms.length < 2)
        return terms;
    try {
        const total = activeEntityCount(db);
        if (total < MIN_ROWS_FOR_DF_GUARD)
            return terms;
        const lowered = terms.slice(0, MAX_DF_LOOKUP_TERMS).map(fold);
        const rows = db
            .prepare(`SELECT term, doc FROM fts_vocab WHERE term IN (${lowered.map(() => '?').join(',')})`)
            .all(...lowered);
        if (rows.length === 0)
            return terms;
        const docFreq = new Map(rows.map((r) => [r.term, r.doc]));
        const ceiling = UBIQUITOUS_TERM_FRACTION * total;
        const kept = terms.filter((t) => (docFreq.get(fold(t)) ?? 0) <= ceiling);
        if (kept.length > 0)
            return kept;
        return [terms.reduce((rarest, t) => (docFreq.get(fold(t)) ?? 0) < (docFreq.get(fold(rarest)) ?? 0) ? t : rarest)];
    }
    catch {
        return terms;
    }
}
export function isMetadataObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
export class KnowledgeGraph {
    db;
    constructor(db) {
        this.db = db;
    }
    storedMetadata(name) {
        const row = this.db.prepare('SELECT metadata FROM entities WHERE name = ?').get(name);
        return row ? this.parseMetadata(row.metadata) : undefined;
    }
    storedText(name, keepTitle) {
        const row = this.db.prepare('SELECT id, title FROM entities WHERE name = ?').get(name);
        if (!row)
            return [];
        const observations = this.db.prepare('SELECT content FROM observations WHERE entity_id = ?').all(row.id)
            .map((o) => o.content);
        return keepTitle && row.title !== null ? [row.title, ...observations] : observations;
    }
    updateEntityMetadata(name, updater) {
        const row = this.db
            .prepare('SELECT metadata FROM entities WHERE name = ?')
            .get(name);
        if (!row)
            return;
        const stored = this.parseMetadata(row.metadata);
        const nextMetadata = updater(this.parseMetadata(row.metadata));
        const safe = nextMetadata
            ? redactMetadataForStore(nextMetadata, stored, this.storedText(name, true))
            : nextMetadata;
        this.db
            .prepare('UPDATE entities SET metadata = ? WHERE name = ?')
            .run(safe ? JSON.stringify(safe) : null, name);
    }
    createEntity(name, type, opts) {
        const stored = this.storedMetadata(name);
        const written = [
            ...(typeof opts?.title === 'string' ? [opts.title] : []),
            ...(opts?.observations === undefined ? [] : opts.observations),
        ];
        const kept = stored === undefined ? [] : this.storedText(name, typeof opts?.title !== 'string');
        const refusal = stored === undefined ? undefined : besideRefusal(written.length > 0, [...textsIn(withoutGuardPattern(stored)), ...kept]);
        if (refusal !== undefined)
            throw new Error(`MeMesh did not store this memory: ${refusal}.`);
        const safe = opts === undefined ? undefined : {
            ...opts,
            ...redactTitleAndObservations(typeof opts.title === 'string' ? opts.title : undefined, opts.observations),
            ...(opts.metadata !== undefined
                ? { metadata: redactMetadataForStore(opts.metadata, stored, [...kept, ...written]) }
                : {}),
        };
        return runEntityWrite(this.db, () => this.createEntityInner(name, type, safe));
    }
    createEntityInner(name, type, opts) {
        type = canonicalEntityType(type);
        const incomingMetadata = (opts?.metadata && typeof opts.metadata === 'object') ? { ...opts.metadata } : {};
        if (incomingMetadata.signal_score === undefined) {
            incomingMetadata.signal_score = computeSignalScore({
                type,
                name,
                observations: opts?.observations ?? [],
                tags: opts?.tags ?? [],
            });
        }
        const row = insertOrGetEntity(this.db, {
            name,
            type,
            metadataJson: JSON.stringify(incomingMetadata),
            title: opts?.title ?? null,
            namespace: opts?.namespace ?? 'personal',
        });
        const isNewEntity = row.isNew;
        const entityId = row.id;
        const previousTitle = row.title;
        if (!isNewEntity && opts?.title !== undefined && opts.title !== previousTitle) {
            this.db
                .prepare('UPDATE entities SET title = ? WHERE id = ?')
                .run(opts.title, entityId);
            const metaRow = this.db.prepare('SELECT metadata FROM entities WHERE id = ?').get(entityId);
            let metadata = {};
            if (metaRow?.metadata) {
                try {
                    const parsed = JSON.parse(metaRow.metadata);
                    if (!isMetadataObject(parsed))
                        throw new Error('metadata is not an object');
                    metadata = parsed;
                }
                catch {
                    metadata = undefined;
                    console.error(`MeMesh: metadata for entity ${entityId} could not be read; left unchanged during title update.`);
                }
            }
            if (metadata) {
                delete metadata.title_source;
                this.db.prepare('UPDATE entities SET metadata = ? WHERE id = ?')
                    .run(JSON.stringify(metadata), entityId);
            }
        }
        const previousNamespace = row.namespace ?? 'personal';
        const requestedNamespace = opts?.namespace;
        if (!isNewEntity && requestedNamespace !== undefined && requestedNamespace !== previousNamespace) {
            this.db
                .prepare('UPDATE entities SET namespace = ? WHERE id = ?')
                .run(requestedNamespace, entityId);
            this.updateEntityMetadata(name, (meta) => ({
                ...meta,
                previous_namespace: previousNamespace,
                namespace_moved_at: new Date().toISOString(),
            }));
        }
        const wasArchived = !isNewEntity && row.status === 'archived';
        if (wasArchived) {
            releaseCompressedRecord(this.db, entityId);
            this.db
                .prepare("UPDATE entities SET status = 'active' WHERE name = ?")
                .run(name);
            if (opts?.observations?.length) {
                const preserveProject = !opts.tags?.some(tag => tag.startsWith('project:'));
                this.clearEntityData(name, { preserveProject });
            }
        }
        const prevObs = isNewEntity
            ? []
            : this.db
                .prepare('SELECT content FROM observations WHERE entity_id = ? ORDER BY id')
                .all(entityId);
        if (!isNewEntity && !wasArchived) {
            const prevSet = new Set(prevObs.map((o) => o.content));
            const introducesNewObservation = (opts?.observations ?? []).some((o) => !prevSet.has(o));
            const trustFromMetadata = opts?.metadata && typeof opts.metadata === 'object'
                ? opts.metadata.trust
                : undefined;
            const incomingTrust = opts?.trustOverride ?? trustFromMetadata;
            const isTrusted = incomingTrust === undefined || incomingTrust === 'trusted';
            if (introducesNewObservation && isTrusted && opts?.reinforceConfidence !== false) {
                this.db
                    .prepare('UPDATE entities SET confidence = MIN(confidence + 0.05, 1.0) WHERE id = ?')
                    .run(entityId);
            }
        }
        const prevObsText = isNewEntity
            ? undefined
            : joinIndexedObservations(prevObs.map((o) => o.content));
        if (opts?.observations?.length) {
            let observations = opts.observations;
            if (row.type === 'session-insight' && /^session-.+-(files|fixes|summary)$/.test(name)) {
                this.updateEntityMetadata(name, (meta) => {
                    if (!Array.isArray(meta.forgotten_observation_hashes))
                        return meta;
                    const hashes = new Set(meta.forgotten_observation_hashes);
                    if ((opts.trustOverride ?? opts.metadata?.trust ?? 'trusted') !== 'trusted') {
                        observations = observations.filter(obs => !hashes.has(createHash('sha256').update(obs).digest('hex')));
                        return meta;
                    }
                    const restored = new Set(observations.map(obs => createHash('sha256').update(obs).digest('hex')));
                    return { ...meta, forgotten_observation_hashes: meta.forgotten_observation_hashes.filter(hash => !restored.has(hash)) };
                });
            }
            const effectiveType = isNewEntity ? type : row.type;
            const isLessonFamily = effectiveType === 'lesson_learned' || effectiveType === 'lesson' || effectiveType === 'mistake';
            appendObservations(this.db, entityId, observations, { dedupe: !isLessonFamily, readExisting: !isNewEntity });
        }
        this.rebuildFts(entityId, name, prevObsText, previousTitle);
        if (opts?.tags?.length)
            addTags(this.db, entityId, opts.tags);
        return entityId;
    }
    createEntitiesBatch(entities) {
        const txn = this.db.transaction(() => {
            for (const e of entities) {
                this.createEntity(e.name, e.type, {
                    observations: e.observations,
                    tags: e.tags,
                    metadata: e.metadata,
                    namespace: e.namespace,
                });
            }
        });
        txn();
    }
    createRelation(fromName, toName, relationType) {
        const fromRow = this.db
            .prepare('SELECT id FROM entities WHERE name = ?')
            .get(fromName);
        const toRow = this.db
            .prepare('SELECT id FROM entities WHERE name = ?')
            .get(toName);
        if (!fromRow) {
            throw new Error(`Entity not found: ${fromName}`);
        }
        if (!toRow) {
            throw new Error(`Entity not found: ${toName}`);
        }
        this.db
            .prepare('INSERT OR IGNORE INTO relations (from_entity_id, to_entity_id, relation_type) VALUES (?, ?, ?)')
            .run(fromRow.id, toRow.id, relationType);
    }
    getEntity(name) {
        const row = this.db
            .prepare('SELECT id, name, title, type, created_at, metadata, status, access_count, last_accessed_at, confidence, namespace, recall_hits, recall_misses FROM entities WHERE name = ?')
            .get(name);
        if (!row)
            return null;
        const observations = this.db
            .prepare('SELECT content FROM observations WHERE entity_id = ? ORDER BY id')
            .all(row.id)
            .map((o) => o.content);
        const tags = this.db
            .prepare('SELECT tag FROM tags WHERE entity_id = ?')
            .all(row.id)
            .map((t) => t.tag);
        const relations = this.getRelations(name);
        return {
            id: row.id,
            name: row.name,
            title: row.title,
            type: row.type,
            created_at: row.created_at,
            metadata: row.metadata ? this.parseMetadata(row.metadata) : undefined,
            observations,
            tags,
            relations: relations.length > 0 ? relations : undefined,
            ...(row.status === 'archived' ? { archived: true } : {}),
            access_count: row.access_count ?? 0,
            last_accessed_at: row.last_accessed_at ?? undefined,
            confidence: row.confidence ?? 1.0,
            recall_hits: row.recall_hits ?? 0,
            recall_misses: row.recall_misses ?? 0,
            namespace: row.namespace ?? 'personal',
        };
    }
    getEntitiesByIds(ids, opts) {
        if (ids.length === 0)
            return [];
        const placeholders = ids.map(() => '?').join(',');
        const params = [...ids];
        const statusFilter = opts?.includeArchived === false ? "AND status != 'archived'" : '';
        const namespaceFilter = opts?.namespace ? 'AND namespace = ?' : '';
        if (opts?.namespace)
            params.push(opts.namespace);
        const scope = opts?.projectScope !== undefined ? projectScopeFilter(opts.projectScope) : { sql: '', params: [] };
        params.push(...scope.params);
        const entityRows = this.db
            .prepare(`SELECT id, name, title, type, created_at, metadata, status, access_count, last_accessed_at, confidence, namespace, recall_hits, recall_misses
         FROM entities e WHERE e.id IN (${placeholders}) ${statusFilter} ${namespaceFilter} ${scope.sql}`)
            .all(...params);
        const entityMap = new Map();
        for (const row of entityRows) {
            entityMap.set(row.id, row);
        }
        const obsRows = this.db
            .prepare(`SELECT entity_id, content FROM observations WHERE entity_id IN (${placeholders}) ORDER BY id`)
            .all(...ids);
        const obsMap = new Map();
        for (const row of obsRows) {
            if (!obsMap.has(row.entity_id))
                obsMap.set(row.entity_id, []);
            obsMap.get(row.entity_id).push(row.content);
        }
        const tagRows = this.db
            .prepare(`SELECT entity_id, tag FROM tags WHERE entity_id IN (${placeholders})`)
            .all(...ids);
        const tagMap = new Map();
        for (const row of tagRows) {
            if (!tagMap.has(row.entity_id))
                tagMap.set(row.entity_id, []);
            tagMap.get(row.entity_id).push(row.tag);
        }
        const view = opts?.relations;
        const relationScope = view?.scope !== undefined ? projectScopeFilter(view.scope, 'e_to') : { sql: '', params: [] };
        const relationNamespaceSql = view?.namespace ? 'AND e_to.namespace = ?' : '';
        const relationStatusSql = view && !view.includeArchived ? "AND (e_to.status != 'archived' OR r.relation_type = 'supersedes')" : '';
        const relRows = this.db
            .prepare(`SELECT r.from_entity_id, e_from.name AS "from", e_to.name AS "to",
                r.relation_type AS type
         FROM relations r
         JOIN entities e_from ON r.from_entity_id = e_from.id
         JOIN entities e_to ON r.to_entity_id = e_to.id
         WHERE r.from_entity_id IN (${placeholders}) ${relationScope.sql} ${relationNamespaceSql} ${relationStatusSql}`)
            .all(...ids, ...relationScope.params, ...(view?.namespace ? [view.namespace] : []));
        const omittedArchived = new Map();
        if (view && !view.includeArchived) {
            const omittedRows = this.db
                .prepare(`SELECT r.from_entity_id AS id, COUNT(*) AS n
           FROM relations r
           JOIN entities e_to ON r.to_entity_id = e_to.id
           WHERE r.from_entity_id IN (${placeholders}) ${relationScope.sql} ${relationNamespaceSql}
             AND e_to.status = 'archived' AND r.relation_type != 'supersedes'
           GROUP BY r.from_entity_id`)
                .all(...ids, ...relationScope.params, ...(view.namespace ? [view.namespace] : []));
            for (const row of omittedRows)
                omittedArchived.set(row.id, row.n);
        }
        const relMap = new Map();
        for (const row of relRows) {
            if (!relMap.has(row.from_entity_id))
                relMap.set(row.from_entity_id, []);
            relMap.get(row.from_entity_id).push({
                from: row.from,
                to: row.to,
                type: row.type,
            });
        }
        const results = [];
        for (const id of ids) {
            const row = entityMap.get(id);
            if (!row)
                continue;
            const observations = obsMap.get(id) ?? [];
            const tags = tagMap.get(id) ?? [];
            const relations = relMap.get(id) ?? [];
            if (opts?.tag && !tags.includes(opts.tag))
                continue;
            results.push({
                id: row.id,
                name: row.name,
                title: row.title,
                type: row.type,
                created_at: row.created_at,
                metadata: row.metadata ? this.parseMetadata(row.metadata) : undefined,
                observations,
                tags,
                relations: relations.length > 0 ? relations : undefined,
                ...(omittedArchived.has(id) ? { archived_relations_omitted: omittedArchived.get(id) } : {}),
                ...(row.status === 'archived' ? { archived: true } : {}),
                access_count: row.access_count ?? 0,
                recall_hits: row.recall_hits ?? 0,
                recall_misses: row.recall_misses ?? 0,
                last_accessed_at: row.last_accessed_at ?? undefined,
                confidence: row.confidence ?? 1.0,
                namespace: row.namespace ?? 'personal',
            });
        }
        return results;
    }
    getRelations(entityName) {
        const rows = this.db
            .prepare(`SELECT e_from.name AS "from", e_to.name AS "to", r.relation_type AS type
         FROM relations r
         JOIN entities e_from ON r.from_entity_id = e_from.id
         JOIN entities e_to ON r.to_entity_id = e_to.id
         WHERE e_from.name = ?`)
            .all(entityName);
        return rows.map((r) => ({
            from: r.from,
            to: r.to,
            type: r.type,
        }));
    }
    search(query, opts) {
        return this.searchWithFacts(query, opts).entities;
    }
    relationViewFor(opts) {
        if (!opts?.scopeRelations)
            return undefined;
        const scope = opts.tag ? (opts.tag.startsWith('project:') ? opts.tag : undefined) : opts.projectScope;
        return { scope, namespace: opts.namespace, includeArchived: opts.includeArchived };
    }
    searchWithFacts(query, opts) {
        const limit = opts?.limit ?? 20;
        const countAsAccess = opts?.countAsAccess ?? true;
        const relations = this.relationViewFor(opts);
        if (!query || query.trim() === '') {
            if (opts?.tag) {
                return { entities: this.listRecentByTag(opts.tag, limit, opts?.includeArchived, opts?.namespace, countAsAccess, relations), fallback: null };
            }
            if (opts?.projectScope !== undefined) {
                return { entities: this.listRecentInScope(opts.projectScope, limit, opts?.includeArchived, opts?.namespace, countAsAccess, relations), fallback: null };
            }
            return { entities: this.listRecent(limit, opts?.includeArchived, opts?.namespace, countAsAccess, 0, relations), fallback: null };
        }
        const matchExpressions = buildRecallMatchExpressions(this.db, query);
        if (matchExpressions === null) {
            return { entities: [], fallback: null };
        }
        const statusFilter = opts?.includeArchived ? '' : "AND e.status = 'active'";
        const namespaceFilter = opts?.namespace ? 'AND e.namespace = ?' : '';
        const scope = opts?.tag ? undefined : opts?.projectScope;
        const scoped = scope === undefined ? undefined : projectScopeFilter(scope);
        const tagFilter = opts?.tag
            ? 'AND EXISTS (SELECT 1 FROM tags t WHERE t.entity_id = e.id AND t.tag = ?)'
            : scoped ? scoped.sql : '';
        const scopeParams = [];
        if (opts?.tag)
            scopeParams.push(opts.tag);
        else if (scoped)
            scopeParams.push(...scoped.params);
        if (opts?.namespace)
            scopeParams.push(opts.namespace);
        const exactQuery = foldForExactMatch(query);
        registerFoldFunction(this.db);
        let ftsRows;
        let strictSelected = false;
        const fallback = ftsIndexIsCurrent(this.db) ? null : 'index_out_of_date';
        const findFtsRows = (ftsQuery) => {
            const queryParams = [ftsQuery, ...scopeParams, exactQuery, exactQuery, limit];
            return this.db
                .prepare(`SELECT e.id FROM entities_fts f
           CROSS JOIN entities e ON e.id = f.rowid
           WHERE entities_fts MATCH ?
             ${tagFilter}
             ${statusFilter}
             ${namespaceFilter}
           -- e.id breaks BM25 ties. Ties are common — every row matching only
           -- the same single term scores identically — and LIMIT decides which
           -- of them survive to the multi-factor scorer, so without a
           -- tiebreaker the same query over the same corpus can return
           -- different memories run to run. Newest-first among equals is the
           -- same preference the rest of the scorer expresses.
           ORDER BY ${EXACT_MATCH_FIRST}, f.rank, e.id DESC
           LIMIT ?`)
                .all(...queryParams);
        };
        if (fallback) {
            const scanned = this.scanActiveRows(query, tagFilter, namespaceFilter, [...scopeParams, exactQuery, exactQuery, limit]);
            ftsRows = scanned.rows;
            strictSelected = scanned.strictSelected;
        }
        else {
            try {
                ftsRows = findFtsRows(matchExpressions.strict);
                if (ftsRows.length === 0 && matchExpressions.strict !== matchExpressions.broad) {
                    ftsRows = findFtsRows(matchExpressions.broad);
                }
                else if (ftsRows.length > 0 && matchExpressions.strict !== matchExpressions.broad) {
                    strictSelected = true;
                }
            }
            catch (err) {
                if (err instanceof Error && err.message?.includes('fts5'))
                    return { entities: [], fallback: null };
                throw err;
            }
        }
        const ftsIds = ftsRows.map(r => r.id);
        const results = this.getEntitiesByIds(ftsIds, {
            includeArchived: opts?.includeArchived,
            namespace: opts?.namespace,
            relations,
        });
        const seenIds = new Set(ftsIds);
        if (opts?.includeArchived) {
            const tagJoin = opts?.tag ? 'JOIN tags t ON t.entity_id = e.id' : '';
            const tagFilter = opts?.tag ? 'AND t.tag = ?' : scoped ? scoped.sql : '';
            const archivedNamespaceFilter = opts?.namespace ? 'AND e.namespace = ?' : '';
            const likeTerms = archivedLikeTerms(this.db, query);
            registerScanFold(this.db);
            const termClause = likeTerms
                .map(() => `(${SQL_SCAN_FOLD}(e.name) LIKE ? ESCAPE '\\' ` +
                `OR ${SQL_SCAN_FOLD}(COALESCE(e.title, '')) LIKE ? ESCAPE '\\' ` +
                `OR ${SQL_SCAN_FOLD}(o.content) LIKE ? ESCAPE '\\')`)
                .join(strictSelected ? ' AND ' : ' OR ');
            const archivedParams = likeTerms.flatMap((t) => [t, t, t]);
            if (opts?.tag)
                archivedParams.push(opts.tag);
            else if (scoped)
                archivedParams.push(...scoped.params);
            if (opts?.namespace)
                archivedParams.push(opts.namespace);
            const archivedRows = this.db
                .prepare(`SELECT DISTINCT e.id, e.name
           FROM entities e
           LEFT JOIN observations o ON o.entity_id = e.id
           ${tagJoin}
           WHERE e.status = 'archived'
             AND (${termClause})
             ${tagFilter}
             ${archivedNamespaceFilter}
           ORDER BY ${EXACT_MATCH_FIRST}, e.id DESC
           LIMIT ?`)
                .all(...archivedParams, exactQuery, exactQuery, limit);
            const archivedIds = archivedRows.map(r => r.id).filter(id => !seenIds.has(id));
            const archivedEntities = this.getEntitiesByIds(archivedIds, {
                includeArchived: true,
                namespace: opts?.namespace,
                relations,
            });
            results.push(...archivedEntities);
        }
        if (countAsAccess)
            this.trackAccess(results.map((e) => e.id));
        return { entities: results, fallback };
    }
    scanActiveRows(query, tagFilter, namespaceFilter, filterParams) {
        const allTerms = tokenizeQuery(query);
        const terms = allTerms.slice(0, MAX_QUERY_TERMS).map(term => likeTerm(foldScanText(term)));
        registerScanFold(this.db);
        const termArm = `(${SQL_SCAN_FOLD}(e.name) LIKE ? ESCAPE '\\' ` +
            `OR ${SQL_SCAN_FOLD}(COALESCE(e.title, '')) LIKE ? ESCAPE '\\' ` +
            `OR EXISTS (SELECT 1 FROM observations o WHERE o.entity_id = e.id AND ${SQL_SCAN_FOLD}(o.content) LIKE ? ESCAPE '\\'))`;
        const run = (joiner) => this.db
            .prepare(`SELECT e.id FROM entities e
           WHERE (${terms.map(() => termArm).join(joiner)})
             ${tagFilter}
             AND e.status = 'active'
             ${namespaceFilter}
           ORDER BY ${EXACT_MATCH_FIRST}, e.id DESC
           LIMIT ?`)
            .all(...terms.flatMap((t) => [t, t, t]), ...filterParams);
        if (allTerms.length >= 3) {
            const strict = run(' AND ');
            if (strict.length > 0)
                return { rows: strict, strictSelected: true };
        }
        return { rows: run(' OR '), strictSelected: false };
    }
    trackAccess(entityIds) {
        trackAccess(this.db, entityIds);
    }
    findConflicts(entityNames) {
        return findConflicts(this.db, entityNames);
    }
    listRecent(limit, includeArchived, namespace, countAsAccess = true, offset = 0, relations) {
        const statusFilter = includeArchived ? '' : "AND status = 'active'";
        const namespaceFilter = namespace ? 'AND namespace = ?' : '';
        const params = [];
        if (namespace)
            params.push(namespace);
        params.push(limit ?? 20, offset);
        const rows = this.db
            .prepare(`SELECT id FROM entities WHERE 1=1 ${statusFilter} ${namespaceFilter} ORDER BY id DESC LIMIT ? OFFSET ?`)
            .all(...params);
        const results = this.getEntitiesByIds(rows.map((r) => r.id), { includeArchived, namespace, relations });
        if (countAsAccess)
            this.trackAccess(results.map((e) => e.id));
        return results;
    }
    listByType(type, limit, includeArchived, namespace, offset = 0) {
        type = canonicalEntityType(type);
        const statusFilter = includeArchived ? '' : "AND status = 'active'";
        const namespaceFilter = namespace ? 'AND namespace = ?' : '';
        const params = [type];
        if (namespace)
            params.push(namespace);
        params.push(limit ?? 20, offset);
        const rows = this.db
            .prepare(`SELECT id FROM entities WHERE type = ? ${statusFilter} ${namespaceFilter} ORDER BY id DESC LIMIT ? OFFSET ?`)
            .all(...params);
        return this.getEntitiesByIds(rows.map((r) => r.id), { includeArchived, namespace });
    }
    listByProject(project, limit, includeArchived, namespace, offset = 0) {
        const statusFilter = includeArchived ? '' : "AND e.status = 'active'";
        const namespaceFilter = namespace ? 'AND e.namespace = ?' : '';
        const lessonNames = project.length >= MIN_NAME_PROJECT_LENGTH
            ? KNOWN_ERROR_PATTERNS.map((pattern) => `lesson-${project}-${pattern}`)
            : [];
        const byName = lessonNames.length === 0
            ? ''
            : `OR (e.name IN (${lessonNames.map(() => '?').join(',')}) AND ${noProjectTag()})`;
        const params = [PROJECT_TAG_PREFIX + project, ...lessonNames];
        if (namespace)
            params.push(namespace);
        params.push(limit ?? 20, offset);
        const rows = this.db
            .prepare(`SELECT e.id FROM entities e
         WHERE (
           EXISTS (SELECT 1 FROM tags t WHERE t.entity_id = e.id AND t.tag = ?)
           ${byName}
         )
         ${statusFilter} ${namespaceFilter}
         ORDER BY e.id DESC LIMIT ? OFFSET ?`)
            .all(...params);
        return this.getEntitiesByIds(rows.map((r) => r.id), { includeArchived, namespace });
    }
    listRecentInScope(scope, limit, includeArchived, namespace, countAsAccess = true, relations) {
        const statusFilter = includeArchived ? '' : "AND e.status = 'active'";
        const namespaceFilter = namespace ? 'AND e.namespace = ?' : '';
        const scoped = projectScopeFilter(scope);
        const params = [...scoped.params];
        if (namespace)
            params.push(namespace);
        params.push(limit);
        const rows = this.db
            .prepare(`SELECT e.id FROM entities e WHERE 1=1 ${scoped.sql} ${statusFilter} ${namespaceFilter} ORDER BY e.id DESC LIMIT ?`)
            .all(...params);
        const results = this.getEntitiesByIds(rows.map((r) => r.id), { includeArchived, namespace, relations });
        if (countAsAccess)
            this.trackAccess(results.map((e) => e.id));
        return results;
    }
    listRecentByTag(tag, limit, includeArchived, namespace, countAsAccess = true, relations) {
        const statusFilter = includeArchived ? '' : "AND e.status = 'active'";
        const namespaceFilter = namespace ? 'AND e.namespace = ?' : '';
        const params = [tag];
        if (namespace)
            params.push(namespace);
        params.push(limit);
        const rows = this.db
            .prepare(`SELECT DISTINCT e.id
         FROM entities e
         JOIN tags t ON t.entity_id = e.id
         WHERE t.tag = ?
         ${statusFilter}
         ${namespaceFilter}
         ORDER BY e.id DESC
         LIMIT ?`)
            .all(...params);
        const results = this.getEntitiesByIds(rows.map((r) => r.id), { includeArchived, namespace, relations });
        if (countAsAccess)
            this.trackAccess(results.map((e) => e.id));
        return results;
    }
    clearEntityData(name, { preserveProject = false } = {}) {
        this.db.transaction(() => {
            const row = this.db
                .prepare('SELECT id, title FROM entities WHERE name = ?')
                .get(name);
            if (!row)
                return;
            const prevObsText = indexedObservationText(this.db, row.id);
            this.db.prepare('DELETE FROM observations WHERE entity_id = ?').run(row.id);
            this.db.prepare("DELETE FROM tags WHERE entity_id = ? AND (? = 0 OR tag NOT LIKE 'project:%')")
                .run(row.id, Number(preserveProject));
            this.rebuildFts(row.id, name, prevObsText, row.title);
        }).immediate();
    }
    archiveEntity(name) {
        return this.db.transaction(() => {
            const row = this.db
                .prepare('SELECT id, name, status FROM entities WHERE name = ?')
                .get(name);
            if (!row)
                return { archived: false };
            dropEntityFromIndexes(this.db, row.id, row.name);
            this.db
                .prepare("UPDATE entities SET status = 'archived' WHERE id = ?")
                .run(row.id);
            return { archived: true, name: row.name, previousStatus: row.status };
        }).immediate();
    }
    removeObservation(entityName, observationContent) {
        return this.db.transaction(() => {
            const row = this.db
                .prepare('SELECT id, title, status, type, metadata FROM entities WHERE name = ?')
                .get(entityName);
            if (!row)
                return { removed: false, remainingObservations: 0, entityFound: false };
            const prevObs = this.db
                .prepare('SELECT content FROM observations WHERE entity_id = ? ORDER BY id')
                .all(row.id);
            const prevObsText = joinIndexedObservations(prevObs.map((o) => o.content));
            const deleteResult = this.db
                .prepare(`DELETE FROM observations
          WHERE id = (
            SELECT id FROM observations
            WHERE entity_id = ? AND content = ?
            ORDER BY id
            LIMIT 1
          )`)
                .run(row.id, observationContent);
            if (deleteResult.changes === 0) {
                return { removed: false, remainingObservations: prevObs.length, entityFound: true };
            }
            if (row.type === 'session-insight' && /^session-.+-(files|fixes|summary)$/.test(entityName)) {
                const meta = this.parseMetadata(row.metadata);
                const hashes = Array.isArray(meta.forgotten_observation_hashes) ? meta.forgotten_observation_hashes : [];
                const hash = createHash('sha256').update(observationContent).digest('hex');
                this.db.prepare('UPDATE entities SET metadata = ? WHERE id = ?').run(JSON.stringify({ ...meta, forgotten_observation_hashes: [...new Set([...hashes, hash])] }), row.id);
            }
            if (row.status !== 'archived') {
                this.rebuildFts(row.id, entityName, prevObsText, row.title);
            }
            const remaining = this.db
                .prepare('SELECT COUNT(*) as c FROM observations WHERE entity_id = ?')
                .get(row.id);
            return { removed: true, remainingObservations: remaining.c, entityFound: true };
        }).immediate();
    }
    deleteEntity(name) {
        return this.db.transaction(() => {
            const row = this.db
                .prepare('SELECT id, name FROM entities WHERE name = ?')
                .get(name);
            if (!row)
                return { deleted: false };
            dropEntityFromIndexes(this.db, row.id, row.name);
            this.db.prepare('DELETE FROM entities WHERE id = ?').run(row.id);
            return { deleted: true };
        }).immediate();
    }
    parseMetadata(rawMetadata) {
        if (!rawMetadata)
            return {};
        try {
            const parsed = JSON.parse(rawMetadata);
            return parsed && typeof parsed === 'object' ? parsed : {};
        }
        catch {
            return {};
        }
    }
    rebuildFts(entityId, entityName, previousObsText, previousTitle) {
        reindexEntityFts(this.db, entityId, entityName, previousObsText === undefined ? undefined : { observationsText: previousObsText, title: previousTitle });
    }
}
//# sourceMappingURL=knowledge-graph.js.map