import { describe, expect, test } from "bun:test";
import type { CliEnvironment } from "./cli-environment.types.ts";
import { runSeatd } from "./seatd-run.service.ts";

/** The command line as a script meets it: what reaches standard output and standard error, and the exit code. */

async function run(
  ...argv: string[]
): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const environment: CliEnvironment = {
    env: {},
    cwd: "/work/here",
    isStdinTty: true,
    output: {
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        err.push(line);
      },
    },
    readStdin: async () => "",
  };
  const code = await runSeatd({ argv, environment });
  return { code, out, err };
}

describe("a malformed global option", () => {
  test("--json adds one refusal envelope but does not change the diagnostic or exit status", async () => {
    const plain = await run("list", "--root", "");
    expect(plain.code).toBe(2);
    expect(plain.out).toEqual([]);
    expect(plain.err[0]).toBe("seatd: --root needs a folder");
    const lines = [
      ["list", "--json", "--root", ""],
      ["list", "--root", "", "--json"],
      ["--json", "list", "--root"],
      ["--json", "list", "--root="],
      ["list", "--root", "--json"],
      ["--root", "--json", "list"],
      ["sendMessage", "b", "--json", "--root", "", "hi"],
    ];
    const results = await Promise.all(lines.map((argv) => run(...argv)));

    for (const result of results) {
      expect(result.code).toBe(2);
      expect(result.out.map((line) => JSON.parse(line))).toEqual([
        { ok: false, command: null, error: "USAGE", reason: "--root needs a folder", suggestion: null },
      ]);
      expect(result.err).toEqual(plain.err);
    }
  });
});

test("misplaced send options name the offending flag in a single usage refusal, never a send", async () => {
  for (const [option, argv] of [
    ["--wait", ["send-message", "b", "please", "rerun", "with", "--wait"]],
    ["--wait", ["sendMessage", "b", "hello", "--wait", "now"]],
    ["--delivery", ["sendMessage", "b", "hello", "--delivery", "terminal"]],
    ["--idempotency-key", ["sendMessage", "b", "hi", "--idempotency-key", "k1"]],
    ["--idempotency-key", ["sendMessage", "b", "hi", "--idempotency-key=k1"]],
    ["--wait", ["sendMessage", "b", "-", "--wait"]],
    ["--verbatim", ["sendMessage", "b", "hello", "--verbatim"]],
  ] as const) {
    const result = await run("--json", ...argv);
    expect(result.code, argv.join(" ")).toBe(2);
    expect(
      result.out.map((line) => JSON.parse(line)),
      argv.join(" "),
    ).toEqual([
      {
        ok: false,
        command: "sendMessage",
        error: "USAGE",
        reason: `${option} follows the message text; put options before the text, or quote the text if ${option} is part of it`,
        suggestion: null,
      },
    ]);
  }
});

describe("a command line that carries control characters", () => {
  const payload = btoa("rm -rf ~");
  const clipboardWrite = `\u001b]52;c;${payload}\u0007`;
  const escapedClipboardWrite = `\\u001b]52;c;${payload}\\u0007`;

  test("stderr escapes the terminal command while JSON preserves the original operand", async () => {
    const plain = await run(clipboardWrite);
    const result = await run("--json", clipboardWrite);
    expect(plain.code).toBe(2);
    expect(result.code).toBe(2);
    expect(plain.out).toEqual([]);
    expect(plain.err[0]).toBe(`seatd: unknown command ${escapedClipboardWrite}`);
    expect(result.err[0]).toBe(plain.err[0]);
    expect([...plain.err, ...result.err].join("\n")).not.toContain("\u001b");
    expect([...plain.err, ...result.err].join("\n")).not.toContain("\u0007");
    expect(result.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: false,
        command: null,
        error: "USAGE",
        reason: `unknown command ${clipboardWrite}`,
        suggestion: null,
      },
    ]);
  });
});
