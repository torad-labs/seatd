import { describe, expect, test } from "bun:test";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { runSend } from "./send.service.ts";

/**
 * `seatd-send` against a root folder of the test's own. What is checked is what the operator sees: the exit
 * code and the words on stderr. The write itself, to a seat in a running daemon, is `send.e2e.test.ts`.
 * Integration tests run side by side, so each test makes its root and removes it itself.
 */

/** A host token is 32 bytes, written as 64 hex digits. */
const TOKEN_BYTES = 32;
const TOKEN = "cd".repeat(TOKEN_BYTES);

/** What `seatd-send` exits with when the daemon cannot be reached or refuses. */
const SEND_FAILED_EXIT = 4;

/** No file can be made unreadable to root, so the permission test cannot run as root. */
const isRoot = process.getuid?.() === 0;

/** Runs `body` in a folder of the test's own, and removes the folder whatever the body does. */
async function inFreshRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-send-${crypto.randomUUID()}`;
  await Bun.spawn(["mkdir", "-p", root]).exited;
  try {
    await body(root);
  } finally {
    await Bun.spawn(["chmod", "-R", "u+rwx", root]).exited;
    await Bun.spawn(["rm", "-rf", root]).exited;
  }
}

async function send(input: {
  readonly argv: readonly string[];
  readonly root: string;
}): Promise<{ readonly code: number; readonly out: string[]; readonly err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const environment: CliEnvironment = {
    env: Object.fromEntries([["TORAD_FLEET_ROOT", input.root]]),
    cwd: "/",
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
  const code = await runSend({ argv: input.argv, environment });
  return { code, out, err };
}

describe.skipIf(isRoot)("a host token the caller lacks permission to read", () => {
  test("is named the same way, and never by its content", async () => {
    await inFreshRoot(async (root) => {
      await Bun.write(`${root}/host.token`, TOKEN);
      await Bun.spawn(["chmod", "000", `${root}/host.token`]).exited;

      const run = await send({ argv: ["builder-a", "hello"], root });

      expect(run.code).toBe(SEND_FAILED_EXIT);
      expect(run.err).toHaveLength(1);
      expect(run.err[0]).toStartWith(`seatd-send: the host token at ${root}/host.token cannot be read: `);
      expect(run.err[0]).toContain("EACCES");
      expect(run.err[0]).not.toContain(TOKEN);
    });
  });
});

describe("a line seatd-send prints", () => {
  test("has its control characters escaped, so a root path that retitles a terminal is printed inert", async () => {
    await inFreshRoot(async (parent) => {
      const root = `${parent}/title\u001b]0;owned\u0007`;
      await Bun.spawn(["mkdir", root]).exited;
      const run = await send({ argv: ["builder-a", "hello"], root });

      expect(run.code).toBe(SEND_FAILED_EXIT);
      expect(run.err).toEqual([
        `seatd-send: no host token at ${parent}/title\\u001b]0;owned\\u0007/host.token; is the daemon running?`,
      ]);
      await Bun.write(`${root}/host.token`, "\n");
      const empty = await send({ argv: ["builder-a", "hello"], root });
      expect(empty.code).toBe(SEND_FAILED_EXIT);
      expect(empty.err).toEqual([
        `seatd-send: the host token at ${parent}/title\\u001b]0;owned\\u0007/host.token cannot be read: the file is empty`,
      ]);
      await Bun.file(`${root}/host.token`).delete();
      await Bun.write(`${root}/host.token/inside`, "x");
      const unreadable = await send({ argv: ["builder-a", "hello"], root });
      expect(unreadable.code).toBe(SEND_FAILED_EXIT);
      expect(unreadable.out).toEqual([]);
      expect(unreadable.err).toHaveLength(1);
      expect(unreadable.err[0]).toStartWith(
        `seatd-send: the host token at ${parent}/title\\u001b]0;owned\\u0007/host.token cannot be read: `,
      );
      expect(unreadable.err[0]).toContain("EISDIR");
    });
  });
});

describe("a root that cannot be placed", () => {
  test("is exit 4 with the variables that would have placed it", async () => {
    const err: string[] = [];
    const code = await runSend({
      argv: ["builder-a", "hello"],
      environment: {
        env: {},
        cwd: "/",
        isStdinTty: true,
        output: {
          out: () => undefined,
          err: (line: string): void => {
            err.push(line);
          },
        },
        readStdin: async () => "",
      },
    });

    expect(code).toBe(SEND_FAILED_EXIT);
    expect(err).toEqual(["seatd-send: the daemon root cannot be placed: SEATD_ROOT and HOME are both unset"]);
  });
});

describe("a bad invocation", () => {
  test("bad arguments return the help text on stderr, not stdout, with exit 2", async () => {
    const root = "/nowhere";
    const help = await send({ argv: ["--help"], root });
    expect(help.code).toBe(0);
    expect(help.err).toEqual([]);
    expect(help.out[0]).toStartWith("usage: seatd-send [--inbox] [--] <seat> <text...>");
    expect(await send({ argv: ["--inbox", "-h"], root })).toEqual(help);
    expect(await send({ argv: ["--inbox", "--help"], root })).toEqual(help);
    const usage = { code: 2, out: [], err: help.out };
    expect(await send({ argv: ["builder-a"], root })).toEqual(usage);
    expect(await send({ argv: ["--inbox"], root })).toEqual(usage);
    expect(await send({ argv: ["-w", "builder-a", "hello"], root })).toEqual({
      ...usage,
      err: ["seatd-send: unknown option -w; a seat whose name starts with a dash goes after --", ...help.out],
    });
  });
});

describe("seatd-send --inbox", () => {
  test("a missing inbox is named even for a dash-prefixed seat; after it comes up --help is text, and the message is accepted with its id and status command", async () => {
    await inFreshRoot(async (root) => {
      const argv = ["--inbox", "--", "-w", "--help", "me"];
      const missing = await send({ argv, root });
      expect(missing.code).toBe(SEND_FAILED_EXIT);
      expect(missing.err[0]).toStartWith(`seatd-send: no turn inbox at ${root}/inbox/-w.sock`);
      await Bun.spawn(["mkdir", "-p", `${root}/inbox`]).exited;
      const received: string[] = [];
      const listener = Bun.listen({
        unix: `${root}/inbox/-w.sock`,
        socket: {
          binaryType: "uint8array",
          data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
            const line = new TextDecoder().decode(chunk).trim();
            received.push(line);
            const { id } = JSON.parse(line);
            socket.write(`${JSON.stringify({ v: 1, id, receipt: "accepted", ahead: 0 })}\n`);
          },
        },
      });
      try {
        const run = await send({ argv, root });
        expect(run.code).toBe(0);
        expect(received).toHaveLength(1);
        const asked = JSON.parse(received[0] ?? "{}");
        expect(asked).toMatchObject({ v: 1, text: "--help me" });
        // Accepted is not read: one line on standard error with the id and the command that shows how the message
        // ended, and no word saying it was delivered or read. Standard output is empty, as it always was.
        expect(run.out).toEqual([]);
        expect(run.err).toEqual([
          `-w accepted (${asked.id}). To see how it ended: seatd inbox status -- -w ${asked.id}`,
        ]);
      } finally {
        listener.stop(true);
      }
    });
  });
});
