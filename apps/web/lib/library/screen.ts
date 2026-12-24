/**
 * Pure view logic for the v3 Library (/library) screen. No DB, no React:
 * pages pass the loaders' rows in (lib/library/data.ts) and render what comes out. Tested in
 * __tests__/screen.test.ts.
 */
import { isSchedulable, localClock12, localDate, VIDEO_TYPE_LABELS, weekFolderLabel, type Lifecycle, type MediaRole, type Platform, type VideoType } from "@autopilot/core";
import { dayLabel } from "../batches/view-model.js";
import { batchRedirect, mondayOf } from "../calendar/model.js";
import { PLATFORM_NAME } from "../platforms/view.js";
import { LIBRARY_SORTS, LIBRARY_STATUSES, type ClipUse, type LibraryClip, type LibrarySort, type LibraryStatus, type PlatformMark } from "./data.js";
import { tagLabel } from "./qa-issues.js";

type Raw = string | string[] | undefined;
const first = (v: Raw): string | undefined => (Array.isArray(v) ? v[0] : v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ---------- Library URL state ----------

export interface LibraryParams {
  q: string;
  pillar: string | null;
  /** An info-tag code or "flagged". */
  tag: string | null;
  cursor: string | null;
  focus: string | null;
  /** Media id whose Dialog is open. */
  clip: string | null;
  group: LibraryGroup;
  /** Lifecycle chip; "ready" by default. */
  status: LibraryStatus;
  sort: LibrarySort;
  /** Select mode: checkboxes on the cards and the bottom bar. */
  select: boolean;
  /** "No type" chip: only clips with no video type (?type=none). */
  noType: boolean;
}

/** How the grid is sectioned: by week (default), by folder label, or not at all. */
export type LibraryGroup = "week" | "folder" | "none";
export const GROUPS: readonly LibraryGroup[] = ["week", "folder", "none"];

/** "Needs a touch-up" first, then the info tags the library shows on cards (qa-issues TAG_LABELS). */
export const TAG_FILTERS: readonly string[] = ["flagged", "no-sound", "silence-gaps", "landscape", "square", "tall", "frozen-middle", "black-middle", "too-long", "recheck"];

export function tagFilterLabel(code: string): string {
  return code === "flagged" ? "Needs a touch-up" : tagLabel(code);
}

export function parseLibraryParams(sp: Record<string, Raw>): LibraryParams {
  const q = (first(sp.q) ?? "").trim().slice(0, 80);
  const pillar = first(sp.pillar)?.trim() ?? "";
  const tag = first(sp.tag) ?? "";
  const cursor = first(sp.cursor) ?? "";
  const focus = first(sp.focus) ?? "";
  const clip = first(sp.clip) ?? "";
  const group = first(sp.group) ?? "";
  const status = first(sp.status) ?? "";
  const sort = first(sp.sort) ?? "";
  return {
    status: (LIBRARY_STATUSES as readonly string[]).includes(status) ? (status as LibraryStatus) : "ready",
    sort: (LIBRARY_SORTS as readonly string[]).includes(sort) ? (sort as LibrarySort) : "newest",
    select: first(sp.select) === "1",
    noType: first(sp.type) === "none",
    group: (GROUPS as readonly string[]).includes(group) ? (group as LibraryGroup) : "week",
    q,
    pillar: /^[\w -]{1,40}$/.test(pillar) ? pillar : null,
    tag: TAG_FILTERS.includes(tag) ? tag : null,
    cursor: /^[\w-]{1,200}$/.test(cursor) ? cursor : null,
    focus: UUID.test(focus) ? focus : null,
    clip: UUID.test(clip) ? clip : null,
  };
}

/** "/library?q=…&pillar=…" with empty values left out (fixed key order, so links are stable). */
export function libraryUrl(p: Partial<LibraryParams>): string {
  const s = new URLSearchParams();
  if (p.q) s.set("q", p.q);
  if (p.pillar) s.set("pillar", p.pillar);
  if (p.tag) s.set("tag", p.tag);
  if (p.cursor) s.set("cursor", p.cursor);
  if (p.focus) s.set("focus", p.focus);
  if (p.clip) s.set("clip", p.clip);
  if (p.group && p.group !== "week") s.set("group", p.group);
  if (p.status && p.status !== "ready") s.set("status", p.status);
  if (p.sort && p.sort !== "newest") s.set("sort", p.sort);
  if (p.noType) s.set("type", "none");
  if (p.select) s.set("select", "1");
  const q = s.toString();
  return q ? `/library?${q}` : "/library";
}

export interface FilterOption {
  label: string;
  href: string;
  current: boolean;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Pillar Dropdown: "All topics" then each pillar. Changing a filter drops the page cursor and any open dialog. */
export function pillarOptions(pillars: readonly string[], p: LibraryParams): FilterOption[] {
  const base = { ...p, cursor: null, clip: null, focus: null };
  const list = p.pillar && !pillars.includes(p.pillar) ? [...pillars, p.pillar] : pillars;
  return [
    { label: "All topics", href: libraryUrl({ ...base, pillar: null }), current: !p.pillar },
    ...list.map((x) => ({ label: cap(x), href: libraryUrl({ ...base, pillar: x }), current: p.pillar === x })),
  ];
}

/** Tag Dropdown: "Any tag", "Needs a touch-up", then the info tags. */
export function tagOptions(p: LibraryParams): FilterOption[] {
  const base = { ...p, cursor: null, clip: null, focus: null };
  return [
    { label: "Any tag", href: libraryUrl({ ...base, tag: null }), current: !p.tag },
    ...TAG_FILTERS.map((t) => ({ label: tagFilterLabel(t), href: libraryUrl({ ...base, tag: t }), current: p.tag === t })),
  ];
}

/** "Group by" Dropdown: Week / Folder / None. Changing it drops the page cursor and any open dialog. */
export function groupOptions(p: LibraryParams, folders = true): FilterOption[] {
  const base = { ...p, cursor: null, clip: null, focus: null };
  return ([["week", "Week"], ["folder", "Folder"], ["none", "None"]] as const)
    .filter(([g]) => folders || g !== "folder")
    .map(([g, label]) => ({ label, href: libraryUrl({ ...base, group: g }), current: p.group === g }));
}

// ---------- Status chips, sort, per-platform marks ----------

export const STATUS_LABEL: Record<LibraryStatus, string> = { unsorted: "Unsorted", ready: "Ready", scheduled: "Scheduled", posted: "Posted", archived: "Archived", raw: "Raw takes", examples: "Examples", all: "All" };
export const SORT_LABEL: Record<LibrarySort, string> = { newest: "Recently added", oldest: "Oldest added", longest: "Longest", shortest: "Shortest" };

/** The lifecycle chips with counts; changing one drops the page cursor and any open dialog (select mode stays). */
export function statusChips(p: LibraryParams, counts: Record<LibraryStatus, number>): Array<{ status: LibraryStatus; label: string; count: number; href: string; current: boolean }> {
  const base = { ...p, cursor: null, clip: null, focus: null };
  return LIBRARY_STATUSES.map((status) => ({ status, label: STATUS_LABEL[status], count: counts[status], href: libraryUrl({ ...base, status }), current: p.status === status }));
}

/** Sort Dropdown: Newest / Oldest / Longest / Shortest. */
export function sortOptions(p: LibraryParams): FilterOption[] {
  const base = { ...p, cursor: null, clip: null, focus: null };
  return LIBRARY_SORTS.map((sort) => ({ label: SORT_LABEL[sort], href: libraryUrl({ ...base, sort }), current: p.sort === sort }));
}

/** One mark on a card: "Posted" or "Tue 24 Nov, 6:00 PM" (creator-local, 12-hour); an untimed draft says "Draft". */
export function markText(m: PlatformMark, timeZone: string): string {
  if (m.kind === "posted") return "Posted";
  const at = m.at ? new Date(m.at) : null;
  if (!at || Number.isNaN(at.getTime())) return "Draft";
  return `${dayLabel(localDate(at, timeZone))}, ${localClock12(at, timeZone)}`;
}

/** Empty-state words per status chip. */
export const EMPTY_BY_STATUS: Record<LibraryStatus, { title: string; body: string }> = {
  unsorted: { title: "Everything is sorted", body: "New uploads show up here until you file them." },
  ready: { title: "Nothing marked ready", body: "File clips as Ready to post in Sort your library, or approve an edit." },
  scheduled: { title: "Nothing scheduled", body: "Clips with an upcoming post show up here." },
  posted: { title: "Nothing posted yet", body: "Clips that went out, or that you filed as Posted already, show up here." },
  archived: { title: "Nothing archived", body: "Clips you archive wait here for a week, then their videos are removed from the app." },
  raw: { title: "No raw takes", body: "Raw takes waiting to be edited show up here." },
  examples: { title: "No style examples", body: "Videos by other creators that you marked as style examples show up here. They are never posted or used as footage." },
  all: { title: "No clips yet", body: "Upload videos from your phone. They show up here once processing is done." },
};

// ---------- Lifecycle badges and the calendar lock ----------

/** Folders confuse when they look like instructions, so the screen says what they are. */
export const FOLDER_HELP = "Folders only keep clips together in the Library. They don't tell Claude anything: for a video, use Make an edit.";
/** Folders the app itself fills with finished edits: not offered when he moves a clip. */
export const APP_FOLDERS: ReadonlySet<string> = new Set(["Claude edits", "Auto edits"]);

/** One line under the clip: what its place in the Library means. */
export function lifecycleHelp(c: Pick<LibraryClip, "lifecycle" | "role" | "exampleFor">): string {
  if (c.exampleFor) return "Another creator's video, only there to learn a style from.";
  if (c.role === "raw") return c.lifecycle === "used" ? "Raw take: a posted video was cut from it." : "Raw take: something to cut from. It never posts as it is.";
  const L: Record<Lifecycle, string> = {
    new: "Not sorted yet. Claude can cut from it.",
    review: "Waiting for your OK in Review.",
    ready: "Ready means finished: it may go on your calendar as it is. Nothing posts without your OK.",
    scheduled: "On your calendar.",
    posted: "It went out.",
    archived: "Out of the way. Never posted and never cut from, and removed from the app after a while.",
    used: "A posted video was cut from it.",
  };
  return L[c.lifecycle];
}

/** The word on a card for where the clip is. A raw take says so before anything else. */
export function lifecycleLabel(c: Pick<LibraryClip, "lifecycle" | "role">): string {
  if (c.role === "raw") return c.lifecycle === "used" ? "Raw, edited" : "Raw take";
  const L: Record<Lifecycle, string> = { new: "Unsorted", review: "In review", ready: "Ready", scheduled: "Scheduled", posted: "Posted", archived: "Archived", used: "Used" };
  return L[c.lifecycle];
}

export interface ClipBadge {
  code: string;
  label: string;
  tone: "neutral" | "accent";
}

/** Lifecycle (Ready in the accent) then the video type, for a card's first row. */
export function clipBadges(c: Pick<LibraryClip, "lifecycle" | "role" | "videoType" | "exampleFor">): ClipBadge[] {
  const out: ClipBadge[] = [{ code: "lifecycle", label: c.exampleFor ? "Style example" : lifecycleLabel(c), tone: c.role === "final" && c.lifecycle === "ready" && !c.exampleFor ? "accent" : "neutral" }];
  if (c.videoType) out.push({ code: "type", label: VIDEO_TYPE_LABELS[c.videoType as VideoType], tone: "neutral" });
  return out;
}

/**
 * The Library chips this clip is listed under (the same predicates as data.ts STATUS_SQL), for the dialog's
 * "Shown under" line: a clip opened from search or an upload's "Show it" says where to find it again.
 */
export function clipChipLabels(c: Pick<LibraryClip, "lifecycle" | "role" | "exampleFor">): string[] {
  const out: LibraryStatus[] = [];
  if (c.exampleFor) out.push("examples");
  if (c.role === "final" && c.lifecycle === "new" && !c.exampleFor) out.push("unsorted");
  if (c.role === "final" && c.lifecycle === "ready" && !c.exampleFor) out.push("ready");
  if (c.lifecycle === "scheduled") out.push("scheduled");
  if (c.lifecycle === "posted") out.push("posted");
  if (c.lifecycle === "archived") out.push("archived");
  if (c.role === "raw" && c.lifecycle !== "used" && c.lifecycle !== "archived" && !c.exampleFor) out.push("raw");
  return (out.length ? out : (["all"] as LibraryStatus[])).map((s) => STATUS_LABEL[s]);
}

/** Why "Add to calendar" is off for this clip (posted, archived, used or a raw take), else null. The database refuses these anyway. */
export function calendarLockReason(c: Pick<LibraryClip, "lifecycle" | "role"> & { exampleFor?: string | null }): string | null {
  if (c.exampleFor) return "A style example: never posted";
  if (isSchedulable(c.role as MediaRole, c.lifecycle)) return null;
  if (c.role === "raw") return "A raw take: edit it first";
  if (c.lifecycle === "posted") return "Already posted";
  if (c.lifecycle === "archived") return "Archived";
  if (c.lifecycle === "review") return "Waiting for your review";
  return "Not available to schedule";
}

/** The note under the select bar about the picked clips that can't go on the calendar, or null. */
export function calendarLockNote(picked: number, locked: number): string | null {
  if (locked === 0) return null;
  if (locked === picked) return picked === 1 ? "This clip is posted, archived or a raw take, so it can't go on the calendar." : "These clips are posted, archived or raw takes, so they can't go on the calendar.";
  return `${locked} of ${picked} are posted, archived or raw takes and will be skipped.`;
}

export interface ClipSection<T> {
  key: string;
  /** null for "None" (one flat grid, no header). */
  title: string | null;
  count: number;
  clips: T[];
}

export const NO_FOLDER = "No folder";

/**
 * Sections for the grid. Week: the folder label when set, else "Week of <Mon DD>" of captured/created (creator-local);
 * clips sharing a title share a section. Folder: the label, "No folder" last. Sections newest first (by their newest
 * clip); clips keep the loader's order inside a section.
 */
/**
 * Section order: "recorded" = newest recording first (Longest / Shortest). With Recently added / Oldest added the
 * sections follow the sort too ("added-desc" / "added-asc"): the section holding the clip added last comes first,
 * even when that clip was recorded long ago. Before, a video uploaded yesterday with an old recording date sat in a
 * section at the bottom of the page.
 */
export type SectionOrder = "recorded" | "added-desc" | "added-asc";

export const sectionOrderFor = (sort: LibrarySort): SectionOrder => (sort === "newest" ? "added-desc" : sort === "oldest" ? "added-asc" : "recorded");

export function groupClips<T extends Pick<LibraryClip, "folder" | "at"> & { addedAt?: string }>(
  clips: readonly T[],
  group: LibraryGroup,
  timeZone: string,
  order: SectionOrder = "recorded",
): Array<ClipSection<T>> {
  if (group === "none") return clips.length ? [{ key: "all", title: null, count: clips.length, clips: [...clips] }] : [];
  const by = new Map<string, { title: string; newest: number; addedFirst: number; addedLast: number; clips: T[] }>();
  const ms = (iso: string | undefined) => {
    const t = iso ? Date.parse(iso) : Number.NaN;
    return Number.isNaN(t) ? 0 : t;
  };
  for (const c of clips) {
    const t = Date.parse(c.at);
    const title = c.folder ?? (group === "week" ? weekFolderLabel(new Date(t), timeZone) : NO_FOLDER);
    const g = by.get(title) ?? { title, newest: -Infinity, addedFirst: Infinity, addedLast: -Infinity, clips: [] };
    g.newest = Math.max(g.newest, Number.isNaN(t) ? 0 : t);
    const added = ms(c.addedAt ?? c.at);
    g.addedFirst = Math.min(g.addedFirst, added);
    g.addedLast = Math.max(g.addedLast, added);
    g.clips.push(c);
    by.set(title, g);
  }
  const key = (g: { newest: number; addedFirst: number; addedLast: number }) => (order === "added-desc" ? -g.addedLast : order === "added-asc" ? g.addedFirst : -g.newest);
  return [...by.values()]
    .sort((a, b) => Number(a.title === NO_FOLDER && group === "folder") - Number(b.title === NO_FOLDER && group === "folder") || key(a) - key(b) || a.title.localeCompare(b.title))
    .map((g) => ({ key: g.title, title: g.title, count: g.clips.length, clips: g.clips }));
}

// ---------- Clip facts ----------

/** Seconds → "m:ss" (rounded), or null when unknown. */
export function durationText(s: number | null | undefined): string | null {
  if (s == null || !Number.isFinite(s) || s < 0) return null;
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

/** Card line: "Scheduled 2×", or null when the clip isn't in any post. */
export function scheduledShort(usedIn: number): string | null {
  return usedIn > 0 ? `Scheduled ${usedIn}×` : null;
}

/** Dialog line: "Scheduled in 2 posts" / "Not scheduled yet". */
export function scheduledLong(usedIn: number): string {
  return usedIn > 0 ? `Scheduled in ${plural(usedIn, "post")}` : "Not scheduled yet";
}

/** Status words a use line adds (from the item's own status only; approved/queued need no word). */
const USE_STATUS: Record<string, string> = { draft: "needs approval", publishing: "posting", published: "posted", failed: "failed", unknown: "check it" };

export interface ClipUseLine {
  key: string;
  /** "Instagram · Tue 24 Nov, 18:00" (creator-local), "TikTok · not timed yet"; a status word ("posted", "needs approval") only when the status says so. */
  text: string;
  /** The calendar week that holds it (`/calendar?view=week&d=<Monday>`), or the calendar for untimed posts. */
  href: string;
}

/** The Dialog's list under "Scheduled in N posts". `timeZone` is the calendar's creator zone (creatorZone()). */
export function clipUseLines(uses: readonly ClipUse[], timeZone: string): ClipUseLine[] {
  return uses.map((u, i) => {
    const name = PLATFORM_NAME[u.platform as Platform] ?? u.platform;
    const at = u.scheduledFor && !Number.isNaN(u.scheduledFor.getTime()) ? u.scheduledFor : null;
    const day = at ? localDate(at, timeZone) : null;
    const when = at && day ? `${dayLabel(day)}, ${localClock12(at, timeZone)}` : "not timed yet";
    const word = USE_STATUS[u.status];
    return { key: `${i}-${u.platform}-${at?.toISOString() ?? "untimed"}`, text: [name, when, word].filter(Boolean).join(" · "), href: batchRedirect(day ? mondayOf(day) : null) };
  });
}

/** Up to `max` quiet tags for a card: "Needs a touch-up" first when flagged, then the info tags. */
export function cardTags(c: Pick<LibraryClip, "flagged" | "tags">, max = 2): Array<{ code: string; label: string }> {
  const out = c.flagged > 0 ? [{ code: "flagged", label: tagFilterLabel("flagged") }, ...c.tags] : [...c.tags];
  return out.slice(0, max);
}

/** Accessible name for a library card: label, length, schedule, tags. */
export function clipAriaLabel(c: LibraryClip): string {
  const parts = [c.label, lifecycleLabel(c), durationText(c.durationS), scheduledShort(c.usedIn)?.replace("×", " times"), ...cardTags(c, 9).map((t) => t.label)];
  return parts.filter(Boolean).join(", ");
}

// ---------- Result notes (after a form action, via the URL) ----------

/** Reasons the actions return; anything else shows a generic line (a URL can't inject text). */
const REASONS = new Set(["unknown clip", "folder name is empty", "folder name can't contain slashes", "folder name is longer than 60 characters", "folder name has invalid characters", "folder must be text", "no clips selected", "something went wrong", "folders need a database update", "no platform chosen", "nothing was added"]);

export type NoteParams = Record<string, string | number>;

export function noteParams(r: { kind: "moved" } | { kind: "error"; reason: string }): NoteParams {
  return r.kind === "error" ? { done: "error", reason: r.reason.slice(0, 60) } : { done: r.kind };
}

/** `back` + the note params (replacing any earlier note). `back` must be a library path. */
export function withNote(back: string, note: NoteParams): string {
  const url = new URL(safeBack(back), "http://x");
  for (const k of ["done", "n", "reason"]) url.searchParams.delete(k);
  for (const [k, v] of Object.entries(note)) url.searchParams.set(k, String(v));
  return `${url.pathname}${url.search}`;
}

/** Only same-app library paths; anything else falls back to the Library. */
export function safeBack(raw: unknown, fallback = "/library"): string {
  return typeof raw === "string" && /^\/library(?:[?#]|$)/.test(raw) && !raw.includes("//") ? raw.slice(0, 600) : fallback;
}

/** The note line for `?done=…`, or null. */
export function resultNote(sp: Record<string, Raw>): { tone: "info" | "danger"; text: string } | null {
  switch (first(sp.done)) {
    case "moved":
      return { tone: "info", text: "Moved. The clip's folder is updated." };
    case "error": {
      const r = first(sp.reason) ?? "";
      return { tone: "danger", text: `That didn't work: ${REASONS.has(r) ? r : "something went wrong"}. Nothing was changed.` };
    }
    default:
      return null;
  }
}
