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
import type { ProcessSignals } from "@seatd/host/process-signals.port";
import type { InspectPeer } from "@seatd/host/socket-peer.port";
import { subscribeEndpoint } from "../adapters/host-files/endpoint-watch.adapter.ts";
import { observePath } from "../adapters/host-files/observation.adapter.ts";
import { programPipe } from "../run/program-pipe.adapter.ts";

function platformLease(): PathLease {
  if (process.platform === "darwin") {
    return createFlockPathLease();
  }
  if (process.platform === "linux") {
    return createAbstractPathLease({ prefix: "seatd-workflows-" });
  }
  throw new Error("workflow coordinator requires Linux or macOS");
}

class WriterHeld extends Error {
  readonly stopCommand: string;
  constructor() {
    super("cannot acquire workflow writer: held");
    if (process.platform === "darwin") {
      this.stopCommand = "launchctl bootout gui/$(id -u)/ai.torad.seatd-workflows";
    } else {
      this.stopCommand = "systemctl --user disable --now seatd-workflows.service";
    }
  }
}

function acquire(root: string): HeldPathLease {
  const lease = platformLease();
  const path = `${root}/workflows.writer`;
  let held = lease.take(path);
  if (!held.ok && held.error.reason === "absent") {
    held = lease.begin(path);
  }
  if (!held.ok) {
    if (held.error.reason === "held") {
      throw new WriterHeld();
    }
    throw new Error(`cannot acquire workflow writer: ${held.error.reason}`);
  }
  return held.value;
}

let cachedSignals: ProcessSignals | undefined;

export { acquire, WriterHeld };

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

/** Platform-native K3 OS confinement backend (Linux bwrap/unshare, macOS sandbox-exec), started through the pipe. */
export function confinementBackend(root: string | undefined): ConfinementBackend {
  const launcher = programPipe(root);
  if (process.platform === "darwin") {
    return createDarwinConfinement({ launcher });
  }
  return createLinuxConfinement({ launcher });
}

/** Platform-native filesystem sandbox launcher used to wrap managed `seatd-pipe` endpoints. */
export function filesystemSandboxBackend():
  | { readonly backend: "linux-bwrap" | "darwin-sandbox-exec"; readonly executable: string }
  | undefined {
  if (process.platform === "darwin") {
    const sandboxExec = Bun.which("sandbox-exec") ?? Bun.which("/usr/bin/sandbox-exec");
    if (sandboxExec !== null) {
      return { backend: "darwin-sandbox-exec", executable: sandboxExec };
    }
    return undefined;
  }
  if (process.platform === "linux") {
    const bwrap = Bun.which("bwrap");
    if (bwrap !== null) {
      return { backend: "linux-bwrap", executable: bwrap };
    }
  }
  return undefined;
}

export function hostSignals(): ProcessSignals {
  if (cachedSignals === undefined) {
    if (process.platform === "darwin") {
      cachedSignals = createProcessSignals({ facts: createDarwinProcessFacts() });
    } else {
      cachedSignals = createProcessSignals({ facts: createLinuxProcessFacts() });
    }
  }
  return cachedSignals;
}
