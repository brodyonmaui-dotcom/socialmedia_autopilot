/**
 * Pure view logic for "Sort your library" (/library/sort): the card view model, the optimistic list reducer
 * (a tap removes the card at once; a refusal puts it back with the reason; Undo puts it back), and the words.
 * No DB, no React: tested in __tests__/sort-view.test.ts. Types only from sort.ts (which is server-side).
 */
import { VIDEO_TYPES, VIDEO_TYPE_LABELS, type VideoType } from "@autopilot/core";
import { PLATFORM_NAME } from "../platforms/view.js";
import type { SortCard } from "./sort.js";

export type FileTo = "posted" | "ready" | "archived";
export const FILE_TO: readonly FileTo[] = ["posted", "ready", "archived"];
/** The three big buttons. */
export const FILE_LABEL: Record<FileTo, string> = { posted: "Posted already", ready: "Ready to post", archived: "Archive" };
/** After the tap: "Filed 3 clips as Archived". */
const FILED_AS: Record<FileTo, string> = { posted: "Posted already", ready: "Ready to post", archived: "Archived" };

export const TYPE_CHOICES: ReadonlyArray<{ value: VideoType; label: string }> = VIDEO_TYPES.map((value) => ({ value, label: VIDEO_TYPE_LABELS[value] }));

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- Words ----------

/** "Nov 20" in the creator's zone. */
export function shortDate(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone }).format(d);
}

/** "0:42", "1:05" (whole seconds), or null when unknown. */
export function lengthText(s: number | null): string | null {
  if (s == null || !Number.isFinite(s) || s < 0) return null;
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

export function counterText(remaining: number): string {
  return remaining <= 0 ? "All sorted" : `${remaining} left to sort`;
}

/** "Looks posted on Instagram, Nov 20" (several platforms: "Instagram and TikTok"). The link is the first permalink. */
export function hintOf(hints: SortCard["postedHints"], timeZone: string): { text: string; href: string } | null {
  const first = hints[0];
  if (!first) return null;
  const names = [...new Set(hints.map((h) => PLATFORM_NAME[h.platform]))];
  const list = names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const earliest = hints.map((h) => h.publishedAt).sort()[0]!;
  return { text: `Looks posted on ${list}, ${shortDate(earliest, timeZone)}`, href: first.permalink };
}

// ---------- Card view ----------

export interface SortCardView {
  mediaId: string;
  label: string;
  hasPoster: boolean;
  /** "0:42" */
  length: string | null;
  /** "Nov 20" (when it was filmed or uploaded) */
  date: string;
  folder: string | null;
  videoType: VideoType | null;
  /** ISO, for putting a card back in order. */
  at: string;
  /** Pre-ticked: Posted already is the suggested button. */
  hint: { text: string; href: string } | null;
}

export function toCardView(c: SortCard, timeZone: string): SortCardView {
  return { mediaId: c.mediaId, label: c.label, hasPoster: c.hasPoster, length: lengthText(c.durationS), date: shortDate(c.at, timeZone), folder: c.folder, videoType: c.videoType, at: c.at, hint: hintOf(c.postedHints, timeZone) };
}

/** "0:42 · Nov 20" */
export const metaLine = (c: Pick<SortCardView, "length" | "date">): string => [c.length, c.date].filter(Boolean).join(" · ");

/** Screen-reader name of a card's player button. */
export const playLabel = (c: Pick<SortCardView, "label" | "length">): string => `Play ${c.label}${c.length ? `, ${c.length}` : ""}`;

/** The type chip tapped: the same one again clears it. */
export const nextType = (current: VideoType | null, tapped: VideoType): VideoType | null => (current === tapped ? null : tapped);

// ---------- Optimistic list ----------

export type Notice =
  | { kind: "undo"; ids: string[]; to: FileTo }
  | { kind: "info"; text: string }
  | { kind: "error"; text: string };

export interface SortState {
  cards: SortCardView[];
  /** Cards taken off the list while the server answers (or after it did), by id: what Undo or a refusal puts back. */
  parked: Record<string, SortCardView>;
  /** Unsorted clips still to do, including any not loaded on this page. */
  remaining: number;
  selecting: boolean;
  selected: string[];
  notice: Notice | null;
}

export type SortAction =
  | { type: "file"; ids: string[] }
  | { type: "filed"; ids: string[]; to: FileTo; refused: Array<{ mediaId: string; reason: string }> }
  | { type: "failed"; ids: string[]; reason: string }
  | { type: "undone"; ids: string[]; refused: Array<{ mediaId: string; reason: string }> }
  | { type: "undoFailed"; reason: string }
  | { type: "type"; id: string; videoType: VideoType | null }
  | { type: "selecting"; on: boolean }
  | { type: "select"; id: string; on: boolean }
  | { type: "selectIds"; ids: string[] }
  | { type: "clearSelection" }
  | { type: "dismiss" };

export function initSort(cards: SortCardView[], total: number): SortState {
  return { cards, parked: {}, remaining: Math.max(total, cards.length), selecting: false, selected: [], notice: null };
}

const byOrder = (a: SortCardView, b: SortCardView) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.mediaId < b.mediaId ? -1 : a.mediaId > b.mediaId ? 1 : 0);

