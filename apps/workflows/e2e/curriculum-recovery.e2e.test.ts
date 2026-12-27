import { expect, test } from "bun:test";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { replay } from "../src/run/reactions.policy.ts";
import { fixture, send } from "./_attachment.ts";
import { writer } from "./_batch.ts";
import { bindings } from "./_curriculum-bindings.ts";
import { course } from "./_curriculum-evidence.ts";
import { campaign } from "./_curriculum-program.ts";
import type { Frame } from "./_curriculum-world.ts";

const TIMEOUT_MS = 120_000;

async function pauseBindings(
  resources: AsyncDisposableStack,
  settings: Pick<Parameters<typeof bindings>[0], "id" | "store" | "daemon" | "socket">,
): Promise<{
  applied: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
  operations: string[];
}> {
  const { id, store, daemon, socket } = settings;
  const { dir } = daemon.place;
  const sealed = `${dir}/private`;
  const config = { ...course, strategies: ["identity"] as const };
  await Bun.write(`${sealed}/exam.json`, JSON.stringify(config.strategies), { createPath: true });
  const providers = bindings({ id, store, daemon, socket, sealed, config, shouldReverse: false });
  const applied = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const operations: string[] = [];
  const server = Bun.serve({
    unix: socket,
    async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname !== "/bench") {
        return providers.fetch(request);
      }
      const frame: Frame = await request.clone().json();
      const response = await providers.fetch(request);
      operations.push(frame.name);
      if (frame.name === "apply") {
        applied.resolve();
        await release.promise;
      }
      return response;
    },
  });
  resources.defer(() => server.stop(true));
  resources.defer(() => release.resolve());
  return { applied, release, operations };
}

async function waitForApplication(applied: Promise<void>, disconnected: Promise<unknown>): Promise<void> {
  await Promise.race([
    applied,
    disconnected.then((reply) => {
      throw new Error(`Parent ended before the child applied: ${JSON.stringify(reply)}`);
    }),
  ]);
}
function childResult(
  journal: ReturnType<typeof reactions>,
  id: string,
): { status: "success"; reference: string; value: string } {
  const child = replay(journal.history(id));
  if (
    child.disposition !== "success" ||
    typeof child.proof !== "string" ||
    typeof child.returned !== "string"
  ) {
    throw new Error("Missing child proof or result");
  }
  return { status: "success", reference: child.proof, value: child.returned };
}
test(
  "a crash after child application reuses its trigger and returns once to the original parent",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { root, home, dir } = daemon.place;
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    await using bindingsScope = new AsyncDisposableStack();
    const id = "edition";
    const socket = `${dir}/bindings.sock`;
    const { applied, release, operations } = await pauseBindings(bindingsScope, {
      id,
      store,
      daemon,
      socket,
    });
    const plan = await campaign(home, { socket, shouldReverse: false });
    const links = new Links(store);
    const journal = reactions(store);
    const start = { id, action: "run", subject: "initial", plan, objective: plan.objective };
    let disconnected: Promise<unknown>;
    {
      using _first = writer(root);
      disconnected = send(daemon, start).catch((error: unknown) => error);
      await waitForApplication(applied.promise, disconnected);
      expect(journal.read(id).cut).toMatchObject({
        phase: "sent",
        request: { attachment: { port: "exercise" } },
      });
    }
    const [original] = links.list(id);
    if (!original) {
      throw new Error("No pinned drill");
    }
    expect(original.state).toBe("running");
    release.resolve();
    await disconnected;
    using _second = writer(root);
    expect(await send(daemon, { id, action: "recover" })).toMatchObject({
      ok: true,
      reply: { cut: { disposition: "graduated" } },
    });
    expect(await send(daemon, start)).toMatchObject({
      ok: true,
      reply: { cut: { disposition: "graduated" } },
    });
    expect(
      await send(daemon, { id, action: "trigger", port: original.port, trigger: original.trigger, epoch: 1 }),
    ).toMatchObject({ ok: false });
    const result = childResult(journal, original.child);
    expect(links.list(id)).toEqual([{ ...original, state: "returned", result }]);
    expect(operations).toEqual(["reset", "apply", "recheck"]);
    expect(new Endpoints(store).read(original.child)?.settled).toBe(true);
    const history = journal.history(id);
    expect(replay(history).disposition).toBe("graduated");
    expect(
      history.entries.filter(
        ({ input }) => input.kind === "receipt" && input.receipt.application === original.child,
      ),
    ).toHaveLength(1);
  },
  TIMEOUT_MS,
);
