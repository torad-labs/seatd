import { expect, test } from "bun:test";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type CheckObjective, compileReactions } from "@seatd/workflow/reactions";
import {
  bootPlainDaemon,
  type PlainPlace,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { sealSocket } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { rules } from "../src/composition/_inspection.ts";
import { prepareRuntime } from "../src/composition/program-runtime.ts";
import type { Respond } from "../src/control/socket.adapter.ts";
import { standIn } from "../src/run/_daemon-stand-in.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { PEER } from "./_endpoint-peer.ts";
import { ENTRY, provider } from "./_preview-provider.ts";
import { cli } from "./_program-session.ts";

const TEST_MS = 30_000;
const WAIT_MS = 10_000;
const timeoutMs = 25_000;
const launcher = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));

test(
  "an external program CLI uses the configured mux for admission, receipt and inspection",
  async () => {
    await using resources = new AsyncDisposableStack();
    const place = await plainPlace("private");
    resources.defer(() => removePlace(place));
    const { root, home } = place;
    const socketPath = `${root}/private-control`;
    let respond: Respond;
    resources.use(
      standIn(root, [MANAGED_CAPABILITY.peerAuthority], {
        socketPath,
        program: (...args) => respond(...args),
      }),
    );
    sealSocket(socketPath);
    using runtime = await prepareRuntime(
      root,
      (handler) => {
        respond = handler;
        return new DisposableStack();
      },
      socketPath,
    );
    using _started = runtime.start();
    const plan = compileReactions("sizing", rules, { objective: { action: "inspect", timeoutMs } });
    const id = "sample";
    const file = `${home}/plan.json`;
    await Bun.write(file, JSON.stringify(plan));
    const { dispatch } = JSON.parse(JSON.stringify(await cli(place, "run", file, "paper", "--id", id)));
    expect(dispatch.action).toBe("inspect");
    const proof = `${home}/receipt.json`;
    await Bun.write(
      proof,
      JSON.stringify({ request: dispatch, application: "size", outcome: "check.passed" }),
    );
    expect(await cli(place, "reconcile", id, proof)).toMatchObject({ cut: { disposition: "success" } });
    const history = await cli(place, "show", id);
    expect(history).toMatchObject({ cut: { disposition: "success" } });
    expect(await cli(place, "workflow", "show", id)).toEqual(history);
    await Bun.write(
      `${root}/program-address.json`,
      JSON.stringify({ path: socketPath, identity: "replaced" }),
    );
    await expect(cli(place, "show", id)).rejects.toThrow("Program socket changed");
    await expect(Bun.file(`${root}/seatd.sock`).stat()).rejects.toMatchObject({ code: "ENOENT" });
  },
  TEST_MS,
);

const service = { id: "print", revision: "v1", capacity: 2, queue: 2 } as const;
const slotId = "cover";
const port = { id: "source", producer: "editor", generation: 1 } as const;
function preview(home: string, unix: string): CheckObjective {
  return {
    action: "typeset",
    timeoutMs,
    requires: [{ ...port, after: [] }],
    endpoint: {
      template: {
        id: "printer",
        workspace: "shared",
        cwd: home,
        argv: [process.execPath, ENTRY, unix],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
      },
      catalog: { adapter: "printer", revision: "1" },
      actions: ["typeset"],
      cleanupMs: 5000,
    },
  };
}

async function writePreview(home: string, unix: string): Promise<string> {
  const objective = preview(home, unix);
  const plan = compileReactions(
    "preview",
    rules.map((rule) => {
      if (rule.when === "program.started") {
        return { ...rule, intent: "typeset" as const };
      }
      return rule;
    }),
    { objective },
  );
  const file = `${home}/preview.plan.json`;
  await Bun.write(file, JSON.stringify(plan));
  return file;
}

async function waiting(place: PlainPlace, id: string): Promise<void> {
  const { root } = place;
  const path = `${root}/workflows.sqlite`;
  using db = new WorkflowStore(path);
  const batches = new Batches(db);
  await changed(
    `${path}-wal`,
    { signal: new AbortController().signal, deadline: Date.now() + WAIT_MS },
    async () => {
      if (batches.read(id)?.slots[0]?.state !== "active") {
        return;
      }
      // A WAL write can precede commit. The daemon answers after that transaction.
      const view = await cli(place, "show", id, "--slot", slotId);
      if (Bun.deepMatch({ cut: { phase: "waiting" } }, view)) {
        return true;
      }
    },
  );
}

test(
  "changing a batch input withdraws just its active request and keeps the provider available",
  async () => {
    await using resources = new AsyncDisposableStack();
    const place = await plainPlace("private");
    resources.defer(() => removePlace(place));
    const { home } = place;
    const settings = {
      [SEATD_VARIABLE.managedLauncher.current]: launcher,
      [SEATD_VARIABLE.allowUncapped.current]: "1",
    };
    await using printer = await provider(home, service.revision);
    let daemon = await bootPlainDaemon(place, settings);
    resources.defer(() => daemon.close());
    const file = await writePreview(home, printer.unix);
    async function observe(id: string, sequence: number): Promise<unknown> {
      const fact = `${home}/${id}-${sequence}.json`;
      await Bun.write(
        fact,
        JSON.stringify({
          ...port,
          subject: id,
          sequence,
          version: sequence,
          reference: `draft-${sequence}`,
          isPositive: true,
        }),
      );
      return await cli(place, "observe", id, fact, "--slot", slotId);
    }
    async function begin(id: string): Promise<{ result: Promise<unknown> }> {
      const work = `${home}/${id}.json`;
      const batch = { version: 1, slots: [{ id: slotId, subject: id }], capacity: 1, maxActions: 1, service };
      await Bun.write(work, JSON.stringify(batch));
      const result = cli(place, "batch", file, work, "--id", id);
      const early = result.then((value): never => {
        throw new Error(`Batch ended before admission: ${JSON.stringify(value)}`);
      });
      await Promise.race([waiting(place, id), early]);
      await observe(id, 1);
      await Promise.race([printer.arrival(id), early]);
      return { result };
    }
    const first = await begin("draft");
    const second = await begin("other");
    expect(await observe("draft", 2)).toMatchObject({ proofRevision: { state: "invalidated", ordinal: 1 } });
    expect(await first.result).toMatchObject({ slots: [{ state: "settled", disposition: "invalidated" }] });
    expect(await printer.ledger()).toMatchObject({ active: ["other"], withdrawn: ["draft"], completed: [] });
    await printer.finish("other");
    expect(await second.result).toMatchObject({ slots: [{ state: "settled", disposition: "success" }] });
    await daemon.kill();
    daemon = await bootPlainDaemon(place, settings);
    expect(await observe("draft", 2)).toMatchObject({ proofRevision: { ordinal: 1 } });
    expect(await cli(place, "replay", "draft", "--slot", slotId)).toMatchObject({
      disposition: "invalidated",
      cleanup: "proven",
      invalidated: "superseded",
    });
    expect(await printer.ledger()).toMatchObject({ active: [], withdrawn: ["draft"], completed: ["other"] });
  },
  TEST_MS,
);
