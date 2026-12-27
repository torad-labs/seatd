import { expect, test } from "bun:test";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { canonicalWorkspace } from "../src/run/workspace-target.service.ts";
import { CLI, cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";
import { applied, setup, subject } from "./_settlement.ts";

const RUN_ID = /Run ID: (?<id>[a-f0-9-]+)/u;
test(
  "the CLI identifies held work before a disconnect without putting progress in stdout",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { home, root } = daemon.place;
    const file = `${home}/held.json`;
    await Bun.write(file, JSON.stringify(setup(home, "no-finalizers")));
    const child = Bun.spawn(
      [process.execPath, CLI, "--root", root, "--json", "run", "--program", file, subject],
      {
        cwd: home,
        env: Object.fromEntries([
          ["HOME", home],
          ["PATH", Bun.env.PATH],
        ]),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    resources.defer(() => child.kill());
    const reader = child.stderr.getReader();
    const message = new TextDecoder().decode((await reader.read()).value);
    reader.releaseLock();
    const id = RUN_ID.exec(message)?.groups?.id;
    if (!id) {
      throw new Error(message);
    }
    expect(message).toContain(`seatd inspect ${id} --root "${root}"`);
    expect(message).toContain(`seatd reconcile ${id} --root "${root}"`);
    await applied(home, "grade");
    expect((await snapshot(daemon, id)).cut.phase).toBe("sent");
    await session.restart();
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stdout).text()).toBe("");
    await Bun.write(`${home}/resume`, "finish");
    expect(await cli(daemon.place, "reconcile", id)).toMatchObject({ cut: { disposition: "success" } });
  },
  LIMIT_MS,
);

test(
  "only the host can clear a quarantined workspace and a live lock is never reset",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    using store = new WorkflowStore(`${place.root}/workflows.sqlite`);
    const rows = new Endpoints(store);
    const { environmentId, workspacePath } = canonicalWorkspace(place.home);
    rows.acquireWorkspaceLock(environmentId, workspacePath, "worker", "tool");
    const reset = (): Promise<unknown> => cli(place, "reset-workspace", workspacePath);
    await expect(reset()).rejects.toThrow("currently locked");
    rows.releaseWorkspaceLock(environmentId, "worker", false);
    await expect(cli(place, "reset-workspace", workspacePath, "--role", "operator")).rejects.toThrow("host");
    expect(await reset()).toMatchObject({ workspace: workspacePath, isCleared: true });
    expect(await reset()).toMatchObject({ isCleared: false });
  },
  LIMIT_MS,
);
