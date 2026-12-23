"""Dictation: a short recording in, its words out. Runs on this server only; nothing is sent anywhere or kept.

POST /transcribe (body: WAV, 16 kHz, mono, 16-bit) -> {"text": "..."}. POST /warm loads the model ahead of time (the
Redo box opened) and answers at once. Only the web container can reach it (no published port). The model lives in a helper process that ends after 10 quiet minutes, so it costs no memory between
reviews and a stuck run can be stopped.
"""
import io
import json
import multiprocessing as mp
import os
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_DIR = os.environ.get("SPEECH_MODEL_DIR", "/model")
RATE = 16000
MAX_S = 185  # the button stops at 180 s
MAX_BYTES = MAX_S * RATE * 2 + 4096
RUN_TIMEOUT_S = 150
IDLE_S = 600


class BadAudio(Exception):
    pass


def read_wav(body: bytes):
    import numpy as np

    try:
        with wave.open(io.BytesIO(body)) as w:
            if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, RATE):
                raise BadAudio("send 16 kHz mono 16-bit WAV")
            if w.getnframes() > MAX_S * RATE:
                raise BadAudio("too long")
            pcm = w.readframes(w.getnframes())
    except (wave.Error, EOFError) as e:
        raise BadAudio("not a WAV file") from e
    return np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768


def helper(pipe):
    from faster_whisper import WhisperModel

    model = WhisperModel(MODEL_DIR, device="cpu", compute_type="int8", cpu_threads=2, local_files_only=True)
    while pipe.poll(IDLE_S):
        try:
            body = pipe.recv_bytes()
        except EOFError:
            return
        try:
            # No initial_prompt / hotwords: with a list of gym words base.en dropped whole sentences (tested 2026-12-22).
            segments, _ = model.transcribe(read_wav(body), language="en", beam_size=1, vad_filter=True, condition_on_previous_text=False)
            pipe.send({"text": " ".join(s.text.strip() for s in segments).strip()})
        except BadAudio as e:
            pipe.send({"bad": str(e)})
        except Exception as e:  # noqa: BLE001 - the type is enough for the log, never what was said
            pipe.send({"error": type(e).__name__})


class Speech:
    """One helper, one recording at a time."""

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.pipe = None

    def _start(self):
        ctx = mp.get_context("spawn")
        self.pipe, theirs = ctx.Pipe()
        self.proc = ctx.Process(target=helper, args=(theirs,), daemon=True)
        self.proc.start()
        theirs.close()

    def _stop(self):
        if self.proc is not None:
            self.proc.kill()
            self.proc.join()
        self.proc = None

    def warm(self):
        if self.lock.acquire(blocking=False):  # held = it's running already
            try:
                if self.proc is None or not self.proc.is_alive():
                    self._stop()
                    self._start()
            finally:
                self.lock.release()

    def run(self, body: bytes) -> dict:
        with self.lock:
            for again in (True, False):
                if self.proc is None or not self.proc.is_alive():
                    self._stop()
                    self._start()
                try:
                    self.pipe.send_bytes(body)
                    if not self.pipe.poll(RUN_TIMEOUT_S):
                        self._stop()
                        return {"error": "timeout"}
                    return self.pipe.recv()
                except (EOFError, OSError):  # it went idle this very moment, or died: one fresh try
                    self._stop()
                    if not again:
                        return {"error": "helper ended"}
        return {"error": "helper ended"}


speech = Speech()


class Handler(BaseHTTPRequestHandler):
    timeout = 30  # a stalled sender doesn't hold a thread

    def reply(self, status: int, body: dict):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.reply(200, {"ok": True}) if self.path == "/health" else self.reply(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/warm":
            speech.warm()
            return self.reply(200, {"ok": True})
        if self.path != "/transcribe":
            return self.reply(404, {"error": "not found"})
        n = int(self.headers.get("Content-Length") or 0)
        if not 0 < n <= MAX_BYTES:
            self.close_connection = True
            return self.reply(413, {"error": "too long"})
        out = speech.run(self.rfile.read(n))
        if "bad" in out:
            return self.reply(400, {"error": out["bad"]})
        if "error" in out:
            print(f"[speech] failed: {out['error']}", flush=True)
            return self.reply(500, {"error": out["error"]})
        self.reply(200, out)

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8090"))
    print(f"[speech] listening on {port}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
