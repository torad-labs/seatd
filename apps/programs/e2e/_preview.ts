import type { CheckObjective } from "@seatd/program/reactions";
import { exchange } from "../src/control/_socket.ts";
import { fixture, type Item, plan, printerEndpoint } from "./_batch.ts";
import { ENTRY, type Provider } from "./_preview-provider.ts";

const SERVICE = { id: "proofs", revision: "ink2", capacity: 2 };
const LIMIT_MS = 60_000;

interface Host {
  readonly root: string;
  readonly home: string;
  readonly socket: string;
  readonly token: string;
}

async function setup(resources: AsyncDisposableStack): Promise<Host> {
  const daemon = await fixture(resources);
  const { root, home } = daemon.place;
  return { root, home, socket: `${root}/workflows.sock`, token: daemon.token };
}

function show(host: Host, id: string): Promise<unknown> {
  return exchange(host.socket, { token: host.token, action: "show", id });
}

function submit(
  host: Host,
  service: Provider,
  { id, slots, queue }: { id: string; slots: readonly Item[]; queue: number },
): Promise<unknown> {
  const objective: CheckObjective = {
    action: "typeset",
    timeoutMs: 25_000,
    endpoint: printerEndpoint(host.home, [ENTRY, service.unix], ["typeset"]),
  };
  const batch = {
    version: 1,
    capacity: slots.length,
    maxActions: slots.length,
    slots,
    service: { ...SERVICE, queue },
  };
  return exchange(host.socket, {
    token: host.token,
    action: "batch",
    id,
    plan: plan("preview", objective),
    objective,
    batch,
  });
}

export type { Host };
export { LIMIT_MS, SERVICE, setup, show, submit };
