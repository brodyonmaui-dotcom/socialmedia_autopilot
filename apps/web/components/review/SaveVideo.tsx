"use client";

import { useState } from "react";
import { CANT_SHARE, fetchVideo, share, type ShareState } from "../../lib/handoff/share-machine.js";
import { Button } from "../ui/index.js";

/**
 * The finished video on this device, to finish it by hand or keep it. Phone: get the file, then the share sheet
 * ("Save Video", or straight into an editor). Laptop: a normal download.
 */
export function SaveVideo({ src, fileName, className }: { src: string; fileName: string; className?: string }) {
  const [state, setState] = useState<ShareState>({ kind: "idle" });
  const tap = async () => {
    if ("file" in state && state.file && state.sizeMb && state.kind !== "sharing") {
      // No await before share(): it must run inside this tap (iOS).
      const { file, sizeMb } = state;
      const pending = share(navigator, file, sizeMb, "");
      setState({ kind: "sharing", file, sizeMb });
      return setState(await pending);
    }
    if (!window.matchMedia("(pointer: coarse)").matches) {
      const a = document.createElement("a");
      a.href = src;
      a.download = fileName;
      return a.click();
    }
    setState({ kind: "preparing" });
    setState(await fetchVideo((u, i) => fetch(u, i), src, fileName));
  };
  const label = state.kind === "preparing" ? "Getting it…" : state.kind === "sharing" ? "Opening…" : state.kind === "ready" ? `Save (${state.sizeMb} MB)` : state.kind === "error" && !state.file ? "Try again" : "Save video";
  return (
    <>
      <Button variant="outline" disabled={state.kind === "preparing" || state.kind === "sharing"} onClick={() => void tap()} className={className}>
        {label}
      </Button>
      {state.kind === "ready" ? (
        <p role="status" className="basis-full text-[13px] text-ds-muted">
          Ready. Tap Save once more, then pick Save Video.
        </p>
      ) : state.kind === "error" ? (
        <p role="alert" className="basis-full text-[13px] text-ds-danger">
          {state.message === CANT_SHARE ? "This browser can't save videos. Open the app on your phone's Home Screen." : state.message}
        </p>
      ) : null}
    </>
  );
}
