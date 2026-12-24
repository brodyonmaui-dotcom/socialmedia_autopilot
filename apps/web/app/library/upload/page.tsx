import { AppFrame } from "../../../components/AppFrame.js";
import { loadFrameCounts } from "../../../components/frame-counts.js";
import { ReadyToPost } from "../../../components/library/ReadyToPost.js";
import { Uploader } from "../../../components/library/Uploader.js";
import { ButtonLink, PageHeader } from "../../../components/ui/index.js";
import { requireSession } from "../../../lib/auth/require.js";
import { getPool } from "../../../lib/db.js";
import { brokenOffUploads } from "../../../lib/uploads/data.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Upload · My Socials" };

/** F23: upload videos or a folder, then caption them and Approve & schedule. */
export default async function UploadPage() {
  await requireSession();
  const [counts, brokenOff] = await Promise.all([loadFrameCounts(getPool()).catch(() => ({})), brokenOffUploads(getPool()).catch(() => [])]);
  return (
    <AppFrame active="library/upload" counts={counts}>
      <PageHeader
        title="Upload"
        subtitle="Pick a type, then drop videos or a whole folder. Finished ones land in your Library ready to caption; raw takes are footage for Claude. Long talks get gone through for the best moments; pick from them in Review."
        back={{ href: "/library", label: "Library" }}
        action={
          <ButtonLink href="/library" variant="outline">
            Open the library
          </ButtonLink>
        }
      />
      <Uploader brokenOff={brokenOff} />
      <ReadyToPost />
    </AppFrame>
  );
}
