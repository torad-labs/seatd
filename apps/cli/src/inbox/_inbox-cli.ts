import { type InboxAnswer, inboxAnswerLine, readInboxLine } from "@seatd/protocol/inbox";
import { runSeatd } from "../cli/seatd-run.service.ts";

/*
 * `seatd inbox` run as a caller runs it, in a root folder of the test's own. The seat's turn inbox is a stand-in on
 * a real unix socket that answers each message with the receipts a test gives and records what it was sent.
 */

/** What one run of `seatd` gave: its exit code and the lines on each stream. */
interface Ran {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
}

/** One message as the stand-in inbox was sent it. */
interface Asked {
  readonly id: string;
  readonly text: string;
  readonly from: string;
  readonly isProgram: boolean;
}

/** A root with a stand-in inbox in it, and every message the inbox was sent, in order. */
interface InboxRoot {
  readonly root: string;
  readonly asked: readonly Asked[];
}

async function makeRoot(): Promise<string> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-inbox-cli-${crypto.randomUUID()}`;
  await Bun.spawn(["mkdir", "-p", `${root}/inbox`]).exited;
  return root;
}

async function removeRoot(root: string): Promise<void> {
  await Bun.spawn(["rm", "-rf", "--", root]).exited;
}

/** Runs `seatd --root <root> <argv...>` with the environment given, and nothing on standard input. */
async function runCli(
  root: string,
  argv: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>> } = {},
): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSeatd({
    argv: ["--root", root, ...argv],
    environment: {
      env: options.env ?? {},
      cwd: "/",
      isStdinTty: false,
      output: {
        out: (line: string): number => out.push(line),
        err: (line: string): number => err.push(line),
      },
      readStdin: (): Promise<string> => Promise.resolve(""),
    },
  });
  return { code, out, err };
}

/**
 * Runs `body` against a root whose seat has a stand-in inbox: each message it is sent gets the receipts `answers`
 * gives for it, in order. The inbox is stopped and the root removed whatever the body does.
 */
async function withInbox(
  input: { readonly seat: string; readonly answers: (asked: Asked) => readonly InboxAnswer[] },
  body: (served: InboxRoot) => Promise<void>,
): Promise<void> {
  const root = await makeRoot();
  const asked: Asked[] = [];
  const listener = Bun.listen({
    unix: `${root}/inbox/${input.seat}.sock`,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const raw of new TextDecoder().decode(chunk).split("\n")) {
          const request = readInboxLine(raw);
          if (request.kind === "message") {
            const message = { ...request, isProgram: request.isProgram === true };
            asked.push(message);
            socket.write(input.answers(message).map(inboxAnswerLine).join(""));
          }
        }
      },
    },
  });
  try {
    await body({ root, asked });
  } finally {
    listener.stop(true);
    await removeRoot(root);
  }
}

export type { Asked, Ran };
export { makeRoot, removeRoot, runCli, withInbox };
