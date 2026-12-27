/** `editor uploads`: the last uploads and the phone's own diary of them (packages/media/src/upload-diary.ts), a line each. */
export interface UploadsAnswer {
  uploads: Array<{ name: string; bytes: number; status: string; error: string | null; startedAt: string; minutes: number | null; claude: boolean }>;
  diary: Array<{ at: string; what: string } & Record<string, unknown>>;
}

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`);
const when = (at: string) => at.replace("T", " ").slice(5, 19);
const show = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

export function formatUploads(a: UploadsAnswer, lines: number): string {
  return [
    `Last uploads (times in UTC), newest first:`,
    ...a.uploads.map((u) => `${when(u.startedAt)} | ${u.claude ? "Claude's edit" : u.name} | ${mb(u.bytes)} | ${u.status}${u.minutes == null ? "" : ` after ${u.minutes} min`}${u.error ? ` | ${u.error}` : ""}`),
    a.diary.length ? `What the phone did, the last ${Math.min(lines, a.diary.length)} of ${a.diary.length} lines:` : "The phone hasn't told anything yet.",
    ...a.diary.slice(-lines).map(({ at, what, ...about }) => {
      const more = Object.entries(about).flatMap(([k, v]) => (v == null || v === "" ? [] : [`${k} ${show(v)}`]));
      return `${when(at)} | ${[what, ...more].join(" | ")}`;
    }),
  ].join("\n");
}
