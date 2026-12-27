import { expect, it } from "vitest";
import { formatUploads } from "../uploads.js";

it("tells an upload's story in lines", () => {
  const text = formatUploads(
    {
      uploads: [
        { name: "IMG_1.MOV", bytes: 180_500_000, status: "done", error: null, startedAt: "2026-12-27T10:01:02.000Z", minutes: 3.5, claude: false },
        { name: "edit.mp4", bytes: 20_000_000, status: "failed", error: "Processing was interrupted. Upload the file again.", startedAt: "2026-12-27T09:00:00.000Z", minutes: 1, claude: true },
      ],
      diary: [
        { at: "2026-12-27T10:00:00.000Z", what: "picker", via: "files" },
        { at: "2026-12-27T10:00:40.000Z", what: "picked", s: 40, files: [{ name: "IMG_1.MOV", size: 1_500_000_000 }], n: 1 },
        { at: "2026-12-27T10:02:00.000Z", what: "held", why: "TypeError: Load failed", again: 10, at2: null },
      ],
    },
    2,
  );
  expect(text.split("\n")).toEqual([
    "Last uploads (times in UTC), newest first:",
    "12-27 10:01:02 | IMG_1.MOV | 180.5 MB | done after 3.5 min",
    "12-27 09:00:00 | Claude's edit | 20.0 MB | failed after 1 min | Processing was interrupted. Upload the file again.",
    "What the phone did, the last 2 of 3 lines:",
    '12-27 10:00:40 | picked | s 40 | files [{"name":"IMG_1.MOV","size":1500000000}] | n 1',
    "12-27 10:02:00 | held | why TypeError: Load failed | again 10",
  ]);
  expect(formatUploads({ uploads: [], diary: [] }, 60)).toContain("hasn't told anything yet");
});
