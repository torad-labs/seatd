import { loseAgent, restartTranslator } from "./_acp-ownership-agent-ops.ts";
import { isFolder, namesIn } from "./_acp-ownership-evidence.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import { openConnection, type Run, rowRecordOf, skipped } from "./_acp-ownership-run.ts";

/*
 * A row's record that says again what it said before a Stop wrote it, in a run of the ownership model
 * (`_acp-ownership-model.ts`). A Stop that refuses writes its refusal a record at a time, so the folder a later
 * translator finds may hold one of those writes and not another. The run keeps what every row's record said when a
 * Stop was pressed; the revert ends the translator, puts one record back as it was then, and resumes the session
 * over what is left: one durable state between two writes, replayed and not made by a death timed to fall there.
 */

/** What every row's record of every folder of the run says now, by its path. */
async function rowTexts(run: Run): Promise<ReadonlyMap<string, string>> {
  const said = new Map<string, string>();
  for (const connection of run.connections) {
    const dir = `${connection.witness.dir}/rows`;
    if (await isFolder(connection.witness.dir)) {
      for (const file of await namesIn(dir)) {
        const record = Bun.file(`${dir}/${file}`);
        if (await record.exists()) {
          said.set(`${dir}/${file}`, await record.text());
        }
      }
    }
  }
  return said;
}

/**
 * The translator ends, the row's record says again what it said before the last Stop, and the session is resumed.
 * Nothing is done where that Stop did not write the record.
 */
async function revertRecord(run: Run, op: Extract<ModelOp, { kind: "revert" }>): Promise<void> {
  const row = run.rows[op.row];
  let path: string | undefined;
  if (row !== undefined) {
    path = rowRecordOf(row);
  }
  const was = run.presses.at(-1)?.before.get(path ?? "");
  if (path === undefined || was === undefined || (await textOf(path)) === was) {
    skipped(run, "the last Stop did not write that row's record");
    return;
  }
  if (openConnection(run) !== undefined) {
    await loseAgent(run);
  }
  run.stage.letGo();
  await Bun.write(path, was);
  await restartTranslator(run, "resume");
}

/** What the record says now; what it said before when it is no longer there, so that nothing is put back. */
async function textOf(path: string): Promise<string | undefined> {
  const record = Bun.file(path);
  if (await record.exists()) {
    return await record.text();
  }
  return undefined;
}

export { revertRecord, rowTexts };
