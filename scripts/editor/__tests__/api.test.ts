import { afterEach, describe, expect, it } from "vitest";
import { apiBase, partRanges } from "../api.js";
import { parseArgs } from "../cli.js";

describe("editor bench helpers", () => {
  const saved = process.env.EDITOR_API_BASE;
  afterEach(() => {
    if (saved === undefined) delete process.env.EDITOR_API_BASE;
    else process.env.EDITOR_API_BASE = saved;
  });
  it("needs https (or localhost), and builds the API path", () => {
    expect(() => apiBase({})).toThrow(/EDITOR_API_BASE/);
    expect(() => apiBase({ EDITOR_API_BASE: "http://app.example.com" })).toThrow(/https/);
    expect(() => apiBase({ EDITOR_API_BASE: "http://localhost.example.com" })).toThrow(/https/);
    expect(apiBase({ EDITOR_API_BASE: "https://app.example.com/" })).toBe("https://app.example.com/app/api/editor");
    expect(apiBase({ EDITOR_API_BASE: "http://localhost:3100" })).toBe("http://localhost:3100/app/api/editor");
  });
  it("cuts a file into parts that cover it exactly", () => {
    expect(partRanges(10, 4)).toEqual([{ n: 1, offset: 0, size: 4 }, { n: 2, offset: 4, size: 4 }, { n: 3, offset: 8, size: 2 }]);
    expect(partRanges(8, 4)).toHaveLength(2);
  });
  it("reads flags and values", () => {
    expect(parseArgs(["a", "--from", "2", "--used", "--to", "5", "b"])).toEqual({ pos: ["a", "b"], opt: { from: "2", used: "1", to: "5" } });
  });
});
