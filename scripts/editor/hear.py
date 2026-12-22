"""Speech of a clip with word times, on this machine only (faster-whisper; nothing is sent anywhere).
Prints one line per phrase: start-end text. Needs: pip install faster-whisper."""
import subprocess
import sys

try:
    import numpy as np
    from faster_whisper import WhisperModel
except ImportError:
    sys.exit("faster-whisper isn't installed: pip install faster-whisper")

# ffmpeg reads the sound (the library's own reader breaks on newer PyAV versions).
pcm = subprocess.run(
    ["ffmpeg", "-nostdin", "-v", "error", "-i", sys.argv[1], "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
    capture_output=True,
)
if pcm.returncode or not pcm.stdout:
    sys.exit("This clip has no sound that can be read.")
model = WhisperModel("small.en", device="cpu", compute_type="int8")
segments, _ = model.transcribe(np.frombuffer(pcm.stdout, dtype=np.float32), word_timestamps=True, vad_filter=True)
for s in segments:
    print(f"[{s.start:.2f}-{s.end:.2f}] " + " ".join(f"{w.word.strip()}@{w.start:.2f}" for w in s.words or []))
