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
  test("under --json, wherever it sits, is refused as one JSON line on stdout and the words on stderr", async () => {
    const lines = [
      ["list", "--json", "--root", ""],
      ["list", "--root", "", "--json"],
      ["--json", "list", "--root"],
    ];
    const results = await Promise.all(lines.map((argv) => run(...argv)));

    for (const result of results) {
      expect(result.code).toBe(2);
      expect(result.out.map((line) => JSON.parse(line))).toEqual([
        { ok: false, command: null, error: "USAGE", reason: "--root needs a folder", suggestion: null },
      ]);
      expect(result.err[0]).toBe("seatd: --root needs a folder");
    }
  });

  test("without --json, is the words on stderr alone", async () => {
    const result = await run("list", "--root", "");

    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err[0]).toBe("seatd: --root needs a folder");
  });
});

describe("a message whose text mentions the command's own option", () => {
  test("is refused before anything is sent, and the refusal names the option", async () => {
    const result = await run("--json", "sendMessage", "b", "please", "rerun", "with", "--wait");

    expect(result.code).toBe(2);
    expect(result.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: false,
        command: "sendMessage",
        error: "USAGE",
        reason:
          "--wait follows the message text; put options before the text, or quote the text if --wait is part of it",
        suggestion: null,
      },
    ]);
  });
});

describe("a command line that carries control characters", () => {
  const payload = btoa("rm -rf ~");
  const clipboardWrite = `\u001b]52;c;${payload}\u0007`;
  const escapedClipboardWrite = `\\u001b]52;c;${payload}\\u0007`;

  test("is printed back as escapes on stderr, so nothing it carries can act on the terminal", async () => {
    const result = await run(clipboardWrite);

    expect(result.code).toBe(2);
    expect(result.err[0]).toBe(`seatd: unknown command ${escapedClipboardWrite}`);
    expect(result.err.join("\n")).not.toContain("\u001b");
    expect(result.err.join("\n")).not.toContain("\u0007");
  });

  test("keeps its --json line parseable, with the same reason", async () => {
    const result = await run("--json", clipboardWrite);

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
