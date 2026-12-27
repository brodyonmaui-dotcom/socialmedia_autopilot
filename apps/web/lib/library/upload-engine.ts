/**
 * The upload queue, apart from any page: it lives as long as the app is open, so a tap on another page doesn't end an
 * upload, and after a reload it goes on with what it had already made smaller. Files are made smaller one after another
 * (the phone has one video chip) and go up one after another. Whatever is outside (the server, the chip, the connection,
 * this device's memory) comes in through UploadWorld, so the rules are tested without a browser
 * (__tests__/upload-engine.test.ts); the browser's side of it is upload-world.ts.
 */
import type { MediaRole, VideoType } from "@autopilot/core";
import { DirectRefused, FileGone, ServerError, SignedOut, UploadStopped, type DirectSession } from "./direct-upload.js";
import type { ShrinkOptions, Shrunk } from "./shrink/client.js";
import { SHUT_DOWN } from "./shrink/plan.js";
import { classifyFiles, folderLabel, MAX_FILES, PICK_GAVE_UP, PICK_GAVE_UP_AFTER_S, RESUME_AFTER_S, rowStatusFromServer, UploadRate, type PickedFile, type RowStatus, type UploadChoices } from "./upload-queue.js";

/** What Claude should make of a video, in his words. */
export interface UploadAsk {
  /** "" = Claude decides. */
  style: string;
  words: string;
}
/** An upload the server has open for a row. */
interface Open {
  uploadId: string;
  partSize: number;
  direct: boolean;
}
export interface UploadRow {
  key: string;
  name: string;
  /** The picked file's own size. */
  from: number;
  /** What goes up: the same, or the smaller copy's once there is one. */
  size: number;
  relPath: string;
  folder: string | null;
  status: RowStatus;
  /** 0..1 while it's made smaller, then 0..1 while it goes up. */
  progress: number;
  /** Seconds until it's made smaller, once that can be told. */
  leftS?: number;
  /** The phone doesn't have the file for us any more: he has to pick it again. */
  needsFile?: boolean;
  /** Part of the upload: it goes up when its turn comes. */
  queued?: boolean;
  /** The choices it was started with. */
  videoType?: VideoType | null;
  role?: MediaRole;
  topic?: string;
  exampleFor?: string | null;
  ask?: UploadAsk;
  open?: Open;
  uploadId?: string;
  mediaId?: string;
  error?: string;
}
export type PickVia = "files" | "photos" | "folder" | "drop";
export interface UploadState {
  rows: readonly UploadRow[];
  /** He pressed Pause. */
  paused: boolean;
  /** Nothing gets through right now; it goes on by itself. */
  waitingFor: "connection" | "sign-in" | null;
  /** The phone's picker is open, or still getting the videos ready. */
  picking: { via: PickVia; since: number } | null;
  message: string | null;
  /** Storage refused this browser, so parts go through our own server. */
  viaServer: boolean;
  /** Picked, but not videos. */
  ignored: number;
  /** Left out because of the 200-file cap. */
  overLimit: number;
  /** One of them was filmed in 4K at 60 a second: worth a word about the camera setting. */
  heavy: boolean;
}
export const NOTHING: UploadState = { rows: [], paused: false, waitingFor: null, picking: null, message: null, viaServer: false, ignored: 0, overLimit: 0, heavy: false };

/** What this device remembers of a row across a reload. */
export interface KeptRow extends Pick<UploadRow, "name" | "from" | "relPath" | "videoType" | "role" | "topic" | "exampleFor" | "ask" | "uploadId"> {
  /** true = all of it is in; only the app's own work on it is left. */
  sent: boolean;
  at: number;
}

