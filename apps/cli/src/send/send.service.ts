/**
 * `seatd-send <seat> <text...>`: types text into a seat, followed by Enter.
 *
 * This is a typing convenience and nothing more. A seat's terminal is a PTY, and a PTY has no
 * input channel other than the bytes a keyboard would send, so the text is written to the seat
 * exactly as keystrokes would be. It is not a message or notice channel: nothing is delivered,
 * queued or acknowledged, and the text lands wherever the seat's prompt and cursor are.
 *
 * The daemon is found the way it finds its own root (docs/cli-reference.md section 3): `$SEATD_ROOT` or
 * `$TORAD_FLEET_ROOT`, else `~/.torad` when a daemon has run there, else the state home's `seatd`
 * folder; the socket is `seatd.sock` in it, and the host token is read from `host.token` beside it,
 * whatever the seat's token says. The daemon lets a host token
 * hold several connections at once (docs/cli-reference.md §6), so this short-lived connection never
 * takes the token from another host client.
 *
 * With `--inbox` the text goes through the seat's Turn Inbox instead, and a success is only `accepted`: seatd took
 * the message, the seat's program has not read it yet. So it prints one line on standard error: the message's id
 * and the command that shows how it ended. Standard output stays empty, as it was.
 *
 * Exit codes: 0 the text was typed, or accepted; 2 bad invocation; 3 the daemon has no such seat
 * (UNKNOWN_SEAT, on a direct write); 4 anything else went wrong (the root could not be placed, the host token is
 * missing or cannot be read, the daemon could not be reached, the token was refused, or the write
 * was refused otherwise).
 */
