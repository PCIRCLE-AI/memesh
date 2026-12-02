// =============================================================================
// Core Types — zero external dependencies
// Imported by: core/operations, transports/mcp, transports/http, transports/cli
// =============================================================================

// --- Entity Model ---

// --- Centralized union types ---
// Promoted from inline string-literal unions to named exports so all
// call sites share one source of truth. Schemas in src/transports/
// continue to declare their own `z.enum([...])` runtime validators —
// these TS-only types do not affect Zod validation.

/**
 * Relation types the code BRANCHES ON, and what each one does.
 *
 * A relation type is otherwise a free string: `createRelation()` accepts
 * anything and most types are inert labels. These two are not. They change what
 * MeMesh does, and one of them destroys something:
 *
 *   - `supersedes` archives the target entity, immediately, on write.
 *   - `contradicts` makes both entities surface as a conflict on every recall.
 *
 * Neither was named anywhere the caller could see. The MCP `remember` schema —
 * the ONLY description a model reads at run time — offered `"implements"` and
 * `"related-to"` as its examples, and both of those are inert. So the two types
 * with consequences were undiscoverable, while the two advertised ones did
 * nothing: `findConflicts()` ran on every single recall and could only ever
 * return `[]`, which every transport renders as "no conflicts" — a checked-and-
 * clean answer to a question nothing could ever answer. And `supersedes`, which
 * archives an entity, was reachable only by guessing the word.
 *
 * This map is the single source of truth. `tests/relation-types-documented.test.ts`
 * fails if the code branches on a relation type that is not listed here, and if
 * a type listed here is missing from the schema description the model reads.
 * Add a behavioural relation type without documenting it and the suite goes red.
 */
export const BEHAVIOURAL_RELATION_TYPES = {
  supersedes:
    'archives the target entity — use it when this memory replaces an older one',
  contradicts:
    'flags both memories as a conflict every time either is recalled — use it when two memories cannot both be true',
} as const;

export type BehaviouralRelationType = keyof typeof BEHAVIOURAL_RELATION_TYPES;

/**
 * The tag every capture hook attaches to what it writes.
 *
 * This is the only honest answer to "did automation produce this memory".
 * `memesh doctor`'s hook-activity row used to answer it from entity TYPE, and
 * one of the types it counted — `lesson_learned` — is what `memesh learn`
 * writes, which a user types by hand. So a fresh HOME with no `.claude`
 * directory reported "auto-capture loop is alive" after one manual command.
 *
 * `tests/auto-capture-provenance.test.ts` fails if a capture hook stops
 * writing it, or if doctor stops counting it.
 */
export const AUTO_CAPTURE_TAG = 'source:auto-capture';

/**
 * The namespaces, as a runtime list.
 *
 * `Namespace` is erased at compile time, so every place that had to REJECT a
 * bad value kept its own copy of the strings — the CLI had one, the Zod
 * schemas have one each. That is fine until one copy is missed, which is
 * exactly what happened: `ImportSchema` validated `namespace` as
 * `z.string().max(50)` while `RememberSchema` used the enum, and once an
 * explicit namespace began MOVING entities that already exist, the loose one
 * became a way to relocate memories into a scope nothing queries.
 */
export const NAMESPACES = ['personal', 'team', 'global'] as const;

export type Namespace = (typeof NAMESPACES)[number];
export type MergeStrategy = 'skip' | 'overwrite' | 'append';
export type LessonSeverity = 'critical' | 'major' | 'minor';
export type EntityStatus = 'active' | 'archived';

export interface Entity {
  id: number;
  name: string;
  /**
   * Human-readable display string, distinct from `name` (the machine
   * dedup/append key). Absent on rows written before this field existed
   * and not yet backfilled — display code falls back to
   * pickBestObservation() then typeLabel+date, never to `name`.
   */
  title?: string | null;
  type: string;
  created_at: string;
  metadata?: Record<string, unknown>;
  observations: string[];
  tags: string[];
  relations?: Relation[];
  /**
   * How many of this memory's relations to an archived memory a recall left
   * out (a `supersedes` link is always shown). Present only when above 0; a
   * recall with `include_archived` shows them. Relations to another project's
   * memories are not counted: those read as if they did not exist.
   */
  archived_relations_omitted?: number;
  archived?: boolean;
  /**
   * How FTS recall matched this entity. Absent on non-recall reads.
   */
  match?: { source: 'keyword'; relevance: number };
  access_count?: number;
  last_accessed_at?: string;
  /** Citation accounting, written by the Stop hook and read by
   *  `rankEntities`'s impact factor. Optional because catalogue reads
   *  (`listByType`, exports) do not hydrate them. */
  recall_hits?: number;
  recall_misses?: number;
  confidence?: number;
  // Temporal validity (`valid_from` / `valid_until`) was removed in
  // 2026-05; the columns remain in the SQLite schema but no code path
  // reads or writes them. See Dashboard-v3 SDD plan G2 for the cut
  // rationale.
  // `namespace` is non-optional on the read side: the DB column has
  // `DEFAULT 'personal'` and getEntity / search always coerce missing
  // values to 'personal', so callers should not need a `?? 'personal'`
  // dance. Producers that want to opt out of namespacing on write use
  // the optional field on RememberInput instead.
  namespace: 'personal' | 'team' | 'global' | string;
}

