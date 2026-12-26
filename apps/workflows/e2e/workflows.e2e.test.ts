import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/program-host.ts";
import { preparePrograms } from "../src/composition/programs.ts";
import { exchange } from "../src/control/socket.adapter.ts";
import type { Request } from "../src/run/reactions.policy.ts";

const LIMIT_MS = 30_000;
const CLIENT = Bun.fileURLToPath(new URL("../src/main.ts", import.meta.url));

const OBJECTIVE: CheckObjective = {
  action: "check",
  timeoutMs: LIMIT_MS,
  contract: {
    scope: "vertical",
    limit: 2,
    proof: "approved",
    effects: {
      check: { input: { item: "string" }, outcomes: { checked: { ok: "boolean" } } },
      approve: { input: { item: "string" }, outcomes: { approved: {}, rejected: {} } },
    },
  },
};

const PLAN = compileProgram(
  program({
    name: "vertical",
    initial: { item: "", ok: false },
    reducers: [
      reduce({ id: "load", when: "program.started" }, { item: "subject" }),
      reduce({ id: "save", when: "checked" }, { ok: "ok" }),
    ],
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("check", { item: "item" })),
      on({ id: "gate", when: "checked" }, ({ choose, request, stop }) =>
        choose("ok", { yes: request("approve", { item: "item" }), no: stop("failure") }),
      ),
      on({ id: "pass", when: "approved" }, ({ stop }) => stop("success")),
      on({ id: "fail", when: "rejected" }, ({ stop }) => stop("failure")),
    ],
  }),
  OBJECTIVE,
);

function failed(error: unknown): never {
  throw error;
}

async function asClient(root: string, ...args: string[]): Promise<number> {
  return await Bun.spawn([process.execPath, CLIENT, "client", ...args], {
    env: Object.fromEntries([["SEATD_ROOT", root]]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  }).exited;
}

async function answerStep(
  path: string,
  token: string,
  options: {
    readonly id: string;
    readonly request: Request;
    readonly outcome: string;
    readonly fields: Record<string, unknown>;
  },
): Promise<unknown> {
  return await exchange(path, {
    action: "answer",
    token,
    id: options.id,
    receipt: {
      request: options.request,
      application: `${options.id}:${options.outcome}`,
      outcome: options.outcome,
      fields: options.fields,
    },
  });
}

async function startVertical(
  path: string,
  token: string,
): Promise<{ ok: true; reply: { dispatch: Request } }> {
  return JSON.parse(
    JSON.stringify(
      await exchange(path, {
        action: "run",
        token,
        id: "vertical",
        plan: PLAN,
        objective: OBJECTIVE,
        subject: "build-1",
      }),
    ),
  );
}

test(
  "a live daemon and unified program host survive credential rotation and enforce host authority",
  async () => {
    const place = await plainPlace("private");
    let daemon = await bootPlainDaemon(place);
    const { root } = place;
    const path = `${root}/workflows.sock`;
    try {
      await preparePrograms(`${root}/workflows.sqlite`);
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      using _host = programHost(store, root, { failed });
      const { token: oldToken } = daemon;
      const started = await startVertical(path, oldToken);
      expect(started.reply.dispatch.action).toBe("check");
      await daemon.close();
      daemon = await bootPlainDaemon(place);
      const { token: newToken } = daemon;
      expect(newToken).not.toBe(oldToken);
      expect(await exchange(path, { action: "list", token: oldToken })).toMatchObject({ ok: false });
      expect(await exchange(path, { action: "list", token: newToken })).toEqual({
        ok: true,
        reply: ["vertical"],
      });
      const codes = await Promise.all([
        asClient(root, "show", "vertical", `--root=${root}`),
        asClient(root, "cancel", "vertical", `--root=${root}/other`),
        asClient(root, "cancel", "vertical", "--role=unconfigured"),
        asClient(root, "cancel", "vertical", "--rooot=other"),
      ]);
      expect(codes[0]).toBe(0);
      expect(codes.slice(1).every((code) => code !== 0)).toBe(true);
      const step2: { ok: true; reply: { dispatch: Request } } = JSON.parse(
        JSON.stringify(
          await answerStep(path, newToken, {
            id: "vertical",
            request: started.reply.dispatch,
            outcome: "checked",
            fields: { ok: true },
          }),
        ),
      );
      expect(step2.reply.dispatch.action).toBe("approve");
      const done = await answerStep(path, newToken, {
        id: "vertical",
        request: step2.reply.dispatch,
        outcome: "approved",
        fields: {},
      });
      expect(done).toMatchObject({ ok: true, reply: { cut: { phase: "closed", disposition: "success" } } });
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT_MS,
);
