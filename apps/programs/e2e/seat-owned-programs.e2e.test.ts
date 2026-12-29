import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { waitForRelease } from "./_batch-peer.ts";
import { CLI, cli, invoke, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

/**
 * A seat drives a program root as the host does, with its own token: it starts a program, inspects it, answers its
 * menu and stops it. A run names the seat that started it and every seat that changed it. A seat a program started
 * keeps to the runs it starts itself. Each command is the real `seatd`, with the seat's token in its environment as
 * every seat has it.
 */

const attended = `
import { cap, choose, on, program, stop } from "@seatd/program";
const echo=cap.program("echo",{cmd:["cat"],io:"stdio",actions:{read:{input:{},outcomes:{Ready:{},Failed:{}}}}});
export default program({name:"decision",mode:"attended",limit:2,caps:[echo],rules:[
  on({when:"program.started",requests:[echo.actions.read]},()=>echo.actions.read({})),
  on({when:"Ready",chooses:["answer"],stops:["success","failure"]},()=>choose("answer",{
    context:[],options:{accept:stop("success"),reject:stop("failure")}
  })),
  on({when:"Failed",stops:["failure"]},()=>stop("failure"))
]});`;

const START = ["run", "--program", "decision.ts", "--id"];
/** A token of the right shape that no daemon minted. */
const TOKEN_HEX_LENGTH = 64;
const UNKNOWN_TOKEN = "0".repeat(TOKEN_HEX_LENGTH);

/** A live seat of `host`: its name, its episode and the environment its own commands run with. */
async function seatOf(
  host: SeatdClient,
  seat: string,
): Promise<{ episode: string | undefined; env: Record<string, string> }> {
  const spawned = await host.spawn({ seat, provider: "sh" });
  if (!spawned.ok) {
    throw new Error(`spawn ${seat}: ${spawned.error.reason}`);
  }
  const { token, episode } = spawned.value;
  return { episode, env: { [SEATD_VARIABLE.seatToken.current]: token } };
}

test(
  "a seat starts a program, inspects it, answers it and stops it, and is named as its starter",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { host, place } = daemon;
    await Bun.write(`${place.home}/decision.ts`, attended);
    const worker = await seatOf(host, "worker");
    const startedBy = { seat: "worker", episode: worker.episode };

    expect(await invoke(place, worker.env, [...START, "mine"])).toMatchObject({ status: "parked" });
    expect(await invoke(place, worker.env, ["inspect", "mine"])).toMatchObject({ startedBy });
    expect(await invoke(place, worker.env, ["choose", "mine"])).toMatchObject({
      run: "mine",
      options: ["accept", "reject"],
    });
    // The same start again is the same run, still the seat's.
    expect(await invoke(place, worker.env, [...START, "mine"])).toMatchObject({ status: "parked" });
    expect(await cli(place, "inspect", "mine")).toMatchObject({ startedBy });

    await invoke(place, worker.env, ["stop", "mine"]);
    expect((await snapshot(daemon, "mine")).cut).toMatchObject({
      phase: "closed",
      disposition: "invalidated",
    });
    // The run says who started it and who stopped it. Reading it and its menu left no record; the repeated start
    // is one entry, counted twice.
    const inspected = await invoke(place, worker.env, ["inspect", "mine"]);
    expect(inspected).toMatchObject({
      startedBy,
      seatActions: [
        { action: "run", ...startedBy, times: 2 },
        { action: "cancel", ...startedBy, times: 1 },
      ],
    });
    expect(inspected).toHaveProperty("seatActions.length", 2);
  },
  LIMIT_MS,
);

test(
  "a seat drives a run the host or another seat started, and a start on it changes no starter",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { host, place } = daemon;
    await Bun.write(`${place.home}/decision.ts`, attended);
    const worker = await seatOf(host, "worker");
    const peer = await seatOf(host, "peer");
    await cli(place, ...START, "hosts");
    await invoke(place, worker.env, [...START, "mine"]);

    expect(await invoke(place, worker.env, ["choose", "hosts"])).toMatchObject({ run: "hosts" });
    expect(await invoke(place, peer.env, ["choose", "mine"])).toMatchObject({ run: "mine" });
    // A start on a run that is there is that run again: it names no new starter.
    expect(await invoke(place, worker.env, [...START, "hosts"])).toMatchObject({ status: "parked" });
    expect(await invoke(place, peer.env, [...START, "mine"])).toMatchObject({ status: "parked" });
    // The host's run has no starter, and names the seat that sent it a start. What the host did is not recorded.
    const hosts = await invoke(place, worker.env, ["inspect", "hosts"]);
    expect(hosts).not.toHaveProperty("startedBy");
    expect(hosts).toMatchObject({
      seatActions: [{ action: "run", seat: "worker", episode: worker.episode, times: 1 }],
    });
    expect(hosts).toHaveProperty("seatActions.length", 1);
    // A run one seat started and another stopped names both.
    await invoke(place, peer.env, ["stop", "mine"]);
    expect(await invoke(place, peer.env, ["inspect", "mine"])).toMatchObject({
      startedBy: { seat: "worker", episode: worker.episode },
      seatActions: [
        { action: "run", seat: "worker", episode: worker.episode },
        { action: "run", seat: "peer", episode: peer.episode },
        { action: "cancel", seat: "peer", episode: peer.episode, times: 1 },
      ],
    });
    expect(await invoke(place, peer.env, ["ps"])).toMatchObject({
      result: { programs: ["hosts", "mine"] },
    });
  },
  LIMIT_MS,
);

