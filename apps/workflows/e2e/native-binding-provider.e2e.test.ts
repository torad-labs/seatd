import { expect, test } from "bun:test";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const PROVIDER = Bun.fileURLToPath(new URL("./_native-binding-provider.ts", import.meta.url));
function fixture(home: string, namespace: string, revision: string): string {
  let actions = "check";
  if (namespace === "group") {
    actions = "publish";
  }
  return `
import {cap,cluster,scope,port,on,stop,awakeable} from "@seatd/program";
const provider=cap.service("publisher",{
  cmd:${JSON.stringify([process.execPath, PROVIDER, "connect", home])}, cwd:${JSON.stringify(home)},
  access:"shared", io:"jsonl", revision:"stable", capacity:2, queue:1,
  actions:{
    sample:{input:{},outcomes:{Observed:{owner:"string"},Failed:{}}},
    publish:{input:{},outcomes:{Checked:{owner:"string"},Failed:{}}},
    check:{input:{},outcomes:{Checked:{owner:"string"},Failed:{}}}
  }
});
const client=provider.client("client",{use:["sample","${actions}"],namespace:${JSON.stringify(namespace)},snapshot:${JSON.stringify(revision)}});
const Next=port("next",{key:"string"});

export default cluster("publication",{
  seats:{},clients:{client},wires:[],budget:{maxActions:6,maxWallMs:60000},
  scopes:[scope.keyed("request",{keyField:"key",policy:"replace-by-key",events:["next"]})],
  rules:[
    on({when:"program.started",requests:[client.actions.sample]},()=>client.actions.sample({})),
    on({when:"Observed",wakes:[Next],stops:["failure"]},()=>awakeable(Next,{deadlineMs:45000,onExpire:stop("failure")})),
    on({when:Next,requests:[client.actions.${actions}]},()=>client.actions.${actions}({})),
    
    on({when:"Checked",stops:["success"]},()=>stop("success")),
    on({when:"Failed",stops:["failure"]},()=>stop("failure")),
  ]
});`;
}

async function openClients(place: Parameters<typeof cli>[0]): Promise<void> {
  const { home } = place;
  const current = `${home}/current`;
  async function open(id: string, revision: string): Promise<void> {
    await Bun.write(`${home}/${id}.ts`, fixture(home, id, revision));
    await cli(place, "run", `${id}.ts`, "--id", id);
  }
  await Bun.write(current, "a");
  await open("group", "a");
  await Bun.write(current, "b");
  await open("other", "b");
}

const REVISION_ERROR = /evidence|revision/iu;

test(
  "an alias advances mid-group and the provider loses its publication reply: reconcile once, no mixed credit",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    await openClients(daemon.place);
    function step(id: string, event: string): Promise<unknown> {
      return daemon.host.programs.keyed({
        id,
        scope: "request",
        key: "comparison",
        event,
        payload: { key: "comparison" },
      });
    }
    const other = await snapshot(daemon, "other");
    await expect(step("group", "next")).rejects.toThrow(REVISION_ERROR);
    const mixed = await snapshot(daemon, "group");
    expect(mixed.cut.disposition).not.toBe("success");
    expect(mixed.cut.request?.ticket?.revision).toBe("a");
    expect(mixed.history.entries.filter((row) => row.input.kind === "receipt")).toHaveLength(1);
    await step("other", "next");
    const continued = await snapshot(daemon, "other");
    expect(continued.endpoint.capLives?.client).toEqual(other.endpoint.capLives?.client);
    expect(continued.history.entries.filter((row) => row.input.kind === "receipt")).toHaveLength(2);
    expect(continued.cut.disposition).toBe("success");
    await daemon.host.stopProgram({ id: "group" });
    using store = new WorkflowStore(`${home}/provider.sqlite`);
    const log = store.db;
    const rows = log
      .query<{ id: string; revision: string; method: string; pid: number }, []>(
        "SELECT * FROM delivery ORDER BY rowid",
      )
      .all();
    expect(rows.map((row) => [row.method, row.revision])).toEqual([
      ["sample", "a"],
      ["sample", "b"],
      ["publish", "b"],
      ["lookup", "c"],
      ["check", "c"],
    ]);
    const publication = rows.find((row) => row.method === "publish");
    const recovery = rows.find((row) => row.method === "lookup");
    expect(recovery?.id).toBe(publication?.id);
    expect(recovery?.pid).not.toBe(publication?.pid);
    expect(log.query("SELECT id,revision,artifact FROM mutations").all()).toEqual([
      { id: publication?.id, revision: "b", artifact: "NEW BUILD" },
    ]);
  },
  LIMIT_MS,
);