export interface NameSize {
  name: string;
  size: number;
}
export interface StartAsk extends NameSize {
  type: string;
  relPath?: string;
  role: MediaRole;
  videoType: VideoType | null;
  topic?: string;
  exampleFor?: string;
  ask?: UploadAsk;
  mode: "direct" | "proxy";
}
export interface StartAnswer extends Open {
  /** The same video broke off earlier and goes on from there. */
  resumed?: boolean;
}
export interface UploadWorld {
  /** Throws SignedOut, ServerError or a network error, like everything here that asks the server. */
  check(files: NameSize[]): Promise<Array<NameSize & { already: boolean; mediaId?: string }>>;
  start(f: StartAsk): Promise<StartAnswer>;
  /** Sends the missing parts and completes. Throws what direct-upload.ts throws. */
  send(o: { file: Blob; open: Open; resume: boolean; signal: AbortSignal; session: DirectSession; onProgress: (fraction: number) => void }): Promise<string>;
  status(ids: string[]): Promise<Array<{ id: string; status: string; mediaId?: string; error?: string }>>;
  tell(uploadId: string, ask: UploadAsk): Promise<void>;
  abort(uploadId: string): void;
  shrink(file: File, o: ShrinkOptions): Promise<Shrunk>;
  /** The size this device sent for that video before. */
  sentSize(f: NameSize): number;
  /** Its smaller copy, still on this device from an earlier visit. */
  keptSmall(f: NameSize): Promise<Blob | null>;
  dropSmall(f: NameSize): Promise<void>;
  load(): Promise<KeptRow[]>;
  save(rows: KeptRow[]): void;
  inView(): boolean;
  /** A line in the upload diary (what the phone did, for finding out why something didn't work). */
  note(what: string, about?: Record<string, unknown>): void;
}

/** Still on its way up. */
const OPEN: ReadonlySet<RowStatus> = new Set(["waiting", "shrinking", "uploading", "paused"]);
/** The server closed the upload meanwhile (or storage forgot it): it's opened anew, once. */
const CLOSED: ReadonlySet<number> = new Set([404, 409, 410]);
export const POLL_MS = 5000;
/** Progress is shown at most this often: drawing the page is work for the phone too. */
const SHOW_EVERY_MS = 250;

export const CHECK_FAILED = "Couldn't check for repeats. Repeats are caught after the upload too.";
export const FULL_SIZE_NOW = "Your iPhone closed the app twice while it made a video smaller. So for now videos go up at full size: slower, but they get there.";

export class UploadEngine {
  private state: UploadState = NOTHING;
  private readonly ears = new Set<() => void>();
  private readonly files = new Map<string, File>();
  /** Smaller copies, made or in the making. `ready` = this row can go up at once. */
  private readonly copies = new Map<string, { work: Promise<Blob | null>; stop: AbortController; ready: boolean }>();
  private chip: Promise<unknown> = Promise.resolve();
  private readonly session: DirectSession = { succeeded: false };
  private readonly rate = new UploadRate();
  private sending: { key: string; stop: AbortController } | null = null;
  private working = false;
  /** Rows that were opened anew, or made smaller again, once already. */
  private readonly secondGo = new Set<string>();
  private tries = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  private asking: ReturnType<typeof setTimeout> | undefined;
  private shown = 0;
  private showing: ReturnType<typeof setTimeout> | undefined;
  private seq = 0;
  private back: Promise<void> | null = null;

  constructor(private readonly world: UploadWorld) {}

  // ---- what the page sees -------------------------------------------------------------------------------------
  subscribe = (heard: () => void): (() => void) => {
    this.ears.add(heard);
    return () => void this.ears.delete(heard);
  };
  get = (): UploadState => this.state;
  /** Bytes a second over the last while; null = too early to say. */
  bps = (): number | null => this.rate.bps(Date.now());

  private emit(): void {
    clearTimeout(this.showing);
    this.showing = undefined;
    this.shown = Date.now();
    this.ears.forEach((f) => f());
  }
  private set(p: Partial<UploadState>): void {
    this.state = { ...this.state, ...p };
    this.emit();
  }
  private row(key: string): UploadRow | undefined {
    return this.state.rows.find((r) => r.key === key);
  }
  private with(key: string, p: Partial<UploadRow>): UploadState {
    return { ...this.state, rows: this.state.rows.map((r) => (r.key === key ? { ...r, ...p } : r)) };
  }
  private patch(key: string, p: Partial<UploadRow>): void {
    this.state = this.with(key, p);
    this.emit();
  }
  private progress(key: string, p: Partial<UploadRow>): void {
    this.state = this.with(key, p);
    if (this.showing) return;
    const wait = SHOW_EVERY_MS - (Date.now() - this.shown);
    if (wait <= 0) this.emit();
    else this.showing = setTimeout(() => this.emit(), wait);
  }

  private keep(): void {
    this.world.save(
      this.state.rows.flatMap((r) =>
        r.queued && (OPEN.has(r.status) || r.status === "processing")
          ? [{ name: r.name, from: r.from, relPath: r.relPath, videoType: r.videoType, role: r.role, topic: r.topic, exampleFor: r.exampleFor, ask: r.ask, uploadId: r.uploadId, sent: r.status === "processing", at: Date.now() }]
          : [],
      ),
    );
  }

