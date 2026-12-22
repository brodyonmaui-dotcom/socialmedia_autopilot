// Direct-to-R2 upload parts (ROADMAP-auto-edit S1.3, server only). The phone PUTs each part straight to R2 with a
// short-lived presigned URL, so the bytes no longer pass through this server. The R2 keys never leave the server: a
// URL is scoped to one object, one multipart upload and one part number, and expires after PRESIGN_TTL_S. What R2
// really holds (ListParts) is the only truth used to complete an upload, so a part can't be faked by the client.
// Needs one CORS rule on the bucket (docs/runbooks/uploads.md); without it the browser falls back to the server route.
import { GetObjectCommand, ListPartsCommand, S3Client, UploadPartCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/** A presigned part URL is valid this long; the client asks for the next ones as it goes, so it never expires mid-upload. */
export const PRESIGN_TTL_S = 15 * 60;

export interface UploadedPart {
  n: number;
  etag: string;
  size: number;
}

export interface DirectStorage {
  presignPart(key: string, uploadId: string, partNumber: number, expiresInS: number): Promise<string>;
  /** Every part R2 holds for this multipart upload, ascending (pages through ListParts). */
  listParts(key: string, uploadId: string): Promise<UploadedPart[]>;
}

/** Same R2_* env names as the worker and the proxy route. Null when any is missing. */
export function r2DirectFromEnv(env: NodeJS.ProcessEnv): DirectStorage | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET_MEDIA?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  const client = new S3Client({ region: "auto", endpoint: `https://${accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId, secretAccessKey } });
  return {
    presignPart(key, uploadId, partNumber, expiresInS) {
      return getSignedUrl(client, new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn: expiresInS });
    },
    async listParts(key, uploadId) {
      const out: UploadedPart[] = [];
      let marker: string | undefined;
      for (let page = 0; page < 20; page++) {
        const res = await client.send(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
        for (const p of res.Parts ?? []) if (p.PartNumber && p.ETag) out.push({ n: p.PartNumber, etag: p.ETag, size: Number(p.Size ?? 0) });
        if (!res.IsTruncated || !res.NextPartNumberMarker) break;
        marker = String(res.NextPartNumberMarker);
      }
      return out.sort((a, b) => a.n - b.n);
    },
  };
}

/** A short-lived download link for one object (the cloud editor's clips and sounds). Null when the R2 env is missing. */
export function r2SignedGetFromEnv(env: NodeJS.ProcessEnv): ((key: string, ttlS: number) => Promise<string>) | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET_MEDIA?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  const client = new S3Client({ region: "auto", endpoint: `https://${accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId, secretAccessKey } });
  return (key, ttlS) => getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: ttlS });
}
