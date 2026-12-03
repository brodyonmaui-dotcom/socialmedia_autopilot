/** Server-only loaders for /styles. */
import { AUTO_EDIT_MIN_QUEUE_MAX, getAutoEditMinQueue, getEditorRules, getStyle, getStyleLearn, rulesSentences, type RuleSentence, type StyleLearnState } from "@autopilot/media/src/auto-edit-store.js";
import type { EditStyle, StyleType } from "@autopilot/media/src/style.js";
import type { Pool } from "pg";
import { mediaLabel } from "../batches/pg-store.js";
import { listSounds } from "../studio/sounds.js";

export interface ExampleCandidate {
  mediaId: string;
  label: string;
  durationS: number | null;
  hasPoster: boolean;
}

export interface StylesData {
  style: EditStyle;
  sounds: Array<{ id: string; name: string }>;
  learn: StyleLearnState | null;
  candidates: ExampleCandidate[];
  topUp: number;
  topUpMax: number;
  aiAvailable: boolean;
  /** F31 "What the editor has learned": the type's rules and notes as plain sentences (each removable). */
  learned: RuleSentence[];
}

/** Finished uploaded videos the creator could point at as "this is the look I want" (never raw takes). */
export async function loadExampleCandidates(pool: Pool): Promise<ExampleCandidate[]> {
  const { rows } = await pool.query(
    `select id, source_path, duration_s, poster_key from media
      where role = 'final' and status <> 'archived' and coalesce(r2_key, '') <> '' and lifecycle in ('new','ready','posted','used','scheduled')
      order by created_at desc, id desc limit 40`,
  );
  return rows.map((r: { id: string; source_path: string | null; duration_s: string | number | null; poster_key: string | null }) => {
    const d = r.duration_s == null ? null : Number(r.duration_s);
    return { mediaId: String(r.id), label: mediaLabel(r.source_path, String(r.id)), durationS: d != null && Number.isFinite(d) ? d : null, hasPoster: !!r.poster_key };
  });
}

export async function loadStyles(pool: Pool, type: StyleType, env: NodeJS.ProcessEnv = process.env): Promise<StylesData> {
  const [style, sounds, learn, candidates, topUp, rules] = await Promise.all([
    getStyle(pool, type),
    listSounds(pool),
    getStyleLearn(pool, type),
    loadExampleCandidates(pool).catch(() => [] as ExampleCandidate[]),
    getAutoEditMinQueue(pool),
    getEditorRules(pool, type),
  ]);
  return {
    style,
    sounds: sounds.map((s) => ({ id: s.id, name: s.name })),
    learn,
    candidates,
    topUp,
    topUpMax: AUTO_EDIT_MIN_QUEUE_MAX,
    aiAvailable: Boolean(env.ANTHROPIC_API_KEY?.trim()),
    learned: rulesSentences(rules),
  };
}
