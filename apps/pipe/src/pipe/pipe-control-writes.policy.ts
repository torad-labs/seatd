import type {
  PipeLocalSetEffortCommand,
  PipeLocalSetModelCommand,
  PipeStopTaskCommand,
} from "@seatd/protocol/pipe-control-wire";

/*
 * What a control command written in `seatd-pipe` alone sends the program, and what its reply says: `label` is the
 * request's subtype, which is how a refusal names what was not sent, `request` is the request body as Desktop would
 * have sent it, and `note`, on a setting, says the change lives in this launcher only, so whatever Desktop next pushes
 * reverts it.
 */

const PIPE_FALLBACK_NOTE =
  "Switched in seatd-pipe only (this launcher did not offer Desktop model control); Desktop's chip and a Desktop process restart will revert to Desktop's stored model.";
const PIPE_EFFORT_FALLBACK_NOTE =
  "Set in seatd-pipe only (this launcher did not offer Desktop effort control); Desktop's own thinking-level setting and a Desktop process restart will revert to the level Desktop keeps.";

/** One control request the launcher writes for itself. */
interface LocalWrite {
  readonly id: string;
  readonly label: string;
  /** How a request that never went says the seat is as it was. */
  readonly unchanged: string;
  /** How one that went unanswered says it may yet happen. */
  readonly may: string;
  /**
   * Whether it may have happened, or still happen, once the program asked has stopped without answering. A setting
   * cannot: it was that program's own, and a replacement is given only the settings a program accepted.
   */
  readonly canOutliveProgram: boolean;
  /** The launcher itself may hold it, until what the program still runs has ended. */
  readonly isModelChange?: true;
  readonly request: Readonly<Record<string, unknown>>;
  readonly note?: string;
}

function setModelWrite(command: PipeLocalSetModelCommand): LocalWrite {
  return {
    id: command.id,
    label: "set_model",
    unchanged: "the model is unchanged",
    may: "; the switch may still take effect",
    canOutliveProgram: false,
    isModelChange: true,
    request: { subtype: "set_model", model: command.model },
    note: PIPE_FALLBACK_NOTE,
  };
}

function setEffortWrite(command: PipeLocalSetEffortCommand): LocalWrite {
  return {
    id: command.id,
    label: "apply_flag_settings",
    unchanged: "the effort is unchanged",
    may: "; the change may still take effect",
    canOutliveProgram: false,
    request: { subtype: "apply_flag_settings", settings: { effortLevel: command.effort } },
    note: PIPE_EFFORT_FALLBACK_NOTE,
  };
}

/** Desktop's own request to stop one background task, which every program the launcher runs takes from it. */
function stopTaskWrite(command: PipeStopTaskCommand): LocalWrite {
  return {
    id: command.id,
    label: "stop_task",
    unchanged: "the task goes on",
    may: "; the task may still stop",
    canOutliveProgram: true,
    request: { subtype: "stop_task", ...Object.fromEntries([["task_id", command.task]]) },
  };
}

export type { LocalWrite };
export { PIPE_EFFORT_FALLBACK_NOTE, PIPE_FALLBACK_NOTE, setEffortWrite, setModelWrite, stopTaskWrite };
