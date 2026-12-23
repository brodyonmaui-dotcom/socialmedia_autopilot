"use server";

import { randomUUID } from "node:crypto";
import { addCloudNote, removeCloudNote, removeCloudRule } from "@autopilot/media/src/cloud-memory.js";
import { parseFeedbackInput } from "@autopilot/media/src/feedback.js";
import {
  acceptStyleProposal,
  acceptTemplateProposal,
  getTemplateLearn,
  requestTemplateLearn,
  setAutoEditDaily,
  setGymSplit,
  setTalkingStyle,
  setTemplateOptions,
  type TemplateLearnState,
  getAutoEditMinQueue,
  getStyle,
  getStyleLearn,
  previewAutoPick,
  queueAutoEdit,
  removeLearnedRule,
  requestStyleLearn,
  resetEditorRules,
  setAutoEditMinQueue,
  setStyle,
  AUTO_EDIT_MIN_QUEUE_MAX,
  type StyleLearnState,
} from "@autopilot/media/src/auto-edit-store.js";
import { isStyleType, styleDiff, type EditStyle, type StyleChange, type StyleType } from "@autopilot/media/src/style.js";
import { isGymTemplate, isLearnableTemplate, isTalkingType, type LearnableTemplate } from "@autopilot/media/src/template-settings.js";
import { placeSafe, refineStyle } from "@autopilot/research";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import { writeSettingsAudit } from "../../lib/settings/audit.js";
import { parseTopUp, STYLE_TYPE_LABEL, styleFromForm } from "../../lib/styles/form.js";
import { tabFromParam } from "../../lib/styles/templates.js";

/**
 * /styles actions (F27 A2). Every one needs a session. They change how edits LOOK (a style) or queue a preview edit that
 * waits in Review; nothing here schedules, approves or posts. Style saves and the top-up number write the acknowledged
 * settings audit row like every other setting.
 */
export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };
const FAILED = "Something went wrong. Nothing was changed. Try again.";
const here = (type: string, q: string) => `/styles?type=${type}&${q}`;

function changed(type: string) {
  revalidatePath("/styles");
  revalidatePath("/review");
  void type;
}

/** The sliders-and-toggles form (fields: type + the names in lib/styles/form.ts). Redirects back with a note. */
export async function saveStyleAction(fd: FormData): Promise<void> {
  await requireSession();
  const type = String(fd.get("type") ?? "");
  if (!isStyleType(type)) redirect("/styles");
  let q: string;
  try {
    const parsed = styleFromForm(type, (k) => (fd.has(k) ? String(fd.get(k)) : null));
    if (!parsed.ok) q = `error=${encodeURIComponent(parsed.error)}`;
    else {
      const pool = getPool();
      const saved = await setStyle(pool, type, parsed.style);
      if (!saved.ok) q = `error=${encodeURIComponent(saved.error)}`;
      else {
        if (saved.changes.length) await writeSettingsAudit(pool, `${STYLE_TYPE_LABEL[type]} edit style saved (${saved.changes.map((c) => c.label.toLowerCase()).join(", ")})`.slice(0, 280));
        q = `note=${encodeURIComponent(saved.changes.length ? "Saved. New edits use these settings." : "Nothing changed.")}`;
      }
    }
  } catch (err) {
    console.error(`styles save failed: ${(err as Error).name}`);
    q = `error=${encodeURIComponent(FAILED)}`;
  }
  changed(type);
  redirect(here(type, q));
}

