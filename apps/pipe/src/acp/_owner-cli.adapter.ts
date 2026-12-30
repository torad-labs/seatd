import { fixture } from "../adapters/host-files/_native-fixture.ts";
import { session } from "../translators/_desktop-samples.ts";
import { type DesktopInput, encodeDesktop } from "../translators/desktop-wire.policy.ts";
import { agysIn, type FakeAgy, layFakeAgy, removeAgyFolder } from "./_acp-fake-agy-control.adapter.ts";
import { own, ownChild } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import { answerToCard } from "./_acp-stop-cards.ts";
import { endingOf, waitUntil } from "./_acp-wait.ts";
import { linesOfBytes } from "./acp-files.adapter.ts";
import { parseJsonRecordLine, recordField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const { temporary, rmSync }: typeof fixture = fixture;
interface OwnerCli {
  home: string;
  frames: JsonRecord[];
  send(input: DesktopInput): Promise<void>;
  wait(predicate: () => boolean | Promise<boolean>, reason: string): Promise<void>;
  program(): Promise<FakeAgy>;
}

async function readFrames(
  stream: ReadableStream<Uint8Array>,
  frames: JsonRecord[],
  writer: Bun.FileSink,
): Promise<void> {
  for await (const line of linesOfBytes(stream)) {
    const frame = parseJsonRecordLine(line);
    if (frame) {
      frames.push(frame);
      const card = answerToCard(frame);
      if (card !== undefined) {
        writer.write(`${JSON.stringify(card)}\n`);
        await writer.flush();
      }
    }
  }
}

async function programAt(home: string): Promise<FakeAgy> {
  const [owner] = await agysIn(home);
  if (!owner) {
    throw new Error("Missing fake AGY process");
  }
  return owner;
}

async function withCli(
  wire: "direct" | "desktop" | "standalone",
  initialize: JsonRecord,
  run: (cli: OwnerCli) => Promise<void>,
): Promise<void> {
  const home = temporary("agy-cli-");
  const remove = own(() => rmSync(home, { recursive: true, force: true }));
  const binary = await layFakeAgy(home, { conversation: session });
  const flags: string[] = [];
  if (wire !== "standalone") {
    flags.push(`--agy-wire=${wire}`);
  }
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      PIPE,
      "--agy",
      `--agy-bin=${binary}`,
      ...flags,
      `--session-id=${session}`,
      "--permission-mode=default",
    ],
    env: runtimeEnvOf(home),
    cwd: home,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const close = ownChild(child);
  const frames: JsonRecord[] = [];
  const reader = readFrames(child.stdout, frames, child.stdin);
  const ending = endingOf(child, { readers: [reader] });
  const wait = (predicate: () => boolean | Promise<boolean>, reason: string): Promise<void> =>
    waitUntil(predicate, reason, { ending });
  const send = async (input: DesktopInput): Promise<void> => {
    child.stdin.write(`${encodeDesktop(input)}\n`);
    await child.stdin.flush();
  };
  const program = (): Promise<FakeAgy> => programAt(home);
  try {
    await send({ type: "control_request", id: "init", name: "initialize", payload: initialize });
    const ready = (): JsonRecord | undefined =>
      frames.find((f) => recordField(f, "response")?.request_id === "init");
    await wait(() => ready() !== undefined, "Desktop initialize response");
    const initialized = ready();
    if (!initialized || recordField(initialized, "response")?.subtype !== "success") {
      throw new Error("Desktop initialize failed");
    }
    await run({ home, send, wait, frames, program });
  } finally {
    // A failed assertion can leave a hook suspended. End the owned CLI
    // before draining the reader so the original failure stays visible.
    close();
    try {
      await child.exited;
      await reader;
    } finally {
      await removeAgyFolder(home);
      remove();
    }
  }
}

export { type OwnerCli, withCli };