export interface Relation {
  from: string;
  to: string;
  type: string;
  // Relation-level `metadata` was removed in 2026-05; the column
  // remains in SQLite but no code path uses it. See SDD plan G3.
}

// --- Input Types ---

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
  /**
   * A default recall's scope, under every other filter: a project tag (or
   * several, one per id the repository was written under) means that project's
   * memories; null (no bound project) adds none. Either way also memories with
   * no project, global ones and the decisions, lessons and preferences of any
   * project.
   * Internal, not a public parameter. Ignored when `tag` is given.
   */
  projectScope?: ProjectScope;
  /**
   * Narrow the relations a result shows, as recall does: a far end in another
   * project is left out (when the search is limited to a project), an archived
   * one unless `includeArchived` or the link is `supersedes`, and one outside
   * `namespace`. Set by recall, the surface an agent reads.
   */
  scopeRelations?: boolean;
  limit?: number;
  includeArchived?: boolean;
  namespace?: string;  // filter by namespace; omit to search all namespaces
  /**
   * Whether this read counts as a use of the memories it returns.
   *
   * Default true: a recall IS a use, and `access_count` /
   * `last_accessed_at` are 20% of the ranking. False for reads that are
   * ABOUT the memories rather than uses of them — `export` is the one that
   * had to be corrected, because taking a backup re-ranked up to a thousand
   * memories toward the top and stamped them all as freshly used on the day
   * the backup ran. `listByType` already made the same distinction by
   * simply not calling trackAccess; this is the switch for the paths that
   * share a query with real recalls.
   */
  countAsAccess?: boolean;
}

// --- Operation Input Types (what transports pass to core) ---

export interface RememberInput {
  /** Required unless `note` is given, in which case it is derived. */
  name?: string;
  /** New named memories require a type; an existing name inherits its type when omitted. */
  type?: string;
  /**
   * Free text (#324). The server derives `title` (first line),
   * `observations` (the remaining paragraphs) and, when `name` is absent,
   * `name` (slug of the title + a digest of the text, so the same text is
   * idempotent). Mutually exclusive with `title` and `observations`.
   */
  note?: string;
  /**
   * Rewrite instead of append (#324): the existing observations (and tags,
   * when `tags` is given; the title, when `title` or `note` is given) are
   * replaced, and what was there moves to `metadata.replaced_history` with
   * the time it was replaced. Without it, a same-name call appends.
   */
  replace?: boolean;
  /** Internal edit path: changing text is not another confirmation of its accuracy. */
  reinforceConfidence?: boolean;
  /** Optional human-readable display string. Auto-capture hooks generate
   *  one heuristically; a deliberate `remember` call may supply its own. */
  title?: string;
  observations?: string[];
  /** A decision's reason AND what would make it stop holding; stored as the
   *  observation `Why: <text>`. Required to create (or `replace`) a memory of
   *  a decision type, unless an observation already starts with `Why: `. */
  why?: string;
  tags?: string[];
  relations?: Array<{ to: string; type: string }>;
  namespace?: string;  // 'personal' | 'team' | 'global' (default: 'personal')
  // Internal-only metadata override. Not exposed in transport schemas so a
  // caller cannot self-assert trust.
  trustOverride?: 'trusted' | 'untrusted';
  provenanceOverride?: Record<string, unknown>;
  // Which host/surface wrote this memory — 'claude-code', 'codex', 'cli',
  // 'http', an MCP client's self-declared name. Set by the TRANSPORT, never
  // by the model: it is deliberately absent from the tool schemas, because a
  // provenance field the writer can spoof is not provenance. Stored as
  // metadata.provenance.source_host so it survives federation (phase 03
  // stamps ingested entities the same way).
  sourceHost?: string;
  // Transport-set, never model-set: the project the session is bound to. The
  // memory is tagged with it, and a name filed elsewhere is refused. An
  // inferred project preserves an existing unfiled memory on append.
  project?: string | null;
  /** Transport-only: project was inferred, so an append to an existing unfiled memory keeps it unfiled. */
  projectIsDefault?: boolean;
  // Transport-set (#511): the caller's own project id (`<name>~<hash>`). A
  // `project:<name>` tag naming it by its plain name is stored as the id.
  currentProject?: string;
  // Transport-set: every id the write's checkout is filed under (getProjectIds),
  // when `project` is that checkout's. A memory it stored under an earlier id is
  // added to where it is, not refused (memory-mutation.ts).
  projectIds?: readonly string[];
}

