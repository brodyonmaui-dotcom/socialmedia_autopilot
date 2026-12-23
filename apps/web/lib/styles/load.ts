/** Server-only loaders for /styles. */
import { getCloudNotes, getCloudRules, type CloudNote, type CloudRule } from "@autopilot/media/src/cloud-memory.js";
import {
  AUTO_EDIT_MIN_QUEUE_MAX,
  getAllTemplateOptions,
  getAutoEditDaily,
  getAutoEditMinQueue,
  getEditorRules,
  getGymSplit,
  getStyle,
  getStyleLearn,
  getTalkingStyle,
  getTemplateLearn,
  listExamples,
  rulesSentences,
  type ExampleItem,
  type RuleSentence,
  type StyleLearnState,
  type TemplateLearnState,
} from "@autopilot/media/src/auto-edit-store.js";
import { GYM_TEMPLATES, type AutoEditDaily, type GymSplit, type GymTemplate, type TalkingStyle, type TalkingType, type TemplateOptions } from "@autopilot/media/src/template-settings.js";
import type { EditStyle, StyleType } from "@autopilot/media/src/style.js";
import type { Pool } from "pg";
import { mediaLabel } from "../batches/pg-store.js";
import { listSounds } from "../sounds/sounds.js";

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

/** What a template's "Learn from examples" panel shows: the marked examples and where the last learning is. */
export interface TemplateLearnData {
  examples: ExampleItem[];
  learn: TemplateLearnState | null;
}

export interface GymTemplatesData {
  options: Record<GymTemplate, TemplateOptions>;
  split: GymSplit;
  learn: Record<GymTemplate, TemplateLearnData>;
}

/** Workout tab (F33): the three templates' options, My split, and each template's examples + learning. */
export async function loadGymTemplates(pool: Pool): Promise<GymTemplatesData> {
  const [options, split, learned] = await Promise.all([
    getAllTemplateOptions(pool),
    getGymSplit(pool),
    Promise.all(GYM_TEMPLATES.map(async (t) => [t, { examples: await listExamples(pool, t), learn: await getTemplateLearn(pool, t) }] as const)),
  ]);
  return { options, split, learn: Object.fromEntries(learned) as Record<GymTemplate, TemplateLearnData> };
}

export interface TalkingData {
  style: TalkingStyle;
  learn: TemplateLearnData;
}

/** Yap / Trading tabs (F33): the talking style and the talking template's examples + learning. */
export async function loadTalking(pool: Pool, type: TalkingType): Promise<TalkingData> {
  const [style, examples, learn] = await Promise.all([getTalkingStyle(pool, type), listExamples(pool, "talking"), getTemplateLearn(pool, "talking")]);
  return { style, learn: { examples, learn } };
}

export interface DailyData {
  /** The short rules Claude follows, and the creator's words it hasn't sorted into rules yet. */
  claudeRules: CloudRule[];
  claudeNotes: CloudNote[];
  /** Claude edits in the cloud (then the app's own top-up is off). */
  claudeOn: boolean;
  daily: AutoEditDaily;
  topUp: number;
  topUpMax: number;
  sounds: Array<{ id: string; name: string }>;
}

/** Every tab: what the daily top-up makes, the min queue number and the sounds list. */
export async function loadDaily(pool: Pool): Promise<DailyData> {
  const [daily, topUp, sounds, claudeNotes, claude] = await Promise.all([getAutoEditDaily(pool), getAutoEditMinQueue(pool), listSounds(pool), getCloudNotes(pool), getCloudRules(pool)]);
  return { claudeNotes, claudeRules: claude.rules, claudeOn: !!process.env.EDITOR_API_TOKEN?.trim(), daily, topUp, topUpMax: AUTO_EDIT_MIN_QUEUE_MAX, sounds: sounds.map((s) => ({ id: s.id, name: s.name })) };
}
