// =============================================================================
// User Patterns — shared computation for MCP + HTTP transports
// Extracted to eliminate duplication between handlers.ts and http/server.ts
// =============================================================================

import type { MemeshDatabase } from '../storage/sqlite.js';
import { NOISE_TYPES } from './analytics.js';
import { NOISE_TYPES as LIFECYCLE_COMPRESSED_TYPES } from './lifecycle.js';
import { COMPACTABLE_TYPES as DREAMER_COMPACTED_TYPES } from './dreamer.js';
import { unmarkedCompressedCommits } from './compression-ledger.js';
import { redactMemoryText } from './paths.js';
import { stripControlChars } from './work-topology.js';
import { projectScopeFilter, type ProjectScope } from './project-scope.js';

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

type PatternTopic = {
  topic: string;
  count: number;
  memoryId: number;
};

export interface PatternsResult {
  workSchedule: {
    hourDistribution: Array<{ hour: number; count: number }>;
    // dayNum is SQLite strftime('%w'): 0 = Sunday … 6 = Saturday. The row
    // used to also carry an English day NAME baked in by a SQL CASE WHEN;
    // that made every consumer render English regardless of UI language.
    // Names are presentation — each transport localises dayNum itself.
    dayDistribution: Array<{ dayNum: number; count: number }>;
  };
  focusAreas: Array<{ type: string; count: number }>;
  workflow: {
    commitsPerSession: number;
    totalSessions: number;
    totalCommits: number;
  };
  strengths: PatternTopic[];
  learningAreas: PatternTopic[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Records the hooks write on their own (commits, session dumps, weekly
// roll-ups, the handoff): they say nothing about what the person works on.
const AUTO_TYPES = [...NOISE_TYPES, 'workflow_checkpoint'];
const SESSION_TYPES = ['session_keypoint', 'session-insight'];

/**
 * Which records count as work that happened. A forgotten memory does not. But
 * archiving also happens without the person asking: lifecycle compression
 * (`compressWeeklyNoise`, run daily) and the dreamer both archive old commits
 * and session records, and both leave `metadata.compacted_into` on each row
 * they archive; the types either may archive are read from each one's own set.
 * `forget` leaves nothing, and remembering an archived record again removes
 * the marker. So an archived record of those types counts exactly when it
 * carries that marker; a record forgotten before its week was compressed was
 * never marked and never counts. Weekly summaries never count: their time is
 * the moment of compression. Known limits: rows compressed before the marker
 * existed were marked once, by `backfillCompressionMarkers`, where a weekly
 * summary's counts account for every archived row of that week and type; for
 * a week it could not mark, the commits its summary declared still count in
 * `totalCommits` (`unmarkedCompressedCommits`) but not in hours, days or
 * sessions, and in data an older version wrote, a record compressed, remembered
 * again and then forgotten looks compressed and still counts.
 */
const COMPRESSED_TYPE_LIST = [...new Set([...LIFECYCLE_COMPRESSED_TYPES, ...DREAMER_COMPACTED_TYPES])]
  .filter((t) => t !== 'weekly-summary' && t !== 'weekly_summary')
  .map((t) => `'${t.replace(/'/g, "''")}'`).join(',');
function countedSql(alias: string): string {
  return `(${alias}.type != 'weekly-summary' AND (${alias}.status = 'active' OR (${alias}.status = 'archived'
    AND ${alias}.type IN (${COMPRESSED_TYPE_LIST})
    AND json_type(CASE WHEN json_valid(${alias}.metadata) THEN ${alias}.metadata ELSE '{}' END, '$.compacted_into') = 'integer')))`;
}
const LEARNING_TYPES = ['lesson_learned', 'mistake', 'bug_fix', 'lesson'];

function recordedTopics(db: MemeshDatabase, scope: ProjectScope, kinds: string[], limit: number, useErrorObservation = false): PatternTopic[] {
  const visible = projectScopeFilter(scope);
  // Explicit learn stores the subject in an Error observation, including in older databases.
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
  `).all(...kinds, ...visible.params, limit) as PatternTopic[];

  return rows.flatMap((row) => {
    const text = stripControlChars(redactMemoryText(row.topic)).replace(/\s+/g, ' ').trim();
    if (!text || !text.replace(/\*\*\*REDACTED\*\*\*/g, '').trim()) return [];
    const characters = Array.from(text);
    const topic = characters.length > 160 ? characters.slice(0, 159).join('') + '…' : text;
    return [{ ...row, topic }];
  });
}

// ---------------------------------------------------------------------------
// computePatterns — all SQL queries in one place
// ---------------------------------------------------------------------------

export function computePatterns(db: MemeshDatabase, categories?: string[], topicScope: ProjectScope = null): PatternsResult {
  const allCategories = !categories || categories.length === 0;

  // --- Work Schedule ---
  let hourDistribution: Array<{ hour: number; count: number }> = [];
  let dayDistribution: Array<{ dayNum: number; count: number }> = [];

  if (allCategories || categories!.includes('workSchedule')) {
    hourDistribution = db.prepare(`
      SELECT CAST(strftime('%H', created_at, 'localtime') AS INTEGER) as hour, COUNT(*) as count
      FROM entities e WHERE ${countedSql('e')}
      GROUP BY hour ORDER BY hour
    `).all() as Array<{ hour: number; count: number }>;

    dayDistribution = db.prepare(`
      SELECT CAST(strftime('%w', created_at, 'localtime') AS INTEGER) as dayNum,
        COUNT(*) as count
      FROM entities e WHERE ${countedSql('e')} GROUP BY dayNum ORDER BY dayNum
    `).all() as Array<{ dayNum: number; count: number }>;
  }

  // --- Focus Areas ---
  let focusAreas: Array<{ type: string; count: number }> = [];

  if (allCategories || categories!.includes('focusAreas')) {
    focusAreas = db.prepare(`
      SELECT type, COUNT(*) as count FROM entities
      WHERE status = 'active' AND type NOT IN (${AUTO_TYPES.map(() => '?').join(',')})
      GROUP BY type ORDER BY count DESC LIMIT 10
    `).all(...AUTO_TYPES) as Array<{ type: string; count: number }>;
  }

  // --- Workflow ---
  let commitsPerSession = 0;
  let totalSessions = 0;
  let totalCommits = 0;

  if (allCategories || categories!.includes('workflow')) {
    totalCommits = (db.prepare(
      `SELECT COUNT(*) as c FROM entities e WHERE e.type = 'commit' AND ${countedSql('e')}`
    ).get() as { c: number }).c + unmarkedCompressedCommits(db);
    // One conversation writes up to three session records, all tagged with the
    // same `session:<id>`: count the ids, and a record with no such tag as one.
    const sessionTypes = SESSION_TYPES.map(() => '?').join(',');
    totalSessions = (db.prepare(`
      SELECT
        (SELECT COUNT(DISTINCT t.tag) FROM tags t JOIN entities e ON e.id = t.entity_id
          WHERE ${countedSql('e')} AND e.type IN (${sessionTypes}) AND t.tag LIKE 'session:%')
        +
        (SELECT COUNT(*) FROM entities e
          WHERE ${countedSql('e')} AND e.type IN (${sessionTypes})
            AND NOT EXISTS (SELECT 1 FROM tags t WHERE t.entity_id = e.id AND t.tag LIKE 'session:%'))
        AS c
    `).get(...SESSION_TYPES, ...SESSION_TYPES) as { c: number }).c;
    commitsPerSession = totalSessions > 0 ? Math.round((totalCommits / totalSessions) * 10) / 10 : 0;
  }

  const strengths = allCategories || categories!.includes('strengths')
    ? recordedTopics(db, topicScope, ['decision'], 5)
    : [];
  const learningAreas = allCategories || categories!.includes('learningAreas')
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