  /** After a reload: what was made smaller already goes on by itself, the rest asks for its file. Once. */
  restore(): Promise<void> {
    return (this.back ??= (async () => {
      const kept = await this.world.load().catch(() => []);
      for (const k of kept) {
        const copy = k.sent ? null : await this.world.keptSmall({ name: k.name, size: k.from }).catch(() => null);
        const key = `f${++this.seq}`;
        if (copy) this.copies.set(key, { work: Promise.resolve(copy), stop: new AbortController(), ready: true });
        const { sent, at: _at, ...said } = k;
        const row: UploadRow = { ...said, key, size: copy?.size ?? k.from, folder: folderLabel(k.relPath), progress: sent ? 1 : 0, queued: true, status: sent ? "processing" : copy ? "waiting" : "paused", ...(sent || copy ? {} : { needsFile: true }) };
        this.state = { ...this.state, rows: [...this.state.rows, row] };
      }
      if (kept.length === 0) return;
      this.world.note("back", { rows: this.state.rows.map((r) => ({ name: r.name, status: r.status })) });
      this.emit();
      this.poll();
      void this.work();
    })());
  }

  // ---- picking ------------------------------------------------------------------------------------------------
  pickerOpened(via: PickVia): void {
    this.world.note("picker", { via });
    this.set({ picking: { via, since: Date.now() }, message: null });
  }
  /** It's closed again; `files` = what it handed over (0 = nothing). */
  pickerClosed(files: number): void {
    const p = this.state.picking;
    if (!p) return;
    const s = Math.round((Date.now() - p.since) / 1000);
    if (files === 0) this.world.note("picked nothing", { via: p.via, s });
    this.set({ picking: null, ...(files === 0 && p.via === "photos" && s > PICK_GAVE_UP_AFTER_S ? { message: PICK_GAVE_UP } : {}) });
  }

  /** Files from the picker or a drop. `go` = they start right away, with these choices. */
  async add(picked: ReadonlyArray<{ file: File; relPath: string }>, o: { choices: UploadChoices; go: boolean; via: PickVia }): Promise<void> {
    await this.back; // a video that broke off is found again
    const since = this.state.picking?.since;
    const meta: PickedFile[] = picked.map((p) => ({ name: p.file.name, size: p.file.size, type: p.file.type, relPath: p.relPath }));
    this.world.note("picked", { via: o.via, ...(since ? { s: Math.round((Date.now() - since) / 1000) } : {}), files: meta.slice(0, 20).map(({ name, size, type }) => ({ name, size, type })), n: meta.length });
    const keep = classifyFiles(meta, MAX_FILES - this.state.rows.length);
    const accepted = new Set(keep.accepted);
    const fresh: UploadRow[] = [];
    const again: string[] = [];
    let same = 0;
    picked.forEach(({ file, relPath }, i) => {
      const m = meta[i]!;
      if (!accepted.has(m)) return;
      const known = [...this.state.rows, ...fresh].find((r) => r.relPath === relPath && r.name === m.name && (r.from === m.size || r.needsFile));
      if (known) {
        this.files.set(known.key, file);
        // Photos converts anew each time, so the same video can come back a little bigger or smaller: it starts over then.
        if (known.from !== m.size) this.state = this.with(known.key, { from: m.size, size: m.size, open: undefined, uploadId: undefined });
        if (known.needsFile || known.status === "failed" || known.status === "cancelled") again.push(known.key);
        else same++;
        return;
      }
      const key = `f${++this.seq}`;
      this.files.set(key, file);
      fresh.push({ key, name: m.name, from: m.size, size: m.size, relPath, folder: folderLabel(relPath), status: "checking", progress: 0 });
    });
    this.set({ picking: null, message: null, ignored: this.state.ignored + keep.ignored, overLimit: this.state.overLimit + keep.overLimit, rows: [...this.state.rows, ...fresh] });
    this.begin(again, o.choices);
    if (fresh.length === 0) {
      if (same > 0 && again.length === 0) this.set({ message: same === 1 ? "That video is on the list already." : "Those videos are on the list already." });
      return;
    }
    let found: Awaited<ReturnType<UploadWorld["check"]>> = [];
    try {
      found = await this.world.check(fresh.map((r) => ({ name: r.name, size: this.world.sentSize({ name: r.name, size: r.from }) })));
    } catch (err) {
      if (err instanceof SignedOut) this.hold("sign-in", err);
      else this.set({ message: CHECK_FAILED });
    }
    const inAlready = new Map(fresh.flatMap((r, i) => (found[i]?.already ? [[r.key, found[i]!.mediaId] as const] : [])));
    this.set({ rows: this.state.rows.map((r) => (r.status !== "checking" || !fresh.some((f) => f.key === r.key) ? r : inAlready.has(r.key) ? { ...r, status: "already", mediaId: inAlready.get(r.key) } : { ...r, status: "waiting" })) });
    if (o.go) this.begin(fresh.filter((r) => !inAlready.has(r.key)).map((r) => r.key), o.choices);
  }

