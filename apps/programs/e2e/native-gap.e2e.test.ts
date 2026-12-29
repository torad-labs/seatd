import { expect, test } from "bun:test";
import { cli, finished, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

async function waiting(resources: AsyncDisposableStack): ReturnType<typeof isolated> {
  const session = await isolated(resources);
  const { place } = session.daemon;
  const path = `${place.home}/reader.ts`;
  await Bun.write(
    path,
    `
import {cap,on,program,stop} from "@seatd/program";
const feed=cap.stream("jobs",{source:"daemon-events",events:["spawned"]});
const job=cap.program("consumer",{cmd:["cat"],cwd:${JSON.stringify(place.home)},actions:{
  consume:{input:{},outcomes:{Consumed:{},Failed:{}}}
}});
export default program({name:"watch",caps:[feed,job],requires:[
  {id:"started",event:"spawned",producer:"jobs",generation:1,after:[]}
],rules:[
  on({when:"program.started",requests:[job.actions.consume]},()=>job.actions.consume({})),
  on({when:"Consumed",stops:["success"]},()=>stop("success")),
  on({when:"Failed",stops:["failure"]},()=>stop("failure"))
]});`,
  );
  await cli(place, "run", path, "watch", "--id", "reader");
  return session;
}

test(
  "a daemon subscription restart without the required event never licenses a dispatch",
  async () => {
    await using resources = new AsyncDisposableStack();
    const session = await waiting(resources);
    const idle = await snapshot(session.daemon, "reader");
    expect(idle.cut).toMatchObject({ phase: "waiting", frontier: { mailbox: [], consumed: [] } });
    const daemon = await session.restart();
    const final = await finished(daemon, "reader");
    expect(await cli(daemon.place, "replay", "reader")).toMatchObject({ disposition: final.cut.disposition });
    expect(final.history.entries.filter((row) => row.input.kind === "dispatch")).toHaveLength(0);
    expect(final.cut).toMatchObject({
      disposition: "invalidated",
      invalidated: "withdrawn",
      frontier: { mailbox: [], consumed: [] },
    });
    expect(final.history.entries.map((row) => row.input)).toContainEqual(
      expect.objectContaining({
        kind: "invalidate",
        gap: expect.stringContaining("subscription restarted"),
      }),
    );
  },
  LIMIT_MS,
);

test(
  "a real spawned event satisfies the requirement and licenses one dispatch",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await waiting(resources);
    const idle = await snapshot(daemon, "reader");
    expect(idle.cut).toMatchObject({ phase: "waiting", frontier: { mailbox: [], consumed: [] } });
    const started = await daemon.host.spawn({ seat: "actual", provider: "cat", workDir: daemon.place.home });
    expect(started.ok).toBe(true);
    const final = await finished(daemon, "reader");
    expect(await cli(daemon.place, "replay", "reader")).toMatchObject({ disposition: final.cut.disposition });
    expect(final.history.entries.filter((row) => row.input.kind === "dispatch")).toHaveLength(1);
    expect(final.cut).toMatchObject({
      disposition: "success",
      frontier: { consumed: [{ fact: { id: "started", isPositive: true } }] },
    });
  },
  LIMIT_MS,
);
