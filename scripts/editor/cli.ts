// Claude's editing bench for a cloud session (skill: .claude/skills/edit-videos). One-line summaries on stdout,
// files under logs/editor (gitignored). Nothing here can approve, schedule, post or delete: `submit` puts a finished
// video in Review; `notes` and `rules` keep what was learned. That's all the app's editor API allows.
//   pnpm -s editor todo                 one line: is there anything to do?
//   pnpm -s editor state [--json] | clips [--days 400] [--type workout] [--new: nobody looked at them] [--used] [--all] [--skip 150]
//   pnpm -s editor sounds | listen <sound id…> | listen --new           measures a sound once and keeps it in the app
//   pnpm -s editor add-sounds <file.json>   { "sounds": [{ file, name, use: gym|talk|any, text? }] }: cuts from audio he sent, into Sounds
//   pnpm -s editor get <id…> | get-sound <id…>
//   pnpm -s editor notes <file.json>    { "notes": [{ id, kind?, format?, text }], "examples": [{ id, format }], "sounds": [{ id, text }] }: one line each
//   pnpm -s editor rules <file.json>    { "add": [{ text, scope, from }], "change": [{ id, text }], "drop": [id], "read": [note id] }
//   pnpm -s editor look <id|file> [--from 0] [--to 20] [--every 1]     contact sheet with times
//   pnpm -s editor hear <id> [--from 600 --to 690]                     speech; a long take: phrases, then words of a part
//   pnpm -s editor captions <plan.json>                                writes the spoken words into the plan, to proofread
//   pnpm -s editor plan <request, redo or edit id> [name]              a plan file to start from: his request, or that edit as it was
//   pnpm -s editor check|render|submit <plan.json> · status <editId>    plan, render and submit move the bar in Review
//   pnpm -s editor moments <file.json>  { "takes": [{ clip, moments: [{ from, to, title, why, said }] }] }: parts of a long talk, for him to pick from
//   pnpm -s editor cant <request or redo id> "why"                     it can't be made; he reads why in Review
//   pnpm -s editor uploads [--lines 60]                                his last uploads and what the phone did, when one didn't work
//   pnpm -s editor leave                                               done for now: Review stops saying Claude is at work
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { checkCloudEdit, CLOUD_FORMATS, edlLoudnessArgs, GYM_SOUND, hashtagProblem, isCloudTemplate, isCloudVideoType, mixVolumes, outputDuration, parseEdl, parseLoudnormMeasurement, parseHide, parseSilenceSegments, runEdl, runQa, SILENCE_DB, SILENCE_MIN_S, studioFontFor, studioFonts, type Edl, type Hide } from "../../packages/media/src/index.js";
import { api, download, get, postFile, uploadEdit } from "./api.js";
import { gymLook, lightOf, lightProblem, type LightWish } from "./light.js";
import { listen, soundLine } from "./listen.js";
import { formatState, longTakes, todoLine } from "./state.js";
import { captionWords, clippedWords, falseStarts, formatWords, phrases, type Words } from "./speech.js";
import { formatUploads, type UploadsAnswer } from "./uploads.js";
import { cutPiece, DOWNLOAD_MAX_BYTES, localSource, LONG_S, lumaHistogram, measurePeak, pictureFilter, pool, remoteSize, remoteSource, sceneTimes, sh, sourceInfo, type Source, type SourceInfo } from "./source.js";

const ROOT = resolve("logs/editor");
const dir = (d: string) => {
  const p = join(ROOT, d);
  mkdirSync(p, { recursive: true });
  return p;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clipPath = (id: string) => join(dir("clips"), `${id.toLowerCase()}.mp4`);
const say = (l: string) => console.log(l);

export function parseArgs(argv: string[]): { pos: string[]; opt: Record<string, string> } {
  const pos: string[] = [];
  const opt: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) pos.push(a);
    else if (argv[i + 1] != null && !argv[i + 1]!.startsWith("--")) opt[a.slice(2)] = argv[++i]!;
    else opt[a.slice(2)] = "1";
  }
  return { pos, opt };
}
const num = (v: string | undefined, d: number) => (v != null && Number.isFinite(Number(v)) ? Number(v) : d);

export interface Plan {
  template: string;
  videoType: string;
  caption: string;
  title: string;
  note?: string;
  redoId?: string;
  /** Something he asked for (his list) that this video answers. */
  askId?: string;
  /** Another version of an edit waiting in Review, or (fixOf) the one that takes its place. */
  variantOf?: string;
  fixOf?: string;
  /** Clip id → 0.6..1.8: below 1 dims, above 1 lifts. Washed-down whites are fixed without asking (light.ts). */
  gamma?: Record<string, number>;
  /** Gym videos get the look he likes by themselves (gymLook); this moves it one step. A `gamma` or a `grade` by hand turns it off. */
  light?: LightWish;
  /** Gym videos with a song: how much of the sound is the gym, 0.25 to 0.4, from 0.05 when he asks for a quiet gym (GYM_SOUND). `render` works out the volumes. */
  gymShare?: number;
  /** Wide footage: where the speaker is, 0 (left) to 1 (right). One number, or one per cut (null = the middle). */
  focus?: number | Array<number | null>;
  /** Clip id → what mustn't be seen in it: `zoom` in past it, `blur` it, or `paint` it over (packages/media cloud-edits.ts, Hide). */
  hide?: Record<string, Hide>;
  /** Set by `captions`: the cuts its words belong to. */
  captionsFor?: string;
  edl: unknown;
}
const cutsOf = (edl: Edl) => edl.clips.map((c) => `${c.inS}-${c.outS}`).join(" ");
/** What the finished file is made of. The caption, the title and the note can change without rendering again. */
export const madeOf = (p: Pick<Plan, "template" | "gamma" | "light" | "focus" | "gymShare" | "hide">, edl: Edl): string => JSON.stringify([p.template, p.gamma ?? null, p.light ?? null, p.focus ?? null, p.gymShare ?? null, edl, ...(p.hide ? [p.hide] : [])]);
const madeFile = (out: string) => `${out.slice(0, -4)}.made.json`;
function readPlan(file: string): { plan: Plan; edl: Edl } {
  const plan = JSON.parse(readFileSync(file, "utf8")) as Plan;
  const p = parseEdl(plan.edl);
  if (!p.ok) throw new Error(p.error);
  return { plan, edl: p.edl };
}
const outFor = (file: string) => join(dir("out"), `${basename(file).replace(/\.json$/i, "")}.mp4`);

