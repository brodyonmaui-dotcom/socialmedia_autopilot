import { headers } from "next/headers";
import { AppFrame } from "../../../components/AppFrame.js";
import { loadFrameCounts } from "../../../components/frame-counts.js";
import { ReadyToPost } from "../../../components/library/ReadyToPost.js";
import { Uploader } from "../../../components/library/Uploader.js";
import { ButtonLink, PageHeader } from "../../../components/ui/index.js";
import { requireSession } from "../../../lib/auth/require.js";
import { getPool } from "../../../lib/db.js";
import { isApplePhone } from "../../../lib/library/upload-queue.js";
import { brokenOffUploads } from "../../../lib/uploads/data.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Upload · My Socials" };

/** F23: upload videos; Claude edits the raw ones, finished ones get a caption and Approve & schedule. */
export default async function UploadPage() {
  await requireSession();
  const [counts, brokenOff, said] = await Promise.all([loadFrameCounts(getPool()).catch(() => ({})), brokenOffUploads(getPool()).catch(() => []), headers()]);
  return (
    <AppFrame active="library/upload" counts={counts}>
      <PageHeader
        title="Upload"
        subtitle="Say what it is, pick your videos, and they start going up. Claude edits them; you approve in Review."
        back={{ href: "/library", label: "Library" }}
        action={
          <ButtonLink href="/library" variant="outline">
            Open the library
          </ButtonLink>
        }
      />
      <Uploader brokenOff={brokenOff} apple={isApplePhone({ userAgent: said.get("user-agent") ?? "" })} />
      <ReadyToPost />
    </AppFrame>
  );
}
