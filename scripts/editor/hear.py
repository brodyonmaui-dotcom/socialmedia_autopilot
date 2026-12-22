"""Speech of a clip with word times, on this machine only (faster-whisper; nothing is sent anywhere).
hear.py <audio or video file> <out.json>: writes [{s, e, w: [[word, start, end], ...]}, ...], one item per phrase.
Needs: pip install faster-whisper."""
import json
import subprocess
import sys

try:
    import numpy as np
    from faster_whisper import BatchedInferencePipeline, WhisperModel
except ImportError:
    sys.exit("faster-whisper isn't installed: pip install faster-whisper")

# ffmpeg reads the sound (the library's own reader breaks on newer PyAV versions).
pcm = subprocess.run(
    ["ffmpeg", "-nostdin", "-v", "error", "-i", sys.argv[1], "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
    capture_output=True,
)
if pcm.returncode or not pcm.stdout:
    sys.exit("This clip has no sound that can be read.")
audio = np.frombuffer(pcm.stdout, dtype=np.int16).astype(np.float32) / 32768
model = WhisperModel("small.en", device="cpu", compute_type="int8")
if len(audio) > 150 * 16000:  # long takes: about 2.5 times faster, same word times (measured 2026-12-22)
    segments, _ = BatchedInferencePipeline(model).transcribe(audio, word_timestamps=True, batch_size=8)
else:
    segments, _ = model.transcribe(audio, word_timestamps=True, vad_filter=True)
# One phrase per line: a new one after a full stop, a pause, or 30 words.
out = []
line = []
for s in segments:
    for w in s.words or []:
        if line and (w.start - line[-1][2] > 0.7 or line[-1][0][-1:] in ".?!" or len(line) >= 30):
            out.append(line)
            line = []
        line.append([w.word.strip(), round(float(w.start), 2), round(float(w.end), 2)])
if line:
    out.append(line)
out = [{"s": x[0][1], "e": x[-1][2], "w": x} for x in out]
with open(sys.argv[2], "w") as f:
    json.dump(out, f)