function ffmpeg(args: string[]) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg: ${(r.stderr || "failed").trim().split("\n").pop()}`);
}

/** Frames with their times in one picture, at most 30 to a sheet. */
async function sheet(src: Source, info: SourceInfo, out: string, o: { from?: number; to?: number; every?: number }): Promise<{ frames: number; every: number }> {
  const from = Math.max(0, o.from ?? 0);
  const to = Math.min(info.durationS, o.to ?? info.durationS);
  if (to <= from) throw new Error("Nothing to look at between those times.");
  const every = Math.max(o.every ?? 0, (to - from) / 30, 0.1);
  const cols = info.width > info.height ? 4 : 6;
  const stamp = (t: string) => `scale=${info.width > info.height ? 360 : 240}:-2,drawtext=fontfile=${studioFonts().bold}:text='${t}':x=6:y=6:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6`;
  const tile = (n: number) => `tile=${Math.min(cols, n)}x${Math.ceil(n / Math.min(cols, n))}`;
  if (!src.remote && to - from <= LONG_S) {
    const n = Math.max(1, Math.min(30, Math.floor((to - from) / every + 1e-6)));
    ffmpeg(["-ss", String(from), "-t", String(to - from), "-i", src.input, "-an", "-vf", `fps=1/${every}:round=up,${stamp(`%{pts\\:flt\\:${from}}`)},${tile(n)}`, "-frames:v", "1", "-q:v", "4", out]);
    return { frames: n, every };
  }
  // Far apart or far away: jump to each frame instead of reading everything in between.
  const times = sceneTimes(from, to, every);
  const tmp = mkdtempSync(join(dir("sheets"), ".frames-"));
  try {
    await pool(times, 4, (t, i) => sh("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...src.pre, "-ss", String(t), "-i", src.input, "-an", "-frames:v", "1", "-vf", stamp(`${t}`), "-q:v", "4", join(tmp, `${i}.jpg`)]));
    ffmpeg(["-start_number", "0", "-i", join(tmp, "%d.jpg"), "-vf", tile(times.length), "-frames:v", "1", "-q:v", "4", out]);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // this sheet's own frames
  }
  return { frames: times.length, every };
}

async function fetchFile(kind: "clip" | "sound", id: string): Promise<string> {
  if (!UUID.test(id)) throw new Error(`${id} isn't an id.`);
  const cached = kind === "clip" ? clipPath(id) : join(dir("sounds"), id.toLowerCase());
  if (existsSync(cached)) return cached;
  const f = await get<{ url: string }>(`/file?kind=${kind}&id=${id}`);
  await download(f.url, `${cached}.part`);
  renameSync(`${cached}.part`, cached);
  return cached;
}

/** A clip to look at or cut: the downloaded file, or (a long recording) its link. */
const sources = new Map<string, Promise<{ src: Source; info: SourceInfo }>>();
function openClip(id: string): Promise<{ src: Source; info: SourceInfo }> {
  if (!UUID.test(id)) return Promise.reject(new Error(`${id} isn't an id.`));
  const key = id.toLowerCase();
  if (!sources.has(key))
    sources.set(
      key,
      (async () => {
        let src: Source;
        if (existsSync(clipPath(key))) src = localSource(clipPath(key));
        else {
          const { url } = await get<{ url: string }>(`/file?kind=clip&id=${key}`);
          src = (await remoteSize(url)) > num(process.env.EDITOR_DOWNLOAD_MAX_BYTES, DOWNLOAD_MAX_BYTES) ? remoteSource(url) : localSource(await fetchFile("clip", key));
        }
        return { src, info: await sourceInfo(src) };
      })(),
    );
  return sources.get(key)!;
}

const wordsFile = (id: string) => join(dir("words"), `${id.toLowerCase()}.json`);
async function writeWords(sound: string, kept: string): Promise<Words> {
  await sh("python3", [join("scripts", "editor", "hear.py"), sound, `${kept}.part`]);
  renameSync(`${kept}.part`, kept);
  return JSON.parse(readFileSync(kept, "utf8")) as Words;
}

