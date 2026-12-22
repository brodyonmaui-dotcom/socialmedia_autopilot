// The R2 multipart client for the upload routes/actions (server only): same R2_* env names as the worker.
import { r2StorageFromEnv, type MultipartStorage } from "@autopilot/media/src/storage.js";
import { r2DirectFromEnv, r2SignedGetFromEnv, type DirectStorage } from "./direct.js";

export function uploadStorage(): MultipartStorage | null {
  return r2StorageFromEnv(process.env);
}

/** The presigner + ListParts for direct-to-R2 parts (S1.3); null when the R2 env is missing. */
export function uploadDirect(): DirectStorage | null {
  return r2DirectFromEnv(process.env);
}

/** Download links for the cloud editor; null when the R2 env is missing. */
export const uploadSignedGet = () => r2SignedGetFromEnv(process.env);