import { describeFailure } from "@seatd/client/client-failure";
import { inboxSocketPathIn, sendInboxTurn } from "@seatd/client/inbox";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { describeRootRefusal, pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { daemonSocket } from "../adapters/host-files/daemon-address.adapter.ts";
import type { CliEnvironment, Output } from "../cli/cli-environment.types.ts";
import { noTokenFailure } from "../cli/exit-codes.policy.ts";
import { findToken } from "../cli/fleet-connection.adapter.ts";
import { isWaitingReceipt, statusHint } from "../cli/inbox-outcome.policy.ts";
import { terminalSafeOutput } from "../cli/terminal-safe.policy.ts";

const EXIT_TYPED = 0;
const EXIT_BAD_INVOCATION = 2;
const EXIT_UNKNOWN_SEAT = 3;
const EXIT_FAILED = 4;

const USAGE = `usage: seatd-send [--inbox] [--] <seat> <text...>

Types <text> into the seat's terminal, followed by Enter, exactly as if
someone at the keyboard had typed it: without --inbox, this is not a message or
notice channel and the text lands wherever the cursor currently is. With
--inbox, enters <text> through the seat's Turn Inbox (<root>/inbox/<seat>.sock)
instead so drafts and dialogs hold safely without overwriting the prompt.
It returns once seatd has accepted the message, which is not yet read, and
prints on standard error the message's id and the command that shows how it
ended.
Options go before <seat>; after -- the next word is the seat even when it
starts with a dash. Every word after <seat> is text.

The daemon is found at $${SEATD_VARIABLE.root.current}/seatd.sock, or its old name
$${SEATD_VARIABLE.root.former.join(", $")}; else ~/.torad/seatd.sock where a daemon has run
there; else $XDG_STATE_HOME/seatd/seatd.sock (default
~/.local/state/seatd/seatd.sock). Direct PTY writes authenticate with
host.token beside the socket; --inbox uses the seat's inbox socket.

Exit codes: 0 the text was typed or accepted; 2 bad invocation; 3 no such seat
(a direct write: the daemon says so); 4 the daemon or inbox could not be
reached, refused the token, or refused the write. With --inbox a seat with no
inbox socket is 4, whether there is no such seat or it has no inbox.
`;

/** The exit code of a send: the text typed, or one of the ways it was not. */
type SendExitCode =
  | typeof EXIT_TYPED
  | typeof EXIT_BAD_INVOCATION
  | typeof EXIT_UNKNOWN_SEAT
  | typeof EXIT_FAILED;

type SendInvocation =
  | { readonly kind: "help" }
  | { readonly kind: "bad"; readonly reason: string | undefined }
  | {
      readonly kind: "send";
      readonly isInbox: boolean;
      readonly seat: string;
      readonly words: readonly string[];
    };

type OptionWord = "help" | "inbox" | "end" | "unknown" | "operand";

function optionWordOf(word: string): OptionWord {
  if (word === "--help" || word === "-h") {
    return "help";
  }
  if (word === "--inbox") {
    return "inbox";
  }
  if (word === "--") {
    return "end";
  }
  if (word.startsWith("-") && word.length > 1) {
    return "unknown";
  }
  return "operand";
}

/** Reads the options before <seat>, up to `--` or the first word that is not one; the rest is operands. */
function readInvocation(argv: readonly string[]): SendInvocation {
  let isInbox = false;
  let index = 0;
  let kind = optionWordOf(argv[0] ?? "");
  while (index < argv.length && kind !== "operand") {
    if (kind === "help") {
      return { kind: "help" };
    }
    if (kind === "unknown") {
      return {
        kind: "bad",
        reason: `unknown option ${argv[index]}; a seat whose name starts with a dash goes after --`,
      };
    }
    isInbox ||= kind === "inbox";
    index += 1;
    if (kind === "end") {
      break;
    }
    kind = optionWordOf(argv[index] ?? "");
  }
  const [seat, ...words] = argv.slice(index);
  if (seat === undefined || words.length === 0) {
    return { kind: "bad", reason: undefined };
  }
  return { kind: "send", isInbox, seat, words };
}

async function sendThroughInbox(input: {
  readonly root: string;
  readonly seat: string;
  readonly text: string;
  readonly output: Output;
}): Promise<typeof EXIT_TYPED | typeof EXIT_FAILED> {
  let socketPath: string;
  try {
    socketPath = inboxSocketPathIn(input.root, input.seat);
  } catch (error) {
    if (error instanceof Error) {
      input.output.err(`seatd-send: ${error.message}`);
    } else {
      input.output.err("seatd-send: invalid inbox seat name");
    }
    return EXIT_FAILED;
  }
  const id = crypto.randomUUID();
  const sent = await sendInboxTurn({ socketPath, id, text: input.text });
  if (sent.ok) {
    const { receipt } = sent.value;
    let said = `${input.seat} ${receipt} (${id})`;
    if (isWaitingReceipt(receipt)) {
      said = `${said}. ${statusHint({ root: undefined, isJson: false, seat: input.seat, id })}`;
    }
    input.output.err(said);
    return EXIT_TYPED;
  }
  input.output.err(`seatd-send: ${sent.error.reason}`);
  return EXIT_FAILED;
}

async function sendThroughPty(input: {
  readonly root: string;
  readonly seat: string;
  readonly text: string;
  readonly output: Output;
}): Promise<typeof EXIT_TYPED | typeof EXIT_UNKNOWN_SEAT | typeof EXIT_FAILED> {
  const tokenPath = pathInRoot(input.root, ROOT_FILE.hostToken);
  const found = await findToken({ kind: "hostFile", path: tokenPath });
  if (!found.ok) {
    input.output.err(`seatd-send: ${found.error.reason}`);
    return EXIT_FAILED;
  }
  if (found.value === undefined) {
    input.output.err(`seatd-send: ${noTokenFailure(tokenPath).reason}`);
    return EXIT_FAILED;
  }
  const socket = daemonSocket(input.root);
  if (!socket.ok) {
    input.output.err(`seatd-send: cannot reach the daemon: ${socket.error}`);
    return EXIT_FAILED;
  }
  const connected = await createSeatdClient({ socketPath: socket.value, token: found.value });
  if (!connected.ok) {
    input.output.err(`seatd-send: cannot reach the daemon: ${describeFailure(connected.error)}`);
    return EXIT_FAILED;
  }
  const client = connected.value;
  // The text, then a carriage return: the Enter that submits it, as a keyboard sends it.
  const written = await client.write({ seat: input.seat, bytes: `${input.text}\r` });
  client.close();
  if (written.ok) {
    return EXIT_TYPED;
  }
  if (written.error.kind === "refused" && written.error.error === "UNKNOWN_SEAT") {
    input.output.err(`seatd-send: no such seat: ${input.seat}`);
    return EXIT_UNKNOWN_SEAT;
  }
  input.output.err(`seatd-send: the write failed: ${describeFailure(written.error)}`);
  return EXIT_FAILED;
}

async function runSend(input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}): Promise<SendExitCode> {
  // Every line has its control characters escaped, as every line `seatd` prints does: a seat name, a
  // root path and a daemon's reason can each hold one (docs/agent-integration.md section 9).
  const output = terminalSafeOutput(input.environment.output);
  const invocation = readInvocation(input.argv);
  if (invocation.kind === "help") {
    output.out(USAGE);
    return EXIT_TYPED;
  }
  if (invocation.kind === "bad") {
    if (invocation.reason !== undefined) {
      output.err(`seatd-send: ${invocation.reason}`);
    }
    output.err(USAGE);
    return EXIT_BAD_INVOCATION;
  }
  const { isInbox, seat, words } = invocation;

  const placed = await resolveRuntimeRoot({ rootFlag: undefined, env: input.environment.env });
  if (!placed.ok) {
    output.err(`seatd-send: ${describeRootRefusal(placed.error)}`);
    return EXIT_FAILED;
  }
  const text = words.join(" ");
  if (isInbox) {
    return await sendThroughInbox({ root: placed.value, seat, text, output });
  }
  return await sendThroughPty({ root: placed.value, seat, text, output });
}

export type { SendExitCode };
export { runSend };
