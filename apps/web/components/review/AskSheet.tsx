"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ButtonLink, Button, Icon, Sheet } from "../ui/index.js";
import { AskForm } from "./AskForm.js";

/** "Make an edit" in Review: say what you want and Claude finds the clips, or pick them yourself in the Library. */
export function AskSheet({ primary = false }: { primary?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={primary ? "solid" : "outline"} onClick={() => setOpen(true)}>
        Make an edit
      </Button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Make an edit">
        <div className="flex flex-col gap-5">
          <AskForm
            live={open}
            onSent={(note) => {
              setOpen(false);
              router.push(`/review?note=${encodeURIComponent(note)}`);
            }}
          />
          <section aria-labelledby="pick-clips" className="border-t border-ds-line pt-4">
            <h3 id="pick-clips" className="text-[15px] font-semibold text-ds-text">
              With clips you pick
            </h3>
            <p className="mt-1 text-[13px]">Without a clip, Claude looks through your library for you. To choose one yourself, open it in the Library and tap Make an edit with this.</p>
            <ButtonLink href="/library?status=all" variant="outline" className="mt-3">
              <Icon name="library" size={16} /> Open the Library
            </ButtonLink>
          </section>
        </div>
      </Sheet>
    </>
  );
}
