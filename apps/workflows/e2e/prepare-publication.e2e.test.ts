import { expect, test } from "bun:test";
import { compileProgram } from "@seatd/program/reactions";
import { prepare } from "../../../packages/gym/src/gym.ts";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";
import { accepted, fixture, LIMIT_MS, open } from "./_observer.ts";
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
  expect(dispatch.action).toBe("generate");
  return dispatch;
}

async function audited(daemon: PlainDaemon, receipt: Receipt, action = "answer"): Promise<Request> {
  const id = receipt.request.run;
  const audit = await accepted<Delivery>(daemon, { action, id, receipt });
  expect(audit.dispatch.action).toBe("audit");
  const report = await apply(daemon.place.home, audit.dispatch);
  expect(report.outcome).toBe("audited");
  const publication = await accepted<Delivery>(daemon, { action: "answer", id, receipt: report });
  expect(publication.dispatch.action).toBe("publish");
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

async function publishWith(child: WorkerProcess, request: Request): Promise<Receipt> {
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

function publisher(home: string, request: Request): Promise<Receipt> {
  return publishWith(launch(home, "publish"), request);
}

async function ready(cwd: string): Promise<WorkerProcess> {
  const gate = Promise.withResolvers<WorkerProcess>();
  const worker = Bun.spawn([process.execPath, NATIVE, "race"], {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ipc(message) {
      if (message === "ready") {
        gate.resolve(worker);
      }
    },
    onExit(_process, code) {
      gate.reject(new Error(`Publisher exited before release: ${code}`));
    },
  });
  return await gate.promise;
}

test(
  "a native crash after seal recovers the original bytes and publishes exactly one audited preparation",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home } = daemon.place;
    const id = "recovered";
    let request: Request;
    {
      using _first = open(daemon);
      request = await start(daemon, id);
      const child = launch(home, "crash");
      child.stdin.write(JSON.stringify(request));
      await child.stdin.end();
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(await new Response(child.stdout).text()).toBe("");
    }
    const before = await Bun.file(sealed(home, id)).text();
    const seal: { producer: Request; application: string; bytes: string } = JSON.parse(before);
    expect(seal.producer).toEqual(request);
    const published = Bun.file(`${home}/publication`);
    expect(await published.exists()).toBe(false);

    using _restarted = open(daemon);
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
    expect(await published.exists()).toBe(false);
    const first = await publisher(home, dispatch);
    expect(first.outcome).toBe("published");
    const committed = await published.text();
    const { native, manifest } = JSON.parse(committed);
    expect(native).toEqual({
      schema: "gym/receipt@1",
      phase: "prepare",
      batchId: "panel",
      invocationId: hash(JSON.stringify([id, dispatch.operation])),
      fingerprint: dispatch.fingerprint,
      disposition: "ready",
      cases: 2,
      manifest: {
        store: "local",
        key: hash(manifest),
        sha256: hash(manifest),
        bytes: new TextEncoder().encode(manifest).byteLength,
        schema: "gym/manifest@1",
      },
    });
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
    expect(await published.text()).toBe(committed);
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
    using _writer = open(daemon);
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

test(
  "two audited preparations racing for one publication leave only the winner certified",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    const { home } = daemon.place;
    using _writer = open(daemon);
    const contenders: Request[] = [];
    for (const id of ["left", "right"]) {
      const generated = await apply(home, await start(daemon, id));
      contenders.push(await audited(daemon, generated));
    }
    const jobs = await Promise.all(
      contenders.map(async (request) => ({ request, worker: await ready(home) })),
    );
    const receipts = await Promise.all(jobs.map(({ worker, request }) => publishWith(worker, request)));
    expect(receipts.map(({ outcome }) => outcome).sort()).toEqual(["published", "unpublished"]);
    const file = Bun.file(`${home}/publication`);
    const bytes = await file.text();
    const winner: { receipt: Receipt; manifest: string } = JSON.parse(bytes);
    expect(winner.receipt).toEqual(receipts.find(({ outcome }) => outcome === "published"));
    for (const receipt of receipts) {
      const id = receipt.request.run;
      const result = await accepted(daemon, { action: "answer", id, receipt });
      if (receipt.outcome === "published") {
        expect(result).toMatchObject({
          cut: { disposition: "success", proof: receipt.application, values: { manifest: hash(winner.manifest) } },
        });
        expect(await publisher(home, receipt.request)).toEqual(receipt);
      } else {
        expect(result).toMatchObject({ cut: { disposition: "failure" } });
        expect((await publisher(home, receipt.request)).outcome).toBe("unpublished");
      }
    }
    expect(await file.text()).toBe(bytes);
  },
  LIMIT_MS,
);
