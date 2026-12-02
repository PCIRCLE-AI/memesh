import { explainReadOnlyRefusal, getDatabase } from '../db.js';
import { KnowledgeGraph } from '../knowledge-graph.js';
import { storedText } from '../storage/entity-write.js';
import { truncateTitle } from './title.js';
import { redactTextValues, redactTitleAndObservations, redactVersionText } from './paths.js';
import { parseSqliteUtcMs } from './time-utils.js';
import { boundReplacedHistory } from './replaced-history.js';
import { NAMESPACES } from './types.js';
export const IMPORTABLE_METADATA_KEYS = new Set([
    'title_source',
    'auto_archive',
    'source_kind',
    'source',
    'cluster_key',
    'dreamed_at',
    'kind',
    'project',
    'previous_namespace',
    'namespace_moved_at',
    'split_from',
    'retired_recall',
    'priority',
    'success_criteria',
    'verification_scenario',
    'implementation_state',
    'outcome_state',
    'accepted_at',
    'source_ids',
]);
export const AUTHORITY_METADATA_KEYS = new Set([
    'conversationCapturedAt',
    'evidence_for',
    'guard',
    'demo',
    'forgotten_observation_hashes',
    'task_state',
    'pin',
    'signal_score',
    'replaced_history',
    'consolidation_depth',
    'compacted_into',
    'proposal_id',
    'session_id',
    'trust',
    'provenance',
]);
const FRESH_VALIDATED_METADATA_KEYS = new Set([
    'forgotten_observation_hashes',
    'pin',
    'signal_score',
    'replaced_history',
]);
const FORGOTTEN_HASH_RE = /^[a-f0-9]{64}$/;
const MAX_IMPORTED_FORGOTTEN_HASHES = 1000;
function validateFreshForgottenHashes(value) {
    if (!Array.isArray(value) || value.length === 0)
        return null;
    const deduped = [...new Set(value)];
    if (!deduped.every((h) => typeof h === 'string' && FORGOTTEN_HASH_RE.test(h)))
        return null;
    return deduped.length <= MAX_IMPORTED_FORGOTTEN_HASHES ? deduped : null;
}
function validateFreshSignalScore(value) {
    return typeof value === 'number' && value >= 0 && value <= 1 ? value : null;
}
const MAX_IMPORTED_REPLACED_HISTORY_ENTRIES = 50;
const MAX_IMPORTED_REPLACED_HISTORY_TOTAL_BYTES = 4 * 64 * 1024;
const REPLACED_HISTORY_ENTRY_KEYS = new Set([
    'replaced_at', 'title', 'observations', 'tags', 'truncated',
]);
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const jsonBytesOf = (v) => Buffer.byteLength(JSON.stringify(v), 'utf8');
function isValidReplacedHistoryEntry(entry) {
    if (!isPlainObject(entry))
        return false;
    for (const key of Object.keys(entry)) {
        if (!REPLACED_HISTORY_ENTRY_KEYS.has(key))
            return false;
    }
    if (typeof entry.replaced_at !== 'string' || entry.replaced_at.length > 64)
        return false;
    if (!(entry.title === null || (typeof entry.title === 'string' && entry.title.length <= 500)))
        return false;
    if (!Array.isArray(entry.observations) || !entry.observations.every((o) => typeof o === 'string'))
        return false;
    if (!Array.isArray(entry.tags) || !entry.tags.every((t) => typeof t === 'string'))
        return false;
    if ('truncated' in entry && typeof entry.truncated !== 'boolean')
        return false;
    return true;
}
function validateFreshReplacedHistory(value) {
    if (!Array.isArray(value) || value.length === 0)
        return null;
    if (value.length > MAX_IMPORTED_REPLACED_HISTORY_ENTRIES)
        return null;
    if (!value.every(isValidReplacedHistoryEntry))
        return null;
    return jsonBytesOf(value) <= MAX_IMPORTED_REPLACED_HISTORY_TOTAL_BYTES ? value : null;
}
function buildImportedMetadata(existingMetadata, args) {
    const bundled = (args.bundled ?? {});
    const bundledSafe = {};
    for (const [key, value] of Object.entries(bundled)) {
        if (IMPORTABLE_METADATA_KEYS.has(key)) {
            bundledSafe[key] = redactTextValues(value);
        }
        else if (FRESH_VALIDATED_METADATA_KEYS.has(key)) {
            if (!args.isNewEntity)
                args.onMetadataDropped('existing_entity');
        }
        else {
            args.onMetadataDropped('not_importable');
        }
    }
    const freshForgottenHashes = args.isNewEntity
        ? validateFreshForgottenHashes(bundled.forgotten_observation_hashes)
        : null;
    const freshPin = args.isNewEntity && bundled.pin === true;
    const freshSignalScore = args.isNewEntity ? validateFreshSignalScore(bundled.signal_score) : null;
    const freshReplacedHistory = args.isNewEntity
        ? validateFreshReplacedHistory(bundled.replaced_history)
        : null;
    const freshReplacedHistorySafe = freshReplacedHistory
        ? validateFreshReplacedHistory(freshReplacedHistory.map(redactVersionText))
        : null;
    if (freshReplacedHistory && !freshReplacedHistorySafe)
        args.onHistoryDropped();
    if (args.isNewEntity && Object.hasOwn(bundled, 'forgotten_observation_hashes') && !freshForgottenHashes)
        args.onMetadataDropped('invalid');
    if (args.isNewEntity && Object.hasOwn(bundled, 'pin') && !freshPin)
        args.onMetadataDropped('invalid');
    if (args.isNewEntity && Object.hasOwn(bundled, 'signal_score') && freshSignalScore === null)
        args.onMetadataDropped('invalid');
    if (args.isNewEntity && Object.hasOwn(bundled, 'replaced_history') && !freshReplacedHistorySafe)
        args.onMetadataDropped('invalid');
    const preserveTrust = args.trust && !args.isNewEntity && args.mergeStrategy === 'append';
    return {
        ...(existingMetadata ?? {}),
        ...bundledSafe,
        ...(freshForgottenHashes ? { forgotten_observation_hashes: freshForgottenHashes } : {}),
        ...(freshSignalScore !== null ? { signal_score: freshSignalScore } : {}),
        ...(freshPin ? { pin: true } : {}),
        ...(freshReplacedHistorySafe ? { replaced_history: freshReplacedHistorySafe } : {}),
        ...(preserveTrust ? {} : {
            trust: args.trust ? 'trusted' : 'untrusted',
            provenance: {
                ...(existingMetadata?.provenance ?? {}),
                source: args.trust ? 'trusted-import' : 'import',
                imported_at: new Date().toISOString(),
                exported_at: args.exportedAt,
                export_version: args.importVersion,
                merge_strategy: args.mergeStrategy,
            },
        }),
    };
}
export function exportMemories(args) {
    const db = getDatabase();
    const kg = new KnowledgeGraph(db);
    const limit = args.limit || 1000;
    const entities = kg.search(undefined, {
        tag: args.tag,
        limit: limit + 1,
        includeArchived: true,
        namespace: args.namespace,
        countAsAccess: false,
    });
    const truncated = entities.length > limit;
    const exported = truncated ? entities.slice(0, limit) : entities;
    return {
        version: '3.1.0',
        exported_at: new Date().toISOString(),
        entity_count: exported.length,
        truncated,
        entities: exported.map((e) => ({
            name: e.name,
            type: e.type,
            title: e.title ?? null,
            namespace: e.namespace ?? 'personal',
            created_at: e.created_at,
            ...(e.archived ? { status: 'archived' } : {}),
            ...(e.metadata ? { metadata: e.metadata } : {}),
            observations: e.observations,
            tags: e.tags,
            relations: (e.relations || []).map((r) => ({ to: r.to, type: r.type })),
        })),
    };
}
const MERGE_STRATEGIES = ['skip', 'overwrite', 'append'];
function describeInvalidEntity(entity, index) {
    const where = `entities[${index}]`;
    if (typeof entity !== 'object' || entity === null || Array.isArray(entity)) {
        return `${where} is ${Array.isArray(entity) ? 'an array' : typeof entity}, not an object with "name" and "type".`;
    }
    const e = entity;
    for (const field of ['name', 'type']) {
        if (typeof e[field] !== 'string' || e[field] === '') {
            return `${where} has no usable "${field}" (found ${e[field] === undefined ? 'nothing' : JSON.stringify(e[field])}).`;
        }
    }
    for (const field of ['created_at', 'status']) {
        if (e[field] !== undefined && typeof e[field] !== 'string') {
            return `${where}.${field} is ${typeof e[field]}, not a string.`;
        }
    }
    if (e.metadata !== undefined && !isPlainObject(e.metadata)) {
        return `${where}.metadata is not an object.`;
    }
    for (const field of ['observations', 'tags', 'relations']) {
        if (e[field] !== undefined && !Array.isArray(e[field])) {
            return `${where}.${field} is ${typeof e[field]}, not an array.`;
        }
    }
    for (const field of ['observations', 'tags']) {
        const list = e[field];
        if (!Array.isArray(list))
            continue;
        const bad = list.findIndex((item) => typeof item !== 'string');
        if (bad !== -1) {
            return `${where}.${field}[${bad}] is ${typeof list[bad]}, not a string.`;
        }
    }
    if (Array.isArray(e.relations)) {
        for (let i = 0; i < e.relations.length; i++) {
            const relation = e.relations[i];
            const relationWhere = `${where}.relations[${i}]`;
            if (!isPlainObject(relation))
                return `${relationWhere} is not an object with "to" and "type".`;
            for (const field of ['to', 'type']) {
                if (typeof relation[field] !== 'string' || relation[field] === '') {
                    return `${relationWhere}.${field} is not a non-empty string.`;
                }
            }
        }
    }
    if (e.namespace !== undefined && !NAMESPACES.includes(e.namespace)) {
        return `${where}.namespace is ${JSON.stringify(e.namespace)}, which is not one of: ${NAMESPACES.join(', ')}.`;
    }
    return null;
}
function storedContentOf(db, name) {
    const row = db.prepare('SELECT id, title FROM entities WHERE name = ?').get(name);
    return {
        title: row.title ?? null,
        observations: db.prepare('SELECT content FROM observations WHERE entity_id = ? ORDER BY id').all(row.id)
            .map((o) => o.content),
        tags: db.prepare('SELECT tag FROM tags WHERE entity_id = ?').all(row.id)
            .map((t) => t.tag).sort(),
    };
}
export function importMemories(args, options) {
    const trust = options?.trust === true;
    const ownBackup = options?.ownBackup === true;
    if (!MERGE_STRATEGIES.includes(args.merge_strategy)) {
        throw new Error(`Unknown merge strategy "${args.merge_strategy}". Use one of: ${MERGE_STRATEGIES.join(', ')}. ` +
            'Nothing was imported — refusing rather than guessing, because the wrong guess overwrites existing memories.');
    }
    if (args.restore_archived !== undefined && typeof args.restore_archived !== 'boolean') {
        throw new Error('restore_archived must be the boolean true or false. ' +
            'Nothing was imported — refusing rather than guessing, because "yes" brings back memories the user forgot.');
    }
    if (args.namespace !== undefined && !NAMESPACES.includes(args.namespace)) {
        throw new Error(`Unknown namespace "${args.namespace}". Use one of: ${NAMESPACES.join(', ')}. ` +
            'Nothing was imported — an unrecognised namespace would move existing memories somewhere nothing queries.');
    }
    const bundleEntities = args.data?.entities;
    if (!Array.isArray(bundleEntities)) {
        throw new Error(`This file has no "entities" array (found ${bundleEntities === undefined ? 'nothing' : typeof bundleEntities}). ` +
            'Nothing was imported. memesh import expects a file produced by `memesh export`.');
    }
    const seenNames = new Set();
    for (const entity of bundleEntities) {
        const name = entity?.name;
        if (typeof name !== 'string' || name === '')
            continue;
        const stored = Buffer.from(name, 'utf8').toString('utf8');
        if (seenNames.has(stored)) {
            throw new Error(`This file names ${JSON.stringify(name.length > 80 ? `${name.slice(0, 80)}…` : name)} more than once. Nothing was imported. ` +
                'A file produced by `memesh export` names each memory once.');
        }
        seenNames.add(stored);
    }
    const db = getDatabase();
    const storedContent = (name) => storedContentOf(db, name);
    const kg = new KnowledgeGraph(db);
    let imported = 0;
    let overwritten = 0;
    const pendingRelations = [];
    let skipped = 0;
    let appended = 0;
    let keptArchived = 0;
    let restored = 0;
    let trusted = 0;
    let archivedImported = 0;
    let droppedMetadata = { not_importable: 0, invalid: 0, existing_entity: 0 };
    const errors = [];
    const skippedRelations = [];
    const setCreatedAt = db.prepare('UPDATE entities SET created_at = ? WHERE name = ?');
    const entityExists = db.prepare('SELECT 1 FROM entities WHERE name = ?');
    for (const [index, entity] of args.data.entities.entries()) {
        const invalid = describeInvalidEntity(entity, index);
        if (invalid) {
            errors.push(invalid);
            continue;
        }
        try {
            const nextDroppedMetadata = { ...droppedMetadata };
            const outcome = db.transaction(() => {
                const existing = kg.getEntity(entity.name);
                const bundledTitle = entity.title;
                const redactedText = redactTitleAndObservations(typeof bundledTitle === 'string' && bundledTitle.trim().length > 0 ? bundledTitle : undefined, entity.observations ?? []);
                const title = redactedText.title === undefined ? undefined : truncateTitle(redactedText.title);
                const observations = redactedText.observations ?? [];
                const namespace = args.namespace ?? (existing ? undefined : (entity.namespace || 'personal'));
                const relations = (entity.relations || []).map((rel) => ({
                    from: entity.name,
                    to: rel.to,
                    type: rel.type,
                }));
                const archivedInBundle = !existing && entity.status === 'archived';
                const rowTrust = !archivedInBundle && (trust
                    || (ownBackup && entity.metadata?.trust !== 'untrusted'));
                const importedMetadata = buildImportedMetadata(existing?.metadata, {
                    bundled: entity.metadata,
                    exportedAt: args.data.exported_at,
                    importVersion: args.data.version,
                    mergeStrategy: args.merge_strategy,
                    isNewEntity: !existing,
                    trust: rowTrust,
                    onHistoryDropped: () => errors.push(`${entity.name}: imported without its replaced_history, which no longer fits its size limits once credentials in it are redacted`),
                    onMetadataDropped: (reason) => { nextDroppedMetadata[reason]++; },
                });
                if (existing) {
                    delete importedMetadata.previous_namespace;
                    delete importedMetadata.namespace_moved_at;
                }
                let replacedVersion;
                if (existing) {
                    if (existing.archived && args.restore_archived !== true)
                        return { kind: 'keptArchived' };
                    if (args.merge_strategy === 'skip') {
                        if (!existing.archived)
                            return { kind: 'skipped' };
                        kg.createEntity(entity.name, existing.type, { trustOverride: 'untrusted' });
                        return { kind: 'restored' };
                    }
                    if (args.merge_strategy === 'append') {
                        if (existing.archived)
                            kg.createEntity(entity.name, existing.type, { trustOverride: 'untrusted' });
                        const existingText = new Set(existing.observations);
                        const newObservations = observations.map(storedText).filter((o) => !existingText.has(o));
                        const existingTags = new Set(existing.tags);
                        const addsNothing = !existing.archived
                            && newObservations.length === 0
                            && (entity.tags === undefined || entity.tags.every((tag) => existingTags.has(storedText(tag))))
                            && (title === undefined || storedText(title) === existing.title)
                            && (namespace === undefined || namespace === (existing.namespace ?? 'personal'))
                            && relations.every((rel) => (existing.relations ?? []).some((held) => held.to === storedText(rel.to) && held.type === storedText(rel.type)));
                        if (addsNothing)
                            return { kind: 'skipped' };
                        kg.createEntity(entity.name, entity.type, {
                            title,
                            observations: newObservations,
                            tags: entity.tags,
                            namespace,
                            trustOverride: 'untrusted',
                        });
                        kg.updateEntityMetadata(entity.name, (current) => ({ ...current, ...importedMetadata }));
                        return { kind: 'appended', relations, restored: existing.archived === true };
                    }
                    replacedVersion = {
                        replaced_at: new Date().toISOString(),
                        title: existing.title ?? null,
                        observations: [...existing.observations],
                        tags: [...existing.tags].sort(),
                    };
                    kg.clearEntityData(entity.name);
                }
                kg.createEntity(entity.name, entity.type, {
                    title,
                    observations,
                    tags: entity.tags,
                    metadata: importedMetadata,
                    namespace,
                    trustOverride: 'untrusted',
                });
                if (existing) {
                    kg.updateEntityMetadata(entity.name, (current) => {
                        const merged = { ...current, ...importedMetadata };
                        const replaced = replacedVersion;
                        const history = Array.isArray(merged.replaced_history) ? merged.replaced_history : [];
                        const now = storedContent(entity.name);
                        const unchanged = now.title === replaced.title
                            && JSON.stringify(now.observations) === JSON.stringify(replaced.observations)
                            && JSON.stringify(now.tags) === JSON.stringify(replaced.tags);
                        const version = redactVersionText(replaced);
                        return unchanged ? merged : { ...merged, replaced_history: boundReplacedHistory([...history, version]) };
                    });
                }
                if (!existing) {
                    const bundledCreatedAt = entity.created_at;
                    const bundledMs = typeof bundledCreatedAt === 'string'
                        ? parseSqliteUtcMs(bundledCreatedAt)
                        : null;
                    if (bundledMs !== null) {
                        setCreatedAt.run(new Date(bundledMs).toISOString().replace('T', ' ').slice(0, 19), entity.name);
                    }
                    if (archivedInBundle) {
                        kg.archiveEntity(entity.name);
                    }
                }
                return {
                    kind: 'imported',
                    overwritten: Boolean(existing),
                    restored: existing?.archived === true,
                    trusted: rowTrust,
                    archived: archivedInBundle,
                    relations,
                };
            }).immediate();
            if (outcome.kind === 'imported' || outcome.kind === 'appended')
                droppedMetadata = nextDroppedMetadata;
            if (outcome.kind === 'skipped')
                skipped++;
            else if (outcome.kind === 'keptArchived')
                keptArchived++;
            else if (outcome.kind === 'restored')
                restored++;
            else if (outcome.kind === 'appended') {
                pendingRelations.push(...outcome.relations);
                appended++;
                if (outcome.restored)
                    restored++;
            }
            else {
                pendingRelations.push(...outcome.relations);
                imported++;
                if (outcome.overwritten)
                    overwritten++;
                if (outcome.restored)
                    restored++;
                if (outcome.trusted)
                    trusted++;
                if (outcome.archived)
                    archivedImported++;
            }
        }
        catch (err) {
            if (explainReadOnlyRefusal(err) !== null)
                throw err;
            errors.push(`${entity.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    for (const rel of pendingRelations) {
        if (!entityExists.get(rel.to)) {
            skippedRelations.push(`${rel.from} -${rel.type}-> ${rel.to}`);
            continue;
        }
        try {
            kg.createRelation(rel.from, rel.to, rel.type);
        }
        catch (err) {
            errors.push(`${rel.from} -${rel.type}-> ${rel.to}: relation not restored `
                + `(${err instanceof Error ? err.message : String(err)})`);
        }
    }
    return { imported, overwritten, skipped, appended, kept_archived: keptArchived, restored, trusted, archived_imported: archivedImported, dropped_metadata: droppedMetadata, errors, skipped_relations: skippedRelations };
}
//# sourceMappingURL=serializer.js.map