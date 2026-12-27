/**
 * What this phone did while uploading: picked what, made it how much smaller, how fast it went, what went wrong. Sent to
 * the app a few lines at a time and kept here until it's there, so a page that died still tells its story at the next visit.
 */
import { askServer } from "./direct-upload.js";

export interface DiaryLine {
  at: string;
  what: string;
  [about: string]: unknown;
}
const KEY = "ap.upload.diary";
const KEEP = 200;
const AT_ONCE = 50;
const SEND_AFTER_MS = 4000;

const read = (): DiaryLine[] => {
  try {
    const v: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** What kind of phone and page this is. */
async function here(): Promise<Record<string, unknown>> {
  const disk = await navigator.storage?.estimate?.().catch(() => null);
  return {
    browser: navigator.userAgent.slice(0, 200),
    homeScreen: window.matchMedia("(display-mode: standalone)").matches,
    serviceWorker: navigator.serviceWorker?.controller != null,
    freeGb: disk?.quota ? Math.round((disk.quota - (disk.usage ?? 0)) / 1e8) / 10 : null,
  };
}

export class UploadDiary {
  private lines = read();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private began = false;

  constructor() {
    if (this.lines.length) this.timer = setTimeout(() => void this.send(), SEND_AFTER_MS); // what an earlier visit couldn't send
  }

  note = (what: string, about: Record<string, unknown> = {}): void => {
    if (!this.began) {
      this.began = true;
      void here().then((h) => this.add({ at: new Date().toISOString(), what: "phone", ...h }));
    }
    this.add({ at: new Date().toISOString(), what, ...about });
  };

  private add(line: DiaryLine): void {
    this.lines = [...this.lines, line].slice(-KEEP);
    this.keep();
    this.timer ??= setTimeout(() => void this.send(), SEND_AFTER_MS);
  }
  private keep(): void {
    try {
      window.localStorage.setItem(KEY, JSON.stringify(this.lines));
    } catch {
      /* storage blocked: they're only lost when the page dies */
    }
  }
  private async send(): Promise<void> {
    this.timer = undefined;
    if (this.busy || this.lines.length === 0) return;
    this.busy = true;
    const now = this.lines.slice(0, AT_ONCE);
    try {
      await askServer("diary", { post: { lines: now }, ms: 15_000 });
      this.lines = this.lines.slice(now.length);
      this.keep();
      if (this.lines.length) this.timer = setTimeout(() => void this.send(), SEND_AFTER_MS);
    } catch {
      /* the next line tries again */
    }
    this.busy = false;
  }
}
