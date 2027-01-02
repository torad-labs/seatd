import { controlLine } from "./_acp-fake.ts";
import { layFakeAgy } from "./_acp-fake-agy-control.adapter.ts";
import { type End, ownChild } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { linesOfBytes } from "./acp-files.adapter.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

interface DesktopChild<T> {
  readonly home: string;
  readonly ends: End[];
  /** The body of Desktop's `initialize`, without its subtype. */
  readonly initialize: JsonRecord;
  readonly prompt: string;
  /** Desktop's answer to a request of the translator's. */
  answer(frame: JsonRecord): JsonRecord;
  /** What `agy` does with the message, up to the end of its turn. */
  act(home: string): Promise<T>;
}

/** Runs seatd-pipe over the fake `agy` for one message, as Desktop does, and gives what `act` came to. */
async function serveDesktop<T>(scene: DesktopChild<T>): Promise<T> {
  const { home } = scene;
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--agy", `--agy-bin=${await layFakeAgy(home, {})}`],
    cwd: home,
    env: runtimeEnvOf(home),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  scene.ends.push(ownChild(child));
  const stderr = new Response(child.stderr).text();
  const send = (frame: JsonRecord): void => {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  send(controlLine("init", { subtype: "initialize", ...scene.initialize }));
  send({ type: "user", message: { role: "user", content: scene.prompt } });
  const acted = scene.act(home);
  for await (const line of linesOfBytes(child.stdout)) {
    const frame = parseJsonRecordLine(line);
    if (frame?.type === "control_request") {
      send(scene.answer(frame));
    } else if (frame?.type === "result") {
      await child.stdin.end();
    }
  }
  if ((await child.exited) !== 0) {
    throw new Error(await stderr);
  }
  return await acted;
}

export { serveDesktop };
