import { existsSync, mkdtempSync, realpathSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { submitSocketAction } from "../../stream-v2/_stream-v2-input.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";

/* A program run as the daemon runs one for a workflow, and what a test asks of it. */

const ENTRY = Bun.fileURLToPath(new URL("../../main.ts", import.meta.url));
const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));
const source = "launcher-test";
const sender = "managed";
const brief = "  exact\ntext  ";
const env: Record<string, string> = {};
env.PATH = "/bin:/usr/bin";
const RUNNABLE = 0o700;
/** What to run for an adapter. Codex is started by its bridge, by name and with arguments of the bridge's own. */
function programOf(root: string, adapter: string, gate: string): string[] {
  if (adapter !== "codex") {
    return [process.execPath, PEER, adapter, gate];
  }
  const path = `${root}/codex`;
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${PEER}" codex\n`, { mode: RUNNABLE });
  return [path];
}
function launch(root: string, adapter: string, gate = "run"): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  return launchProgram(root, adapter, programOf(root, adapter, gate));
}
function launchProgram(
  root: string,
  adapter: string,
  program: readonly string[],
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const dir = `${root}/run`;
  return Bun.spawn(
    [process.execPath, ENTRY, "--managed-v2", dir, "--name", sender, "--root", dir, "--", ...program],
    {
      cwd: root,
      env: {
        ...env,
        ...Object.fromEntries([["HOME", root]]),
        [SEATD_VARIABLE.managedSource.current]: source,
        [SEATD_VARIABLE.managedAdapter.current]: adapter,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

// Subscribe before checking the condition; atomic renames and appends both wake us.
async function until<T>(dir: string, read: () => T | undefined): Promise<T> {
  const found = Promise.withResolvers<T>();
  const check = (): void => {
    const value = read();
    if (value !== undefined) {
      found.resolve(value);
    }
  };
  const interval = 25;
  watchFile(dir, { interval }, check);
  try {
    check();
    return await found.promise;
  } finally {
    unwatchFile(dir, check);
  }
}
function parent(): string {
  return mkdtempSync(`${realpathSync("/tmp")}/pv2-`);
}
async function registered(root: string): Promise<string> {
  const dir = `${root}/run`;
  await until(`${dir}/owner.token`, () => {
    if (existsSync(`${dir}/owner.token`)) {
      return true;
    }
  });
  return (await Bun.file(`${dir}/owner.token`).text()).trim();
}
async function send(dir: string, token: string, fields: JsonObject): Promise<JsonValue> {
  return await submitSocketAction(`${dir}/actions.sock`, {
    token,
    action: {
      source,
      sender,
      id: "input-id",
      class: "ordinary",
      kind: "input",
      expectedGeneration: 1,
      expectedChild: 1,
      payload: { text: brief },
      ...fields,
    },
  });
}
function framesOf(dir: string): readonly PipeStreamV2Frame[] {
  return openPipeJournalReader(dir).reader.after(0);
}

export {
  brief,
  ENTRY,
  env,
  framesOf,
  launch,
  launchProgram,
  parent,
  registered,
  send,
  sender,
  source,
  until,
};
