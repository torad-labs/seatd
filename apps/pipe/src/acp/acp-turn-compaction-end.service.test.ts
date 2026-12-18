import { expect, test } from "bun:test";
import {
  compact,
  endTurn,
  isResultOf,
  runCommand,
  say,
  startTurn,
  transcriptRecords,
} from "./_acp-compaction-world.ts";
import { waitUntil } from "./_acp-wait.ts";

/*
 * A turn that ends after `agy` compacted while a command it started before still runs. The command is one `agy` no
 * longer holds, whose result stays out of the transcript when it comes (`acp-turn-compaction.service.test.ts`), so
 * the turn's end does not answer it as unfinished: its real result, when it comes, is the one Desktop is shown.
 */

test("a command running when agy compacts is not answered as unfinished by the end of the turn", async () => {
  const world = await startTurn();
  await runCommand(world, "cmd-1");
  compact(world);
  await waitUntil(() => transcriptRecords(world).some((line) => line.isCompactSummary === true));
  await say(world, "Linux next.");
  await endTurn(world);

  expect(world.harness.emitted.filter((line) => isResultOf(line, "cmd-1"))).toEqual([]);
});