/** What was said, with word times. Listened to once per clip: kept here in logs/editor/words, and in the app for the next session. */
async function hear(id: string): Promise<Words> {
  const kept = wordsFile(id);
  if (existsSync(kept)) return JSON.parse(readFileSync(kept, "utf8")) as Words;
  const before = await api<{ phrases?: Words | null }>("GET", `/words?id=${id}`).catch(() => null);
  if (before?.status === 200 && before.body?.phrases) {
    writeFileSync(kept, JSON.stringify(before.body.phrases));
    return before.body.phrases;
  }
  const { src, info } = await openClip(id);
  if (!info.hasAudio) throw new Error("This clip has no sound.");
  const wav = join(dir("audio"), `${id.toLowerCase()}.wav`);
  if (!existsSync(wav)) {
    await sh("ffmpeg", ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...src.pre, "-i", src.input, "-vn", "-ac", "1", "-ar", "16000", `${wav}.part.wav`]);
    renameSync(`${wav}.part.wav`, wav);
  }
  // A long talk takes minutes: Review keeps showing that Claude is at work.
  const alive = setInterval(() => void progress({ here: true }), 4 * 60_000);
  try {
    const words = await writeWords(wav, kept);
    const r = await api("POST", "/words/save", { id, phrases: words }).catch(() => null);
    if (r?.status !== 200) say("(heard, but the app didn't keep it: another session will have to listen again)");
    return words;
  } finally {
    clearInterval(alive);
  }
}

/** Pauses in a stretch of a take, from the sound `hear` kept, or (the words came from the app) from the clip itself. */
async function pauses(id: string, from: number, to: number): Promise<Array<{ start: number; end: number }>> {
  const wav = join(dir("audio"), `${id.toLowerCase()}.wav`);
  const { src } = existsSync(wav) ? { src: localSource(wav) } : await openClip(id);
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-nostdin", ...src.pre, "-ss", String(from), "-t", String(to - from), "-i", src.input, "-vn", "-ac", "1", "-ar", "16000", "-af", `silencedetect=n=${SILENCE_DB}dB:d=${SILENCE_MIN_S}`, "-f", "null", "-"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("The pauses couldn't be measured.");
  return parseSilenceSegments(r.stderr, to - from).map((x) => ({ start: from + x.start, end: from + x.end }));
}

/** Tells the app how far this video is, for the bar he sees. Never a reason to stop. */
const progress = (body: Record<string, unknown>) => api<{ busy?: boolean }>("POST", "/progress", { ...body, by: sessionName() }).catch(() => null);
/** A name for this machine's session, made up once: two sessions at the same time must not make the same videos. */
function sessionName(): string {
  const f = join(dir("."), "session");
  if (!existsSync(f)) writeFileSync(f, randomUUID());
  return readFileSync(f, "utf8").trim();
}
/** Older footage counts too: at 60 days a hundred clips he filmed in the fall were never looked at (2026-12-24). */
const CLIP_DAYS = 400;
const BUSY = "another editing session is at work on his list. Leave it to that one and stop here.";
const report = (plan: Plan, stage: "looking" | "cutting" | "checking" | "sending") => progress(plan.redoId || plan.askId ? { id: plan.redoId ?? plan.askId, stage } : { id: "own", stage, name: plan.title || "An idea of its own" });

/** A plan to fill in for something he asked for: his style, his clips. */
export function askFile(a: Record<string, any>): Plan {
  // A new try starts from the version he posted, light and hidden signs included.
  const old = a.remakeBrief?.previous;
  if (old?.edl) return { askId: a.id, template: old.template ?? a.style ?? "gym-edit", videoType: old.videoType ?? "workout", caption: "", title: "", note: "", ...(old.bench ?? {}), edl: old.edl } as Plan;
  const speaks = a.clips[0]?.videoType === "yap" || a.clips[0]?.videoType === "trading" || a.style === "talking" || a.style === "montage";
  const cuts = a.part ? [a.part] : a.clips.map((c: Record<string, any>) => ({ mediaId: c.id, inS: 0, outS: Math.round((c.durationS ?? 10) * 100) / 100 }));
  return {
    askId: a.id,
    template: a.style ?? (speaks ? "talking" : "gym-edit"),
    videoType: a.style === "montage" ? "trading" : speaks ? (a.clips[0]?.videoType === "trading" ? "trading" : "yap") : "workout",
    caption: "",
    title: "",
    note: "",
    edl: { v: 1, fit: "fill", clips: cuts.map((c: Record<string, any>) => ({ mediaId: c.mediaId, inS: c.inS, outS: c.outS, speed: 1 })), texts: [], sound: null, originalVolume: 1, coverS: 1 },
  };
}

const focusOf = (plan: Plan, i: number) => (Array.isArray(plan.focus) ? plan.focus[i] : plan.focus) ?? null;
/** Light, crop and mix are done here; the app only remembers them, for the session that changes this edit later (`plan`). */
const forServer = ({ gamma, light, focus, gymShare, hide, captionsFor: _, ...plan }: Plan) => ({ ...plan, bench: { gamma, light, focus, gymShare, hide } });

/** An edit from the app as a plan file: its words, cuts, light and crop, and what handing it in answers. */
export function planFile(p: Record<string, any>): Plan {
  const { redoId, fixOf, bench, edl, ...words } = p;
  return { ...(redoId ? { redoId } : fixOf ? { fixOf } : {}), ...words, note: "", ...(bench ?? {}), ...(edl.captions ? { captionsFor: cutsOf(edl) } : {}), edl } as Plan;
}

