// Claude's editing bench for a cloud session (skill: .claude/skills/edit-videos). One-line summaries on stdout,
// files under logs/editor (gitignored). Nothing here can approve, schedule, post or delete: `submit` puts a finished
// video in Review and that's all the app's editor API allows.
//   pnpm -s editor state | clips [--days 60] [--type workout] [--used] | sounds
//   pnpm -s editor get <id…> | get-sound <id…>
//   pnpm -s editor look <id|file> [--from 0] [--to 20] [--every 1]     contact sheet with times
//   pnpm -s editor hear <id>                                           speech with times (talking takes)
//   pnpm -s editor check|render|submit <plan.json> · status <editId>
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { checkCloudEdit, CLOUD_FORMATS, isCloudTemplate, isCloudVideoType, measureSilences, outputDuration, parseEdl, probe, runEdl, runQa, studioFontFor, studioFonts, type Edl } from "../../packages/media/src/index.js";
import { api, download, get, uploadEdit } from "./api.js";
import { lightFilter, peakOf } from "./light.js";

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
  /** Clip id → 1..1.8: lifts a dark scene. Washed-down whites are fixed without asking (light.ts). */
  gamma?: Record<string, number>;
  edl: unknown;
}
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

/** The clip to render from: itself, or a copy with its light fixed. */
async function litClip(id: string, gamma: number | undefined): Promise<string> {
  const src = clipPath(id);
  const probeArgs = ["-hide_banner", "-loglevel", "error", "-i", src, "-an", "-vf", "fps=1,scale=360:-2,signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-", "-f", "null", "-"];
  const stats = spawnSync("ffmpeg", probeArgs, { encoding: "utf8", maxBuffer: 1 << 26 });
  const full = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_range", "-of", "csv=p=0", src], { encoding: "utf8" }).stdout.includes("pc");
  const peak = peakOf(Math.max(0, ...[...stats.stdout.matchAll(/YMAX=(\d+)/g)].map((m) => Number(m[1]))), full);
  const filter = lightFilter(peak, gamma);
  if (!filter) return src;
  const out = join(dir("lit"), `${id.toLowerCase()}-${peak.toFixed(2)}-${(gamma ?? 1).toFixed(2)}.mp4`);
  if (!existsSync(out)) {
    ffmpeg(["-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-vf", filter, "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-c:a", "copy", `${out}.part.mp4`]);
    renameSync(`${out}.part.mp4`, out);
  }
  say(`light fixed: ${id.slice(0, 8)} (white was at ${Math.round(peak * 100)}%${gamma && gamma > 1 ? `, gamma ${gamma}` : ""})`);
  return out;
}

