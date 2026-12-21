import { expect } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { SpawnResult } from "@seatd/protocol/verb-results-spawn";
import { type HolderActivityRig, until, unwrap } from "./_holder-activity-rig.ts";
import { connectInbox } from "./_inbox-socket.ts";

const seat = "builder";
const draft = "unfinished draft";
const followUp = { id: "build-1-note", text: "Include the manifest" };

async function launch(rig: HolderActivityRig): Promise<SpawnResult> {
  const workDir = `${rig.home}/work`;
  const provider = `${workDir}/claude`;
  const program = `${import.meta.dir}/_durable-inbox-box.ts`;
  await Bun.write(provider, `#!/bin/sh\nexec "${process.execPath}" "${program}"\n`);
  if ((await Bun.spawn(["chmod", "700", provider]).exited) !== 0) {
    throw new Error("Could not make the private PTY fixture executable");
  }
  const worker = unwrap(await rig.host.spawn({ seat, provider, workDir }));
  await waitForDraft(rig);
  return worker;
}

async function waitForDraft(rig: HolderActivityRig): Promise<void> {
  await until(async () => {
    const screen = unwrap(await rig.host.readScreen(seat));
    if ("frame" in screen && screen.frame.includes(draft)) {
      return true;
    }
  }, "the worker's draft");
}

async function inbox(rig: HolderActivityRig): Promise<{ readonly inbox: string; readonly run: number }> {
  return await until(async () => {
    const result = await rig.host.resolveSession({ seat });
    if (result.ok && result.value.kind === "resolved") {
      return result.value;
    }
  }, "the worker's run and inbox");
}

async function releaseDraft(rig: HolderActivityRig): Promise<void> {
  unwrap(await rig.host.write({ seat, bytes: "\x7f".repeat(draft.length) }));
}

async function turnsThrough(rig: HolderActivityRig, last: string): Promise<unknown> {
  const path = `${rig.home}/work/inbox-turns.json`;
  return await until(async () => {
    // Opened again on every poll: a `Bun.file` handle keeps what its first stat said, so one taken before the
    // program wrote the list reads it as empty from then on (oven-sh/bun#39763, still so on the pinned Bun 1.4.5).
    const file = Bun.file(path);
    if (await file.exists()) {
      const written = await file.text();
      if (written.endsWith("]") && written.includes(JSON.stringify(last))) {
        return JSON.parse(written);
      }
    }
  }, `the PTY to take ${last}`);
}

async function holdNote(rig: HolderActivityRig, path: string): Promise<void> {
  unwrap(await rig.host.write({ seat, bytes: draft }));
  await waitForDraft(rig);
  const sender = await connectInbox(path);
  try {
    sender.send(followUp);
    await until(
      () => Promise.resolve(sender.heard().find((answer) => answer.reason === "draft-in-box")),
      "the draft hold",
    );
  } finally {
    sender.close();
  }
}

async function endedNote(rig: HolderActivityRig): Promise<readonly JsonObject[]> {
  return await until(async () => {
    const row = unwrap(await rig.host.inboxStatus(seat, followUp.id));
    if (row.kind === "found" && row.answers.at(-1)?.receipt === "refused") {
      return row.answers;
    }
  }, "the old run's refusal");
}

async function replaceWorker(rig: HolderActivityRig, oldRun: number): Promise<SpawnResult> {
  const answers = await endedNote(rig);
  expect(answers.at(-1)).toMatchObject({ receipt: "refused", reason: "seat-gone" });
  const replacement = await launch(rig);
  const after = await inbox(rig);
  expect(after.run).not.toBe(oldRun);
  const socket = await connectInbox(after.inbox);
  try {
    socket.send(followUp);
    socket.send({ pending: true });
    await until(
      () => Promise.resolve(socket.heard().find((answer) => answer.pending === true)),
      "the new queue",
    );
    expect(socket.heard()).toEqual([...answers, { pending: true, receipt: "done", count: 0 }]);
  } finally {
    socket.close();
  }
  return replacement;
}

export { holdNote, inbox, launch, releaseDraft, replaceWorker, seat, turnsThrough };
