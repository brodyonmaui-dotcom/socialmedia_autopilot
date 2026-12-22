# The renderer (what turns an edit into a video)

Code: `packages/media/src/edl.ts` (the edit's rules and the ffmpeg arguments, pure) + `edl-run.ts` (runs ffmpeg, fonts).
Used by Claude's cloud editor (`pnpm -s editor render`, `docs/runbooks/cloud-editor.md`) and by the app's own editor
(`docs/runbooks/auto-edit.md`). Studio, the in-app editor it was built for, was removed on 2026-12-22
(`docs/decisions.md`); a video finished by hand comes in through **Library → Upload → Ready to post**.

## What it does

Pieces of clips (trimmed, 0.5× to 2×) → text, a sound → one 1080x1920 video, 30 fps, H.264 + AAC 48 kHz.

- **Look:** *fill* crops to cover the frame; *fit* centres the clip over a blurred copy.
- **Audio:** each clip's own sound × "original volume", mixed with the sound × its volume. The sound is read from its
  offset, loops if short, fades in 0.3 s and out 1 s. Then two-pass loudness to −14 LUFS / −1.5 dBTP. `audio: "voice"`
  levels speech, `audio: "gym"` holds back grunts and plates.
- **Text:** up to 80 characters each, wrapped by size, kept inside the safe margins (top 12 %, bottom 22 %: clear of
  Instagram's buttons). A text can carry its own place, size, colour, look (none, shadow, outline, box) and alignment.
- **Location:** all metadata and chapters are dropped; the output is checked again and refused if a location tag survived.
- **Cover:** the poster is taken at the chosen cover frame.

Nothing here posts, approves or deletes. The clips and the sound are only read.

## Fonts

Open-licensed fonts in `assets/fonts/` (see its README). `apps/worker/Dockerfile` copies them to `/app/assets/fonts`;
`STUDIO_FONT_FILES` in `edl-run.ts` maps a font id to its file (`STUDIO_FONT_DIR` points somewhere else). A text without a
font renders as classic. If a file is missing the text falls back to DejaVu Sans (`STUDIO_FONT_PATH`,
`STUDIO_FONT_PLAIN_PATH`); with neither, the render fails with "The text font is missing in the worker".

## When a render fails

- "…out point is past the end of the clip": the edit asks for more than the clip has.
- "took too long and was stopped": over 20 minutes of ffmpeg. Fewer or shorter pieces.
- "Location details survived": should never happen; nothing was kept. Report it.
