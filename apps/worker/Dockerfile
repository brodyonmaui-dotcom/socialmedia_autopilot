FROM node:22-alpine
WORKDIR /app
RUN corepack enable
# Touch-up fixes run ffmpeg/ffprobe in the worker: the distro package of this Alpine base (no static download).
RUN apk add --no-cache ffmpeg
# Studio text overlays (F24) draw with DejaVu Sans: /usr/share/fonts/dejavu/DejaVuSans{,-Bold}.ttf
# (STUDIO_FONT_PATH in packages/media edl-run.ts; override with the STUDIO_FONT_PATH env name).
RUN apk add --no-cache font-dejavu
# F32: the open-licensed text fonts (assets/fonts, OFL; id -> file map in edl-run.ts, override dir with STUDIO_FONT_DIR).
# DejaVu above stays the fallback when a font file is missing.
COPY assets/fonts assets/fonts
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.json ./
# Every workspace package the app imports, directly or through another package (F8 review: engagement/analytics/research/adapters were missing).
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/research/package.json packages/research/package.json
COPY packages/engagement/package.json packages/engagement/package.json
COPY packages/adapters/package.json packages/adapters/package.json
COPY packages/analytics/package.json packages/analytics/package.json
COPY packages/media/package.json packages/media/package.json
COPY apps/worker/package.json apps/worker/package.json
RUN pnpm install --frozen-lockfile --filter @autopilot/worker...
COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/research packages/research
COPY packages/engagement packages/engagement
COPY packages/adapters packages/adapters
COPY packages/analytics packages/analytics
COPY packages/media packages/media
COPY apps/worker apps/worker
WORKDIR /app/apps/worker
CMD ["pnpm", "start"]
