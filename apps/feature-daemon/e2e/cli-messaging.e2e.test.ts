import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitValue } from "./_awaits.ts";
import {
  bootWithWorkDir,
  type CliRun,
  declareArgs,
  EXIT_BAD_INVOCATION,
  EXIT_NOT_CONFIRMED,
  EXIT_UNKNOWN_SEAT,
  jsonOf,
  LONG_TEST_TIMEOUT_MS,
  seatd,
  seatdDriven,
  startSeat,
} from "./_cli.ts";
import {
  absolute,
  appendTo,
  BUILDER_SESSION,
  createFleetWorld,
  DELIVERY_SCRIPT,
  FAST_TEST_TIMEOUT_MS,
  SLOW_TEST_TIMEOUT_MS,
  userTurn,
} from "./_fleet.ts";
import { claudeTranscriptPath, drive, lastSpecOf, scriptOf, unwrap } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/** sendMessage and deliveryStatus by `seatd` command. See `_cli.ts` for how the CLI is run. */

/** The same, with room for a second delivery of the same text. */
const TWO_DELIVERIES_SCRIPT: readonly string[] = [...DELIVERY_SCRIPT, "host: hello builder", CLEAR_SCREEN];
/** A message whose words look like an option, sent under an idempotency key. */
const OPTION_LIKE_MESSAGE = [
  "--json",
  "sendMessage",
  "builder-a",
  "--idempotency-key",
  "k1",
  "--",
  "--force",
  "now",
];
/** `--wait` after the message text, in `--json` and in words. */
const LATE_WAIT_JSON = ["--json", "sendMessage", "builder-a", "hello", "builder", "--wait"];
const LATE_WAIT_WORDS = ["sendMessage", "builder-a", "hello", "builder", "--wait"];
/** The same words with `--wait` first. */
const EARLY_WAIT_JSON = ["--json", "sendMessage", "builder-a", "--wait", "hello", "builder"];
/**
 * The confirm window of a test whose `--wait` sends outlast it, which is not what it tests: the manual clock moves
 * about 20 ms for each real one, so the product's 180 s window cost 11 s of real time for every such send.
 */
const SHORT_CONFIRM_WINDOW_MS = 15_000;

const world = createFleetWorld();
afterEach(world.runAll);

describe("a message queued by command", () => {
  test(
    "text piped on stdin is queued, stamped by the daemon from the token, and visible in deliveryStatus",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(DELIVERY_SCRIPT) });
      await startSeat(daemon, workDir);

      const queued = await seatd(daemon, ["--json", "sendMessage", "builder-a"], {
        stdin: "hello\nbuilder\n",
      });
      expect(queued.exitCode).toBe(0);
      const reply = jsonOf(queued);
      expect(reply).toMatchObject({ ok: true, command: "sendMessage", result: { state: "queued" } });

      const row = jsonOf(await seatd(daemon, ["--json", "deliveryStatus", String(reply.result?.messageId)]));
      expect(row.result).toMatchObject({
        messageId: reply.result?.messageId,
        sender: "host",
        recipient: "builder-a",
        text: "host: hello builder",
        idempotencyKey: null,
      });
      const inWords = await seatd(daemon, ["deliveryStatus", String(reply.result?.messageId)]);
      expect(inWords.stdout).toContain("from      host");
      expect(inWords.stdout).toContain("to        builder-a");
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "words on the line are the text, after a bare -- they may look like options, a repeat key is the same message and another key is another",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(DELIVERY_SCRIPT) });
      await startSeat(daemon, workDir);

      const first = jsonOf(await seatd(daemon, OPTION_LIKE_MESSAGE));
      const repeat = jsonOf(await seatd(daemon, OPTION_LIKE_MESSAGE));
      const otherKey = OPTION_LIKE_MESSAGE.map((word) => word.replace("k1", "k2"));
      const other = jsonOf(await seatd(daemon, otherKey));

      expect(repeat.result?.messageId).toBe(first.result?.messageId);
      expect(other.result?.messageId).not.toBe(first.result?.messageId);
      const row = jsonOf(await seatd(daemon, ["--json", "deliveryStatus", String(first.result?.messageId)]));
      expect(row.result).toMatchObject({ text: "host: --force now", idempotencyKey: "k1" });
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a message that is refused before it is queued", () => {
  test(
    "an empty message on standard input is a bad invocation, exit 2, that says the message is empty and prints no queued message",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(DELIVERY_SCRIPT) });
      await startSeat(daemon, workDir);

      const run = await seatd(daemon, ["sendMessage", "builder-a"], { stdin: "  \n" });

      expect(run.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(run.stderr).toContain("the message is empty");
      expect(run.stdout).toBe("");
    },
    FAST_TEST_TIMEOUT_MS,
  );

  test(
    "--wait after the message text is a bad invocation that names it, and nothing is queued",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: scriptOf(DELIVERY_SCRIPT),
        pasteConfirmWindowMs: SHORT_CONFIRM_WINDOW_MS,
      });
      await startSeat(daemon, workDir);

      const json = await seatdDriven(daemon, LATE_WAIT_JSON);
      expect(json.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(jsonOf(json)).toMatchObject({
        ok: false,
        command: "sendMessage",
        error: "USAGE",
        reason: expect.stringContaining("--wait follows the message text"),
      });
      const words = await seatdDriven(daemon, LATE_WAIT_WORDS);
      expect(words.exitCode).toBe(EXIT_BAD_INVOCATION);
      expect(words.stderr).toContain("put options before the text");

      // The same words with --wait first are one message, and the only text the seat is ever given.
      const sent = await seatdDriven(daemon, EARLY_WAIT_JSON);
      expect(jsonOf(sent).result).toMatchObject({ recipient: "builder-a", text: "host: hello builder" });
      const typed = daemon.recording.typedInto("builder-a").join("");
      expect(typed.split("host: hello builder")).toHaveLength(2);
      expect(typed).not.toContain("--wait");
    },
    LONG_TEST_TIMEOUT_MS,
  );
});

