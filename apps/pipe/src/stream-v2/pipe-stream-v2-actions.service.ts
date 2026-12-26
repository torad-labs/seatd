import type { PathLease } from "@seatd/host/path-lease.port";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { PipeControlCommand, PipeControlOutcome } from "@seatd/protocol/pipe-control-wire";
import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeActionFrameBody } from "@seatd/protocol/pipe-stream-v2.types";
import { keptOnFailure, recordedAs } from "../actions-v2/action-ledger.port.ts";
import { connectManagedActions } from "../actions-v2/managed-actions.service.ts";
import type { Registration } from "../actions-v2/managed-launch.service.ts";
import {
  actionJournal,
  launchJournal,
  writeActionOwnerToken,
} from "../adapters/host-files/pipe-action-ledger.adapter.ts";
import { writingFor } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import type { Insertion } from "../pipe/pipe-relay.types.ts";
import type { PipeRunDeps } from "../pipe/pipe-run.types.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";
import {
  type ControlExecutor,
  type LiveChild,
  type ManagedLine,
  type RelayInserter,
  StreamActionDriver,
} from "./pipe-stream-v2-action-driver.service.ts";

interface OpenManagedActionsOptions {
  readonly directory: string;
  readonly timer: PipeRunDeps["timer"];
  readonly parentPid?: number | null;
  readonly processes?: PipeRunDeps["processes"];
  readonly signals?: PipeRunDeps["signals"];
  readonly processEvents?: Promise<ProcessEvents | undefined> | undefined;
  readonly journal: PipeJournal;
  readonly seat?: string;
  readonly episode?: string;
  readonly isDriven?: boolean;
  readonly isManaged?: boolean;
  readonly launchKey?: string;
  readonly session?: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly pathLease: PathLease;
  now(): number;
  err(line: string): void;
}

type Receiver = ReturnType<typeof connectManagedActions>;

function actionBody(action: PipeAction, generation: number, catalogRev: number): PipeActionFrameBody {
  const { payload } = action;
  let args: JsonObject = { value: payload };
  if (isJsonObjectValue(payload)) {
    args = payload;
  }
  return {
    kind: "action",
    catalogRev,
    generation,
    actionId: action.id,
    sender: action.sender,
    action: action.kind,
    args,
    ...(action.targetEntity !== undefined && { entity: action.targetEntity.id }),
  };
}

/** Puts a receipt on record. Only a workflow has to stop when that fails: any other journal says itself what it lacks. */
function record(options: OpenManagedActionsOptions, receipt: ActionReceipt, admitted?: PipeAction): void {
  const { journal } = options;
  const { catalogRev } = journal.identity();
  const { generation, id, outcome } = receipt;
  const meta = { child: generation, at: options.now() };
  const mustKeep = (kept: ReturnType<PipeJournal["append"]>): void => {
    if (!kept.ok && options.isManaged === true) {
      throw new Error(kept.reason);
    }
  };
  if (admitted !== undefined) {
    mustKeep(journal.append(actionBody(admitted, generation, catalogRev), meta));
  }
  const result = journal.append(
    {
      kind: "outcome",
      catalogRev,
      generation,
      actionId: id,
      status: outcome,
      payload: { ...receipt },
      ...(receipt.detail !== undefined && { reason: receipt.detail }),
    },
    meta,
  );
  mustKeep(result);
}

// This launcher already owns the child. Register its actual start without
// invoking the external managedLaunch supervisor or claiming a daemon scope.
class StreamV2ManagedActions {
  readonly driver = new StreamActionDriver();
  readonly options: OpenManagedActionsOptions;
  readonly owner: string;
  readonly source: string;
  candidate: LiveChild | undefined;
  receiver: Receiver | undefined;
  registration: Registration | undefined;

  constructor(options: OpenManagedActionsOptions) {
    this.options = options;
    this.owner = options.seat ?? "host";
    this.source = options.journal.identity().source;
  }

