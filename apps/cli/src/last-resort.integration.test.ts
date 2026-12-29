import { expect, test } from "bun:test";

/**
 * The last resort of each bin, run as the bin runs: its command throws while a handle is still open, as a
 * connected client's socket is, so only an exit ends the process. The throw comes from the runtime's edge,
 * `process.cwd`, which every bin reads first to build its environment.
 */

const ENTRIES = [
  ["seat", "./launch/main.ts"],
  ["seatd", "./cli/seatd-entry.ts"],
  ["seatd-attach", "./main.ts"],
  ["seatd-send", "./send/main.ts"],
] as const;

/** Far past a bin's own run, which ends in well under a second. A bin still running then has hung. */
const HANG_BOUND_MS = 5000;

/** A control a terminal would act on: C0, DEL or C1. Tab and line feed are text. */
const TERMINAL_CONTROL = /[^\P{Cc}\t\n]/u;

async function throwingRun(entry: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const entryPath = Bun.fileURLToPath(new URL(entry, import.meta.url));
  const script = [
    "setInterval(() => {}, 1000);",
    "process.cwd = () => {",
    '  throw Object.assign(new Error("no seat \\u001b]0;owned\\u0007"), {',
    '    code: "ECONNREFUSED", path: "/run/seatd.sock", cause: new Error("the daemon closed"),',
    "  });",
    "};",
    `await import(${JSON.stringify(entryPath)});`,
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const hung = setTimeout(() => child.kill(), HANG_BOUND_MS);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(hung);
  return { code, stdout, stderr };
}

test(
  "each CLI exits 1 on an uncaught error and escapes the diagnostic without losing context",
  async () => {
    for (const [bin, entry] of ENTRIES) {
      const run = await throwingRun(entry);

      expect(run.code, bin).toBe(1);
      expect(run.stdout, bin).toBe("");
      expect(run.stderr, bin).not.toMatch(TERMINAL_CONTROL);
      expect(run.stderr, bin).toContain("error: no seat \\u001b]0;owned\\u0007");
      expect(run.stderr, bin).toContain('code: "ECONNREFUSED"');
      expect(run.stderr, bin).toContain('path: "/run/seatd.sock"');
      expect(run.stderr, bin).toContain("the daemon closed");
    }
  },
  HANG_BOUND_MS * 2,
);
