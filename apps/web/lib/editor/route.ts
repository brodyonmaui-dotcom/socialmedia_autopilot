// The wrapper every /app/api/editor route goes through: token first, then the real deps, errors in plain words.
import { r2StorageFromEnv } from "@autopilot/media/src/storage.js";
import { getPool } from "../db.js";
import { loadPushLast, pushLastLine, serverPushKey } from "../push/status.js";
import { countActiveSubscriptions } from "../push/subscriptions.js";
import { uploadDirect, uploadSignedGet, uploadStorage } from "../uploads/env.js";
import type { EditorDeps } from "./api.js";
import { editorJson, editorRefusal } from "./auth.js";

export async function editorRoute(req: Request, run: (d: EditorDeps) => Promise<Response>): Promise<Response> {
  const no = editorRefusal(req);
  if (no) return no;
  try {
    const files = r2StorageFromEnv(process.env);
    return await run({
      db: getPool(),
      storage: uploadStorage(),
      direct: uploadDirect(),
      put: files ? (k, b, t) => files.putBytes(k, b, t) : null,
      signGet: uploadSignedGet(),
      timeZone: process.env.TZ_CREATOR?.trim() || undefined,
      phone: async () => {
        const [devices, last] = await Promise.all([countActiveSubscriptions(getPool()), loadPushLast(getPool())]);
        return { ready: serverPushKey() !== null, devices, last: pushLastLine(last, "UTC") };
      },
      blocklist: (process.env.PRIVACY_BLOCKLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    });
  } catch (err) {
    console.error(`editor api failed: ${(err as Error)?.name ?? "error"}`);
    return editorJson(500, { error: "Something went wrong on the server. Nothing was changed." });
  }
}