/**
 * A `--wait` send to a seat resumed into a Claude session whose transcript is on disk, run until it ends, with
 * `written` added to the transcript once the message has been typed into the seat, as the harness records it.
 */
async function waitedSendRecordedAs(written: string): Promise<CliRun> {
  const { daemon, workDir, transcriptHome } = await bootWithWorkDir(world, {
    scriptFor: scriptOf(DELIVERY_SCRIPT),
    storage: "sqlite-file",
  });
  // The seat's transcript is the file of the harness session it was declared with and resumed into.
  const sessionId = BUILDER_SESSION;
  const transcript = claudeTranscriptPath({ transcriptHome, workDir, sessionId });
  await Bun.write(transcript, userTurn("an earlier note"));
  const declared = await seatd(
    daemon,
    declareArgs("builder-a", { workDir, extra: ["--harness-session", sessionId] }),
  );
  if (declared.exitCode !== 0) {
    throw new Error(`declare failed: ${declared.stderr}`);
  }
  unwrap(await daemon.host.resume("builder-a"));
  const resumedWith = lastSpecOf(daemon.recording, "builder-a").args;
  if (!Bun.deepEquals(resumedWith, ["--effort", "high", "--resume", sessionId, "--name", "builder-a"])) {
    throw new Error(`the seat was not resumed into its session: ${JSON.stringify(resumedWith)}`);
  }

  const waiting = seatd(daemon, EARLY_WAIT_JSON);
  // Nothing confirms until the turn is in the transcript: wait for the text to reach the seat first.
  const isTyped = (): true | undefined => {
    if (daemon.recording.typedInto("builder-a").join("").includes("host: hello builder")) {
      return true;
    }
    return undefined;
  };
  await awaitValue(daemon, isTyped, { what: "the message typed into the seat" });
  await appendTo(transcript, written);
  return await drive(daemon.root, waiting);
}

/**
 * Words Claude Code took while a turn ran, as it records them: an attachment line holding a queued command, with no
 * message or role, and no user turn after it.
 */
function queuedTurn(text: string): string {
  const command = Object.fromEntries([
    ["type", "queued_command"],
    ["prompt", text],
    ["source_uuid", crypto.randomUUID()],
    ["commandMode", "prompt"],
  ]);
  return `${JSON.stringify({ type: "attachment", uuid: crypto.randomUUID(), attachment: command })}\n`;
}

