// POST /app/media/sound: one sound for the library (lib/sounds/upload.ts). The middleware leaves this path alone, because
// it would cut any body off after 10 MB; the session is checked here, before a byte is read.
import { r2StorageFromEnv } from "@autopilot/media/src/storage.js";
import { requireSession } from "../../../lib/auth/require.js";
import { getPool } from "../../../lib/db.js";
import { handleSoundUpload } from "../../../lib/sounds/upload.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  const storage = r2StorageFromEnv(process.env);
  return handleSoundUpload({ db: getPool(), put: storage ? (k, b, t) => storage.putBytes(k, b, t) : null }, req);
}