/** Song and gym at the share he asked for: both measured in these very cuts, then written into the plan. */
async function setMix(file: string, plan: Plan, edl: Edl, inputs: { clipPaths: string[]; clipHasAudio: boolean[]; soundPath: string; fontPath: string }): Promise<Edl> {
  const loud = async (e: Edl) => {
    const m = parseLoudnormMeasurement(await sh("ffmpeg", edlLoudnessArgs(e, inputs), { stderr: true }));
    if (!m) throw new Error("The sound couldn't be measured.");
    return m.inputIntegrated;
  };
  const [gym, song] = await Promise.all([loud({ ...edl, sound: null, originalVolume: 1 }), loud({ ...edl, originalVolume: 0, sound: { ...edl.sound!, volume: 1 } })]);
  const share = plan.gymShare ?? GYM_SOUND.share;
  const v = mixVolumes(gym, song, share);
  const raw = JSON.parse(readFileSync(file, "utf8")) as Plan & { edl: { originalVolume: number; sound: { volume: number } } };
  raw.edl.originalVolume = v.gym;
  raw.edl.sound.volume = v.song;
  writeFileSync(file, `${JSON.stringify(raw, null, 1)}\n`);
  say(`mix: gym ${Math.round(share * 100)}% / song ${Math.round((1 - share) * 100)}% (gym ${gym.toFixed(1)}, song ${song.toFixed(1)} LUFS → originalVolume ${v.gym}, volume ${v.song})`);
  return { ...edl, originalVolume: v.gym, sound: { ...edl.sound!, volume: v.song } };
}

async function localReport(plan: Plan, edl: Edl) {
  if (!isCloudTemplate(plan.template) || !isCloudVideoType(plan.videoType)) throw new Error(`template: ${Object.keys(CLOUD_FORMATS).join(", ")} · videoType: workout, physique, yap, trading`);
  const durations = new Map<string, number>();
  for (const id of new Set([...edl.clips, ...(edl.covers ?? [])].map((c) => c.mediaId))) durations.set(id, (await openClip(id)).info.durationS);
  const r = checkCloudEdit({ template: plan.template, videoType: plan.videoType, edl }, durations, { asked: !!(plan.redoId || plan.askId) });
  if (Array.isArray(plan.focus) && plan.focus.length !== edl.clips.length) r.errors.push(`focus needs one value per cut: ${edl.clips.length}, not ${plan.focus.length}.`);
  const quiet = plan.redoId || plan.askId ? GYM_SOUND.askedMin : GYM_SOUND.min;
  if (plan.gymShare != null && !(plan.gymShare >= quiet && plan.gymShare <= GYM_SOUND.max)) r.errors.push(`gymShare goes from ${quiet} to ${GYM_SOUND.max}.`);
  if (edl.captions && plan.captionsFor !== cutsOf(edl)) r.errors.push("The cuts changed after the captions were made. Run: editor captions <plan>.");
  const tags = hashtagProblem(plan.caption ?? "");
  if (tags) r.errors.push(`Caption: ${tags}.`);
  if (plan.light != null && plan.light !== "darker" && plan.light !== "brighter") r.errors.push('light is "darker" or "brighter".');
  for (const [id, h] of Object.entries(plan.hide ?? {})) {
    if (!durations.has(id)) r.errors.push(`hide: ${id.slice(0, 8)} isn't a clip in this video, so nothing would be hidden.`);
    else if (!parseHide(h)) r.errors.push(`hide for ${id.slice(0, 8)}: { "zoom": [left, top, size 0.6 to 1], "blur": [[left, top, width, height]], "paint": [[…]] }, all as shares of the picture and inside it.`);
  }
  const f = plan.focus == null ? [] : [plan.focus].flat();
  if (f.some((x) => x != null && !(x >= 0 && x <= 1))) r.errors.push("focus goes from 0 (left) to 1 (right).");
  return r;
}

/** Local rules, then the server's (clips, captions, repeats). Throws with every problem listed. */
async function check(file: string): Promise<{ plan: Plan; edl: Edl }> {
  const { plan, edl } = readPlan(file);
  const local = await localReport(plan, edl);
  const remote = await api<{ errors?: string[]; warnings?: string[] }>("POST", "/edits", { ...forServer(plan), edl, checkOnly: true });
  const errors = [...new Set([...local.errors, ...(remote.body.errors ?? (remote.status === 200 ? [] : [`The app answered ${remote.status}.`]))])];
  for (const w of new Set([...local.warnings, ...(remote.body.warnings ?? [])])) say(`note: ${w}`);
  if (errors.length) throw new Error(`${errors.length} rule${errors.length === 1 ? "" : "s"} broken:\n- ${errors.join("\n- ")}`);
  return { plan, edl };
}

