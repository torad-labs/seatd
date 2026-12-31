import type { Endpoint } from "@seatd/program/reactions";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import { readFrames } from "../adapters/host-files/program-files.adapter.ts";
import { catalogOf } from "./endpoint-catalog.policy.ts";
import { Evidence } from "./endpoint-evidence.policy.ts";
import { changed, checkTime, type Limit } from "./endpoint-wait.adapter.ts";
import { command } from "./managed.adapter.ts";
import type { Receipt, Request } from "./reactions.policy.ts";

interface First {
  readonly frame: ReturnType<typeof catalogOf>;
  readonly offset: number;
  readonly endpoint?: Endpoint;
}

async function catalog(endpoint: Endpoint, launch: ManagedLaunch): Promise<First> {
  const [first] = await readFrames(launch.directory, 0);
  if (first?.frame.seq !== 1 || first.frame.source !== launch.source) {
    throw new Error("Missing endpoint catalog for this source");
  }
  return { frame: catalogOf(endpoint, first.frame), offset: first.offset, endpoint };
}

class Recording {
  readonly launch: ManagedLaunch;
  readonly evidence: Evidence;
  offset: number;
  seq = 1;
  closed: boolean;

  constructor(launch: ManagedLaunch, first: First, request: Request) {
    this.closed = false;
    this.launch = launch;
    this.offset = first.offset;
    if (first.endpoint === undefined) {
      this.evidence = new Evidence(request, launch.seat, first.frame);
    } else {
      this.evidence = new Evidence(request, launch.seat, {
        catalog: first.frame,
        endpoint: first.endpoint,
      });
    }
  }

  observe(frame: PipeStreamV2Frame): void {
    if (
      this.closed ||
      frame.seq !== this.seq + 1 ||
      frame.source !== this.launch.source ||
      frame.kind === "gap" ||
      frame.kind === "catalog"
    ) {
      throw new Error("Discontinuous endpoint recording");
    }
    this.seq = frame.seq;
    this.closed = frame.kind === "closed";
    if ("generation" in frame) {
      if (
        frame.child !== this.launch.child ||
        frame.generation !== this.launch.generation ||
        frame.catalogRev !== this.evidence.catalog.catalogRev
      ) {
        throw new Error("Endpoint recording changed child, generation or catalog");
      }
      this.evidence.observe(frame);
    }
  }

  async read(limit: Limit): Promise<void> {
    checkTime(limit);
    const batch = await readFrames(this.launch.directory, this.offset);
    if (batch.length === 0) {
      return;
    }
    for (const { frame, offset } of batch) {
      this.observe(frame);
      this.offset = offset;
    }
    await this.read(limit);
  }
}

async function reconcile(
  root: string,
  recording: Recording,
  limit: Limit,
  mode?: "recorded",
): Promise<Receipt | undefined> {
  const { evidence, launch } = recording;
  const result = await changed(launch.directory, limit, async () => {
    await recording.read(limit);
    const { receipt } = await command(
      root,
      { op: "lookup", launchKey: launch.launchKey, id: evidence.id },
      limit,
    );
    if (receipt === null) {
      return null;
    }
    const confirmed = evidence.confirmed(receipt);
    if (confirmed !== undefined || (mode !== "recorded" && !recording.closed)) {
      return confirmed;
    }
    return null;
  });
  return result ?? undefined;
}

export { catalog, Recording, reconcile };
