import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * After an update, the buttons on a page that is still open must keep working. Next mixes a key into every server action's
 * id, so the image build has to hand it the same key each time (no Docker here: the build line runs with a stand-in pnpm).
 */
const dockerfile = readFileSync(fileURLToPath(new URL("../../Dockerfile", import.meta.url)), "utf8");
const line = /^RUN --mount=type=cache,\S*target=(\S+) \\\n((?:.*\\\n)*.*pnpm build)$/m.exec(dockerfile);
const dir = mkdtempSync(join(tmpdir(), "action-key-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the key behind the app's buttons", () => {
  it("is made once and is the same for the next build", () => {
    expect(line).not.toBeNull();
    writeFileSync(join(dir, "pnpm"), `#!/bin/sh\nprintf '%s' "$1:$NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"\n`);
    chmodSync(join(dir, "pnpm"), 0o755);
    const build = () => execFileSync("sh", ["-c", line![2]!.replaceAll(line![1]!, dir)], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const first = build();
    expect(first).toMatch(/^build:/);
    expect(Buffer.from(first.slice("build:".length), "base64")).toHaveLength(32); // what Next's AES-GCM key needs
    expect(build()).toBe(first);
  });

  it("is the one Next then uses, also inside a container (where it keeps none of its own)", async () => {
    vi.stubEnv("NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "the-kept-key");
    const { generateEncryptionKeyBase64 } = createRequire(import.meta.url)("next/dist/server/app-render/encryption-utils-server") as { generateEncryptionKeyBase64(o: { isBuild: boolean; distDir: string }): Promise<string> };
    expect(await generateEncryptionKeyBase64({ isBuild: true, distDir: join(dir, ".next") })).toBe("the-kept-key");
    vi.unstubAllEnvs();
  });
});
