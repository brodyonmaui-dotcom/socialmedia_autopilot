import { Wordmark } from "./ui/index.js";
import { getTheme } from "./ui/theme-server.js";

/** What a tap shows right away while the page is being made: the top bar and grey blocks where the content goes. */
export async function PageSkeleton() {
  const block = "animate-pulse rounded-ds-lg bg-ds-raised";
  return (
    <div className="ds-root relative min-h-dvh overflow-x-clip" data-theme={await getTheme()}>
      <header className="sticky top-0 z-40 h-[var(--ds-topbar-h)] border-b border-ds-line bg-ds-bg">
        <div className="flex h-full items-center gap-1 px-[var(--ds-gutter)]">
          <span className="-ml-2.5 size-11 shrink-0" />
          <span className="px-1 py-1">
            <Wordmark />
          </span>
        </div>
      </header>
      <main aria-busy="true" aria-label="Loading" className="mx-auto w-full max-w-[var(--ds-max)] px-[var(--ds-gutter)] pb-16">
        <div className={`${block} mb-8 mt-8 h-10 w-44`} />
        <div className="flex flex-col gap-4">
          <div className={`${block} h-28`} />
          <div className={`${block} h-64`} />
          <div className={`${block} h-40`} />
        </div>
      </main>
    </div>
  );
}
