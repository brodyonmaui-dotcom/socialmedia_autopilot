import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The dashboard lives under basePath /app. next/link, next/form and redirect() add it; a plain `<form action="/x">`
 * or `<a href="/x">` does not, so it leaves the app and Caddy answers "autopilot: not public" (404). That is how the
 * Library search box broke (2026-12-04). Use next/form's <Form> or next/link instead.
 */
const webRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? (f === "__tests__" || f === "node_modules" ? [] : walk(p)) : p.endsWith(".tsx") ? [p] : [];
  });
}

/**
 * Plain HTML forms and anchors pointing at an app path ("/…", not "//…"), and plain anchors whose href is computed
 * (`href={x}`) without target="_blank" (only external links open in a new tab here; an internal one must be next/link).
 * Pure, so it can be tested on snippets.
 */
export function plainAppUrls(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/<(form|a)\b[^>]*?\b(action|href)=["'](\/(?!\/)[^"']*)["']/g)) out.push(`<${m[1]} ${m[2]}="${m[3]}">`);
  for (const m of src.matchAll(/<a\b([^>]*?)\bhref=\{([^}]*)\}([^>]*)>/g)) if (!/target=["']_blank["']/.test(`${m[1]}${m[3]}`)) out.push(`<a href={${m[2]}}>`);
  return out;
}

describe("app URLs keep the /app basePath", () => {
  it("the rule: plain <form action> / <a href> to an app path are caught; next/form, next/link, external and #anchors are fine", () => {
    expect(plainAppUrls(`<form action="/library" method="get">`)).toEqual([`<form action="/library">`]);
    expect(plainAppUrls(`<a className="x" href="/calendar">`)).toEqual([`<a href="/calendar">`]);
    expect(plainAppUrls(`<Form action="/library" role="search">`)).toEqual([]);
    expect(plainAppUrls(`<Link href="/library">`)).toEqual([]);
    expect(plainAppUrls(`<a href="#add-creator">`)).toEqual([]);
    expect(plainAppUrls(`<a href="https://example.com/x">`)).toEqual([]);
    expect(plainAppUrls(`<a href="//cdn.example.com/x">`)).toEqual([]);
    expect(plainAppUrls(`<a href={doneHref} className="x">`)).toEqual([`<a href={doneHref}>`]); // select mode's Done, 2026-12-05
    expect(plainAppUrls(`<a href={item.postUrl} target="_blank" rel="noopener noreferrer">`)).toEqual([]); // an external post
  });

  it("no page or component uses one", () => {
    const problems = [join(webRoot, "app"), join(webRoot, "components")]
      .flatMap(walk)
      .flatMap((f) => plainAppUrls(readFileSync(f, "utf8")).map((u) => `${relative(webRoot, f)}: ${u}`));
    expect(problems).toEqual([]);
  });
});
