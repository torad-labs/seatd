import { afterAll, expect, test } from "bun:test";
import { announcedCommand, commandCall, inScene } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownChild } from "./_acp-owned-processes.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";

// A translator already running before a fixed-path update invokes the new executable with the old hook argv, which asks
// no session. No process is selected or signalled here; the hook is owned before the test can be suspended, and ended
// with the file if Bun times it out.

afterAll(endOwned);

const PIPE_ENTRY: string = new URL("../main.ts", import.meta.url).pathname;
const CALL_ID = "call_upgrade";
const COMMAND = "printf '%s\\n' ready";
const TOKEN = /^# seatd-launch \S+ (?<token>[0-9a-f-]+)$/mu;
/** A shell that runs the helper with its own pid, and goes on after it, as a launch shim does. */
const SHIM = '"$0" "$1" --acp-launch-start "$$" "$2" "$3"; :';

async function callHook(dir: string, flags: readonly string[]): Promise<string | undefined> {
  const hook = Bun.spawn([process.execPath, PIPE_ENTRY, "--acp-launch-hook", dir, ...flags], {
    stdin: new Blob([JSON.stringify(commandCall(CALL_ID, COMMAND))]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const endHook = ownChild(hook);
  try {
    const reply = parseJsonRecordLine(await new Response(hook.stdout).text());
    if ((await hook.exited) !== 0) {
      throw new Error("launch hook failed");
    }
    return stringField(reply, "decision");
  } finally {
    endHook();
  }
}

test("a command is refused when its hook cannot create the invocation binding", async () => {
  const absent = `/tmp/seatd-missing-witness-${crypto.randomUUID()}`;
  expect(await callHook(absent, ["--bound-launch"])).toBe("deny");
});

async function answerOfHelper(dir: string, token: string): Promise<string> {
  const shim = Bun.spawn(["sh", "-c", SHIM, process.execPath, PIPE_ENTRY, dir, token], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const endShim = ownChild(shim);
  try {
    return await new Response(shim.stdout).text();
  } finally {
    endShim();
  }
}

test("a running shim of an earlier build hears whether its arrival was recorded, so it writes no line of its own", async () => {
  await inScene({ isScheduleDenied: false }, async ({ witness }) => {
    const command = await announcedCommand(witness, commandCall(CALL_ID, COMMAND));
    const token = TOKEN.exec(command)?.groups?.token ?? "";
    expect(await answerOfHelper(witness.dir, token)).toBe("recorded\n");
    expect(await answerOfHelper(witness.dir, crypto.randomUUID())).toBe("refused\n");
  });
});
