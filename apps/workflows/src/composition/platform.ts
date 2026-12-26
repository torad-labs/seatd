import type { ConfinementBackend } from "@seatd/host/confinement.port";
import { createDarwinConfinement } from "@seatd/host/darwin/confinement.adapter";
import { watchDarwinFile } from "@seatd/host/darwin/file-events.adapter";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { darwinPeerInspector } from "@seatd/host/darwin/socket-peer.adapter";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import { createLinuxConfinement } from "@seatd/host/linux/confinement.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { linuxPeerInspector } from "@seatd/host/linux/socket-peer.adapter";
import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { InspectPeer } from "@seatd/host/socket-peer.port";
import { subscribeEndpoint } from "../adapters/host-files/endpoint-watch.adapter.ts";
import { observePath } from "../adapters/host-files/observation.adapter.ts";

function platformLease(): PathLease {
  if (process.platform === "darwin") {
    return createFlockPathLease();
  }
  if (process.platform === "linux") {
    return createAbstractPathLease({ prefix: "seatd-workflows-" });
  }
  throw new Error("workflow coordinator requires Linux or macOS");
}

function acquire(root: string): HeldPathLease {
  const lease = platformLease();
  const path = `${root}/workflows.writer`;
  let held = lease.take(path);
  if (!held.ok && held.error.reason === "absent") {
    held = lease.begin(path);
  }
  if (!held.ok) {
    throw new Error(`cannot acquire workflow writer: ${held.error.reason}`);
  }
  return held.value;
}

function stopHost(child: Bun.Subprocess): void {
  let createFacts = createLinuxProcessFacts;
  if (process.platform === "darwin") {
    createFacts = createDarwinProcessFacts;
  }
  const signals = createProcessSignals({ facts: createFacts() });
  const isReaped = child.exitCode !== null || child.signalCode !== null;
  const leader = { kind: "child", isReaped } as const;
  const delivered = signals.signalGroup({ pgid: child.pid, leader }, "SIGKILL");
  if (delivered === "refused" || delivered === "unknown") {
    if (!isReaped) {
      child.kill("SIGKILL");
    }
    throw new Error(`workflow host group termination ${delivered}`);
  }
}

export { acquire, stopHost };

export function controlInspector(): InspectPeer {
  if (process.platform === "darwin") {
    return darwinPeerInspector(createDarwinProcessFacts());
  }
  return linuxPeerInspector(createLinuxProcessFacts());
}

export function watchEndpoint(path: string, changed: (error?: unknown) => void): () => void {
  if (process.platform === "darwin") {
    return subscribeEndpoint(path, {
      changed,
      listen(name: string, notify: (error?: unknown) => void): () => void {
        using resources = new DisposableStack();
        const fd = observePath(name, resources);
        resources.defer(watchDarwinFile(fd, notify));
        const active = resources.move();
        return (): void => active.dispose();
      },
    });
  }
  return subscribeEndpoint(path, { changed });
}

/** Platform-native K3 OS confinement backend (Linux bwrap/unshare, macOS sandbox-exec). */
export function confinementBackend(): ConfinementBackend {
  if (process.platform === "darwin") {
    return createDarwinConfinement();
  }
  return createLinuxConfinement();
}