  // ---- his buttons --------------------------------------------------------------------------------------------
  /** "Upload": everything that waits for it. */
  start(choices: UploadChoices): void {
    this.begin(
      this.state.rows.filter((r) => !r.queued && (r.status === "waiting" || r.status === "failed" || r.status === "cancelled")).map((r) => r.key),
      choices,
    );
  }
  /** "Try again", "Upload it anyway", "Upload it after all": with the choices it had, else these. */
  retry(key: string, choices: UploadChoices): void {
    this.begin([key], choices);
  }
  pause(): void {
    this.set({ paused: true });
    this.sending?.stop.abort();
  }
  goOn(): void {
    this.set({ paused: false });
    this.wake();
    void this.work();
  }
  /** "Send as is": no smaller copy for this one. */
  asIs(key: string): void {
    this.copies.get(key)?.stop.abort();
  }
  cancel(key: string): void {
    const r = this.row(key);
    if (!r || !OPEN.has(r.status)) return;
    this.world.note("cancelled", { name: r.name });
    this.patch(key, { status: "cancelled", queued: false, needsFile: false, open: undefined, uploadId: undefined, progress: 0 });
    this.copies.get(key)?.stop.abort();
    this.forgetCopy(r);
    if (this.sending?.key === key) this.sending.stop.abort();
    if (r.uploadId) this.world.abort(r.uploadId);
    this.keep();
  }
  cancelAll(): void {
    for (const r of this.state.rows) this.cancel(r.key);
    this.set({ paused: false });
    this.release();
  }
  /** Off the list (only what isn't on its way). */
  remove(key: string): void {
    const r = this.row(key);
    if (!r || OPEN.has(r.status)) return;
    this.files.delete(key);
    this.set({ rows: this.state.rows.filter((x) => x.key !== key) });
    this.keep();
  }
  /** What Claude should make of it. Before it starts it goes along with it, afterwards on its own. */
  async ask(key: string, ask: UploadAsk): Promise<string | null> {
    const r = this.row(key);
    if (!r) return null;
    try {
      if (r.uploadId) await this.world.tell(r.uploadId, ask);
    } catch (err) {
      return err instanceof ServerError ? err.message : err instanceof SignedOut ? "Your sign-in ended. Sign in again first." : "That didn't get through. Try again.";
    }
    this.patch(key, { ask });
    this.keep();
    return null;
  }

  // ---- the work -----------------------------------------------------------------------------------------------
  private begin(keys: readonly string[], c: UploadChoices): void {
    if (keys.length === 0) return;
    const said = { videoType: c.videoType, role: c.role, topic: c.topic.trim(), exampleFor: c.exampleFor ?? null };
    // A new round: what's in already no longer counts in its progress.
    const newRound = !this.state.rows.some((r) => r.queued && OPEN.has(r.status));
    const rows = this.state.rows.map((r): UploadRow => {
      if (keys.includes(r.key)) return { ...r, ...(r.role ? {} : said), queued: true, status: "waiting", progress: 0, error: undefined, needsFile: false };
      return newRound && r.queued && r.status !== "processing" ? { ...r, queued: false } : r;
    });
    this.set({ rows });
    this.keep();
    for (const key of keys) void this.smaller(key);
    void this.work();
  }

