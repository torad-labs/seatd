import { expect, test } from "bun:test";
import { compileProgram } from "@seatd/program/reactions";
import { prepare } from "../../../packages/gym/src/gym.ts";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";
import { writer } from "./_batch.ts";
import { accepted, fixture, LIMIT_MS } from "./_observer.ts";
import { apply, hash, NATIVE, sealed } from "./_prepare-native.ts";

interface Delivery {
  readonly dispatch: Request;
}

async function start(daemon: PlainDaemon, id: string): Promise<Request> {
  const lesson = prepare("panel", {
    source: "points.v1",
    generator: "pairs.v1",
    seed: id,
    split: "sample",
    timeoutMs: LIMIT_MS,
    endpoint: {
      template: {
        id: "pairs",
        cwd: daemon.place.home,
        argv: [process.execPath, NATIVE],
        workspace: "shared",
        adapter: "jsonl",
      },
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      actions: ["generate", "audit", "publish"],
      cleanupMs: 5000,
    },
  });
  // Use the host's external dispatch/answer boundary so the native owner can die before answering.
  const { endpoint: _endpoint, ...objective } = lesson.objective;
  const plan = compileProgram(lesson.source, objective);
  const command = { action: "run", id, subject: "panel", plan, objective };
  const { dispatch } = await accepted<Delivery>(daemon, command);
  if (dispatch.action !== "generate") {
    throw new Error("Expected generate");
  }
  return dispatch;
}

async function audited(daemon: PlainDaemon, receipt: Receipt, action = "answer"): Promise<Request> {
  const id = receipt.request.run;
  const audit = await accepted<Delivery>(daemon, { action, id, receipt });
  if (audit.dispatch.action !== "audit") {
    throw new Error("Expected audit");
  }
  const report = await apply(daemon.place.home, audit.dispatch);
  if (report.outcome !== "audited") {
    throw new Error("Expected audited");
  }
  const publication = await accepted<Delivery>(daemon, { action: "answer", id, receipt: report });
  if (publication.dispatch.action !== "publish") {
    throw new Error("Expected publish");
  }
  return publication.dispatch;
}

type WorkerProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

function launch(cwd: string, mode: string): WorkerProcess {
  return Bun.spawn([process.execPath, NATIVE, mode], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function publisher(home: string, request: Request): Promise<Receipt> {
  const child = launch(home, "publish");
  child.stdin.write(JSON.stringify(request));
  await child.stdin.end();
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`Publisher failed: ${err}`);
  }
  return JSON.parse(out);
}

async function crashAfterSeal(daemon: PlainDaemon, id: string): Promise<Request> {
  const { home } = daemon.place;
  using _first = writer(daemon.place.root);
  const request = await start(daemon, id);
  const child = launch(home, "crash");
  child.stdin.write(JSON.stringify(request));
  await child.stdin.end();
  await child.exited;
  if (child.signalCode !== "SIGKILL") {
    throw new Error("Native owner survived seal");
  }
  if ((await new Response(child.stdout).text()) !== "") {
    throw new Error("Owner replied before dying");
  }
  return request;
}

test(
  "a native crash after seal recovers the original bytes and publishes exactly one audited preparation",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home } = daemon.place;
    const id = "recovered";
    const request = await crashAfterSeal(daemon, id);
    const before = await Bun.file(sealed(home, id)).text();
    const seal: { producer: Request; application: string; bytes: string } = JSON.parse(before);
    expect(seal.producer).toEqual(request);
    const publication = `${home}/publication`;
    expect(await Bun.file(publication).exists()).toBe(false);

    using _restarted = writer(daemon.place.root);
    const changed = request.payload.replace("points.v1", "points.v2");
    expect(changed).not.toBe(request.payload);
    const conflict = { ...request, payload: changed, fingerprint: hash(changed) };
    expect((await apply(home, conflict)).outcome).toBe("invalid");
    const recovered = await apply(home, request);
    expect(recovered).toMatchObject({
      application: seal.application,
      outcome: "sealed",
      fields: { digest: hash(seal.bytes) },
    });
    const dispatch = await audited(daemon, recovered, "recover");
    expect(await Bun.file(publication).exists()).toBe(false);
    const first = await publisher(home, dispatch);
    expect(first.outcome).toBe("published");
    const committed = await Bun.file(publication).text();
    const { manifest } = JSON.parse(committed);
    expect(await Bun.file(`${home}/${hash(manifest)}`).text()).toBe(manifest);
    expect(JSON.parse(manifest)).toMatchObject({
      producer: seal.application,
      digest: hash(seal.bytes),
      split: "sample",
      members: ["north", "south"],
    });
    expect(await publisher(home, dispatch)).toEqual(first);
    const payload = JSON.stringify({ ...JSON.parse(dispatch.payload), subject: "other" });
    expect((await publisher(home, { ...dispatch, payload, fingerprint: hash(payload) })).outcome).toBe(
      "unpublished",
    );
    const proof = {
      phase: "closed",
      disposition: "success",
      proof: first.application,
      values: { digest: hash(seal.bytes), manifest: hash(manifest) },
    };
    expect(await accepted(daemon, { action: "answer", id, receipt: first })).toMatchObject({ cut: proof });
    expect(await accepted(daemon, { action: "replay", id })).toMatchObject(proof);
    expect(await Bun.file(publication).text()).toBe(committed);
    expect(await Bun.file(sealed(home, id)).text()).toBe(before);
  },
  LIMIT_MS,
);

test(
  "corrupt sealed bytes fail the independent audit before publication",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home } = daemon.place;
    using _writer = writer(daemon.place.root);
    const id = "damaged";
    const receipt = await apply(home, await start(daemon, id));
    const { dispatch } = await accepted<Delivery>(daemon, { action: "answer", id, receipt });
    const path = sealed(home, id);
    const artifact = await Bun.file(path).json();
    await Bun.write(path, JSON.stringify({ ...artifact, bytes: "{}" }));
    const rejected = await apply(home, dispatch);
    expect(rejected.outcome).toBe("rejected");
    expect(await accepted(daemon, { action: "answer", id, receipt: rejected })).toMatchObject({
      cut: { phase: "closed", disposition: "failure" },
    });
    expect(await Bun.file(`${home}/publication`).exists()).toBe(false);
  },
  LIMIT_MS,
);
