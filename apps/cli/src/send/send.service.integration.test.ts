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

describe("a host token that cannot be read", () => {
  test("is named with its path and the system's cause, exit 4, not thrown", async () => {
    await inFreshRoot(async (root) => {
      await Bun.spawn(["mkdir", `${root}/host.token`]).exited;

      const run = await send({ argv: ["builder-a", "hello"], root });

      expect(run.code).toBe(SEND_FAILED_EXIT);
      expect(run.out).toEqual([]);
      expect(run.err).toHaveLength(1);
      expect(run.err[0]).toStartWith(`seatd-send: the host token at ${root}/host.token cannot be read: `);
    });
  });

  test("an empty file is one too, since nothing can authenticate with it", async () => {
    await inFreshRoot(async (root) => {
      await Bun.write(`${root}/host.token`, "\n");

      const run = await send({ argv: ["builder-a", "hello"], root });

      expect(run.code).toBe(SEND_FAILED_EXIT);
      expect(run.err).toEqual([
        `seatd-send: the host token at ${root}/host.token cannot be read: the file is empty`,
      ]);
    });
  });
});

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

describe("a host token that is not there", () => {
  test("asks whether the daemon is running", async () => {
    await inFreshRoot(async (root) => {
      const run = await send({ argv: ["builder-a", "hello"], root });

      expect(run.code).toBe(SEND_FAILED_EXIT);
      expect(run.err).toEqual([`seatd-send: no host token at ${root}/host.token; is the daemon running?`]);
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
  test("a seat with no text is usage on stderr and exit 2", async () => {
    const run = await send({ argv: ["builder-a"], root: "/nowhere" });

    expect(run.code).toBe(2);
    expect(run.err[0]).toStartWith("usage: seatd-send [--inbox] [--] <seat> <text...>");
  });

  test("--help is usage on stdout and exit 0, wherever it stands among the options", async () => {
    for (const argv of [["--help"], ["--inbox", "--help"], ["--inbox", "-h"]]) {
      const run = await send({ argv, root: "/nowhere" });

      expect(run.code).toBe(0);
      expect(run.err).toEqual([]);
      expect(run.out[0]).toStartWith("usage: seatd-send [--inbox] [--] <seat> <text...>");
    }
  });

  test("an unknown option before the seat is exit 2, not a seat of that name", async () => {
    const run = await send({ argv: ["-w", "builder-a", "hello"], root: "/nowhere" });

    expect(run.code).toBe(2);
    expect(run.err[0]).toBe(
      "seatd-send: unknown option -w; a seat whose name starts with a dash goes after --",
    );
  });
});

describe("seatd-send --inbox", () => {
  test("delivers text through <root>/inbox/<seat>.sock via TurnEntry protocol without requiring host.token", async () => {
    await inFreshRoot(async (root) => {
      await Bun.spawn(["mkdir", "-p", `${root}/inbox`]).exited;
      const socketPath = `${root}/inbox/builder-a.sock`;
      const received: string[] = [];
      const listener = Bun.listen({
        unix: socketPath,
        socket: {
          binaryType: "uint8array",
          data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
            const line = new TextDecoder().decode(chunk).trim();
            received.push(line);
            const parsed: unknown = JSON.parse(line);
            let id = "turn-1";
            if (
              typeof parsed === "object" &&
              parsed !== null &&
              "id" in parsed &&
              typeof parsed.id === "string"
            ) {
              ({ id } = parsed);
            }
            socket.write(`${JSON.stringify({ v: 1, id, receipt: "accepted", ahead: 0 })}\n`);
          },
        },
      });
      try {
        const run = await send({ argv: ["--inbox", "builder-a", "hello", "draft-safe"], root });
        expect(run.code).toBe(0);
        expect(run.err).toEqual([]);
        expect(received).toHaveLength(1);
        expect(JSON.parse(received[0] ?? "{}")).toMatchObject({ v: 1, text: "hello draft-safe" });
      } finally {
        listener.stop(true);
      }
    });
  });

  test("exits 4 with a clear error when the seat has no inbox socket", async () => {
    await inFreshRoot(async (root) => {
      const run = await send({ argv: ["--inbox", "builder-a", "hello"], root });
      expect(run.code).toBe(SEND_FAILED_EXIT);
      expect(run.err[0]).toStartWith(`seatd-send: no turn inbox at ${root}/inbox/builder-a.sock`);
    });
  });
});

describe("seatd-send --inbox --", () => {
  test("after -- the next word is the seat even when it starts with a dash, and --help after it is text", async () => {
    await inFreshRoot(async (root) => {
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
        const run = await send({ argv: ["--inbox", "--", "-w", "--help", "me"], root });
        expect(run.code).toBe(0);
        expect(JSON.parse(received[0] ?? "{}")).toMatchObject({ text: "--help me" });
      } finally {
        listener.stop(true);
      }
    });
  });
});
