import { expect, test } from "bun:test";
import { isMissingFile } from "@seatd/client/root-finder";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { admission } from "../src/composition/_inspection.ts";
import { watchEndpoint } from "../src/composition/platform.ts";
import { programHost } from "../src/composition/program-host.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchange } from "../src/control/socket.adapter.ts";
import type { Request } from "../src/run/reactions.policy.ts";

const LIMIT_MS = 30_000;
const objective: CheckObjective = {
  action: "weigh",
  timeoutMs: LIMIT_MS,
  contract: {
    scope: "dock",
    proof: "parcel.weighed",
    limit: 1,
    effects: { weigh: { input: { parcel: "string" }, outcomes: { "parcel.weighed": { mass: "number" } } } },
  },
};
const plan = compileProgram(
  program({
    name: "parcels",
    initial: { label: "", mass: 0 },
    reducers: [
      reduce({ id: "remember", when: "program.started" }, { label: "subject" }),
      reduce({ id: "record", when: "parcel.weighed" }, { mass: "mass" }),
    ],
    rules: [
      on({ id: "select", when: "program.started" }, ({ request }) => request("weigh", { parcel: "label" })),
      on({ id: "finish", when: "parcel.weighed" }, ({ stop }) => stop("success")),
    ],
  }),
  objective,
);

function failed(error: unknown): never {
  throw error;
}

async function invoke(root: string, ...args: string[]): Promise<unknown> {
  const entry = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));
  const result = Bun.spawn([process.execPath, entry, "client", ...args], {
    env: Object.fromEntries([["SEATD_ROOT", root]]),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, out, err] = await Promise.all([
    result.exited,
    new Response(result.stdout).text(),
    new Response(result.stderr).text(),
  ]);
  if (status !== 0) {
    throw new Error(err);
  }
  return JSON.parse(out);
}

