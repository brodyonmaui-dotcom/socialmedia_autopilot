import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// infra/backup.sh and restore-test.sh with a fake pg_dump, aws, psql and docker on PATH. They run under bash here: the
// container's sh (busybox ash) knows `pipefail` too, a plain Debian sh doesn't.
const BASH = spawnSync("bash", ["--version"]).status === 0;
const infra = join(__dirname, "../../infra");
const root = mkdtempSync(join(tmpdir(), "autopilot-backup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const DUMP = "--\\n-- PostgreSQL database dump\\n--\\ncreate table media ();\\n";
const DONE = "--\\n-- PostgreSQL database dump complete\\n--\\n\\n\\\\unrestrict abc\\n\\n";

function box(name: string, bins: Record<string, string>) {
  const dir = join(root, name);
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "tmp"));
  for (const [bin, body] of Object.entries(bins)) {
    writeFileSync(join(dir, "bin", bin), `#!/bin/sh\necho "${bin} $*" >> "${dir}/calls"\n${body}\n`);
    chmodSync(join(dir, "bin", bin), 0o755);
  }
  const env = { PATH: `${join(dir, "bin")}:${process.env.PATH}`, TMPDIR: join(dir, "tmp"), R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "SECRET", R2_BUCKET_BACKUPS: "b", R2_ACCOUNT_ID: "acct" };
  const run = (script: string) => spawnSync("bash", [join(infra, script)], { encoding: "utf8", env });
  const calls = () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "");
  return { run, calls, tmp: () => readdirSync(join(dir, "tmp")), dir };
}

describe.skipIf(!BASH)("infra/backup.sh", () => {
  it("a complete dump is uploaded, its time is noted and the file is gone", () => {
    const b = box("ok", { pg_dump: `printf %b '${DUMP}${DONE}'`, aws: `cp "$3" "$(dirname "$0")/../sent.gz"`, psql: "" });
    writeFileSync(join(b.dir, "tmp/autopilot-20260101T000000Z.sql.gz"), "left over");
    const r = b.run("backup.sh");
    expect(r.stdout).toMatch(/^backup ok \d{8}T\d{6}Z /);
    expect(r.status).toBe(0);
    expect(spawnSync("gunzip", ["-c", join(b.dir, "sent.gz")], { encoding: "utf8" }).stdout).toContain("dump complete");
    expect(b.calls()).toMatch(/psql .*'last_backup_at', to_jsonb\('\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ'::text\)/);
    expect(b.tmp()).toEqual([]);
    expect(b.calls() + r.stdout + r.stderr).not.toContain("SECRET");
  });

  it.each([
    ["pg_dump dies halfway", `printf %b '${DUMP}'; exit 1`, "", /backup FAIL \S+ at: pg_dump/, false],
    ["the dump just ends early", `printf %b '${DUMP}'`, "", /at: check/, false],
    ["the upload fails", `printf %b '${DUMP}${DONE}'`, "exit 1", /at: upload/, true],
  ])("%s: says so, notes no time, leaves no file", (name, dump, aws, line, uploaded) => {
    const b = box(name.replace(/\W/g, "-"), { pg_dump: dump, aws, psql: "" });
    const r = b.run("backup.sh");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toMatch(line);
    expect(r.stdout).not.toContain("backup ok");
    expect(b.calls().includes("aws")).toBe(uploaded);
    expect(b.calls()).not.toContain("psql");
    expect(b.tmp()).toEqual([]);
  });
});

describe.skipIf(!BASH)("infra/restore-test.sh", () => {
  const drill = (name: string, media: number, load = "cat >/dev/null") =>
    box(name, {
      docker: "exec bash -s",
      aws: `case "$2" in ls) echo "2026-01-02 03:04:05 10 autopilot-x.sql.gz";; cp) printf 'select 1;' | gzip > "$4";; esac`,
      psql: `case "$*" in *"from media"*) echo ${media};; *"from batch_items"*) echo 3;; *information_schema*) echo 40;; *"ON_ERROR_STOP=1 -d restore_drill"*) ${load};; esac`,
    });

  it("records the drill when the clips and posts are there", () => {
    const b = drill("drill-ok", 7);
    const r = b.run("restore-test.sh");
    expect(r.stdout).toBe("restore ok autopilot-x.sql.gz tables=40 media=7 batch_items=3\n");
    expect(b.calls()).toContain("restore_drill_at");
  });

  it.each([
    ["no clips in it", 0, undefined],
    ["the load hits an error", 7, "exit 3"],
  ])("%s: FAIL, not recorded", (name, media, load) => {
    const b = drill(name.replace(/\W/g, "-"), media, load);
    const r = b.run("restore-test.sh");
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain("restore FAIL autopilot-x.sql.gz (drill not recorded)");
    expect(b.calls()).not.toContain("restore_drill_at");
  });
});

describe("infra/docker-compose.yml", () => {
  it("every service has the log limit", () => {
    const yml = readFileSync(join(infra, "docker-compose.yml"), "utf8");
    const services = yml.slice(yml.indexOf("\nservices:\n"), yml.indexOf("\nvolumes:\n")).split(/\n(?=  [a-z]+:\n)/).slice(1);
    expect(services.length).toBeGreaterThanOrEqual(6);
    for (const s of services) expect(s, s.split("\n")[0]).toContain("logging: *logging");
    expect(yml).toMatch(/&logging\n  driver: json-file\n  options: \{ max-size: 10m, max-file: "3" \}/);
  });
});
