import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { startRealHolder } from "../../feature-daemon/e2e/_real-holder.ts";
import { chooseAsEditor } from "./_automatic-credit-projection.ts";
import { reviewPrograms } from "./_review-campaign.ts";
import { collectSeries } from "./_review-credit.ts";
import { git } from "./_review-repository.ts";
import { reviewSeries } from "./_review-series.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const LIMIT_MS = 180_000;

async function openSeries(resources: AsyncDisposableStack): Promise<{
  place: Awaited<ReturnType<typeof plainPlace>>;
  settings: Record<string, string>;
  id: string;
  daemon: Awaited<ReturnType<typeof bootPlainDaemon>>;
}> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const holder = await startRealHolder(place.root);
  resources.defer(() => holder.stop());
  const settings = {
    [SEATD_VARIABLE.terminalHolder.current]: "on",
    [SEATD_VARIABLE.managedLauncher.current]: PIPE,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
    [SEATD_VARIABLE.roles.current]: "editor",
  };
  const { home } = place;
  await reviewPrograms(home);
  const plan = await reviewSeries(home);
  const id = "trial-series";
  const daemon = await bootPlainDaemon(place, settings);

  resources.defer(() => daemon.close());
  await daemon.host.runProgram({ id, subject: id, plan: JSON.parse(JSON.stringify(plan)) });
  return { place, settings, id, daemon };
}

type Proof = Awaited<ReturnType<typeof collectSeries>>;
type Grade = NonNullable<Proof["grades"][number]>;
function revisions(proof: Proof): {
  first: string;
  second: string;
  third: string;
  migration: Grade;
  guard: Grade;
} {
  const [first, second, third] = proof.edits;
  const [, migration, guard] = proof.grades;
  if (
    migration === undefined ||
    guard === undefined ||
    first === undefined ||
    second === undefined ||
    third === undefined
  ) {
    throw new Error("Expected three revisions");
  }
  return { first, second, third, migration, guard };
}
test(
  "one exercise survives restart and withdraws only the contradicted Git review after publication",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { place, settings, id, daemon: initial } = await openSeries(resources);
    const { home } = place;
    let daemon = initial;
    expect(await chooseAsEditor(daemon, id, "redirect")).toMatchObject({ cut: { phase: "choosing" } });
    expect(await chooseAsEditor(daemon, id, "migrate")).toMatchObject({ cut: { phase: "choosing" } });
    const pending = await daemon.host.programs.menu({ id });
    const repo = `${home}/${id}`;
    const prior = git(repo, "rev-parse", "HEAD");
    await daemon.kill();
    daemon = await bootPlainDaemon(place, settings);
    resources.defer(() => daemon.close());
    expect(await daemon.host.programs.menu({ id })).toEqual(pending);
    const completed = await chooseAsEditor(daemon, id, "guard");
    expect(completed).toMatchObject({ cut: { phase: "closed", disposition: "success" } });
    expect(git(repo, "rev-parse", "HEAD^")).toBe(prior);
    expect(git(repo, "rev-list", "--count", "HEAD")).toBe("4");
    using store = new SqliteSignalStore(`${home}/audit.sqlite`);
    const proof = await collectSeries(daemon, store, id);
    expect(proof.outcomes).toEqual([
      "Ready",
      "Edited",
      "Report",
      "Verified",
      "Ready",
      "Edited",
      "Report",
      "Verified",
      "Ready",
      "Edited",
      "Regression",
      "Combined",
      "Report",
      "Verified",
    ]);
    const { first, second, third, migration, guard } = revisions(proof);
    expect(proof.grades).toMatchObject([
      { operation: first, value: 0 },
      { operation: second, value: 1 },
      { operation: third, value: 1 },
    ]);
    expect(migration.recipient.id).not.toBe(guard.recipient.id);
    expect(proof.audits.filter((row) => row.rule === "regression@1")).toMatchObject([
      { operation: second, subject: migration.subject, value: -1, recipient: { id: migration.recipient.id } },
    ]);
    const shares = proof.audits.filter((row) => row.rule === "migration@1");
    expect(shares).toHaveLength(2);
    expect(Object.fromEntries(shares.map((row) => [row.recipient.id, row.value]))).toEqual({
      [migration.recipient.id]: 0.75,
      [guard.recipient.id]: 0.25,
    });
    expect(proof.correction).toMatchObject([
      { kind: "allocation", operation: second, sign: -1, id: proof.original },
      { kind: "label", operation: second, sign: -1 },
      { kind: "exclusion", operation: second, sign: 1, reason: "disputed" },
    ]);
    expect(proof.pending).toEqual([{ delivery: proof.delivery, allocation: proof.original }]);
    expect(proof.duplicates).toEqual([]);
  },
  LIMIT_MS,
);