/** Put parked cards back where they belong (oldest first, like the queue). */
function restore(s: SortState, ids: readonly string[]): SortState {
  const back = ids.map((id) => s.parked[id]).filter((c): c is SortCardView => !!c && !s.cards.some((x) => x.mediaId === c.mediaId));
  if (back.length === 0) return s;
  const parked = { ...s.parked };
  for (const c of back) delete parked[c.mediaId];
  return { ...s, cards: [...s.cards, ...back].sort(byOrder), parked, remaining: s.remaining + back.length };
}

/** "Name: reason" for the first two refusals, then "and N more". */
export function refusedText(refused: ReadonlyArray<{ mediaId: string; reason: string }>, labelOf: (id: string) => string): string {
  const parts = refused.slice(0, 2).map((r) => `${labelOf(r.mediaId)}: ${r.reason}`);
  const more = refused.length - parts.length;
  return `${parts.join(" · ")}${more > 0 ? ` · and ${more} more` : ""}`;
}

export function undoText(n: number, to: FileTo): string {
  return `Filed ${plural(n, "clip")} as ${FILED_AS[to]}`;
}

export function sortReducer(s: SortState, a: SortAction): SortState {
  switch (a.type) {
    case "file": {
      const gone = s.cards.filter((c) => a.ids.includes(c.mediaId));
      if (gone.length === 0) return s;
      const parked = { ...s.parked };
      for (const c of gone) parked[c.mediaId] = c;
      return { ...s, cards: s.cards.filter((c) => !a.ids.includes(c.mediaId)), parked, remaining: Math.max(0, s.remaining - gone.length), selected: s.selected.filter((id) => !a.ids.includes(id)), notice: null };
    }
    case "filed": {
      const refusedIds = a.refused.map((r) => r.mediaId);
      const label = (id: string) => s.parked[id]?.label ?? "A clip";
      const back = restore(s, refusedIds);
      const ok = a.ids.filter((id) => !refusedIds.includes(id));
      const why = refusedText(a.refused, label);
      let notice: Notice | null = null;
      if (a.refused.length > 0) notice = { kind: "error", text: ok.length > 0 ? `${undoText(ok.length, a.to)}. Not filed: ${why}` : `Not filed. ${why}` };
      else if (ok.length > 0) notice = { kind: "undo", ids: ok, to: a.to };
      return { ...back, notice };
    }
    case "failed":
      return { ...restore(s, a.ids), notice: { kind: "error", text: a.reason } };
    case "undone": {
      const refusedIds = a.refused.map((r) => r.mediaId);
      const back = restore(s, a.ids.filter((id) => !refusedIds.includes(id)));
      const n = a.ids.length - refusedIds.length;
      return { ...back, notice: a.refused.length > 0 ? { kind: "error", text: `Couldn't undo: ${a.refused[0]!.reason}` } : { kind: "info", text: `Put ${plural(n, "clip")} back` } };
    }
    case "undoFailed":
      return { ...s, notice: { kind: "error", text: a.reason } };
    case "type":
      return { ...s, cards: s.cards.map((c) => (c.mediaId === a.id ? { ...c, videoType: a.videoType } : c)) };
    case "selecting":
      return { ...s, selecting: a.on, selected: a.on ? s.selected : [] };
    case "select":
      return { ...s, selected: a.on ? (s.selected.includes(a.id) ? s.selected : [...s.selected, a.id]) : s.selected.filter((id) => id !== a.id) };
    case "selectIds": {
      const known = new Set(s.cards.map((c) => c.mediaId));
      return { ...s, selected: [...new Set([...s.selected, ...a.ids.filter((id) => known.has(id))])] };
    }
    case "clearSelection":
      return { ...s, selected: [] };
    case "dismiss":
      return { ...s, notice: null };
  }
}

/** Cards that came pre-ticked (Posted already is suggested). */
export const preticked = (cards: readonly SortCardView[]): string[] => cards.filter((c) => c.hint).map((c) => c.mediaId);

/** "3 selected" / "Select clips to file them" */
export const selectedText = (n: number): string => (n === 0 ? "Pick clips to file" : `${n} selected`);