export interface RecallInput {
  ids?: number[];
  query?: string;
  tag?: string;
  limit?: number;
  include_archived?: boolean;
  namespace?: string;       // filter by namespace; omit to search all namespaces
  cross_project?: boolean;  // search across all project tags (default: false)
  // Transport-set, never model-set: the scope a call that names no tag gets
  // (see SearchOptions.projectScope). Ignored with `tag` or `cross_project`.
  projectScope?: ProjectScope;
}

export interface ForgetInput {
  name: string;
  observation?: string;
  /** Host-bound scope; omitted only by existing unbound administrative callers. */
  project?: string | null;
  projectIds?: readonly string[];
}

// --- Operation Result Types (what core returns to transports) ---

export interface RememberResult {
  stored: boolean;
  entityId: number;
  name: string;
  /**
   * The title the row HOLDS after this call, read back from the database —
   * not the one the call asked for, and not the one `derived` says the text
   * would have produced.
   *
   * It was optional, and absent meant "this call passed no title" — which is
   * the one case a caller most needs answered, because the memory keeps the
   * title it already had. `null` is a real answer (a memory with no title);
   * absence was not an answer at all.
   */
  title: string | null;
  type: string;
  observations: number;
  tags: number;
  relations: number;
  superseded?: string[];
  relationErrors?: string[];
  /** #511: a plain-name project tag for the caller's own project, stored as its id. */
  retagged?: { from: string; to: string };
  /**
   * The relations that were actually created, not the ones that were asked for.
   *
   * `relations` is only a count and `relationErrors` is only messages, so a
   * caller wanting to report "this memory now contradicts X" had to reconstruct
   * the successful set by subtracting one from the other — and the CLI got that
   * wrong, announcing `conflicts stated: <target>` for a target whose relation
   * had failed in the same call. A caller should not have to do arithmetic to
   * find out what happened.
   */
  relationsCreated?: Array<{ to: string; type: string }>;
  /**
   * Set only when this call MOVED a memory that already existed between
   * namespaces, naming the scope it came from.
   *
   * A move is a real relocation — the memory drops out of every scoped view it
   * used to appear in — and it was invisible: the result said `stored: true`
   * and nothing else, no backup is taken, and the row is overwritten in place.
   * The entity keeps its id, so its FTS row is untouched; what changes is
   * where it can be found. Pairs with `metadata.previous_namespace`,
   * which makes the move undoable from the row itself.
   */
  movedFromNamespace?: string;
  /**
   * `replace: true` only: true when an existing memory was rewritten (its
   * previous content is now the newest `metadata.replaced_history` entry),
   * false when there was nothing to replace and the memory was created.
   */
  replaced?: boolean;
  /**
   * `note` only: the shape the server derived from the text, echoed so a
   * caller can correct it in one more call (`replace: true` with a better
   * `title` and the observations to keep: a replace carrying neither
   * `observations` nor `note` is refused, because it would empty the memory).
   */
  derived?: { name: string; type: string; title: string; observations: string[] };
}

export interface ForgetResult {
  // Entity-level archive
  archived?: boolean;
  name?: string;
  message?: string;
  // Observation-level removal
  observation_removed?: boolean;
  observation?: string;
  remaining_observations?: number;
  /** Observation-level only: did the ENTITY exist? Distinguishes "no such
   *  entity" from "that text matched no observation". */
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
  /**
   * True when the graph holds more memories than `limit` let through, so the
   * bundle is a subset and a restore from it will be incomplete. Without it
   * the only signal was `entity_count`, which a caller cannot tell from a
   * graph that happens to be exactly that size — and a backup that is
   * silently short is the one failure a backup must not have.
   *
   * Optional because this type doubles as the BUNDLE format that `import`
   * reads, and a bundle written before this release does not carry it.
   * `exportMemories` always sets it.
   */
  truncated?: boolean;
  entities: Array<{
    name: string;
    type: string;
    /** The human-readable headline. `null` for an untitled entity — absent
     *  in bundles written before titles existed, which import must tolerate. */
    title?: string | null;
    namespace: string;
    /**
     * When the memory was first recorded, in the column's own format.
     *
     * Without it a restore stamped every memory with the day of the restore,
     * which is not a detail: `created_at` drives recency in ranking, the
     * dreamer's weekly clustering, `memesh why`, and every "what was I doing
     * then" question. A backup that flattens the timeline is not a backup.
     * Optional, because bundles written before this field exist.
     */
    created_at?: string;
    /**
     * `archived` for a memory the user has forgotten but not deleted.
     * Absent means active. Export used to skip archived rows entirely, so
     * `memesh forget` followed by a restore brought the memory back to life.
     */
    status?: string;
    /**
     * Everything memesh knows about the memory that is not its text:
     * provenance, `signal_score`, `task_state`, the demo marker. Import
     * filters this through an ALLOW-list — only a purely descriptive key
     * ever comes from the bundle; `trust`/`provenance` are always rebuilt,
     * and every behaviour-changing key (`guard`, `demo`, `task_state`,
     * `pin`, ranking/dreamer state) is refused by default — see
     * `IMPORTABLE_METADATA_KEYS`/`AUTHORITY_METADATA_KEYS` in
     * `buildImportedMetadata` (serializer.ts).
     */
    metadata?: Record<string, unknown>;
    observations: string[];
    tags: string[];
    relations: Array<{ to: string; type: string }>;
  }>;
}

