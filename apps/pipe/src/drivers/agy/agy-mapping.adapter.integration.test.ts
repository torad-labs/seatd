import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { processAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { createTranslatorAgyState } from "../../acp/acp-agy-state.adapter.ts";
import { parseClaudeArgs } from "../../acp/acp-args.policy.ts";
import { readJournal } from "../../adapters/sqlite/exchange.sqlite.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";
import type { Observation, PromptReview, ReviewFailure } from "../../stream/operation.types.ts";
import { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { DirectAgy } from "./agy-direct.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";
import { InteractiveAgy } from "./agy-interactive.adapter.ts";
import { TerminalDelivery } from "./agy-terminal-input.service.ts";

const witness = {
  dir: "/unused",
  binDir: "/unused",
  generation: "fixture",
  origin: { bootId: undefined, pidDomain: undefined },
  close(): void {
    // No launch witness is opened in this offline fixture.
  },
};
const input = { type: "user", uuid: "submitted", message: { role: "user", content: "example" } };
const panel = ["────", ">", "────", "? for shortcuts Gemini Neon · low"].join("\n");
afterAll(endOwned);

function interactive(events: Observation[], writes: string[]): InteractiveAgy {
  const adapter = new InteractiveAgy({
    launch: parseClaudeArgs([], { fallbackVersion: "2.1.358" }),
    binary: "/unused",
    prefix: "claude-antigravity--",
    model: "gemini-helium",
    effort: "low",
    log(): void {
      // Assertions observe the wire and the journal directly.
    },
    witness,
  });
  adapter.bind((event) => events.push(event));
  Object.assign(adapter, {
    screen: { frame: () => panel },
    term: { write: (key: string) => writes.push(key) },
  });
  return adapter;
}

test("the editor follows the current native footer after an external model change", async () => {
  const requestId = "request_id";
  const control = {
    type: "control_request",
    [requestId]: "selection",
    request: { subtype: "set_model", model: "gemini-helium" },
  };
  const { path } = await directClient([control, input]);
  expect(readJournal(path)).toContainEqual(
    expect.objectContaining({ operation: "selectModel", phase: "attempt" }),
  );
  const keys: string[] = [];
  const adapter = interactive([], keys);
  expect(adapter.writable(desktopCommand(JSON.stringify(control)))).toBeUndefined();
  expect(adapter.writable(desktopCommand(JSON.stringify(input)))).toBeUndefined();
  expect(keys).toEqual([]);
});

test("a blocked Desktop review cannot write a root prompt or print frame", async () => {
  const { path } = await directClient([input]);
  expect(readJournal(path)).toContainEqual(
    expect.objectContaining({ operation: "submit", phase: "attempt" }),
  );
  const writes: string[] = [];
  const events: Observation[] = [];
  const adapter = interactive(events, writes);
  const print = new DirectAgy({
    state: createTranslatorAgyState(undefined),
    binary: "/unused",
    children: processAgyChildren,
    witness,
    opening: { conversation: undefined },
    log(): void {
      // Assertions observe the wire and the journal directly.
    },
  });
  print.bind((event) => events.push(event));
  print.identity = { conversation: "conversation", model: undefined };
  Object.assign(print, { owner: { program: { sendFrame: (line: string) => writes.push(line) } } });
  const command = desktopCommand(JSON.stringify(input));
  for (const owner of [adapter, print]) {
    const hooks = new DirectHooks(
      (event) => events.push(event),
      () => "review",
    );
    hooks.configure({ instructions: "", reviews: [], prompts: ["check"], omitted: [] });
    hooks.cwd = "/unused";
    Object.assign(owner, { routes: hooks });
    expect(owner.dispatch(command)).toBe("transferring");
    const pending = owner.writable(command);
    await Promise.resolve();
    expect(hooks.answer({ id: "review", kind: "hostReply", result: { decision: "block" } })).toBe("answered");
    await pending;
    expect(events.at(-1)).toEqual({
      kind: "unavailable",
      id: input.uuid,
      isInput: true,
      reason: "review_blocked",
    });
    expect(writes).toEqual([]);
    hooks.close();
  }
});

const failures: ReviewFailure[] = [
  "review_blocked",
  "review_missing",
  "review_cancelled",
  "review_disconnected",
  "review_invalid",
  "review_async",
  "review_error",
];
test("each failed review releases the writer without sending a deferred prompt", async () => {
  const frame = { ...input, priority: "next" };
  const { path } = await directClient([frame]);
  expect(readJournal(path)).toContainEqual(expect.objectContaining({ operation: "defer", phase: "attempt" }));
  const command = desktopCommand(JSON.stringify(frame));
  if (command.kind !== "defer") {
    throw new Error("Expected a deferred command");
  }
  const writes: string[] = [];
  const events: Observation[] = [];
  const keyboard = new TerminalDelivery(
    (event) => events.push(event),
    (key) => writes.push(key),
    () => panel,
    () => true,
  );
  for (const reason of failures) {
    const verdict = Promise.resolve(reason);
    expect(keyboard.submit(command, verdict)).toBe("transferring");
    await verdict;
    expect(events.at(-1)).toEqual({ kind: "unavailable", id: input.uuid, isInput: true, reason });
    expect(writes).toEqual([]);
    expect(keyboard.busy()).toBe(false);
  }
  const approved = Promise.resolve<PromptReview>("approved");
  keyboard.submit(command, approved);
  await approved;
  const pasteStart = "\x1b[200~";
  const pasteEnd = "\x1b[201~";
  expect(writes).toEqual([`${pasteStart}example${pasteEnd}`]);
});
