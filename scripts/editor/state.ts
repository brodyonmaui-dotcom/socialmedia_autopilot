/** `editor state` in plain lines: everything a session needs before it edits, and nothing twice. `--json` prints it raw. */
type Any = Record<string, any>;

/** So many edits may wait in Review before a session stops making up new ones. What he asks for is always done. */
export const REVIEW_TARGET = 10;

/** One line for a scheduled run: is there anything to do at all? */
export function todoLine(s: Any, clips: Any[]): string {
  const room = Math.max(0, REVIEW_TARGET - s.queue.review);
  const free = clips.filter((c) => c.lifecycle === "used" || !c.shown.length);
  const unseen = free.filter((c) => !c.note).length;
  const good = free.filter((c) => c.note?.kind === "footage").length;
  const asks = (s.asks ?? []).length;
  const takes = longTakes(clips).length;
  const work = s.redos.length > 0 || asks > 0 || takes > 0 || (s.notes ?? []).length > 0 || (room > 0 && unseen + good > 0);
  return `${work ? "work to do" : "nothing to do"}: redos ${s.redos.length}, asked for ${asks}, long talks to go through ${takes}, new words from him ${(s.notes ?? []).length}, room in Review ${room}, clips nobody looked at ${unseen}, looked at and unused ${good}`;
}

/** Talks long enough to hold more than one video that nobody has listened to yet. An untyped long clip may be one. */
export const longTakes = (clips: Any[]): Any[] =>
  clips.filter((c) => c.heard === false && !["finished", "skip"].includes(c.note?.kind) && ((c.videoType === "yap" || c.videoType === "trading") ? c.durationS >= 75 : !c.videoType && !c.note && c.durationS >= 180));