  connect(registration: Registration): Receiver {
    const { options, driver, owner, source } = this;
    const { directory, cwd, argv, journal, pathLease } = options;
    let launches = launchJournal(directory, writingFor(options.isManaged === true));
    let ledger = actionJournal(directory, writingFor(options.isManaged === true));
    if (options.isManaged !== true) {
      const say = (error: Error): void =>
        options.err(`seatd-pipe: actions are no longer saved: ${error.message}`);
      launches = keptOnFailure(launches, say);
      ledger = keptOnFailure(ledger, say);
    }
    launches.commit(0, {
      request: {
        launchKey: options.launchKey ?? source,
        session: options.session ?? source,
        declaration: journal.identity().seat ?? "stream-v2",
        cwd,
        // Registration is a binding, never a restart recipe. Arguments may
        // contain credentials and must not be written to a private receipt.
        argv: [Bun.SHA256.hash(JSON.stringify(argv), "hex")],
        owner,
        ...(options.isManaged === true && { isDaemonKept: true }),
      },
      status: "registered",
      registration,
    });
    return connectManagedActions(directory, {
      lease: pathLease,
      launches,
      ledger: recordedAs(ledger, (action) => driver.recorded(action)),
      driver,
      canPublish(action: PipeAction, generation: number): boolean {
        // Admission is durable. Reserve room for the entire NDJSON envelope before committing it.
        return (
          driver.child !== undefined &&
          journal.canAdmitInput() &&
          encodePipeStreamV2Frame({
            ...actionBody(action, generation, journal.identity().catalogRev),
            v: 2,
            source,
            child: generation,
            seq: Number.MAX_SAFE_INTEGER,
            at: Number.MAX_SAFE_INTEGER,
          }).ok
        );
      },
      publish(receipt: ActionReceipt, admitted?: PipeAction): void {
        record(options, receipt, admitted && driver.recorded(admitted));
        driver.published(receipt);
      },
      fault(cause: unknown): void {
        journal.append(
          { kind: "gap", reason: "stream-incomplete", stream: "stdin", detail: String(cause) },
          { child: driver.generation, at: options.now() },
        );
      },
    });
  }

  attachChild(child: LiveChild, isCandidate = false): void {
    // A proposed switch may talk to Desktop before it accepts. It does not own the action socket yet.
    if (isCandidate) {
      this.candidate = child;
      return;
    }
    this.candidate = undefined;
    const { options, source, driver } = this;
    const { generation } = child;
    const registration = {
      source,
      generation,
      child: generation,
      episode: options.episode ?? source,
      scope: options.directory,
    };
    const isReplacement = this.registration !== undefined;
    if (this.receiver === undefined || this.registration === undefined) {
      this.receiver = this.connect(registration);
    } else {
      this.receiver.replaced(this.registration, registration);
    }
    this.registration = registration;
    driver.generation = generation;
    driver.child = child;
    this.saveToken(this.receiver.server.ownerToken, isReplacement);
    if (options.isDriven !== true) {
      this.ready(generation);
    }
  }

  /** A replacement cannot commit with its predecessor’s authority still published. */
  saveToken(token: string, isReplacement: boolean): void {
    const { directory, isManaged } = this.options;
    try {
      writeActionOwnerToken(directory, token, writingFor(this.options.isManaged === true));
    } catch (error: unknown) {
      if (isReplacement || isManaged === true || !(error instanceof Error)) {
        throw error;
      }
      this.options.err(`seatd-pipe: the action token was not saved: ${error.message}`);
    }
  }

  commitCandidate(generation: number): void {
    if (this.candidate?.generation === generation) {
      this.attachChild(this.candidate);
    }
  }

  ready(generation: number): void {
    const { registration, receiver, options } = this;
    if (
      registration?.generation !== generation ||
      receiver === undefined ||
      this.driver.child === undefined ||
      !options.journal.canAdmitInput()
    ) {
      return;
    }
    options.journal.updateIdentity({ driverGeneration: generation, episode: registration.episode });
    receiver.ready(registration);
  }

  detachChild(generation: number): void {
    if (this.candidate?.generation === generation) {
      this.candidate = undefined;
    }
    if (this.driver.generation === generation) {
      this.driver.child = undefined;
    }
  }

  bindRelayInsert(insert: RelayInserter, isIdle?: () => boolean): void {
    this.driver.isRelayIdle = isIdle;
    this.driver.insert = insert;
  }

  destination(): { owner: string; source: string; token: string; daemon: Receiver["daemon"] } {
    if (this.receiver === undefined) {
      throw new Error("no registered child");
    }
    return {
      owner: this.owner,
      source: this.source,
      token: this.receiver.server.ownerToken,
      daemon: this.receiver.daemon,
    };
  }

  putDaemonLine(input: ManagedLine): Promise<Insertion> {
    return this.driver.line(input, () => this.destination());
  }

  runDaemonControl(command: PipeControlCommand, runner: ControlExecutor): Promise<PipeControlOutcome> {
    return this.driver.control(command, runner, this.destination());
  }

  close(): void {
    try {
      if (this.registration !== undefined) {
        this.receiver?.exited(this.registration);
      }
    } finally {
      for (const pending of this.driver.pending.values()) {
        pending.finish({ error: "unavailable" });
      }
      this.receiver?.[Symbol.dispose]();
    }
  }
}

function withManagedActions(deps: PipeRunDeps, actions: StreamV2ManagedActions): PipeRunDeps {
  return {
    ...deps,
    namePipeSource(seat: string): void {
      actions.options.journal.updateIdentity({ seat });
    },
    bindManagedRelay: actions.bindRelayInsert.bind(actions),
    putManagedLine: actions.putDaemonLine.bind(actions),
    runManagedControl: actions.runDaemonControl.bind(actions),
  };
}

export { StreamV2ManagedActions, withManagedActions };
