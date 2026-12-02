import { MEMORY_DATA_NOTICE } from './work-topology.js';
export const RECALL_ENTITY_CONTENT_MAX_BYTES = 8 * 1024;
export const RECALL_RESPONSE_MAX_BYTES = 32 * 1024;
const RESPONSE_METADATA_RESERVE_BYTES = 128;
const RESPONSE_WIRE_MAX_BYTES = RECALL_RESPONSE_MAX_BYTES - 1;
function byteLength(text) {
    return Buffer.byteLength(text, 'utf8');
}
function truncateToBytes(text, maxBytes) {
    if (maxBytes <= 0)
        return { text: '', cutBytes: byteLength(text) };
    const full = Buffer.from(text, 'utf8');
    if (full.byteLength <= maxBytes)
        return { text, cutBytes: 0 };
    let sliceLen = maxBytes;
    while (sliceLen > 0 && (full[sliceLen] & 0xc0) === 0x80)
        sliceLen--;
    const kept = full.subarray(0, sliceLen).toString('utf8');
    return { text: kept, cutBytes: full.byteLength - byteLength(kept) };
}
function bytesWith(kept, item) {
    return byteLength(JSON.stringify([...kept, item]));
}
function jsonArrayBytes(items) {
    return byteLength(JSON.stringify(items));
}
function packRelations(relations, budgetBytes) {
    const kept = [];
    for (const relation of relations) {
        if (jsonArrayBytes([...kept, relation]) > budgetBytes)
            break;
        kept.push(relation);
    }
    return { kept, total: relations.length };
}
function cutToFit(obs, budgetBytes) {
    let limit = budgetBytes;
    for (;;) {
        const { text, cutBytes } = truncateToBytes(obs, limit);
        const marked = `${text}${text ? ' ' : ''}… (+${cutBytes} more bytes)`;
        const jsonBytes = bytesWith([], marked);
        if (jsonBytes <= budgetBytes)
            return marked;
        if (limit === 0)
            return null;
        limit = Math.max(0, Math.min(limit - 1, Math.floor((limit * budgetBytes) / jsonBytes)));
    }
}
function packTags(tags, budgetBytes) {
    const kept = [];
    for (const tag of tags) {
        if (bytesWith(kept, tag) > budgetBytes)
            break;
        kept.push(tag);
    }
    return { kept, total: tags.length };
}
function packObservations(observations, budgetBytes) {
    const total = observations.length;
    const kept = [];
    let cutMidway = false;
    for (const obs of observations) {
        if (bytesWith(kept, obs) <= budgetBytes) {
            kept.push(obs);
            continue;
        }
        if (kept.length === 0) {
            const cut = cutToFit(obs, budgetBytes);
            if (cut !== null) {
                kept.push(cut);
                cutMidway = true;
            }
        }
        break;
    }
    return { kept, total, cutMidway };
}
function capEntityForAgent(entity, labelProject, includeRelations = true) {
    const visibleTags = (entity.tags ?? []).filter((t) => !t.startsWith('file:'));
    const observations = entity.observations ?? [];
    const relations = entity.relations ?? [];
    if (byteLength(JSON.stringify(observations)) + byteLength(JSON.stringify(visibleTags)) + (includeRelations ? jsonArrayBytes(relations) : 0) <= RECALL_ENTITY_CONTENT_MAX_BYTES) {
        const uncapped = { ...entity, tags: visibleTags, observations };
        if (!includeRelations && relations.length > 0) {
            uncapped.relations = [];
            uncapped.truncated = { relations: { shown: 0, total: relations.length } };
        }
        if (labelProject)
            uncapped.projects = (entity.tags ?? []).filter((t) => t.startsWith('project:')).map((t) => t.slice('project:'.length)).sort();
        return uncapped;
    }
    const prefixProjectTags = [];
    for (const tag of visibleTags) {
        if (!tag.startsWith('project:'))
            break;
        prefixProjectTags.push(tag);
    }
    const requiredTagBytes = byteLength(JSON.stringify(prefixProjectTags));
    const obsResult = packObservations(observations, Math.max(0, RECALL_ENTITY_CONTENT_MAX_BYTES - requiredTagBytes));
    const observationsBytes = byteLength(JSON.stringify(obsResult.kept));
    const tagsResult = packTags(visibleTags, Math.max(0, RECALL_ENTITY_CONTENT_MAX_BYTES - observationsBytes));
    const tagsBytes = byteLength(JSON.stringify(tagsResult.kept));
    const relationsResult = packRelations(relations, includeRelations ? Math.max(0, RECALL_ENTITY_CONTENT_MAX_BYTES - observationsBytes - tagsBytes) : 0);
    const truncated = {};
    if (obsResult.kept.length < obsResult.total || obsResult.cutMidway) {
        truncated.observations = { shown: obsResult.kept.length, total: obsResult.total };
    }
    if (tagsResult.kept.length < tagsResult.total) {
        truncated.tags = { shown: tagsResult.kept.length, total: tagsResult.total };
    }
    if (relationsResult.kept.length < relationsResult.total) {
        truncated.relations = { shown: relationsResult.kept.length, total: relationsResult.total };
    }
    const capped = {
        ...entity,
        tags: tagsResult.kept,
        observations: obsResult.kept,
        ...(entity.relations ? { relations: relationsResult.kept } : {}),
    };
    if (labelProject)
        capped.projects = (entity.tags ?? []).filter((t) => t.startsWith('project:')).map((t) => t.slice('project:'.length)).sort();
    if (Object.keys(truncated).length > 0)
        capped.truncated = truncated;
    return capped;
}
export function capRecallForAgent(result, scope) {
    const entities = result.retrieval.mode === 'ids'
        ? result.entities
        : result.entities.map((entity) => ({ ...entity, reference: `[mem:${entity.id}]` }));
    const bodyEntities = entities.map((e) => capEntityForAgent(e, scope !== undefined, false));
    const detailedEntities = entities.map((e) => capEntityForAgent(e, scope !== undefined));
    const totalEntities = bodyEntities.length;
    const responseBudget = RESPONSE_WIRE_MAX_BYTES - RESPONSE_METADATA_RESERVE_BYTES;
    const candidate = (entities, conflicts, results) => agentRecallEnvelope({
        data_notice: MEMORY_DATA_NOTICE,
        entities,
        conflicts,
        retrieval: result.retrieval,
        ...(results ? { results } : {}),
        ...(scope ? { scope } : {}),
    });
    if (byteLength(JSON.stringify(candidate([], [], result.results))) > RESPONSE_WIRE_MAX_BYTES) {
        throw new Error('Recall response metadata exceeds the 32 KiB limit; narrow the request before retrying.');
    }
    let shownCount = 0;
    for (let count = totalEntities; count >= 0; count--) {
        const shown = new Set(bodyEntities.slice(0, count).map(e => e.id));
        const results = result.results?.map(r => r.status === 'found' && !shown.has(r.id) ? { id: r.id, status: 'omitted' } : r);
        const candidateBytes = byteLength(JSON.stringify(candidate(bodyEntities.slice(0, count), [], results)));
        if (candidateBytes <= responseBudget) {
            shownCount = count;
            break;
        }
    }
    const shownEntities = bodyEntities.slice(0, shownCount);
    const entitiesDropped = shownCount < totalEntities;
    const shown = new Set(shownEntities.map(e => e.id));
    const finalResults = result.results?.map(r => r.status === 'found' && !shown.has(r.id) ? { id: r.id, status: 'omitted' } : r);
    for (let index = 0; index < shownEntities.length; index++) {
        const proposed = [...shownEntities];
        proposed[index] = detailedEntities[index];
        if (byteLength(JSON.stringify(candidate(proposed, [], finalResults))) <= responseBudget)
            shownEntities[index] = detailedEntities[index];
    }
    const keptConflicts = [];
    const noConflictBytes = byteLength(JSON.stringify(candidate(shownEntities, [], finalResults)));
    const oneEmptyConflictBytes = byteLength(JSON.stringify(candidate(shownEntities, [''], finalResults)));
    const conflictKeyBytes = oneEmptyConflictBytes - noConflictBytes - byteLength(JSON.stringify(''));
    let conflictBytes = noConflictBytes;
    for (const conflict of result.conflicts) {
        const itemBytes = byteLength(JSON.stringify(conflict));
        const nextBytes = conflictBytes + itemBytes + (keptConflicts.length === 0 ? conflictKeyBytes : 1);
        if (nextBytes > responseBudget)
            break;
        keptConflicts.push(conflict);
        conflictBytes = nextBytes;
    }
    const conflictsDropped = keptConflicts.length < result.conflicts.length;
    const anyContentTruncated = shownEntities.some((e) => e.truncated !== undefined);
    const envelope = {
        data_notice: MEMORY_DATA_NOTICE,
        entities: shownEntities,
        conflicts: keptConflicts,
        retrieval: result.retrieval,
    };
    if (result.results) {
        envelope.results = finalResults;
    }
    if (anyContentTruncated || entitiesDropped || conflictsDropped)
        envelope.truncated = true;
    if (entitiesDropped)
        envelope.entities_omitted = { shown: shownCount, total: totalEntities };
    if (conflictsDropped)
        envelope.conflicts_omitted = { shown: keptConflicts.length, total: result.conflicts.length };
    if (scope)
        envelope.scope = scope;
    if (byteLength(JSON.stringify(agentRecallEnvelope(envelope))) > RESPONSE_WIRE_MAX_BYTES) {
        throw new Error('Recall response metadata exceeds the 32 KiB limit; narrow the request before retrying.');
    }
    return envelope;
}
export function agentRecallEnvelope(r) {
    return {
        data_notice: r.data_notice,
        entities: r.entities,
        ...(r.results ? { results: r.results } : {}),
        retrieval: r.retrieval,
        ...(r.conflicts.length > 0 ? { conflicts: r.conflicts } : {}),
        ...(r.truncated ? { truncated: r.truncated } : {}),
        ...(r.entities_omitted ? { entities_omitted: r.entities_omitted } : {}),
        ...(r.conflicts_omitted ? { conflicts_omitted: r.conflicts_omitted } : {}),
        ...(r.scope ? { scope: r.scope } : {}),
    };
}
//# sourceMappingURL=recall-agent-view.js.map