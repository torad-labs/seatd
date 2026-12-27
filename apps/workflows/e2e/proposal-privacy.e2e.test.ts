import { expect, test } from "bun:test";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { buildProposal } from "./_curriculum-attachment.ts";

async function proposal(hidden: string): Promise<string> {
  await using resources = new AsyncDisposableStack();
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootPlainDaemon(place);
  resources.defer(() => daemon.close());
  const sealed = `${place.dir}/sealed`;
  await Bun.write(`${sealed}/exam.json`, hidden, { createPath: true });
  const socket = `${place.dir}/exam.sock`;
  const server = Bun.listen({
    unix: socket,
    socket: {
      data(connection: Bun.Socket): void {
        connection.end();
      },
    },
  });
  resources.defer(() => server.stop(true));
  using store = new WorkflowStore(`${place.root}/workflows.sqlite`);
  const operation = "same-public-input";
  const id = "author";
  const key = await buildProposal(
    {
      daemon,
      store,
      sealed,
      socket,
      unit: "same-lesson",
      operation,
      shouldReverse: false,
    },
    id,
  );
  const artifact = new Broker(store.db).boundArtifact(id, operation);
  if (!artifact || artifact.id !== key) {
    throw new Error("Missing bound proposal");
  }
  return artifact.content;
}

const TIMEOUT_MS = 60_000;

test(
  "changing only the sealed exam cannot change a confined author's proposal",
  async () => {
    const first = await proposal('{"private":["left"],"public":"continue"}');
    const second = await proposal('{"private":["right"],"public":"continue"}');
    expect(first).toBe(second);
    expect(first).not.toContain("left");
    expect(first).not.toContain("right");
  },
  TIMEOUT_MS,
);
