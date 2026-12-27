import { describe } from "bun:test";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import { type DurabilityDaemons, FLOOD_CLAIM_KEYS, WITH_FLOOD_SEATS } from "./_durability-world.ts";
import { createMessagingWorld, type MessagingWorld } from "./_messaging-world.ts";
import { defineBaselineContract } from "./messaging-durability-baseline.contract.ts";
import { defineClaimsContract } from "./messaging-durability-claims.contract.ts";
import { defineModalContract } from "./messaging-durability-modal.contract.ts";
import { defineRestartContract } from "./messaging-durability-restart.contract.ts";
import { defineSessionContract } from "./messaging-durability-sessions.contract.ts";

/** The daemons the contract's parts boot, each over a fresh storage from `createStorage`. */
function daemonsOver(createStorage: () => OutboxStorage): DurabilityDaemons {
  return {
    boot: (seats: readonly string[] = ["builder-a"]): Promise<MessagingWorld> => {
      const storage = createStorage();
      return createMessagingWorld(seats, { openOutbox: () => storage.open() });
    },
    bootFlood: (): Promise<MessagingWorld> => {
      const storage = createStorage();
      return createMessagingWorld(WITH_FLOOD_SEATS, {
        openOutbox: () => storage.open(),
        maxClaimKeys: FLOOD_CLAIM_KEYS,
      });
    },
  };
}

/**
 * Where an outbox lives. `open` hands out a repository over that storage: the memory outbox answers its one
 * instance every time, SQLite a new handle on the same database, which is what a restarted daemon gets.
 */
export interface OutboxStorage {
  open(): DeliveryRepository;
}

/**
 * What the messaging service must show over any outbox that restarts with its daemon (docs/cli-reference.md
 * §4): the enqueue lands whole or not at all, a stopped daemon's rows are picked up and never pasted twice,
 * the modal window and the transcript claims outlive the daemon, and the baseline is the transcript as of
 * the send. Each daemon is the real seat, screen, submit and messaging services wired as the root wires
 * them; a restart is the next daemon on the same machine, over the same outbox and transcript files.
 */
export function runMessagingDurabilityContract(name: string, createStorage: () => OutboxStorage): void {
  describe(`${name} keeps the messaging durability contract`, () => {
    const daemons = daemonsOver(createStorage);
    defineBaselineContract(daemons);
    defineSessionContract(daemons);
    defineRestartContract(daemons);
    defineModalContract(daemons);
    defineClaimsContract(daemons);
  });
}
