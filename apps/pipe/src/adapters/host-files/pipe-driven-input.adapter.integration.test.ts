import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { CATALOG, inFolder, ofKind, pipe, RUNNER } from "./_driven-scene.ts";
import { framesOf } from "./_managed-launch.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

/* What a client sends a program goes in, in order and in full, or the client hears why it did not. */

const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));
const EXIT = 5;
const MESSAGE_CHARS = 30_000;
const MESSAGES = 60;

function say(id: string, text: string): string {
  return `${JSON.stringify({ name: "say", id, payload: { text } })}\n`;
}

/** An adapter of the user's own that answers what it is asked first with `first`, and then ends. */
function answering(first: Fields): string {
  const answer = JSON.stringify({ sequence: 1, facts: [], input: [], ...first });
  const helper = `echo '${JSON.stringify(CATALOG)}'; read -r line; echo '${answer}'; read -r line; echo "I give up" >&2`;
  return JSON.stringify({ kind: "executable", argv: ["/bin/sh", "-c", helper] });
}

test("a program that writes back all it reads is given more than both its pipes hold", async () => {
  await inFolder(async (root) => {
    const texts = Array.from({ length: MESSAGES }, (_, index) => `${index} ${"x".repeat(MESSAGE_CHARS)}`);
    const input = texts.map((text, index) => say(`m${index}`, text)).join("");
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(RUNNER),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/cat"], input);
    expect(ran.code).toBe(0);
    expect(ofKind(ran, "refused")).toEqual([]);
    const written = framesOf(`${root}/run`).flatMap((frame) => {
      if (frame.kind === "output" && "text" in frame) {
        return [frame.text];
      }
      return [];
    });
    expect(written.join("")).toBe(`${texts.join("\n")}\n`);
  });
});

test("an adapter that will not start leaves the program alone, and whoever writes to it is told", async () => {
  await inFolder(async (root) => {
    const adapter = answering({ outcome: "refused", reason: "not this program" });
    const args = ["--stream-v2", `${root}/run`, "--adapter", adapter, "--translator", "filter"];
    const script = `cat; echo done; exit ${EXIT}`;
    const ran = await pipe([...args, "--", "/bin/sh", "-c", script], say("one", "hello"));
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "gap")).toMatchObject([
      { reason: "adapter-stopped", detail: expect.stringContaining("not this program") },
    ]);
    expect(ofKind(ran, "refused")).toMatchObject([
      { id: "one", reason: expect.stringContaining("the adapter stopped") },
    ]);
    // Nobody is told that it is ready to be driven.
    expect(openPipeJournalReader(`${root}/run`).reader.identity().driverGeneration).toBe(0);
  });
});

test("an adapter that ends under way costs what comes after it, and the program still hears the end", async () => {
  await inFolder(async (root) => {
    const args = ["--stream-v2", `${root}/run`, "--adapter", answering({ outcome: "accepted" })];
    const script = `cat; echo done; exit ${EXIT}`;
    const ran = await pipe(
      [...args, "--translator", "filter", "--", "/bin/sh", "-c", script],
      say("one", "a") + say("two", "b"),
    );
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "gap")).toMatchObject([{ detail: expect.stringContaining("I give up") }]);
    expect(framesOf(`${root}/run`).at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
  });
});

test("messages an adapter still holds when its client hangs up are all given to the program", async () => {
  await inFolder(async (root) => {
    const prompt = (id: number, text: string): string =>
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { prompt: [{ type: "text", text }] } })}\n`;
    const args = ["--stream-v2", `${root}/run`, "--adapter", "acp", "--translator", "acp"];
    const ran = await pipe(
      [...args, "--", process.execPath, PEER, "acp", "turns"],
      prompt(1, "first") + prompt(2, "second"),
    );
    expect(ran.code).toBe(0);
    const turns = framesOf(`${root}/run`).filter(
      (frame) => frame.kind === "fact" && frame.fact === "turnEnded",
    );
    expect(turns).toMatchObject([{ payload: { reply: "first" } }, { payload: { reply: "second" } }]);
    expect(ran.said).toContainEqual(expect.objectContaining({ id: 2, result: { stopReason: "end_turn" } }));
  });
});

test("a setting that nothing ever confirms holds up neither the next message nor the end", async () => {
  await inFolder(async (root) => {
    const text = { type: "object", required: ["text"] };
    const catalog = { ...CATALOG, actions: { open: text, query: text } };
    const adapter = { ...RUNNER, catalog, templates: { open: "{text}", query: "{text}" } };
    const ask = (name: string): string => `${JSON.stringify({ name, id: name, payload: { text: name } })}\n`;
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(adapter),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", "exit $(wc -l)"], ask("open") + ask("query"));
    expect(ran.code).toBe(2);
    expect(ofKind(ran, "refused")).toEqual([]);
  });
});