  private next(): UploadRow | undefined {
    if (this.state.paused || this.state.waitingFor) return undefined;
    const open = this.state.rows.filter((r) => r.queued && !r.needsFile && OPEN.has(r.status));
    return open.find((r) => r.status === "paused") ?? open.find((r) => this.copies.get(r.key)?.ready) ?? open[0];
  }
  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    try {
      for (let r = this.next(); r; r = this.next()) await this.sendOne(r.key);
    } finally {
      this.working = false;
      this.emit();
    }
  }

  /** The smaller copy of a row's video, made once; null = the original goes. */
  private smaller(key: string): Promise<Blob | null> {
    const known = this.copies.get(key);
    if (known) return known.work;
    const stop = new AbortController();
    const make = async (): Promise<Blob | null> => {
      const row = this.row(key);
      const began = Date.now();
      if (!row || stop.signal.aborted) return null;
      const file = this.files.get(key);
      if (!file) return this.world.keptSmall({ name: row.name, size: row.from });
      const { copy, again, said } = await this.world.shrink(file, {
        role: row.exampleFor ? "raw" : (row.role ?? "final"),
        videoType: row.videoType ?? null,
        signal: stop.signal,
        uploadBps: this.bps,
        onProgress: (progress) => {
          const now = this.row(key)?.status;
          const s = (Date.now() - began) / 1000;
          if (now === "waiting" || now === "shrinking") this.progress(key, { status: "shrinking", progress, leftS: s > 4 && progress > 0.02 ? (s / progress) * (1 - progress) : undefined });
        },
      });
      this.world.note("smaller", { name: row.name, from: file.size, to: copy?.size ?? null, again, ...said });
      if (said.why === SHUT_DOWN) this.set({ message: FULL_SIZE_NOW });
      if (said.facts && Math.min(said.facts.width, said.facts.height) >= 2160 && said.facts.fps > 40) this.set({ heavy: true });
      return copy;
    };
    const mine: { work: Promise<Blob | null>; stop: AbortController; ready: boolean } = { work: Promise.resolve(null), stop, ready: false };
    mine.work = this.chip.then(make, make).catch(() => null);
    this.chip = mine.work;
    this.copies.set(key, mine);
    void mine.work.then((copy) => {
      mine.ready = true;
      const r = this.row(key);
      if (r && this.copies.get(key) === mine) this.patch(key, { ...(r.status === "shrinking" ? { status: "waiting", progress: 0, leftS: undefined } : {}), size: copy?.size ?? r.from });
    });
    return mine.work;
  }
  private forgetCopy(r: UploadRow): void {
    this.copies.delete(r.key);
    void this.world.dropSmall({ name: r.name, size: r.from }).catch(() => {});
  }

  private async sendOne(key: string): Promise<void> {
    const copy = await this.smaller(key);
    const row = this.row(key);
    if (!row || !OPEN.has(row.status) || this.state.paused || this.state.waitingFor) return; // it changed meanwhile
    const file = copy ?? this.files.get(key);
    if (!file) return this.patch(key, { status: "paused", needsFile: true });
    const stop = new AbortController();
    const at = Date.now();
    this.sending = { key, stop };
    this.patch(key, { status: "uploading", size: file.size, error: undefined });
    try {
      const known = row.open;
      const up: StartAnswer =
        known ??
        (await this.world.start({
          name: row.name,
          size: file.size,
          type: file.type || "video/mp4",
          ...(row.relPath ? { relPath: row.relPath } : {}),
          role: row.role ?? "final",
          videoType: row.videoType ?? null,
          ...(row.topic ? { topic: row.topic } : {}),
          ...(row.exampleFor ? { exampleFor: row.exampleFor } : {}),
          ...(row.ask ? { ask: row.ask } : {}),
          mode: this.state.viaServer ? "proxy" : "direct",
        }));
      if (!known) this.world.note("start", { name: row.name, size: file.size, direct: up.direct, ...(up.resumed ? { resumed: true } : {}) });
      const open: Open = { uploadId: up.uploadId, partSize: up.partSize, direct: up.direct };
      if (this.row(key)?.status !== "uploading") return this.world.abort(up.uploadId); // cancelled while it was being opened
      if (!up.direct && !this.state.viaServer) this.set({ viaServer: true });
      this.patch(key, { open, uploadId: up.uploadId });
      this.keep();
      const said = this.row(key)?.ask;
      if (!known && said && said !== row.ask) void this.world.tell(up.uploadId, said).catch(() => {}); // written while it was being opened
      await this.world.send({
        file,
        open,
        resume: known !== undefined || up.resumed === true,
        signal: stop.signal,
        session: this.session,
        onProgress: (progress) => {
          if (progress > (this.row(key)?.progress ?? 0)) this.tries = 0;
          this.rate.add(key, progress * file.size, Date.now());
          this.progress(key, { progress });
        },
      });
      this.tries = 0;
      const s = (Date.now() - at) / 1000;
      this.world.note("sent", { name: row.name, size: file.size, s: Math.round(s), mbps: Math.round((file.size / 1e6 / Math.max(1, s)) * 100) / 100 });
      this.patch(key, { status: "processing", progress: 1, open: undefined });
      this.files.delete(key);
      this.forgetCopy(row);
      this.keep();
      this.poll();
    } catch (err) {
      this.trouble(key, err, copy !== null);
    } finally {
      this.sending = null;
    }
  }

  private trouble(key: string, err: unknown, wasCopy: boolean): void {
    const row = this.row(key);
    if (!row || row.status !== "uploading") return; // cancelled
    const about = { name: row.name, at: Math.round(row.progress * 100) };
    if (err instanceof UploadStopped) return this.patch(key, { status: "paused" });
    const afresh = (p: Partial<UploadRow>) => {
      this.secondGo.add(key);
      this.patch(key, { status: "waiting", progress: 0, open: undefined, uploadId: undefined, ...p });
    };
    if (err instanceof DirectRefused) {
      this.world.note("storage refused the browser", about);
      if (row.open) this.world.abort(row.open.uploadId);
      this.set({ viaServer: true });
      return this.patch(key, { status: "waiting", progress: 0, open: undefined, uploadId: undefined });
    }
    if (err instanceof FileGone) {
      this.world.note("file gone", { ...about, copy: wasCopy });
      this.forgetCopy(row);
      if (wasCopy && this.files.has(key) && !this.secondGo.has(key)) return afresh({ size: row.from });
      this.files.delete(key);
      return this.patch(key, { status: "paused", needsFile: true });
    }
    if (err instanceof ServerError && err.status < 500 && err.status !== 408 && err.status !== 429) {
      this.world.note("refused", { ...about, status: err.status, why: err.message });
      if (row.open && CLOSED.has(err.status) && !this.secondGo.has(key)) return afresh({});
      if (row.open) this.world.abort(row.open.uploadId);
      this.patch(key, { status: "failed", error: err.message, queued: false, open: undefined, uploadId: undefined });
      return this.keep();
    }
    // The connection, a locked screen, the server restarting: nothing is lost.
    this.patch(key, { status: "paused" });
    this.hold(err instanceof SignedOut ? "sign-in" : "connection", err, about);
  }

  private hold(waitingFor: "connection" | "sign-in", err: unknown, about: Record<string, unknown> = {}): void {
    const wait = RESUME_AFTER_S[Math.min(this.tries++, RESUME_AFTER_S.length - 1)]!;
    this.world.note("held", { ...about, waitingFor, why: `${(err as Error)?.name}: ${(err as Error)?.message}`.slice(0, 160), again: wait });
    this.set({ waitingFor });
    clearTimeout(this.again);
    this.again = setTimeout(this.wake, wait * 1000);
  }
  private release(): void {
    clearTimeout(this.again);
    this.again = undefined;
    if (this.state.waitingFor) this.set({ waitingFor: null });
  }
  /** The time is up, the connection or the page is back, or he tapped "Try now". */
  wake = (): void => {
    if (!this.state.waitingFor || !this.world.inView()) return; // out of view: coming back wakes it
    this.release();
    void this.work();
  };

  // ---- after it's in --------------------------------------------------------------------------------------------
  private poll(): void {
    if (this.asking) return;
    this.asking = setTimeout(() => void this.look(), POLL_MS);
  }
  private async look(): Promise<void> {
    const ids = this.state.rows.flatMap((r) => (r.status === "processing" && r.uploadId ? [r.uploadId] : []));
    try {
      const list = ids.length && this.world.inView() ? await this.world.status(ids) : null;
      if (list) {
        const rows = this.state.rows.map((r): UploadRow => {
          if (r.status !== "processing" || !r.uploadId || !ids.includes(r.uploadId)) return r;
          const s = list.find((x) => x.id === r.uploadId);
          const status = s ? rowStatusFromServer(s.status) : "cancelled";
          if (status === "processing") return r;
          this.world.note(status, { name: r.name, ...(s?.error ? { why: s.error } : {}) });
          return { ...r, status, queued: status === "done" || status === "duplicate", mediaId: s?.mediaId ?? r.mediaId, error: s?.error };
        });
        if (rows.some((r, i) => r !== this.state.rows[i])) {
          this.set({ rows });
          this.keep();
        }
      }
    } catch {
      /* the next look */
    }
    this.asking = undefined;
    if (this.state.rows.some((r) => r.status === "processing")) this.poll();
  }
}
