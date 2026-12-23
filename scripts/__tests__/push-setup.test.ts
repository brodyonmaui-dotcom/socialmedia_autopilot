import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createECDH } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const BASH = spawnSync("bash", ["--version"]).status === 0;
const root = mkdtempSync(join(tmpdir(), "autopilot-push-setup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fake server folder: the real script, an env file, and a `docker` that runs the node code it is given (or fails). */
function server(name: string, env: string | null, docker: "works" | "down" = "works") {
  const dir = join(root, name);
  mkdirSync(join(dir, "infra"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(__dirname, "../../infra/push-setup.sh"), join(dir, "infra/push-setup.sh"));
  const file = join(dir, ".env");
  if (env !== null) writeFileSync(file, env, { mode: 0o600 });
  // docker compose exec -T worker node -e <code>
  writeFileSync(join(dir, "bin/docker"), docker === "works" ? `#!/bin/sh\nshift 4\nexec "${process.execPath}" "$2" "$3"\n` : "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, "bin/docker"), 0o755);
  const run = () => spawnSync("bash", [join(dir, "infra/push-setup.sh")], { encoding: "utf8", env: { PATH: `${join(dir, "bin")}:${process.env.PATH}` }, cwd: root });
  const read = () => readFileSync(file, "utf8");
  /** Last line of a name wins, as in a compose env_file. */
  const get = (k: string) => read().split("\n").filter((l) => l.startsWith(`${k}=`)).pop()?.slice(k.length + 1) ?? "";
  return { run, read, get, file };
}

describe.skipIf(!BASH)("infra/push-setup.sh", () => {
  it("adds a real key pair and the site as contact, keeps every other line, prints no key", () => {
    const before = "DOMAIN=app.example.com\nOTHER='x y'\nVAPID_PUBLIC_KEY=\nVAPID_PRIVATE_KEY=\nVAPID_SUBJECT=\nLAST=1"; // no newline at the end
    const s = server("fresh", before);
    const r = s.run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/set up on the server/);
    expect(s.read().startsWith(`${before}\n`)).toBe(true);
    const priv = Buffer.from(s.get("VAPID_PRIVATE_KEY"), "base64url");
    const pub = Buffer.from(s.get("VAPID_PUBLIC_KEY"), "base64url");
    expect([priv.length, pub.length]).toEqual([32, 65]);
    const c = createECDH("prime256v1");
    c.setPrivateKey(priv);
    expect(c.getPublicKey().equals(pub)).toBe(true); // they belong together
    expect(s.get("VAPID_SUBJECT")).toBe("https://app.example.com");
    expect(r.stdout + r.stderr).not.toContain(s.get("VAPID_PRIVATE_KEY"));
    expect(r.stdout + r.stderr).not.toContain(s.get("VAPID_PUBLIC_KEY"));
    expect(statSync(s.file).mode & 0o777).toBe(0o600);

    const once = s.read();
    const again = s.run();
    expect(again.stdout).toMatch(/already set up.*Nothing changed/);
    expect(s.read()).toBe(once); // a new pair would cut off every phone that said yes
  });
  it("a pair without a contact keeps the pair", () => {
    const s = server("half", `DOMAIN="app.example.com"\nVAPID_PUBLIC_KEY=${"P".repeat(87)}\nVAPID_PRIVATE_KEY=${"p".repeat(43)}\n`);
    s.run();
    expect(s.get("VAPID_PUBLIC_KEY")).toBe("P".repeat(87));
    expect(s.get("VAPID_SUBJECT")).toBe("https://app.example.com");
  });
  it("never stops a deploy, and changes nothing when it can't finish", () => {
    const env = "DOMAIN=app.example.com\n";
    const down = server("down", env, "down");
    const r = down.run();
    expect([r.status, down.read()]).toEqual([0, env]);
    expect(r.stdout).toMatch(/NOT SET UP/);
    const nodomain = server("nodomain", "A=1\n");
    expect(nodomain.run().stdout).toMatch(/NOT SET UP.*DOMAIN/);
    expect(nodomain.read()).toBe("A=1\n");
    const none = server("none", null).run();
    expect([none.status, none.stdout]).toEqual([0, expect.stringMatching(/NOT SET UP/)]);
  });
});