const one = (v: unknown, max = 160) => {
  const t = String(v ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const n = (v: unknown) => (v == null ? "?" : Number(v).toLocaleString("en-US"));
const secs = (v: unknown) => (v == null ? "?s" : `${Math.round(Number(v) * 10) / 10}s`);

function redo(r: Any): string[] {
  const e = r.previous?.edl as Any | null;
  const out = [`- ${r.redoId} ${r.template}/${r.videoType}, sent ${String(r.requestedAt).slice(0, 16)}Z${r.lastError ? ` (last try failed: ${one(r.lastError)})` : ""}`];
  if (r.chips?.length) out.push(`    tapped: ${r.chips.join(", ")}`);
  out.push(`    his words: ${r.feedback ? String(r.feedback).trim() : "(none: just a fresh version)"}`);
  out.push(`    was: title "${one(r.previous?.title, 100)}" · caption "${one(r.previous?.caption, 300)}"`);
  out.push(...cutLines(e));
  return out;
}

/** How an earlier version was made. */
function cutLines(e: Any | null | undefined): string[] {
  const out: string[] = [];
  if (e) {
    out.push(`    cuts: ${e.clips.map((c: Any) => `${c.mediaId} ${c.inS}-${c.outS}${c.speed !== 1 ? ` x${c.speed}` : ""}`).join(" | ")}`);
    for (const t of e.texts ?? []) out.push(`    text: "${one(t.text, 90)}" ${t.startS}-${t.endS} y=${t.y ?? t.position} ${t.font ?? "classic"}${t.size ? ` ${t.size}` : ""}`);
    if (e.sound) out.push(`    sound: ${e.sound.soundId} from ${e.sound.offsetS ?? 0}s at ${e.sound.volume}, own sound ${e.originalVolume}`);
    if (e.captions) out.push(`    word-by-word captions: ${e.captions.words.length} words`);
  }
  return out;
}

function ask(a: Any, i: number): string[] {
  const out = [`- ${i + 1}. ${a.id} ${a.style ?? "style: you decide"}${a.first ? " · FIRST, before the redos" : ""}${a.lastError ? ` (last try failed: ${one(a.lastError)})` : ""}`];
  out.push(`    his words: ${a.words ? String(a.words).trim() : "(none)"}`);
  const b = a.remakeBrief as Any | undefined;
  if (a.remake) {
    out.push(`    A NEW TRY (number ${(b?.tries ?? 1) + 1}) of his posted reel "${one(a.remake.title, 100)}"${b?.postedAt ? `, posted ${String(b.postedAt).slice(0, 10)}` : ""}: at least two of opening, song, words, footage must differ from every earlier try`);
    if (b?.views != null) out.push(`    it got: ${n(b.views)} views${held(b)}. ${b.judged ?? ""}`.trimEnd());
    if (b?.caption) out.push(`    its caption: "${one(b.caption, 300)}"`);
    out.push(...cutLines(b?.previous?.edl));
  }
  if (a.part) out.push(`    this part of it: ${a.part.mediaId} ${a.part.inS}-${a.part.outS}`);
  out.push(...(a.clips.length ? a.clips.map((c: Any) => `    clip ${c.id} ${secs(c.durationS)} ${c.videoType ?? "untyped"} ${c.lifecycle} ${c.name ?? ""}`) : ["    clips: you pick"]));
  return out;
}

/** How long people stayed: the number that says most about an edit. */
const held = (r: Any): string => `${r.avgWatchS ? ` watched ${r.avgWatchS}s on average` : ""}${r.skippedPct != null ? ` ${r.skippedPct}% gone in the first 3s` : ""}`;

export function formatState(s: Any): string {
  const L: string[] = [];
  const part = (title: string, lines: string[]) => {
    if (lines.length) L.push("", `## ${title}`, ...lines);
  };
  L.push(`queue: ${s.queue.review} in Review, ${s.queue.ready} ready, ${s.queue.scheduledVideos} scheduled${s.queue.lastScheduledFor ? ` (last ${String(s.queue.lastScheduledFor).slice(0, 10)})` : ""}`);
  if (s.phone) L.push(`phone: ${!s.phone.ready ? "notifications aren't set up on the server" : s.phone.devices ? `${s.phone.devices} device(s) signed up` : "no device signed up"}${s.phone.last ? ` · ${s.phone.last}` : ""}`);
  part("Rules (his taste, follow every one)", (s.rules ?? []).map((r: Any) => `- [${r.id}] ${r.scope}: ${r.text}`));
  part("Also learned before Claude edited", (s.learnedBefore ?? []).map((t: string) => `- ${t}`));
  part("He took these off the list (never add them again)", (s.rulesRemoved ?? []).map((t: string) => `- ${t}`));
  part("New words from him (do what they say, then sort them into rules)", (s.notes ?? []).map((x: Any) => `- [${x.id}] ${x.kind}${x.about ? ` "${one(x.about, 60)}"` : ""}${x.videoType ? ` ${x.videoType}` : ""}: ${String(x.text).trim()}`));
  part("Redos", (s.redos ?? []).flatMap(redo));
  part("What he asked for, in this order", (s.asks ?? []).flatMap(ask));
  const by = new Map<string, Any[]>();
  for (const x of s.style ?? []) by.set(x.format, [...(by.get(x.format) ?? []), x]);
  part("Style sources (his own finished videos count most)", [...by].flatMap(([format, list]) => [`${format}:`, ...list.map((x) => `- ${x.id} ${x.mine ? "HIS" : "example"} ${secs(x.durationS)} ${x.text ?? "(not looked at yet)"}`)]));
  if (s.performance) {
    const p = s.performance as Any;
    part(`What worked on his accounts (last ${p.days} days)`, [
      ...p.findings.map((f: string) => `- ${f}`),
      ...p.platforms.flatMap((pl: Any) => [
        `${pl.platform}: ${pl.posts} posts, middle one ${n(pl.medianViews)} views. Best:`,
        ...pl.best.map((b: Any) => `- ${n(b.views)} views${b.timesMedian ? ` (${b.timesMedian}x)` : ""} ${secs(b.durationS)} ${b.day} "${one(b.hook, 80)}"${held(b)}${b.engagementPct != null ? ` ${b.engagementPct}% engaged` : ""}${b.saves ? ` ${n(b.saves)} saves` : ""}${b.shares ? ` ${n(b.shares)} shares` : ""}${b.mediaId ? ` video ${b.mediaId}` : ""}`),
      ]),
    ]);
  }
  part(
    "Earlier edits, newest first",
    (s.recent ?? []).map((e: Any) => {
      const results = (e.results ?? []).map((r: Any) => `${r.platform} ${n(r.views)} views${held(r)}`).join(", ");
      return `- ${e.outcome === "waiting" ? e.id : e.id.slice(0, 8)} ${e.template}${e.version ? ` ${e.version}` : ""} ${e.outcome ?? e.status} "${one(e.title, 70)}"${e.soundId ? ` sound ${e.soundId.slice(0, 8)}` : ""}${results ? ` · ${results}` : ""}${e.discardedBecause ? ` · discarded because: ${one(e.discardedBecause, 400)}` : ""}${e.error ? ` · ${one(e.error)}` : ""}`;
    }),
  );
  part("Who made the videos so far", (s.editors ?? []).map((e: Any) => `- ${e.by}: ${e.made} made, ${e.posted} posted, ${e.discarded} discarded or replaced${e.last ? `, last ${String(e.last).slice(0, 10)}` : ""}`));
  if (s.gymSplit) part("Gym split", [JSON.stringify(s.gymSplit)]);
  part("Captions used lately (don't repeat them)", (s.recentCaptions ?? []).map((c: string) => `- ${one(c, 110)}`));
  return L.join("\n");
}
