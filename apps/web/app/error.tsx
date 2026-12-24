"use client";

import { Button } from "../components/ui/Button.js";
import { parseTheme, THEME_COOKIE } from "../components/ui/theme.js";

const themeNow = () => parseTheme(typeof document === "undefined" ? null : new RegExp(`(?:^|; )${THEME_COOKIE}=([^;]*)`).exec(document.cookie)?.[1]);

/** A fresh load of this same page. Not location.reload(): after a posted form that could send the form a second time. */
const reload = () => window.location.replace(window.location.pathname + window.location.search);

/**
 * What he sees when a page or a tap fails: no signal, or the app was updated while this page was open. What the tap did isn't
 * known here, so it says to check. The Home Screen app has no reload button, so this brings one.
 */
export default function ErrorPage() {
  return (
    <div className="ds-root flex min-h-dvh flex-col items-center justify-center px-4 py-10" data-theme={themeNow()} suppressHydrationWarning>
      <main id="main" className="w-full max-w-[400px]">
        <div className="flex flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-6 text-center lg:p-8">
          <div role="alert" className="flex flex-col gap-2">
            <h1 className="ds-heading text-ds-text">Something went wrong</h1>
            <p className="text-[15px] text-ds-muted">The connection may have dropped, or the app was just updated.</p>
            <p className="text-[15px] text-ds-muted">Reload, then check whether your last tap went through before you do it again.</p>
          </div>
          <Button size="lg" block onClick={reload}>
            Reload
          </Button>
        </div>
      </main>
    </div>
  );
}
