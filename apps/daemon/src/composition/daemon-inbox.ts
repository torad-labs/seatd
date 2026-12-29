import { darwinPeerInspector } from "@seatd/host/darwin/socket-peer.adapter";
import { linuxPeerInspector } from "@seatd/host/linux/socket-peer.adapter";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { createInboxFolder } from "#adapters/host-files/inbox-folder.adapter.ts";
import { createPidControl } from "#adapters/process-signals/pid-control.adapter.ts";
import { createUnixSocketListener } from "#adapters/unix-socket/socket-listener.adapter.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { InboxFolder } from "#features/messaging/inbox-folder.port.ts";
import type { InboxConnectionHandler, InboxListener } from "#features/messaging/inbox-listener.port.ts";
import { createInboxRuntime, type InboxRuntime } from "#features/messaging/inbox-runtime.service.ts";
import type { InboxRun, InboxSeat, InboxSeats } from "#features/messaging/inbox-seats.port.ts";
import type { TranscriptPort } from "#features/messaging/transcript.port.ts";
import type { SeatService, SeatSummary } from "#features/seats/seat.service.ts";
import { isLeaderThere } from "#features/seats/seat-pipe-leader.service.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { err, ok } from "#kernel/result.ts";
import {
  parseSeatName,
  SEAT_NAME_MAX_BYTES,
  type SeatName,
  seatNameByteLength,
  seatNameRoomNotice,
} from "#kernel/seat-name.ts";
import { isScopedPeer, senderPeer } from "#server/launch-lineage.service.ts";
import type { Transport } from "#server/socket-listener.port.ts";
import { type DaemonSlot, isDaemonReady, type RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { inputWatcher, type SeatsGraph } from "./daemon-seats.ts";
import { createPipeSessionBridge } from "./pipe-session-bridge.ts";
import { createTurnEntryBridge } from "./turn-entry-bridge.ts";

/*
 * Pure composition wiring for the Turn Inbox: adapts Unix sockets, `<root>/inbox` filesystem, `TurnEntry`,
 * and pipe sessions into `createInboxRuntime` from `#features/messaging/inbox-runtime.service.ts`.
 */

interface InboxWiringDeps {
  readonly config: DaemonConfig;
  readonly base: RootBase;
  readonly seatsGraph: SeatsGraph;
  readonly daemon: DaemonSlot;
  readonly bootId: string | undefined;
  readonly transcripts: Pick<TranscriptPort, "locate">;
  readonly inboxListener?: InboxListener | undefined;
  readonly inboxFolder?: InboxFolder | undefined;
}

type Bound = Awaited<ReturnType<InboxListener["listen"]>>;

function takesTurns(
  seats: SeatService,
  harnessOf: (seat: SeatName) => HarnessProfile | undefined,
  summary: { readonly seat: SeatName; readonly isPipe: boolean },
): boolean {
  const harness = harnessOf(summary.seat);
  if (summary.isPipe) {
    return harness?.pipeInbox !== undefined;
  }
  return harness?.inputBox !== undefined && !seats.isShellSeat(summary.seat);
}

function inboxNamesOf(summary: SeatSummary, nameMaxBytes: number): readonly SeatName[] {
  const names: SeatName[] = [summary.seat, summary.name];
  if (summary.id !== undefined) {
    const parsed = parseSeatName(summary.id);
    if (parsed.ok && seatNameByteLength(parsed.value) <= nameMaxBytes) {
      names.push(parsed.value);
    }
  }
  return [...new Set(names)];
}

function inboxSeatsOf(deps: InboxWiringDeps): InboxSeats {
  const {
    base,
    config,
    seatsGraph: { seats, harnessOf },
  } = deps;
  const nameMaxBytes = config.seatLimits.nameMaxBytes ?? SEAT_NAME_MAX_BYTES;
  const bootId = deps.bootId ?? base.host.machine.bootId();
  const pids = createPidControl({ signals: createProcessSignals({ facts: base.host.facts }) });
  return {
    runOf: (seat: SeatName): number | undefined => {
      const summary = seats.summary(seat);
      if (summary?.hasExited === true) {
        return undefined;
      }
      return summary?.run;
    },
    // The rule the Done gate holds for `sendMessage`: a live run with a recorded Done takes no new message.
    isClosing: (seat: SeatName): boolean => {
      const episode = seats.liveRun(seat);
      return episode !== undefined && base.storage.results.get(episode) !== undefined;
    },
    // The rule the Done gate holds for `sendMessage`: the latest accepted input defines the run's current work, and
    // an inbox turn carries no work id.
    inputAccepted: (seat: SeatName): void => {
      const episode = seats.liveRun(seat);
      if (episode !== undefined) {
        base.storage.results.clearWork(episode);
      }
    },
    isPipeRunAlive: (run: InboxRun): Promise<boolean> => {
      const episode = base.storage.episodes.latestOf(run.seat);
      if (
        episode?.startedAt !== run.run ||
        (episode.terminal !== undefined && episode.terminal.reason !== "faultTruncated")
      ) {
        return Promise.resolve(false);
      }
      if (bootId !== undefined && episode.bootId !== undefined && episode.bootId !== bootId) {
        return Promise.resolve(false);
      }
      return isLeaderThere({ pids, membership: base.host.membership }, episode);
    },
    list: (): readonly InboxSeat[] =>
      seats.list().flatMap((summary): InboxSeat[] => {
        if (summary.hasExited || summary.pid === undefined || summary.run === undefined) {
          return [];
        }
        return [
          {
            key: summary.seat,
            run: summary.run,
            names: inboxNamesOf(summary, nameMaxBytes),
            canTakeTurns: takesTurns(seats, harnessOf, summary),
            isPipe: summary.isPipe,
          },
        ];
      }),
  };
}

function defaultInboxListener(base: RootBase): InboxListener {
  const { facts, platform, machine } = base.host;
  const control = { facts, bindings: base.storage.launchers, ids: base.ids, boot: machine.bootId() ?? null };
  const listener = createUnixSocketListener({
    inspect: { linux: linuxPeerInspector, darwin: darwinPeerInspector }[platform](facts),
  });
  return {
    listen: async (path: string, handler: InboxConnectionHandler): Promise<Bound> => {
      const socketPath = parseAbsolutePath(path);
      if (!socketPath.ok) {
        return err({ path, detail: "the inbox socket path is not absolute" });
      }
      const bound = await listener.listen({
        socketPath: socketPath.value,
        handler: {
          opened: (transport: Transport) => {
            const hooks = handler.opened({ ...transport, senderPeer: () => senderPeer(control, transport) });
            if (isScopedPeer(control, transport)) {
              transport.destroy();
            }
            return hooks;
          },
        },
      });
      if (!bound.ok) {
        return err({ path, detail: bound.error.reason });
      }
      return ok({ stop: (): Promise<void> => bound.value.stop() });
    },
  };
}

function buildInbox(deps: InboxWiringDeps): InboxRuntime {
  const { config, base, seatsGraph, daemon, transcripts } = deps;
  // Said once, where the daemon starts: a root that long shows otherwise only as a refused spawn.
  const room = seatNameRoomNotice(
    new TextEncoder().encode(config.rootDir).byteLength,
    config.seatLimits.nameMaxBytes,
  );
  if (room !== undefined) {
    base.logger.warn(room);
  }
  return createInboxRuntime({
    seats: inboxSeatsOf(deps),
    watchInput: inputWatcher(seatsGraph),
    changes: (changed: () => void) =>
      seatsGraph.seatChanges.subscribe((fact) => {
        if (fact.kind !== "screen") {
          changed();
        }
      }),
    listener: deps.inboxListener ?? defaultInboxListener(base),
    folder: deps.inboxFolder ?? createInboxFolder({ root: config.rootDir }),
    entry: createTurnEntryBridge({
      seats: seatsGraph.seats,
      screens: seatsGraph.screens,
      harnessOf: seatsGraph.harnessOf,
      seatInput: seatsGraph.seatInput,
      clock: base.clock,
      limits: config.submitLimits,
    }),
    pipeSession: createPipeSessionBridge({
      seats: seatsGraph.seats,
      harnessOf: seatsGraph.harnessOf,
      transcripts,
      newId: (): string => base.ids.uuid(),
    }),
    inbox: base.storage.turnInbox,
    ids: base.ids,
    sha256: (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    clock: base.clock,
    logger: base.logger,
    isReady: (): boolean => isDaemonReady(daemon),
  });
}

export { buildInbox };