/** Learn from examples: 1 to 5 uploaded videos. The worker measures them; poll with pollLearnAction. */
export async function requestLearnAction(type: string, mediaIds: string[]): Promise<Result> {
  await requireSession();
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  try {
    const r = await requestStyleLearn(getPool(), type, mediaIds.map(String).slice(0, 10));
    changed(type);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  } catch (err) {
    console.error(`styles learn failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

export async function pollLearnAction(type: string): Promise<StyleLearnState | null> {
  await requireSession();
  if (!isStyleType(type)) return null;
  try {
    return await getStyleLearn(getPool(), type);
  } catch {
    return null;
  }
}

/** "Use these": saves the learned proposal as the style. */
export async function acceptLearnAction(type: string): Promise<Result<{ changes: StyleChange[] }>> {
  await requireSession();
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  try {
    const pool = getPool();
    const r = await acceptStyleProposal(pool, type);
    if (!r.ok) return { ok: false, error: r.error };
    await writeSettingsAudit(pool, `${STYLE_TYPE_LABEL[type]} edit style learned from examples`);
    changed(type);
    return { ok: true, changes: r.changes };
  } catch (err) {
    console.error(`styles accept failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "Tell it what to change": proposes a style (nothing saved). With no ANTHROPIC_API_KEY it says so and changes nothing. */
export async function refineAction(type: string, instruction: string): Promise<Result<{ style: EditStyle; changes: StyleChange[]; note: string | null; changed: boolean }>> {
  await requireSession();
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  try {
    const pool = getPool();
    const current = await getStyle(pool, type);
    const r = await refineStyle(current, String(instruction ?? "").slice(0, 500), { apiKey: process.env.ANTHROPIC_API_KEY?.trim() || undefined, db: pool });
    return { ok: true, style: r.style, changes: r.changes, note: r.note, changed: r.changed };
  } catch (err) {
    console.error(`styles refine failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** Save a style the creator just reviewed (the refine proposal). setStyle re-checks every bound. */
export async function saveProposedAction(type: string, styleJson: string): Promise<Result<{ changes: StyleChange[] }>> {
  await requireSession();
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  try {
    const pool = getPool();
    const before = await getStyle(pool, type);
    const r = await setStyle(pool, type, JSON.parse(String(styleJson).slice(0, 8000)));
    if (!r.ok) return { ok: false, error: r.error };
    const changes = styleDiff(before, r.style);
    if (changes.length) await writeSettingsAudit(pool, `${STYLE_TYPE_LABEL[type]} edit style changed by instruction (${changes.map((c) => c.label.toLowerCase()).join(", ")})`.slice(0, 280));
    changed(type);
    return { ok: true, changes };
  } catch (err) {
    console.error(`styles save-proposed failed: ${(err as Error).name}`);
    return { ok: false, error: "That style couldn't be saved. Nothing was changed." };
  }
}

/** "Preview with my clips": one edit from the first matching auto-pick session, with the saved style. Waits in Review. */
export async function previewStyleAction(fd: FormData): Promise<void> {
  await requireSession();
  const type = String(fd.get("type") ?? "");
  if (!isStyleType(type)) redirect("/styles");
  let to: string;
  try {
    const pool = getPool();
    const { edits } = await previewAutoPick(pool, { timeZone: creatorZone().timeZone, limit: 10 });
    const pick = edits.find((e) => e.videoType === type);
    if (!pick) to = here(type, `error=${encodeURIComponent(`No unused ${STYLE_TYPE_LABEL[type].toLowerCase()} clips to try it on. Sort or upload some first.`)}`);
    else {
      const r = await queueAutoEdit(pool, { videoType: type, sourceIds: pick.clips.map((c) => c.mediaId), origin: "preview" });
      to = r.ok ? `/review?note=${encodeURIComponent("Making a preview with your saved style. It shows up here in a few minutes.")}` : here(type, `error=${encodeURIComponent(r.error)}`);
    }
  } catch (err) {
    console.error(`styles preview failed: ${(err as Error).name}`);
    to = here(type, `error=${encodeURIComponent(FAILED)}`);
  }
  revalidatePath("/review");
  redirect(to);
}

/** The daily top-up number (0 = off). */
export async function saveTopUpAction(fd: FormData): Promise<void> {
  await requireSession();
  const type = tabFromParam(String(fd.get("type") ?? ""));
  const n = parseTopUp(String(fd.get("topUp") ?? ""), AUTO_EDIT_MIN_QUEUE_MAX);
  let q: string;
  if (n === null) q = `error=${encodeURIComponent(`Daily top-up: enter a whole number from 0 to ${AUTO_EDIT_MIN_QUEUE_MAX}.`)}`;
  else {
    try {
      const pool = getPool();
      const before = await getAutoEditMinQueue(pool);
      const r = await setAutoEditMinQueue(pool, n);
      if (!r.ok) q = `error=${encodeURIComponent(r.error)}`;
      else {
        if (before !== r.value) await writeSettingsAudit(pool, `Auto edit daily top-up ${before}→${r.value}`);
        q = `note=${encodeURIComponent(r.value === 0 ? "Daily top-up is off." : "Saved. The app keeps that many edits waiting in Review.")}`;
      }
    } catch (err) {
      console.error(`styles top-up failed: ${(err as Error).name}`);
      q = `error=${encodeURIComponent(FAILED)}`;
    }
  }
  changed(type);
  redirect(here(type, q));
}

/** F31 "What the editor has learned": forget one rule or note (`key` from rulesSentences). The store writes the audit. */
export async function removeLearnedAction(type: string, key: string): Promise<Result> {
  await requireSession();
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  try {
    const r = await removeLearnedRule(getPool(), type, String(key ?? "").slice(0, 40));
    changed(type);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  } catch (err) {
    console.error(`styles remove-learned failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** F31 "Reset what it learned": the type's rules and notes go back to none (the style sliders are untouched). */
export async function resetLearnedAction(type: string): Promise<Result> {
  await requireSession();
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  try {
    const r = await resetEditorRules(getPool(), type);
    changed(type);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  } catch (err) {
    console.error(`styles reset-learned failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

// ---------- F33: templates, My split, talking style, daily, learning from examples ----------
// The store writes the settings audit for these (a row only when something changed), so nothing is written twice here.

function done(r: { ok: boolean; error?: string }): Result {
  revalidatePath("/styles");
  revalidatePath("/review");
  return r.ok ? { ok: true } : { ok: false, error: r.error ?? FAILED };
}
const unreadable = (what: string): Result => ({ ok: false, error: `${what} couldn't be read. Nothing was changed.` });

/** A gym template's toggles (grade, outro, sets × reps, tally…) and its sound. The store checks every field and the sound. */
export async function saveTemplateOptionsAction(template: string, options: unknown): Promise<Result> {
  await requireSession();
  if (!isGymTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  try {
    const r = await setTemplateOptions(getPool(), template, options);
    return done(r);
  } catch (err) {
    console.error(`styles template-options failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "My split": days with a name and muscles, in training order. A name that looks like a place is refused. */
export async function saveGymSplitAction(split: unknown): Promise<Result> {
  await requireSession();
  if (typeof split !== "object" || split === null) return unreadable("That split");
  try {
    const r = await setGymSplit(getPool(), split, { placeSafe: (t) => placeSafe(t, (process.env.PRIVACY_BLOCKLIST ?? "").split(",").map((x) => x.trim()).filter(Boolean)) });
    return done(r);
  } catch (err) {
    console.error(`styles split failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** Yap / Trading: the ambient bed, its volume, trim dead air, hook text. */
export async function saveTalkingStyleAction(type: string, style: unknown): Promise<Result> {
  await requireSession();
  if (!isTalkingType(type)) return { ok: false, error: "Pick Yap or Trading." };
  try {
    const r = await setTalkingStyle(getPool(), type, style);
    return done(r);
  } catch (err) {
    console.error(`styles talking failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** What the daily top-up makes. */
export async function saveDailyAction(daily: unknown): Promise<Result> {
  await requireSession();
  try {
    const r = await setAutoEditDaily(getPool(), daily);
    return done(r);
  } catch (err) {
    console.error(`styles daily failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "Learn" from 1 to 5 marked examples of a template (the store re-marks them as its examples and queues the measurement). */
export async function requestTemplateLearnAction(template: string, mediaIds: string[]): Promise<Result> {
  await requireSession();
  if (!isLearnableTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  try {
    const r = await requestTemplateLearn(getPool(), template, (mediaIds ?? []).map(String).slice(0, 10));
    return done(r);
  } catch (err) {
    console.error(`styles template-learn failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

export async function pollTemplateLearnAction(template: string): Promise<TemplateLearnState | null> {
  await requireSession();
  if (!isLearnableTemplate(template)) return null;
  try {
    return await getTemplateLearn(getPool(), template as LearnableTemplate);
  } catch {
    return null;
  }
}

/** "Use these": saves the measured numbers as the template's parameters. */
export async function acceptTemplateProposalAction(template: string): Promise<Result> {
  await requireSession();
  if (!isLearnableTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  try {
    const r = await acceptTemplateProposal(getPool(), template);
    return done(r);
  } catch (err) {
    console.error(`styles template-accept failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "What Claude remembers": take one rule (or one note Claude hasn't sorted yet) off. Its next session no longer follows it. */
export async function forgetClaudeAction(kind: "rule" | "note", id: string): Promise<Result> {
  await requireSession();
  try {
    const ok = await (kind === "rule" ? removeCloudRule : removeCloudNote)(getPool(), String(id ?? "").slice(0, 60));
    revalidatePath("/styles");
    return ok ? { ok: true } : { ok: false, error: "That's already gone. Reload the page." };
  } catch (err) {
    console.error(`styles forget-claude failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "Tell Claude something": words that aren't about one video (what worked, what to do more of). Claude sorts them next session. */
export async function tellClaudeAction(words: string, type?: string): Promise<Result> {
  await requireSession();
  const fb = parseFeedbackInput({ feedback: words });
  if (!fb.ok) return fb;
  if (!fb.feedback) return { ok: false, error: "Say or type something first." };
  try {
    await addCloudNote(getPool(), { id: randomUUID(), text: fb.feedback, videoType: isStyleType(type) || isTalkingType(type) ? type : null, kind: "told", about: null });
    revalidatePath("/styles");
    return { ok: true };
  } catch (err) {
    console.error(`styles tell-claude failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}
