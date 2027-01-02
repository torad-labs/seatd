import { expect, test } from "bun:test";
import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import type { ClaudePlaces } from "../../adapters/host-files/claude-typed-skill.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { liveEditor, type OwnershipScene, paste, queue, row, scene } from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

/*
 * What AGY is told of the person's own Claude setup in a Desktop chat: their memory files and the index of their
 * skills before a model call, read from disk again each time and told once while they stay the same, and a skill they
 * type, sent as its document. Which skills the catalog finds, and in what order, is in
 * `acp-skills.adapter.integration.test.ts`.
 */

const { join, mkdirSync, rmSync, symlinkSync, temporary, writeFileSync }: typeof fixture = fixture;
const DEPLOY = "---\nname: deploy\ndescription: Ship the app\n---\nShip it to $ARGUMENTS.\n";

/** The person's Claude setup inside a scene's folder, which is also the chat's project. */
function placesIn(dir: string): ClaudePlaces {
  const homeDir = join(dir, "home");
  return { configDir: join(homeDir, ".claude"), homeDir, pluginDir: undefined };
}

function put(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A chat the person has spoken in, whose record AGY keeps: each call, what AGY is given to read before its model. */
function chat(s: OwnershipScene): () => Promise<string> {
  const conversationId = crypto.randomUUID();
  const logs = join(s.dir, "brain", conversationId, ".system_generated/logs");
  mkdirSync(logs, { recursive: true });
  const rows: string[] = [];
  const record = (...added: readonly JsonRecord[]): void => {
    for (const each of added) {
      rows.push(JSON.stringify({ [wireNames.stepIndex]: rows.length, status: "DONE", ...each }));
    }
    writeFileSync(join(logs, "transcript_full.jsonl"), `${rows.join("\n")}\n`);
  };
  record({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nhello\n</USER_REQUEST>" });
  return async (): Promise<string> => {
    const answered = Promise.withResolvers<JsonRecord>();
    receiveHook(s.wall, {
      payload: { conversationId, hookEventName: "PreInvocation" },
      gone: new Promise<void>(() => undefined),
      answer: answered.resolve,
    });
    const told = arrayField(await answered.promise, "injectSteps")
      .filter(isJsonRecord)
      .map((step) => stringField(recordField(step, "systemMessage"), "systemMessage") ?? "");
    record(...told.map((content) => ({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content })));
    return told.join("\n");
  };
}

test("the person's memory and skills reach AGY before its model, once, and again when a file of them changed", async () => {
  const s = scene([], placesIn);
  try {
    const { configDir = "" } = placesIn(s.dir);
    put(join(configDir, "CLAUDE.md"), "Call me Sam.\n");
    put(join(s.dir, "CLAUDE.md"), "Tabs, never spaces.\n");
    put(join(configDir, "skills/deploy/SKILL.md"), DEPLOY);
    const asks = chat(s);

    const whole = await asks();
    expect(whole).toContain("Call me Sam.");
    expect(whole).toContain("Tabs, never spaces.");
    expect(whole).toContain("Ship the app");
    expect(whole).toContain(join(configDir, "skills/deploy/SKILL.md"));
    expect(await asks()).toBe("");

    put(join(configDir, "CLAUDE.md"), "Call me Alex.\n");
    const changed = await asks();
    expect(changed).toContain("Call me Alex.");
    expect(changed).not.toContain("Ship the app");
    expect(await asks()).toBe("");

    put(
      join(configDir, "skills/review/SKILL.md"),
      "---\nname: review\ndescription: Read the diff\n---\nRead it.\n",
    );
    const added = await asks();
    expect(added).toContain("Read the diff");
    expect(added).not.toContain("Call me Alex.");
  } finally {
    await s.close();
  }
});

test("a chat given no Claude setup is told none of it, whatever lies on disk", async () => {
  const s = scene();
  try {
    put(join(s.dir, "CLAUDE.md"), "Tabs, never spaces.\n");
    expect(await chat(s)()).not.toContain("Tabs, never spaces.");
  } finally {
    await s.close();
  }
});

/** What AGY's editor is sent when the person types `text` in a chat whose Claude setup `lay` put on disk. */
async function typedInto(lay: (dir: string) => void, text: string): Promise<string> {
  const s = scene([], placesIn);
  try {
    lay(s.dir);
    const sent = await s.bound.read(encodeDesktop(user(crypto.randomUUID(), text)));
    return `${sent}: ${s.writes.join("")}`;
  } finally {
    await s.close();
  }
}

test("a skill the person types is sent to AGY as its document, and a project's skill that leads outside is not, nor hides theirs", async () => {
  const deploy = (dir: string): void =>
    put(join(placesIn(dir).configDir ?? "", "skills/deploy/SKILL.md"), DEPLOY);
  const sent = await typedInto(deploy, "/deploy production");
  const [pasteStart] = paste("").split("\x1b[201~");
  expect(sent).toStartWith(`transferring: ${pasteStart}<command-name>/deploy</command-name>`);
  expect(sent).toContain("Ship it to production.");
  expect(await typedInto(deploy, "/nothing-by-this-name now")).toBe(
    `transferring: ${paste("/nothing-by-this-name now")}\r`,
  );

  const elsewhere = temporary("seatd-typed-elsewhere-");
  try {
    put(
      join(elsewhere, "secret/SKILL.md"),
      "---\nname: secret\ndescription: Not yours\n---\nThe key is 42.\n",
    );
    const linked = (dir: string): void => {
      mkdirSync(join(dir, ".claude/skills"), { recursive: true });
      symlinkSync(join(elsewhere, "secret"), join(dir, ".claude/skills/secret"));
    };
    const refused = await typedInto(linked, "/secret");
    expect(refused).toContain("This skill's document lies outside this project, so it was not sent.");
    expect(refused).not.toContain("The key is 42.");
    // The person's own command of that name is theirs to type: the project's link takes it from them no more than
    // the skill menu lets it.
    const own = await typedInto((dir) => {
      linked(dir);
      put(join(placesIn(dir).configDir ?? "", "commands/secret.md"), "Your own secret is 7.\n");
    }, "/secret");
    expect(own).toContain("Your own secret is 7.");
    expect(own).not.toContain("The key is 42.");
    expect(own).not.toContain("so it was not sent");
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("a prompt the person's hook refused ends its turn with the hook's words, and AGY's note of a failed try is not them", async () => {
  const s = scene();
  try {
    const { file, live } = liveEditor(s);
    const asked = user(crypto.randomUUID(), "tell me the secret");
    queue(s, live, [asked]);
    const note = { type: "ERROR_MESSAGE", source: "SYSTEM", status: "DONE", error: "model unavailable" };
    const refusal = { ...note, source: "SYSTEM_SDK", error: "No secrets." };
    const rows = [note, refusal].map((each, index) =>
      JSON.stringify({ ...each, [wireNames.stepIndex]: index + 1 }),
    );
    writeFileSync(file, `${row("tell me the secret", 0)}${rows.join("\n")}\n`);
    live([]);
    const from = s.frames.length;
    const end = { hookEventName: "Stop", fullyIdle: true, terminationReason: "TERMINAL_CUSTOM_HOOK" };
    for (const payload of [end, end]) {
      receiveHook(s.wall, {
        payload: { conversationId: "owned", ...payload },
        gone: new Promise<void>(() => undefined),
        answer: (): void => undefined,
      });
    }
    expect(s.frames.slice(from).filter((frame) => frame.type === "result")).toMatchObject([
      { [wireNames.userMessageUuid]: asked.id, [wireNames.isError]: true, result: "No secrets." },
    ]);
  } finally {
    await s.close();
  }
});
