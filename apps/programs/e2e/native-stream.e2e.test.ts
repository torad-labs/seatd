import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import { becomes } from "../../daemon/e2e/_real-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import {
  pollDaemonStreamBatch,
  releaseDaemonStreams,
  type StreamPollBatch,
} from "../src/run/stream-observer.adapter.ts";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

test(
  "an idle poll leaves the subscription open; uncommitted events repeat and reconnect exposes a gap",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { daemon } = session;
    const { root, home } = daemon.place;
    using db = new WorkflowStore(":memory:");
    const store = new Endpoints(db);
    resources.defer(() => releaseDaemonStreams(store));
    const capability = cap.stream("jobs", { source: "daemon-events", events: ["spawned"] });
    const limit = { deadline: Date.now() + LIMIT_MS, signal: new AbortController().signal };
    const poll = (): Promise<StreamPollBatch> =>
      pollDaemonStreamBatch(root, { run: "reader", capability, store, limit, shouldAutoSaveCursor: false });
    const idle = await poll();
    expect(idle.observations).toEqual([]);
    expect((await daemon.host.spawn({ seat: "between", provider: "cat", workDir: home })).ok).toBe(true);
    const delivery = await poll();
    expect(delivery.observations).toMatchObject([
      { kind: "event", eventKind: "spawned", payload: { seat: "between" } },
    ]);
    expect(delivery.cursorUpdate?.watch).toBe(idle.cursorUpdate?.watch);
    expect(await poll()).toEqual(delivery);
    if (!delivery.cursorUpdate) {
      throw new Error("Missing subscription cursor");
    }
    store.saveStreamCursor(delivery.cursorUpdate);
    await session.restart();
    const reset = await poll();
    expect(reset.observations).toMatchObject([{ kind: "gap", fromCursor: delivery.cursorUpdate.cursor }]);
    expect(reset.cursorUpdate?.watch).not.toBe(delivery.cursorUpdate.watch);
    expect(await poll()).toEqual(reset);
  },
  LIMIT_MS,
);

test(
  "daemon events feed their named ports even when declarations are reversed",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    const id = "timeline";
    const path = `${place.home}/timeline.ts`;
    await Bun.write(
      path,
      `
import {cap,on,program,stop} from "@seatd/program";
const feed=cap.stream("feed",{source:"daemon-events",events:["spawned","exit"]});
const tail=cap.program("tail",{cmd:["cat"],cwd:${JSON.stringify(place.home)},actions:{
  finish:{input:{},outcomes:{Done:{},Failed:{}}}
}});
export default program({name:"timeline",caps:[feed,tail],requires:[
  {id:"ended",event:"exit",producer:"feed",generation:1,after:[]},
  {id:"began",event:"spawned",producer:"feed",generation:1,after:[]}
],rules:[
  on({when:"program.started",requests:[tail.actions.finish]},()=>tail.actions.finish({})),
  on({when:"Done",stops:["success"]},()=>stop("success")),
  on({when:"Failed",stops:["failure"]},()=>stop("failure"))
]});`,
    );
    await cli(place, "run", path, "sample", "--id", id);
    const spawn = await daemon.host.spawn({ seat: "producer", provider: "cat", workDir: place.home });
    expect(spawn.ok).toBe(true);
    expect((await daemon.host.kill("producer")).ok).toBe(true);
    const result = await becomes("program consumption of both events", async () => {
      const state = await snapshot(daemon, id);
      if (
        (state.cut.phase === "closed" && state.cut.cleanup !== "pending") ||
        state.endpoint.fault !== undefined
      ) {
        return state;
      }
    });
    expect(result.endpoint.fault).toBeUndefined();
    expect(result.cut.disposition).toBe("success");
    expect(result.cut.frontier?.consumed.map((row) => row.fact.id)).toEqual(["began", "ended"]);
    expect(await cli(place, "replay", id)).toMatchObject({ disposition: "success" });
  },
  LIMIT_MS,
);