export interface ImportInput {
  data: ExportResult;
  namespace?: string;       // override namespace for all imported entities
  merge_strategy: MergeStrategy;
  /**
   * Default false: a local entity that is archived (forgotten) stays archived
   * and untouched when the bundle names it, under `append` and `overwrite`.
   * true brings it back to active and merges/overwrites it like any other;
   * it requires `append` or `overwrite` and is refused with `skip`.
   */
  restore_archived?: boolean;
}

export interface ImportResult {
  imported: number;
  /** Of `imported`, how many REPLACED an entity that already existed
   *  (merge_strategy 'overwrite' hitting a name already in the graph) —
   *  destructive, versus a genuinely new entity created from nothing. */
  overwritten: number;
  skipped: number;
  appended: number;
  /** Archived local entities the bundle named and the import left archived
   *  and untouched (any strategy, without `restore_archived`). */
  kept_archived: number;
  /** Archived local entities made active again by `restore_archived`. Under
   *  `append` / `overwrite` they are also counted in `appended` / `imported`. */
  restored: number;
  /** Of `imported`, how many were stamped trusted (CLI `--trust` or a
   *  verified own backup). */
  trusted: number;
  /** New rows the bundle itself marked archived. They stay untrusted until a
   * later explicit restore/import changes their trust. */
  archived_imported: number;
  /** Bounded counts of bundle metadata the import intentionally did not use. */
  dropped_metadata: { not_importable: number; invalid: number; existing_entity: number };
  errors: string[];
  /**
   * Relations whose target is in neither the bundle nor the graph, as
   * `from -type-> to`. Real information loss, so it is reported — but not an
   * error: every filtered or `--limit`-truncated bundle has them, and
   * counting them as errors made a correct restore exit 1.
   */
  skipped_relations: string[];
}

export interface LearnInput {
  error: string;
  fix: string;
  root_cause?: string;
  prevention?: string;
  severity?: LessonSeverity;
  // Transport-set, never model-set — see RememberInput.sourceHost.
  sourceHost?: string;
  // Transport-set: the project the lesson belongs to. Omitted, the caller's
  // working directory decides (the CLI's own cwd).
  project?: string | null;
}

export interface LearnResult {
  learned: boolean;
  name: string;
  type: string;
}

// ---------------------------------------------------------------------------
// SQLite row types — replace `as any` casts on query results
// ---------------------------------------------------------------------------

export type EntityRow = {
  id: number;
  name: string;
  title: string | null;
  type: string;
  created_at: string;
  metadata: string | null;
  // Schema column is `TEXT NOT NULL DEFAULT 'active'`. Tightened to the
  // EntityStatus union so a future query that selects this column gets
  // a compile-time error if it tries to write or compare an
  // unrecognised value (e.g. typoed 'archive' instead of 'archived').
  status: EntityStatus;
  access_count: number;
  last_accessed_at: string | null;
  confidence: number;
  // Selected because `rankEntities` reads them. They were in the schema and
  // in the scorer but not in this row type, so the recall hydrator silently
  // returned `undefined` for both and `impactScore(0,0)` was a constant.
  recall_hits: number;
  recall_misses: number;
  // valid_from / valid_until columns retained in SQLite schema for
  // back-compat with older databases but are no longer read or written
  // (SDD G2 cut, 2026-05). Do not add them back here without also
  // restoring the SELECT clauses in knowledge-graph.ts.
  namespace: string;
};

// ObservationRow / TagRow / RelationRow / FtsRow types lived here
// historically as aspirational shapes for SELECT-result casts but were
// never actually imported. Removed in 2026-05 (SDD G13 cleanup) so the
// canonical SQL row types stay close to the queries that produce them.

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