test(
  "a role's token sent bare is still held to listing and stopping, and is named starter of nothing",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    await Bun.write(`${place.home}/decision.ts`, attended);
    const token = (await Bun.file(`${place.root}/operator.token`).text()).trim();
    const role = { [SEATD_VARIABLE.seatToken.current]: token };
    await cli(place, ...START, "hosts");

    await expect(invoke(place, role, ["inspect", "hosts"])).rejects.toThrow("unknown live seat token");
    await expect(invoke(place, role, [...START, "theirs"])).rejects.toThrow("unknown live seat token");
    expect(await invoke(place, role, ["ps"])).toMatchObject({ result: { programs: ["hosts"] } });
    // What it may do goes through, and leaves no seat's name on a run: it is no seat.
    await invoke(place, role, ["run", "--id", "plain", "--", "cat"]);
    await invoke(place, role, ["stop", "hosts"]);
    expect((await snapshot(daemon, "hosts")).cut).toMatchObject({
      phase: "closed",
      disposition: "invalidated",
    });
    const inspected = await Promise.all(["hosts", "plain"].map((run) => cli(place, "inspect", run)));
    for (const run of inspected) {
      expect(run).not.toHaveProperty("startedBy");
      expect(run).not.toHaveProperty("seatActions");
    }
  },
  LIMIT_MS,
);

test(
  "a program's own seat drives the run it starts itself, and is refused the run that started it and the host's",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { host, place } = daemon;
    await Bun.write(`${place.home}/decision.ts`, attended);
    await cli(place, ...START, "hosts");
    // The plain command of `run -- argv` is a seat a program started. It sends each request as itself, with the
    // token in its own environment, and leaves what it was told in files.
    const seatd = [process.execPath, CLI, "--root", place.root, "--json"].join(" ");
    const script = [
      `${seatd} choose hosts > hosts.out 2> hosts.err`,
      `${seatd} inspect job > own.out 2> own.err`,
      `${seatd} run --program decision.ts --id child > child.out 2> child.err`,
      `${seatd} inspect child > inspect.out 2> inspect.err`,
      `${seatd} ps > ps.out 2> ps.err`,
      ": > told",
      "exec cat",
    ].join("\n");
    await host.runProgram({ id: "job", cwd: place.home, argv: ["/bin/sh", "-c", script] });
    await waitForRelease(place.home, "told");
    const said = (file: string): Promise<string> => Bun.file(`${place.home}/${file}`).text();
    /** Everything one request was told, on either stream. */
    const told = async (name: string): Promise<string> =>
      (await Promise.all([said(`${name}.out`), said(`${name}.err`)])).join("");

    expect(await told("hosts")).toContain(
      "Seat job was started by program run job, and run hosts was started by the host",
    );
    expect(await told("own")).toContain(
      "Seat job was started by program run job, and run job was started by the host",
    );
    expect(JSON.parse(await said("child.out"))).toMatchObject({ status: "parked" });
    expect(JSON.parse(await said("inspect.out"))).toMatchObject({ startedBy: { seat: "job" } });
    expect(JSON.parse(await said("ps.out"))).toMatchObject({
      result: { programs: ["hosts", "job", "child"] },
    });
    // The host's run was not answered by the seat it refused, and holds no seat's name.
    expect(await told("hosts")).not.toContain("options");
    expect(await cli(place, "inspect", "hosts")).not.toHaveProperty("seatActions");
    await host.stopProgram({ id: "job" });
  },
  LIMIT_MS,
);

test(
  "a live seat of one daemon reaches another root as that root's host; a token no daemon knows is refused there",
  async () => {
    await using resources = new AsyncDisposableStack();
    const own = await isolated(resources);
    const other = await isolated(resources);
    const worker = await seatOf(own.daemon.host, "worker");
    const { place } = other.daemon;
    await Bun.write(`${place.home}/decision.ts`, attended);
    // A seat's commands find its own daemon by themselves; `invoke` names the other root with --root.
    const ownRoot = { [SEATD_VARIABLE.root.current]: own.daemon.place.root };
    const seat = { ...worker.env, ...ownRoot };

    expect(await invoke(place, seat, ["whoami"])).toMatchObject({ result: { seat: "host" } });
    expect(await invoke(place, seat, [...START, "there"])).toMatchObject({ status: "parked" });
    const there = await invoke(place, seat, ["inspect", "there"]);
    expect(there).not.toHaveProperty("startedBy");
    expect(there).not.toHaveProperty("seatActions");
    // On its own root the same token is still the seat.
    expect(await invoke(own.daemon.place, seat, ["whoami"])).toMatchObject({
      result: { seat: "worker" },
    });

    const unknown = { [SEATD_VARIABLE.seatToken.current]: UNKNOWN_TOKEN, ...ownRoot };
    await expect(invoke(place, unknown, ["whoami"])).rejects.toThrow("PRINCIPAL_DENIED");
    await expect(invoke(place, unknown, [...START, "never"])).rejects.toThrow("unknown live seat token");
    expect(await cli(place, "ps")).toMatchObject({ result: { programs: ["there"] } });
    // On its own root a token its daemon does not know is refused too, never sent as the host.
    await expect(invoke(own.daemon.place, unknown, ["whoami"])).rejects.toThrow("PRINCIPAL_DENIED");
  },
  LIMIT_MS,
);
