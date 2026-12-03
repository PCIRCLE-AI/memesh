import { NOISE_TYPES } from './analytics.js';
import { NOISE_TYPES as LIFECYCLE_COMPRESSED_TYPES } from './lifecycle.js';
import { COMPACTABLE_TYPES as DREAMER_COMPACTED_TYPES } from './dreamer.js';
import { unmarkedCompressedCommits } from './compression-ledger.js';
import { redactMemoryText } from './paths.js';
import { stripControlChars } from './work-topology.js';
import { projectScopeFilter } from './project-scope.js';
const AUTO_TYPES = [...NOISE_TYPES, 'workflow_checkpoint'];
const SESSION_TYPES = ['session_keypoint', 'session-insight'];
const COMPRESSED_TYPE_LIST = [...new Set([...LIFECYCLE_COMPRESSED_TYPES, ...DREAMER_COMPACTED_TYPES])]
    .filter((t) => t !== 'weekly-summary' && t !== 'weekly_summary')
    .map((t) => `'${t.replace(/'/g, "''")}'`).join(',');
function countedSql(alias) {
    return `(${alias}.type != 'weekly-summary' AND (${alias}.status = 'active' OR (${alias}.status = 'archived'
    AND ${alias}.type IN (${COMPRESSED_TYPE_LIST})
    AND json_type(CASE WHEN json_valid(${alias}.metadata) THEN ${alias}.metadata ELSE '{}' END, '$.compacted_into') = 'integer')))`;
}
const LEARNING_TYPES = ['lesson_learned', 'mistake', 'bug_fix', 'lesson'];
function recordedTopics(db, scope, kinds, limit, useErrorObservation = false) {
    const visible = projectScopeFilter(scope);
    const errorObservation = useErrorObservation ? `, (
    SELECT substr(o.content, 8) FROM observations o
    WHERE o.entity_id = e.id AND o.content GLOB 'Error: ?*'
    ORDER BY o.id LIMIT 1
  )` : '';
    const rows = db.prepare(`
    WITH subjects AS (
      SELECT e.id, coalesce(nullif(trim(e.title), '')${errorObservation}, '') AS topic
      FROM entities e
      WHERE e.status = 'active' AND e.type IN (${kinds.map(() => '?').join(',')})
        ${visible.sql}
        AND json_extract(CASE WHEN json_valid(e.metadata) THEN e.metadata ELSE '{}' END, '$.trust') IS NOT 'untrusted'
    )
    SELECT topic, COUNT(*) AS count, MAX(id) AS memoryId FROM subjects
    WHERE trim(topic) <> ''
    GROUP BY topic ORDER BY count DESC, memoryId DESC LIMIT ?
  `).all(...kinds, ...visible.params, limit);
    return rows.flatMap((row) => {
        const text = stripControlChars(redactMemoryText(row.topic)).replace(/\s+/g, ' ').trim();
        if (!text || !text.replace(/\*\*\*REDACTED\*\*\*/g, '').trim())
            return [];
        const characters = Array.from(text);
        const topic = characters.length > 160 ? characters.slice(0, 159).join('') + '…' : text;
        return [{ ...row, topic }];
    });
}
export function computePatterns(db, categories, topicScope = null) {
    const allCategories = !categories || categories.length === 0;
    let hourDistribution = [];
    let dayDistribution = [];
    if (allCategories || categories.includes('workSchedule')) {
        hourDistribution = db.prepare(`
      SELECT CAST(strftime('%H', created_at, 'localtime') AS INTEGER) as hour, COUNT(*) as count
      FROM entities e WHERE ${countedSql('e')}
      GROUP BY hour ORDER BY hour
    `).all();
        dayDistribution = db.prepare(`
      SELECT CAST(strftime('%w', created_at, 'localtime') AS INTEGER) as dayNum,
        COUNT(*) as count
      FROM entities e WHERE ${countedSql('e')} GROUP BY dayNum ORDER BY dayNum
    `).all();
    }
    let focusAreas = [];
    if (allCategories || categories.includes('focusAreas')) {
        focusAreas = db.prepare(`
      SELECT type, COUNT(*) as count FROM entities
      WHERE status = 'active' AND type NOT IN (${AUTO_TYPES.map(() => '?').join(',')})
      GROUP BY type ORDER BY count DESC LIMIT 10
    `).all(...AUTO_TYPES);
    }
    let commitsPerSession = 0;
    let totalSessions = 0;
    let totalCommits = 0;
    if (allCategories || categories.includes('workflow')) {
        totalCommits = db.prepare(`SELECT COUNT(*) as c FROM entities e WHERE e.type = 'commit' AND ${countedSql('e')}`).get().c + unmarkedCompressedCommits(db);
        const sessionTypes = SESSION_TYPES.map(() => '?').join(',');
        totalSessions = db.prepare(`
      SELECT
        (SELECT COUNT(DISTINCT t.tag) FROM tags t JOIN entities e ON e.id = t.entity_id
          WHERE ${countedSql('e')} AND e.type IN (${sessionTypes}) AND t.tag LIKE 'session:%')
        +
        (SELECT COUNT(*) FROM entities e
          WHERE ${countedSql('e')} AND e.type IN (${sessionTypes})
            AND NOT EXISTS (SELECT 1 FROM tags t WHERE t.entity_id = e.id AND t.tag LIKE 'session:%'))
        AS c
    `).get(...SESSION_TYPES, ...SESSION_TYPES).c;
        commitsPerSession = totalSessions > 0 ? Math.round((totalCommits / totalSessions) * 10) / 10 : 0;
    }
    const strengths = allCategories || categories.includes('strengths')
        ? recordedTopics(db, topicScope, ['decision'], 5)
        : [];
    const learningAreas = allCategories || categories.includes('learningAreas')
        ? recordedTopics(db, topicScope, LEARNING_TYPES, 10, true)
        : [];
    return {
        workSchedule: { hourDistribution, dayDistribution },
        focusAreas,
        workflow: { commitsPerSession, totalSessions, totalCommits },
        strengths,
        learningAreas,
    };
}
//# sourceMappingURL=patterns.js.map