/** Frames with their times in one picture, at most 30 to a sheet. */
async function sheet(file: string, out: string, o: { from?: number; to?: number; every?: number }): Promise<{ frames: number; every: number }> {
  const d = (await probe(file)).durationS;
  const from = Math.max(0, o.from ?? 0);
  const to = Math.min(d, o.to ?? d);
  if (to <= from) throw new Error("Nothing to look at between those times.");
  const every = Math.max(o.every ?? 0, (to - from) / 30, 0.1);
  const n = Math.max(1, Math.min(30, Math.floor((to - from) / every + 1e-6)));
  const cols = Math.min(6, n);
  const font = studioFonts().bold;
  ffmpeg(["-ss", String(from), "-t", String(to - from), "-i", file, "-an", "-vf", `fps=1/${every}:round=up,scale=240:-2,drawtext=fontfile=${font}:text='%{pts\\:flt\\:${from}}':x=6:y=6:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6,tile=${cols}x${Math.ceil(n / cols)}`, "-frames:v", "1", "-q:v", "4", out]);
  return { frames: n, every };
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

async function localReport(plan: Plan, edl: Edl) {
  if (!isCloudTemplate(plan.template) || !isCloudVideoType(plan.videoType)) throw new Error(`template: ${Object.keys(CLOUD_FORMATS).join(", ")} · videoType: workout, physique, yap, trading`);
  const durations = new Map<string, number>();
  for (const id of new Set(edl.clips.map((c) => c.mediaId))) if (existsSync(clipPath(id))) durations.set(id, (await probe(clipPath(id))).durationS);
  return checkCloudEdit({ template: plan.template, videoType: plan.videoType, edl }, durations);
}

/** Local rules, then the server's (clips, captions, repeats). Throws with every problem listed. */
async function check(file: string): Promise<{ plan: Plan; edl: Edl }> {
  const { plan, edl } = readPlan(file);
  const local = await localReport(plan, edl);
  const remote = await api<{ errors?: string[]; warnings?: string[] }>("POST", "/edits", { ...plan, gamma: undefined, edl, checkOnly: true });
  const errors = [...new Set([...local.errors, ...(remote.body.errors ?? (remote.status === 200 ? [] : [`The app answered ${remote.status}.`]))])];
  for (const w of new Set([...local.warnings, ...(remote.body.warnings ?? [])])) say(`note: ${w}`);
  if (errors.length) throw new Error(`${errors.length} rule${errors.length === 1 ? "" : "s"} broken:\n- ${errors.join("\n- ")}`);
  return { plan, edl };
}

export async function main(argv: string[]): Promise<void> {
  const [cmd = "", ...rest] = argv;
  const { pos, opt } = parseArgs(rest);
  if (cmd === "state") return say(JSON.stringify(await get("/state"), null, 1));
  if (cmd === "sounds") return say(JSON.stringify(await get("/sounds"), null, 1));
  if (cmd === "clips") {
    const p = new URLSearchParams({ days: opt.days ?? "60", ...(opt.type ? { type: opt.type } : {}), ...(opt.used ? { used: "1" } : {}), ...(opt.limit ? { limit: opt.limit } : {}) });
    const { clips } = await get<{ clips: Array<Record<string, any>> }>(`/clips?${p}`);
    for (const c of clips)
      say(`${c.id} ${c.day} ${c.recordedAt.slice(11, 16)}Z ${c.durationS ? `${Math.round(c.durationS)}s` : "?s"} ${c.width && c.height ? `${c.width}x${c.height} ` : ""}${c.videoType ?? "untyped"} ${c.role} ${c.lifecycle}${c.topic ? ` topic="${c.topic}"` : ""}${c.folder ? ` folder="${c.folder}"` : ""}${c.shown.length ? ` shown=${JSON.stringify(c.shown)}` : ""} ${c.name ?? ""}`);
    return say(`${clips.length} clips`);
  }
  if (cmd === "get" || cmd === "get-sound") {
    for (let i = 0; i < pos.length; i += 3)
      await Promise.all(
        pos.slice(i, i + 3).map(async (id) => {
          const f = await fetchFile(cmd === "get" ? "clip" : "sound", id);
          if (cmd === "get-sound") return say(`${id} ok ${f}`);
          const p = await probe(f);
          say(`${id} ${p.durationS.toFixed(1)}s ${p.width}x${p.height} ${p.hasAudio ? "sound" : "silent"} ${Math.round(statSync(f).size / 1e6)}MB`);
        }),
      );
    return;
  }
  if (cmd === "look") {
    const src = pos[0] && UUID.test(pos[0]) ? await fetchFile("clip", pos[0]) : pos[0];
    if (!src || !existsSync(src)) throw new Error("look <clip id | file>");
    const o = { from: num(opt.from, 0), to: opt.to ? num(opt.to, 0) : undefined, every: opt.every ? num(opt.every, 1) : undefined };
    const out = join(dir("sheets"), `${basename(src).replace(/\.\w+$/, "")}-${o.from}-${o.to ?? "end"}.jpg`);
    const s = await sheet(src, out, o);
    return say(`${out} (${s.frames} frames, one every ${s.every.toFixed(2)}s)`);
  }
  if (cmd === "hear") {
    const src = await fetchFile("clip", pos[0] ?? "");
    const r = spawnSync("python3", [join("scripts", "editor", "hear.py"), src], { encoding: "utf8", maxBuffer: 1 << 26 });
    if (r.status === 0) say(r.stdout.trim());
    else say(`no transcript (${(r.stderr || "").trim().split("\n").pop()?.slice(0, 160)}). Silences only:`);
    const sil = await measureSilences(src);
    return say(`silences: ${sil.silences.map((x) => `${x.start.toFixed(2)}-${x.end.toFixed(2)}`).join(" ") || "none"} of ${sil.durationS.toFixed(1)}s`);
  }
  if (cmd === "status") return say(JSON.stringify(await get(`/edits/${pos[0]}`)));
  const file = pos[0];
  if (!file || !["check", "render", "submit"].includes(cmd)) throw new Error("editor state|clips|sounds|get|get-sound|look|hear|check|render|submit|status");
  if (cmd === "check") {
    const { edl } = await check(file);
    return say(`ok: ${outputDuration(edl)}s, ${edl.clips.length} cuts, ${edl.texts.length} texts`);
  }
  const out = outFor(file);
  if (cmd === "render") {
    const { plan, edl } = readPlan(file);
    const ids = [...new Set(edl.clips.map((c) => c.mediaId))];
    for (const id of ids) await fetchFile("clip", id);
    const r0 = await localReport(plan, edl);
    if (r0.errors.length) throw new Error(`rules broken:\n- ${r0.errors.join("\n- ")}`);
    const fonts = studioFonts();
    const soundPath = edl.sound ? await fetchFile("sound", edl.sound.soundId) : undefined;
    const lit = new Map<string, string>();
    for (const id of ids) lit.set(id, await litClip(id, plan.gamma?.[id]));
    const draft = `${out.slice(0, -4)}.${process.pid}.part.mp4`; // runEdl never overwrites a file
    const r = await runEdl(edl, { clipPaths: edl.clips.map((c) => lit.get(c.mediaId)!), soundPath, fontPath: fonts.bold, plainFontPath: fonts.plain, fontFor: studioFontFor(), outPath: draft });
    renameSync(draft, out); // replaces this plan's earlier try, only once the new one is complete
    const qa = await runQa(out);
    const s = join(dir("sheets"), `${basename(out, ".mp4")}-out.jpg`);
    await sheet(out, s, {});
    return say(`${out} ${r.durationS.toFixed(1)}s ${Math.round(statSync(out).size / 1e6)}MB · qa: ${[...qa.issues, ...qa.warnings].map((i: any) => i.message ?? i.code ?? String(i)).join("; ") || "clean"} · frames: ${s}`);
  }
  // submit
  if (!existsSync(out)) throw new Error("Render it first, then look at it.");
  if (statSync(out).mtimeMs < statSync(file).mtimeMs) throw new Error("The plan changed after the last render. Render it again.");
  const { plan, edl } = await check(file);
  const open = await api<{ id?: string; partSize?: number; errors?: string[] }>("POST", "/edits", { ...plan, gamma: undefined, edl, sizeBytes: statSync(out).size });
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
