"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

/** A thin bar at the top from the moment a link is tapped until its page (or sheet) is there, so a tap always answers. */
export function NavProgress() {
  const here = `${usePathname()}?${useSearchParams()}`;
  const [from, setFrom] = useState<string | null>(null);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const to = new URL(a.href, location.href);
      if (to.origin !== location.origin || !to.pathname.startsWith("/app") || (to.pathname === location.pathname && to.search === location.search)) return;
      setFrom(here);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [here]);
  useEffect(() => {
    if (from === null) return;
    const h = setTimeout(() => setFrom(null), 10_000); // never left hanging
    return () => clearTimeout(h);
  }, [from]);
  if (from === null || from !== here) return null;
  return <div role="progressbar" aria-label="Loading" className="ds-nav-progress" />;
}
