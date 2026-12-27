"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import { NOTHING, type UploadEngine } from "../../lib/library/upload-engine.js";
import { readKept } from "../../lib/library/upload-kept.js";
import { barText, overallProgress } from "../../lib/library/upload-queue.js";
import { cx, FOCUS, Icon } from "../ui/index.js";
import { ProgressBar } from "../ui/ProgressBar.js";

const nothing = () => NOTHING;
const deaf = () => () => {};

/**
 * Uploads go on while he looks at other pages, and after a reload; this line under the top bar says so and leads back.
 * Every page has it, so the queue is only loaded when this device has an upload on its way.
 */
export function UploadBar() {
  const path = usePathname();
  const [engine, setEngine] = useState<UploadEngine | null>(null);
  useEffect(() => {
    if (readKept().length === 0) return;
    let gone = false;
    void import("../../lib/library/upload-world.js").then((m) => {
      if (gone) return;
      setEngine(m.uploads());
      m.uploads().wake(); // he's back, from signing in for example
    });
    return () => void (gone = true);
  }, [path]);
  const state = useSyncExternalStore(engine?.subscribe ?? deaf, engine?.get ?? nothing, nothing);
  const text = path === "/library/upload" ? null : barText(state);
  if (!text) return null;
  const all = overallProgress(state.rows);
  return (
    <Link href="/library/upload" className={cx("sticky top-[var(--ds-topbar-h)] z-30 block border-b border-ds-line bg-ds-raised", FOCUS)}>
      <span className="mx-auto flex min-h-11 w-full max-w-[var(--ds-max)] items-center gap-2 px-[var(--ds-gutter)] text-[14px] font-semibold text-ds-text">
        <span className="ds-num min-w-0 flex-1">{text}</span>
        <Icon name="chevronRight" size={16} className="shrink-0 text-ds-muted" />
      </span>
      {all && all.fraction < 1 ? <ProgressBar value={all.fraction} label="Overall upload" paused={state.paused || state.waitingFor !== null} className="rounded-none border-0" /> : null}
    </Link>
  );
}