export async function main(argv: string[]): Promise<void> {
  const [cmd = "", ...rest] = argv;
  const { pos, opt } = parseArgs(rest);
  if (cmd === "state") {
    const s = await get<Record<string, any>>("/state");
    // Reading all of it is where a session starts working; from here on the others stay out.
    if (!opt.json && !opt.quiet && (await progress({ here: true }))?.body?.busy) return say(`nothing to do: ${BUSY}`);
    return say(opt.json ? JSON.stringify(s, null, 1) : formatState(s));
  }
  if (cmd === "todo") {
    const [s, c] = await Promise.all([get<Record<string, any>>("/state"), get<{ clips: Array<Record<string, any>> }>(`/clips?days=${CLIP_DAYS}&limit=1000`)]);
    const line = todoLine(s, c.clips);
    // Only a question: it doesn't hold the list, so whoever comes next (his "Start now") isn't sent away for a quarter of an hour.
    if (!opt.quiet && (await progress({ asks: true, nothing: line.startsWith("nothing") }))?.body?.busy) return say(`nothing to do: ${BUSY}`);
    return say(line);
  }
  if (cmd === "uploads") return say(formatUploads(await get<UploadsAnswer>("/uploads"), num(opt.lines, 60)));
  if (cmd === "leave") {
    await progress({ left: true });
    return say("ok, the app knows you're done for now");
  }
  if (cmd === "cant") {
    if (!UUID.test(pos[0] ?? "") || !pos[1]) throw new Error('cant <request or redo id> "why, for him to read"');
    const r = await api<{ errors?: string[] }>("POST", "/progress", { id: pos[0], cant: pos.slice(1).join(" ") });
    if (r.status !== 200) throw new Error((r.body.errors ?? [`The app answered ${r.status}.`]).join("\n- "));
    return say("he sees why in Review");
  }
  if (cmd === "moments") {
    if (!pos[0] || !existsSync(pos[0])) throw new Error("moments <file.json>");
    const r = await api<{ errors?: string[]; takes?: number; saved?: number }>("POST", "/moments", JSON.parse(readFileSync(pos[0], "utf8")));
    if (r.status !== 200) throw new Error((r.body.errors ?? [`The app answered ${r.status}.`]).join("\n- "));
    return say(`${r.body.saved} moments from ${r.body.takes} takes, for him to pick from`);
  }
  if (cmd === "notes" || cmd === "rules") {
    if (!pos[0] || !existsSync(pos[0])) throw new Error(`${cmd} <file.json>`);
    const r = await api<{ errors?: string[]; saved?: number; filed?: number; heard?: number; notesLeft?: number; rules?: Array<{ id: string; scope: string; text: string }> }>("POST", `/${cmd}`, JSON.parse(readFileSync(pos[0], "utf8")));
    if (r.status !== 200) throw new Error((r.body.errors ?? [`The app answered ${r.status}.`]).join("\n- "));
    if (cmd === "notes") return say(`${r.body.saved} notes saved, ${r.body.filed} examples filed, ${r.body.heard ?? 0} sounds described`);
    for (const x of r.body.rules ?? []) say(`[${x.id}] ${x.scope}: ${x.text}`);
    return say(`${r.body.rules?.length ?? 0} rules, ${r.body.notesLeft} notes left to sort`);
  }
  if (cmd === "sounds" || cmd === "listen") {
    const { sounds } = await get<{ sounds: Array<Record<string, any>> }>("/sounds");
    if (cmd === "sounds") return say([...sounds.map(soundLine), `${sounds.length} sounds`].join("\n"));
    const pick = opt.new ? sounds.filter((s) => !s.line) : pos.map((id) => sounds.find((s) => s.id === id.toLowerCase()) ?? { id });
    if (!pick.length) return say(opt.new ? "every sound was listened to" : "listen <sound id…> | listen --new");
    const failed: string[] = [];
    for (const s of pick) {
      try {
        const file = await fetchFile("sound", s.id);
        const kept = wordsFile(s.id);
        // Without the speech tool the rest is still worth having.
        const words = existsSync(kept) ? (JSON.parse(readFileSync(kept, "utf8")) as Words) : await writeWords(file, kept).catch((err: Error) => (say(`${s.id.slice(0, 8)}: no words (${err.message.split("\n")[0]})`), null));
        const { heard, curve } = await listen(file, words);
        const r = await api<{ errors?: string[] }>("POST", "/notes", { sounds: [{ id: s.id, measured: heard }] });
        if (r.status !== 200) throw new Error((r.body.errors ?? [`The app answered ${r.status}.`]).join(" "));
        say(`${soundLine({ ...s, ...heard })}\n${curve.join("\n")}${words?.length ? `\nwords: ${phrases(words).slice(0, 12).join(" / ").slice(0, 900)}` : ""}\n`);
      } catch (err) {
        failed.push(`${s.id}: ${(err as Error).message.split("\n")[0]}`);
      }
    }
    if (failed.length) throw new Error(failed.join("\n"));
    return say(`Now write one line per sound: { "sounds": [{ "id": "…", "text": "…" }] } → editor notes <file>`);
  }
  if (cmd === "add-sounds") {
    if (!pos[0] || !existsSync(pos[0])) throw new Error('add-sounds <file.json>: { "sounds": [{ "file", "name", "use", "text" }] }');
    const list = (JSON.parse(readFileSync(pos[0], "utf8")) as { sounds?: Array<{ file: string; name: string; use?: string; text?: string }> }).sounds ?? [];
    const missing = list.filter((s) => !s.name || !existsSync(s.file));
    if (!list.length || missing.length) throw new Error(missing.length ? `no such file, or no name: ${missing.map((s) => s.file).join(", ")}` : "No sounds in that file.");
    const failed: string[] = [];
    let added = 0;
    for (const s of list) {
      try {
        const r = await postFile<{ id?: string; already?: boolean; error?: string }>(`/sounds/add?${new URLSearchParams({ name: basename(s.file), title: s.name, use: s.use ?? "any" })}`, s.file);
        if (!r.body?.id) throw new Error(r.body?.error ?? `The app answered ${r.status}.`);
        const { heard } = await listen(s.file, null);
        const n = await api<{ errors?: string[] }>("POST", "/notes", { sounds: [{ id: r.body.id, measured: heard, ...(s.text ? { text: s.text } : {}) }] });
        if (n.status !== 200) throw new Error(`added, but not described: ${(n.body.errors ?? [`The app answered ${n.status}.`]).join(" ")}`);
        if (!r.body.already) added++;
        say(`${r.body.id} ${s.name}${r.body.already ? " (he had it already)" : ""}`);
      } catch (err) {
        failed.push(`${s.name}: ${(err as Error).message.split("\n")[0]}`);
      }
    }
    if (failed.length) throw new Error(`${added} added, ${failed.length} not:\n${failed.join("\n")}`);
    return say(`${added} sounds added`);
  }
  if (cmd === "clips") {
    const p = new URLSearchParams({ days: opt.days ?? String(CLIP_DAYS), ...(opt.type ? { type: opt.type } : {}), ...(opt.used ? { used: "1" } : {}), ...(opt.new ? { new: "1" } : {}), ...(opt.skip ? { skip: opt.skip } : {}), ...(opt.limit ? { limit: opt.limit } : {}) });
    const { clips, total } = await get<{ clips: Array<Record<string, any>>; total?: number }>(`/clips?${p}`);
    // Finished videos and clips set aside aren't footage; what an earlier session saw saves looking again.
    const shown = opt.all ? clips : clips.filter((c) => !c.note || c.note.kind === "footage");
    const long = new Set(longTakes(clips).map((c) => c.id));
    for (const c of shown)
      say(`${c.id} ${c.day} ${c.recordedAt.slice(11, 16)}Z ${c.durationS ? `${Math.round(c.durationS)}s` : "?s"} ${c.width && c.height ? `${c.width}x${c.height} ` : ""}${c.videoType ?? "untyped"} ${c.role} ${c.lifecycle}${c.topic ? ` topic="${c.topic}"` : ""}${c.folder ? ` folder="${c.folder}"` : ""}${c.shown.length ? ` shown=${JSON.stringify(c.shown)}` : ""} ${c.name ?? ""}${c.note ? ` | ${c.note.kind === "footage" ? "" : `${c.note.kind.toUpperCase()}${c.note.format ? ` ${c.note.format}` : ""}: `}${c.note.text}` : ""}${long.has(c.id) ? " · long talk, not gone through" : ""}`);
    const upTo = num(opt.skip, 0) + clips.length;
    return say(`${shown.length} clips${shown.length < clips.length ? ` (${clips.length - shown.length} finished or set aside: --all)` : ""}${total && total > upTo ? ` · THERE ARE MORE: this goes up to number ${upTo} of ${total}, newest first. Next: --skip ${upTo}` : ""}`);
  }
  if (cmd === "get" || cmd === "get-sound") {
    for (let i = 0; i < pos.length; i += 3)
      await Promise.all(
        pos.slice(i, i + 3).map(async (id) => {
          if (cmd === "get-sound") return say(`${id} ok ${await fetchFile("sound", id)}`);
          const { src, info: p } = await openClip(id);
          const size = src.remote ? "long: stays in storage, look/hear/render read what they need" : `${Math.round(statSync(src.input).size / 1e6)}MB`;
          say(`${id} ${p.durationS.toFixed(1)}s ${p.width}x${p.height} ${p.hasAudio ? "sound" : "silent"}${p.hdr ? " HDR" : ""} ${size}`);
        }),
      );
    return;
  }
  if (cmd === "look" || cmd === "hear") void progress({ here: true }); // these can take a while: Review keeps showing that Claude is at work
  if (cmd === "look") {
    const isId = !!pos[0] && UUID.test(pos[0]);
    if (!pos[0] || (!isId && !existsSync(pos[0]))) throw new Error("look <clip id | file>");
    const file = localSource(pos[0]);
    const { src, info } = isId ? await openClip(pos[0]) : { src: file, info: await sourceInfo(file) };
    const o = { from: num(opt.from, 0), to: opt.to ? num(opt.to, 0) : undefined, every: opt.every ? num(opt.every, 1) : undefined };
    const out = join(dir("sheets"), `${basename(pos[0]).replace(/\.\w+$/, "")}-${o.from}-${o.to ?? "end"}.jpg`);
    const s = await sheet(src, info, out, o);
    return say(`${out} (${s.frames} frames, one every ${s.every.toFixed(2)}s)`);
  }
  if (cmd === "hear") {
    const id = pos[0] ?? "";
    const words = await hear(id);
    const { info } = await openClip(id);
    const from = num(opt.from, 0);
    const to = num(opt.to, info.durationS);
    // A short take, or a chosen part: every word with its time, and the pauses. A whole long take: one line per phrase.
    const close = to - from <= LONG_S || opt.from != null || opt.to != null;
    for (const l of close ? formatWords(words, from, to) : phrases(words)) say(l);
    for (const f of falseStarts(words)) if (f.again > from && f.s < to) say(`false start? ${f.s.toFixed(2)}, begins again at ${f.again.toFixed(2)}: ${f.text}`);
    if (!close) return say(`${words.length} phrases of ${Math.round(info.durationS / 60)} min. Times of the words: hear ${id} --from <s> --to <s>`);
    return say(`silences: ${(await pauses(id, from, to)).map((x) => `${x.start.toFixed(2)}-${x.end.toFixed(2)}`).join(" ") || "none"}`);
  }
  if (cmd === "captions") {
    const { plan, edl } = readPlan(pos[0] ?? "");
    if (plan.template !== "talking") throw new Error("Captions are for talking videos.");
    const takes = [...new Set(edl.clips.map((c) => c.mediaId))];
    const heard = new Map<string, Words>();
    for (const id of takes) heard.set(id, await hear(id)); // one at a time: listening takes the whole machine
    const words = captionWords(heard, edl.clips);
    if (!words.length) throw new Error("No words were heard in these cuts.");
    const raw = plan.edl as Record<string, unknown>;
    const y = (raw.captions as { y?: number } | undefined)?.y;
    // One word per line, so a misheard one is easy to correct in the file.
    const next = { ...plan, captionsFor: cutsOf(edl), edl: { ...raw, captions: { ...(y != null ? { y } : {}), words: "WORDS" } } };
    writeFileSync(pos[0]!, `${JSON.stringify(next, null, 1).replace('"WORDS"', () => `[\n${words.map((w) => `    ${JSON.stringify(w)}`).join(",\n")}\n   ]`)}\n`);
    for (const c of clippedWords(heard, edl.clips)) say(`cut ${c.clip} ${c.at === "start" ? "starts" : "ends"} inside a word: "${c.word}" runs from ${c.s.toFixed(2)} to ${c.e.toFixed(2)}. Move the cut and run captions again.`);
    return say(`${words.length} words written into ${pos[0]}. Read them, correct what was misheard:\n${words.map((w) => w[0]).join(" ")}`);
  }
  if (cmd === "plan") {
    const ask = ((await get<{ asks?: Array<Record<string, any>> }>("/state")).asks ?? []).find((a) => a.id === pos[0]?.toLowerCase());
    const { plan } = ask ? { plan: { ...askFile(ask) } as Record<string, any> } : await get<{ plan: Record<string, any> | null }>(`/edits/${pos[0]}`);
    if (!plan?.edl) throw new Error("That edit has no plan to start from.");
    if ((plan.redoId || ask) && (await report(plan as Plan, "looking"))?.body?.busy) throw new Error(BUSY);
    const file = join(ROOT, `${(pos[1] ?? pos[0]!.slice(0, 8)).replace(/\.json$/i, "").replace(/[^\w-]+/g, "-")}.json`);
    mkdirSync(ROOT, { recursive: true });
    writeFileSync(file, `${JSON.stringify(ask ? plan : planFile(plan), null, 1)}\n`, { flag: "wx" }); // never over a plan that's there
    return say(`${file} (${ask ? ask.remakeBrief?.previous?.edl ? "the reel he posted: now make it differ in at least two ways" : "what he asked for: his clips whole, now cut it" : plan.redoId ? "answers his redo" : plan.fixOf ? "takes the place of the one in Review" : "a copy: handing it in makes a new video"})`);
  }
  if (cmd === "status") return say(JSON.stringify(await get(`/edits/${pos[0]}`)));
  const file = pos[0];
  if (!file || !["check", "render", "submit"].includes(cmd)) throw new Error("editor todo|state|clips|sounds|listen|add-sounds|get|get-sound|notes|rules|look|hear|captions|moments|plan|check|render|submit|cant|uploads|leave|status");
  if (cmd === "check") {
    const { edl } = await check(file);
    return say(`ok: ${outputDuration(edl)}s, ${edl.clips.length} cuts, ${edl.texts.length} texts`);
  }
  const out = outFor(file);
  if (cmd === "render") {
    const { plan, edl: planned } = readPlan(file);
    const r0 = await localReport(plan, planned);
    if (r0.errors.length) throw new Error(`rules broken:\n- ${r0.errors.join("\n- ")}`);
    await report(plan, "cutting");
    // A slow render mustn't look like a session that's gone: another one would make the same video.
    setInterval(() => void progress({ here: true }), 4 * 60_000).unref();
    const took: string[] = [];
    const timed = async <T>(step: string, f: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      const r = await f();
      took.push(`${step} ${((Date.now() - t) / 1000).toFixed(1)}`);
      return r;
    };
    const fonts = studioFonts();
    const soundPath = planned.sound ? await fetchFile("sound", planned.sound.soundId) : undefined;
    const gym = plan.template !== "talking" && plan.template !== "montage";
    const byHand = !!Object.keys(plan.gamma ?? {}).length || (planned.grade ?? "none") !== "none";
    const peaks = new Map<string, number>();
    const looks = new Map<string, string>();
    await timed("light", async () => {
      for (const id of new Set([...planned.clips, ...(planned.covers ?? [])].map((c) => c.mediaId))) {
        const { src, info } = await openClip(id);
        const peak = info.hdr ? 1 : await measurePeak(src, info);
        peaks.set(id, peak);
        const g = plan.gamma?.[id];
        const done = [info.hdr ? "HDR to normal" : "", pictureFilter({ ...info, hdr: false }, { peak }) ? `white was at ${Math.round(peak * 100)}%` : "", g && g !== 1 ? `gamma ${g}` : ""].filter(Boolean);
        if (gym && !byHand) {
          // One curve per clip, from all its cuts in this video, so the light doesn't jump between them.
          const look = gymLook(await lumaHistogram(src, planned.clips.filter((c) => c.mediaId === id), pictureFilter(info, { peak })), plan.light);
          if (look) looks.set(id, look.filter);
          if (look) done.push(`gym look${plan.light ? `, ${plan.light}` : ""}`);
        }
        if (done.length) say(`light: ${id.slice(0, 8)} (${done.join(", ")})`);
      }
    });
    // A cut that needs its picture changed, or comes out of a long recording, is made once as its own small file.
    const cuts = await timed("cuts", () => pool(planned.clips, 2, async (c, i) => {
      const { src, info } = await openClip(c.mediaId);
      const filter = pictureFilter(info, { peak: peaks.get(c.mediaId)!, gamma: plan.gamma?.[c.mediaId], focus: focusOf(plan, i), look: looks.get(c.mediaId), hide: plan.hide?.[c.mediaId] });
      if (!filter && !src.remote && info.durationS <= LONG_S) return { path: src.input, clip: c };
      return { path: await cutPiece(src, info, { id: c.mediaId, inS: c.inS, outS: c.outS, filter, dir: dir("pieces") }), clip: { ...c, inS: 0, outS: Math.round((c.outS - c.inS) * 1000) / 1000 } };
    }));
    // What lies over the talk gets the same light, cut out of its own clip; a sideways one keeps its crop for runEdl.
    const laid = await pool(planned.covers ?? [], 2, async (c) => {
      const { src, info } = await openClip(c.mediaId);
      const filter = pictureFilter(info, { peak: peaks.get(c.mediaId)!, gamma: plan.gamma?.[c.mediaId], hide: plan.hide?.[c.mediaId] });
      if (!filter && !src.remote && info.durationS <= LONG_S) return { path: src.input, cover: c };
      return { path: await cutPiece(src, info, { id: c.mediaId, inS: c.inS, outS: c.inS + c.endS - c.startS, filter, dir: dir("pieces") }), cover: { ...c, inS: 0 } };
    });
    const draft = `${out.slice(0, -4)}.${process.pid}.part.mp4`; // runEdl never overwrites a file
    const covers = laid.length ? { covers: laid.map((c) => c.cover) } : {};
    const coverPaths = laid.map((c) => c.path);
    const clips = cuts.map((c) => c.clip);
    const clipPaths = cuts.map((c) => c.path);
    const clipHasAudio = await Promise.all(planned.clips.map(async (c) => (await openClip(c.mediaId)).info.hasAudio));
    const edl = gym && soundPath ? { ...(await timed("mix", () => setMix(file, plan, { ...planned, clips }, { clipPaths, clipHasAudio, soundPath, fontPath: fonts.bold }))) } : { ...planned, clips, ...covers };
    const r = await timed("render", () => runEdl(edl, { clipPaths, coverPaths, soundPath, fontPath: fonts.bold, plainFontPath: fonts.plain, fontFor: studioFontFor(), outPath: draft }));
    renameSync(draft, out); // replaces this plan's earlier try, only once the new one is complete
    writeFileSync(madeFile(out), madeOf(plan, { ...planned, originalVolume: edl.originalVolume, sound: edl.sound }));
    const qa = await timed("qa", () => runQa(out));
    const s = join(dir("sheets"), `${basename(out, ".mp4")}-out.jpg`);
    await timed("frames", async () => sheet(localSource(out), await sourceInfo(localSource(out)), s, {}));
    const done = localSource(out);
    const note = gym ? lightProblem(lightOf(await timed("light check", () => lumaHistogram(done, [{ inS: 0, outS: r.durationS }], null)))) : null;
    await report(plan, "checking");
    if (note) say(`LIGHT, fix this before you hand it in: ${note}`);
    return say(`${out} ${r.durationS.toFixed(1)}s ${Math.round(statSync(out).size / 1e6)}MB · qa: ${[...qa.issues, ...qa.warnings].map((i: any) => i.message ?? i.code ?? String(i)).join("; ") || "clean"} · frames: ${s} · seconds: ${took.join(", ")}`);
  }
  // submit
  if (!existsSync(out)) throw new Error("Render it first, then look at it.");
  const { plan, edl } = await check(file);
  if (!existsSync(madeFile(out)) || readFileSync(madeFile(out), "utf8") !== madeOf(plan, edl)) throw new Error("The video changed after the last render. Render it again.");
  await report(plan, "sending");
  const open = await api<{ id?: string; partSize?: number; errors?: string[] }>("POST", "/edits", { ...forServer(plan), edl, sizeBytes: statSync(out).size });
  if (!open.body.id) throw new Error((open.body.errors ?? ["The app didn't take it."]).join("\n"));
  const id = open.body.id;
  try {
    await uploadEdit(id, out, open.body.partSize!);
  } catch (err) {
    await api("POST", `/edits/${id}/cancel`).catch(() => {});
    throw err;
  }
  for (let i = 0; i < 40; i++) {
    const s = await get<{ status: string; error: string | null }>(`/edits/${id}`);
    if (s.status === "done") return say(`in Review: ${id}`);
    if (s.status === "failed") throw new Error(`The app couldn't file it: ${s.error}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  say(`handed in, still being filed: ${id} (check with: status ${id})`);
}

if (process.argv[1] && /editor[\\/]cli\.ts$/.test(process.argv[1]))
  main(process.argv.slice(2)).catch((err) => {
    console.error(`FAIL ${(err as Error).message}`);
    process.exit(1);
  });
