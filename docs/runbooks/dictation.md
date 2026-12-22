# Dictation in Redo ("Talk instead")

Review → Redo → **Talk instead**: tap, talk, tap Stop. The words land in the box, where they can still be changed. Up to 3 minutes at a time; talk again to add more.

**How it works.** The phone records and sends the sound to the app (behind the login). The app passes it to its own container `speech` (`apps/speech`, faster-whisper `base.en`), which answers with text. The recording is never stored or logged, and nothing leaves the server. The container has no secrets, no open port and a read-only disk.

**What it costs.** Nothing per use. About 1 GB of disk for the image. Memory: next to nothing at rest, about 300 to 450 MB while writing down and for 10 minutes after; it can never take more than 900 MB. A 40 s note takes about 5 to 15 s.

## If it doesn't work
| What you see | What to do |
|---|---|
| "The microphone is blocked…" | iPhone Settings → Apps → Safari → Microphone → Ask or Allow, then open the app again |
| "…keyboard's microphone…" | The container is down. The keyboard's own microphone key works meanwhile |
| "I didn't hear any words" | Too quiet, or the wrong microphone (headphones?) |

On the server (read-only):
```sh
cd /opt/autopilot/infra && docker compose ps speech && docker compose logs speech --since 1h
```
Restart it **[changes state]**: `docker compose restart speech`. Nothing else depends on it: posting, Review and the worker run without it.
