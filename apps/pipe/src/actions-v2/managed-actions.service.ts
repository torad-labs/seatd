import type { PathLease } from "@seatd/host/path-lease.port";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import { actionJournal, launchJournal } from "../adapters/host-files/pipe-action-ledger.adapter.ts";
import { openActionSocket } from "../adapters/host-files/pipe-action-socket.adapter.ts";
import type { ActionLedger } from "./action-ledger.port.ts";
import type { ActionPorts, ActionReply, DaemonBridge } from "./action-server.port.ts";
import { ActionServer } from "./action-server.service.ts";
import { type Registration, reportLaunch, sameRegistration } from "./managed-launch.service.ts";

interface ManagedActions extends Disposable {
  readonly path: string;
  readonly server: ActionServer;
  readonly daemon: DaemonBridge;
  ready(identity: Registration): void;
  exited(identity: Registration): void;
  replaced(previous: Registration, registration: Registration): void;
}

function lifecycle(
  launches: ReturnType<typeof launchJournal>,
  server: ActionServer,
): Pick<ManagedActions, "replaced" | "ready" | "exited"> {
  return {
    replaced(previous: Registration, registration: Registration): void {
      const receipt = reportLaunch(launches, { kind: "replaced", previous, registration });
      if (sameRegistration(receipt.registration, registration)) {
        server.replace(registration);
      }
    },
    ready(identity: Registration): void {
      if (!sameRegistration(launches.load()?.value.registration, identity)) {
        return;
      }
      const { episode, generation } = identity;
      const receipt = reportLaunch(launches, { kind: "ready", episode, generation });
      if (receipt.status === "ready" && receipt.registration?.episode === episode) {
        server.ready(identity);
      }
    },
    exited(identity: Registration): void {
      if (!sameRegistration(launches.load()?.value.registration, identity)) {
        return;
      }
      const { episode, generation } = identity;
      if (reportLaunch(launches, { kind: "exited", episode, generation }).status === "exited") {
        server.retire();
      }
    },
  };
}

function socketReply(
  receiver: ActionServer | undefined,
  value: JsonValue,
): ActionReply | { granted: string } {
  if (receiver === undefined) {
    return { error: "unavailable" };
  }
  if (
    isJsonObjectValue(value) &&
    typeof value.token === "string" &&
    value.grant !== undefined &&
    Object.keys(value).length === 2
  ) {
    const parsed = readPipeAction(value.grant);
    if (!parsed.ok) {
      return { error: "invalid" };
    }
    const granted = receiver.preapprove(value.token, parsed.value);
    if (granted === undefined) {
      return { error: "forbidden" };
    }
    return { granted };
  }
  return receiver.socket(value);
}

// The launcher holds the sole writer. Reconnecting the daemon only acquires
// the bridge. A socket peer presents its own grant, never the launcher token.
function connectManagedActions(
  directory: string,
  ports: Omit<ActionPorts, "journal"> & {
    readonly lease: PathLease;
    readonly launches?: ReturnType<typeof launchJournal>;
    readonly ledger?: ActionLedger;
  },
): ManagedActions {
  const launches = ports.launches ?? launchJournal(directory);
  let receiver: ActionServer | undefined;
  const socket = openActionSocket(directory, {
    lease: ports.lease,
    receive: (value: JsonValue): ActionReply | { granted: string } => socketReply(receiver, value),
    fault: ports.fault,
  });
  try {
    const launch = launches.load()?.value;
    if (launch?.registration === undefined) {
      throw new Error("no managed registration");
    }
    const server = new ActionServer(launch, {
      driver: ports.driver,
      journal: ports.ledger ?? actionJournal(directory),
      ...(ports.hasWork !== undefined && { hasWork: ports.hasWork.bind(ports) }),
      ...(ports.canPublish !== undefined && { canPublish: ports.canPublish.bind(ports) }),
      publish: ports.publish.bind(ports),
      fault: ports.fault.bind(ports),
    });
    receiver = server;
    return {
      path: socket.path,
      server,
      daemon: server.daemon,
      ...lifecycle(launches, server),
      [Symbol.dispose](): void {
        server.close();
        socket.close();
      },
    };
  } catch (error) {
    socket.close();
    throw error;
  }
}

export { connectManagedActions };