const CONFIRMED_BY_HOST = {
  ok: true,
  command: "sendMessage",
  result: { state: "confirmed", sender: "host" },
};

describe("--wait follows a message to its end", () => {
  test(
    "--wait follows a message to confirmed once the harness writes it into its transcript",
    async () => {
      const run = await waitedSendRecordedAs(userTurn("host: hello builder"));
      expect(run.exitCode).toBe(0);
      expect(jsonOf(run)).toMatchObject(CONFIRMED_BY_HOST);
    },
    LONG_TEST_TIMEOUT_MS,
  );

  test(
    "--wait follows a message to confirmed when the harness takes it while a turn runs, as a queued command",
    async () => {
      const run = await waitedSendRecordedAs(queuedTurn("host: hello builder"));
      expect(run.exitCode).toBe(0);
      expect(jsonOf(run)).toMatchObject(CONFIRMED_BY_HOST);
    },
    LONG_TEST_TIMEOUT_MS,
  );
});

describe("--wait on a message no transcript shows", () => {
  test(
    "--wait ends 5 with the row when the message reached the seat but no transcript ever showed it",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, {
        scriptFor: scriptOf(TWO_DELIVERIES_SCRIPT),
        pasteConfirmWindowMs: SHORT_CONFIRM_WINDOW_MS,
      });
      await startSeat(daemon, workDir);

      const json = await seatdDriven(daemon, [
        "--json",
        "sendMessage",
        "builder-a",
        "--wait",
        "hello builder",
      ]);
      expect(json.exitCode).toBe(EXIT_NOT_CONFIRMED);
      expect(jsonOf(json)).toMatchObject({
        ok: false,
        command: "sendMessage",
        error: "DELIVERY_UNVERIFIABLE",
        result: { state: "unverifiable", recipient: "builder-a", failureReason: null },
      });

      const words = await seatdDriven(daemon, ["sendMessage", "builder-a", "--wait", "hello", "builder"]);
      expect(words.exitCode).toBe(EXIT_NOT_CONFIRMED);
      expect(words.stderr).toContain("was never confirmed in the seat's transcript");
      expect(words.stdout).toBe("");
    },
    LONG_TEST_TIMEOUT_MS,
  );
});

describe("--wait and deliveryStatus on a message that fails or is unknown", () => {
  test(
    "--wait ends 5 when the explicit profiles policy refuses a message to a login shell, which is never woken",
    async () => {
      const { daemon, workDir } = await bootWithWorkDir(world, { scriptFor: scriptOf(DELIVERY_SCRIPT) });
      unwrap(await daemon.host.declare({ seat: "shell-a", provider: "/bin/bash", workDir }));
      const started = unwrap(await daemon.host.start({ seat: "shell-a" }));
      expect(started.isWakeSent).toBe(false);
      expect(lastSpecOf(daemon.recording, "shell-a").executable).toBe(absolute("/bin/bash"));

      const run = await seatdDriven(daemon, ["--json", "sendMessage", "shell-a", "--wait", "ls"]);

      expect(run.exitCode).toBe(EXIT_NOT_CONFIRMED);
      expect(jsonOf(run)).toMatchObject({
        ok: false,
        error: "DELIVERY_FAILED",
        reason: expect.stringContaining("shell seat: submit types and executes"),
        result: { state: "failed", failureReason: "shell seat: submit types and executes" },
      });
      // Typing into a bash prompt executes it, so nothing was typed at all.
      expect(daemon.recording.typedInto("shell-a")).toEqual([]);
    },
    LONG_TEST_TIMEOUT_MS,
  );

  test(
    "a message id the outbox never issued is exit 3",
    async () => {
      const { daemon } = await bootWithWorkDir(world, { scriptFor: scriptOf([]) });

      const run = await seatd(daemon, ["--json", "deliveryStatus", "no-such-message"]);

      expect(run.exitCode).toBe(EXIT_UNKNOWN_SEAT);
      expect(jsonOf(run)).toMatchObject({ ok: false, command: "deliveryStatus", error: "BACKEND_DENIED" });
      expect(jsonOf(run).reason).toContain("unknown message id");
    },
    FAST_TEST_TIMEOUT_MS,
  );
});
