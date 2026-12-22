# Dictation for the Redo box: faster-whisper with a small English model, both baked in, so it needs no internet and no keys.
FROM python:3.12-slim
WORKDIR /app
COPY apps/speech/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
# Pinned revision of the open MIT-licensed model (about 145 MB).
RUN HF_HUB_DISABLE_XET=1 python -c "from huggingface_hub import snapshot_download as d; d('Systran/faster-whisper-base.en', revision='3d3d5dee26484f91867d81cb899cfcf72b96be6c', local_dir='/model')"
COPY apps/speech/server.py ./
USER nobody
ENV HF_HUB_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1
CMD ["python", "server.py"]
