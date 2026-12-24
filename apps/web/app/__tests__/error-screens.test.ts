import { createElement as h, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import ErrorPage from "../error.js";
import GlobalError from "../global-error.js";

/** What he sees when a tap or a page fails. The Home Screen app has no reload button, so these screens bring one. */
afterEach(() => vi.unstubAllGlobals());

type El = ReactElement<{ children?: ReactNode; onClick?: () => void }>;
const find = (n: ReactNode): El | null => {
  if (Array.isArray(n)) return n.map(find).find(Boolean) ?? null;
  if (!n || typeof n !== "object" || !("props" in n)) return null;
  const el = n as El;
  return el.props.onClick ? el : find(el.props.children);
};

describe("error screens", () => {
  it("says what may have happened, never that nothing changed, and has one Reload button", () => {
    const html = renderToStaticMarkup(h(ErrorPage));
    expect(html).toContain("Something went wrong");
    expect(html).toMatch(/connection may have dropped/);
    expect(html).toMatch(/check whether/);
    expect(html).not.toMatch(/nothing was changed|Application error/i);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain(">Reload</button>");
    expect(html).toContain('data-theme="light"');
  });

  it("keeps the night look he picked", () => {
    vi.stubGlobal("document", { cookie: "a=1; ds-theme=dark" });
    expect(renderToStaticMarkup(h(ErrorPage))).toContain('data-theme="dark"');
  });

  it("Reload loads the page afresh with a plain GET, so a posted form is never sent twice", () => {
    const location = { pathname: "/app/calendar", search: "?view=week", hash: "#x", replace: vi.fn(), reload: vi.fn() };
    vi.stubGlobal("window", { location });
    find(ErrorPage())!.props.onClick!();
    expect(location.replace).toHaveBeenCalledWith("/app/calendar?view=week");
    expect(location.reload).not.toHaveBeenCalled();
  });

  it("the one for the whole app brings its own html and body, and the same screen", () => {
    const html = renderToStaticMarkup(h(GlobalError));
    expect(html).toMatch(/^<html lang="en">.*<body .*<\/body><\/html>$/);
    expect(html).toContain(">Reload</button>");
  });
});