test(
  "the authenticated program host recovers across restart without a second dispatch",
  async () => {
    const place = await plainPlace("private");
    const daemon = await bootPlainDaemon(place);
    const { root } = place;
    const file = `${root}/plan.json`;
    const spec = `${root}/objective.json`;
    const socket = `${root}/workflows.sock`;
    try {
      await client(["init", "--program-root", root]);
      await Bun.write(file, JSON.stringify(plan));
      await Bun.write(spec, JSON.stringify(objective));
      const start = ["run", file, "P42", "--spec", spec, "--id", "parcel"];
      let request: Request;
      {
        using store = new WorkflowStore(`${root}/workflows.sqlite`);
        using _host = programHost(store, root, { failed });
        expect(await exchange(socket, { action: "list", token: daemon.token, role: "guest" })).toMatchObject({
          ok: false,
        });
        expect(
          await exchange(socket, {
            action: "run",
            id: "mismatch",
            plan,
            objective: { ...objective, timeoutMs: 1 },
            token: daemon.token,
            subject: "P42",
          }),
        ).toMatchObject({ ok: false });
        expect(await invoke(root, "list")).toEqual([]);
        const reply: { dispatch: Request } = JSON.parse(JSON.stringify(await invoke(root, ...start)));
        request = reply.dispatch;
        expect(request.action).toBe("weigh");
      }
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      using _host = programHost(store, root, { failed });
      expect(await invoke(root, ...start)).not.toHaveProperty("dispatch");
      const proof = `${root}/proof.json`;
      await Bun.write(
        proof,
        JSON.stringify({ request, application: "scale-4", outcome: "parcel.weighed", fields: { mass: 17 } }),
      );
      expect(await invoke(root, "recover", "parcel", proof)).toMatchObject({
        cut: { disposition: "success", values: { mass: 17 } },
      });
      expect(await invoke(root, "replay", "parcel")).toMatchObject({ proof: "scale-4" });
      await largeReceipt(root, daemon.token);
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

test("a restarted host expires a stranded claim without waiting for another client", async () => {
  const place = await plainPlace("private");
  const { root } = place;
  try {
    await client(["init", "--program-root", root]);
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const journal = reactions(store);
    const { binding } = admission;
    const { run } = binding.realm;
    journal.admit(admission, 0);
    journal.commit(run, 0, { input: { kind: "reduce" }, at: 1 });
    journal.commit(run, 1, { input: { kind: "dispatch", binding }, at: 1 });
    using _host = programHost(store, root, { failed });
    expect(journal.read(run).cut.disposition).toBe("uncertain");
    expect(journal.unfinished()).toEqual([]);
  } finally {
    await removePlace(place);
  }
});

const entryFile = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function session(root: string, action: () => Promise<void>): Promise<void> {
  // The root is stable throughout startup. Subscribe once before spawning: re-subscribing on
  // every write can pick up a transient SQLite WAL just as the service removes it.
  using resources = new DisposableStack();
  const ready = Promise.withResolvers<void>();
  function onChange(error?: unknown): void {
    if (error !== undefined) {
      ready.reject(error);
      return;
    }
    void Bun.file(`${root}/workflows.sock`)
      .stat()
      .then(
        (entry) => {
          if (entry.isSocket()) {
            ready.resolve();
          }
        },
        (fault: unknown) => {
          if (!isMissingFile(fault)) {
            ready.reject(fault);
          }
        },
      );
  }
  resources.defer(watchEndpoint(root, onChange));
  const child = Bun.spawn([process.execPath, entryFile, "--programs"], {
    env: Object.fromEntries([["SEATD_ROOT", root]]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  try {
    const timer = setTimeout(() => ready.reject(new Error("Program socket deadline elapsed")), LIMIT_MS);
    resources.defer(() => clearTimeout(timer));
    void child.exited.then(() => ready.reject(new Error("Program writer exited")), ready.reject);
    onChange();
    await ready.promise;
    resources.dispose();
    await action();
  } finally {
    child.kill();
    await child.exited;
  }
}

async function nestedCaller(root: string, token: string): Promise<void> {
  for (const name of ["SEATD_SEAT", "SEATD_ATTACH_TOKEN", "TORAD_SEAT_TOKEN"]) {
    const nested = Bun.spawn([process.execPath, entryFile, "client", "list"], {
      env: Object.fromEntries([
        ["SEATD_ROOT", root],
        [name, "invalid"],
      ]),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, output, error] = await Promise.all([
      nested.exited,
      new Response(nested.stdout).text(),
      new Response(nested.stderr).text(),
    ]);
    if (code !== 1 || output !== "" || error.includes(token)) {
      throw new Error(`Unexpected nested result with ${name}`);
    }
  }
}

test(
  "a fresh program service discovers the daemon, keeps its history and never promotes a nested caller",
  async () => {
    const place = await plainPlace("private");
    const daemon = await bootPlainDaemon(place);
    const { root } = place;
    try {
      const file = `${root}/plan.json`;
      const spec = `${root}/objective.json`;
      await Bun.write(file, JSON.stringify(plan));
      await Bun.write(spec, JSON.stringify(objective));
      const args = ["run", file, "P42", "--spec", spec, "--id", "parcel"];
      await session(root, async () => {
        expect(await invoke(root, ...args)).toHaveProperty("dispatch");
        await nestedCaller(root, daemon.token);
      });
      await session(root, async () => {
        expect(await invoke(root, "list")).toEqual(["parcel"]);
        expect(await invoke(root, ...args)).not.toHaveProperty("dispatch");
      });
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

async function largeReceipt(root: string, token: string): Promise<void> {
  const path = `${root}/workflows.sock`;
  const size = 700_000;
  const reply: { reply: { dispatch: Request } } = JSON.parse(
    JSON.stringify(
      await exchange(path, { action: "run", plan, objective, subject: "a".repeat(size), id: "large", token }),
    ),
  );
  const { dispatch: request } = reply.reply;
  const file = `${root}/large.json`;
  const receipt = { application: "weighed", outcome: "parcel.weighed", fields: { mass: 2 } };
  await Bun.write(file, JSON.stringify({ ...receipt, request: { ...request, payload: "changed" } }));
  let refused = false;
  try {
    await invoke(root, "answer", "large", file);
  } catch (error) {
    refused = String(error).includes("Conflicting operation reference");
  }
  if (!refused) {
    throw new Error("A changed request must not match its original");
  }
  await Bun.write(file, JSON.stringify({ ...receipt, request }));
  const answer: { cut: { disposition: string } } = JSON.parse(
    JSON.stringify(await invoke(root, "answer", "large", file)),
  );
  if (answer.cut.disposition !== "success") {
    throw new Error("Could not settle a large dispatch");
  }
}
