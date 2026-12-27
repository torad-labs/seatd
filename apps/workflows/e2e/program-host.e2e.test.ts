import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { admission } from "../src/composition/_inspection.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchange } from "../src/control/socket.adapter.ts";
import { launch } from "../src/run/program.service.ts";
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
    let daemon = await bootPlainDaemon(place);
    const { root } = place;
    const file = `${root}/plan.json`;
    const spec = `${root}/objective.json`;
    const socket = `${root}/seatd.sock`;
    try {
      await Bun.write(file, JSON.stringify(plan));
      await Bun.write(spec, JSON.stringify(objective));
      const start = ["run", file, "P42", "--spec", spec, "--id", "parcel"];
      let request: Request;
      {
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
      await daemon.kill();
      daemon = await bootPlainDaemon(place);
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
    let daemon = await bootPlainDaemon(place);
    const { root } = place;
    try {
      const file = `${root}/plan.json`;
      const spec = `${root}/objective.json`;
      await Bun.write(file, JSON.stringify(plan));
      await Bun.write(spec, JSON.stringify(objective));
      const args = ["run", file, "P42", "--spec", spec, "--id", "parcel"];
      expect(await invoke(root, ...args)).toHaveProperty("dispatch");
      await nestedCaller(root, daemon.token);
      await daemon.close();
      daemon = await bootPlainDaemon(place);
      expect(await daemon.host.listPrograms()).toEqual(["parcel"]);
      expect(await invoke(root, ...args)).not.toHaveProperty("dispatch");
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);

async function largeReceipt(root: string, token: string): Promise<void> {
  const path = `${root}/seatd.sock`;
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

test(
  "a throwing pending reducer closes only its own run on boot and replays the same failure",
  async () => {
    const place = await plainPlace("private");
    const { root } = place;
    try {
      await client(["init", "--program-root", root]);
      const broken = compileProgram(
        program({
          name: "parcels",
          initial: { label: "", count: 0 },
          reducers: [
            reduce(
              { id: "remember", when: "program.started" },
              { label: "subject" },
              {
                compute: {
                  count: {
                    op: "add",
                    left: { op: "state", path: ["count"] },
                    right: { op: "event", path: ["subject"] },
                  },
                },
              },
            ),
          ],
          rules: [
            on({ id: "measure", when: "program.started" }, ({ request }) =>
              request("weigh", { parcel: "label" }),
            ),
            on({ id: "done", when: "parcel.weighed" }, ({ stop }) => stop("success")),
          ],
        }),
        objective,
      );
      {
        using store = new WorkflowStore(`${root}/workflows.sqlite`);
        const journal = reactions(store);
        const launchId = crypto.randomUUID();
        journal.admit(launch({ run: "broken", plan: broken, input: "not a number" }, launchId), Date.now());
        journal.admit(launch({ run: "next", plan, input: "next parcel" }, crypto.randomUUID()), Date.now());
      }
      for (const attempt of ["initial", "repeat"]) {
        const daemon = await bootPlainDaemon(place);
        try {
          const result = await daemon.host.replayProgram({ id: "broken" });
          expect(result, attempt).toMatchObject({
            phase: "closed",
            disposition: "failure",
            ruleFailure: { event: "program.started", message: expect.stringContaining("numeric") },
            values: { label: "", count: 0 },
          });
          expect(await daemon.host.programs.show({ id: "next" })).toMatchObject({
            cut: { phase: "committed" },
          });
        } finally {
          await daemon.close();
        }
      }
    } finally {
      await removePlace(place);
    }
  },
  LIMIT_MS,
);
