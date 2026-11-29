import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import type { StoredTurnMessage, TurnInboxStage } from "./turn-inbox.types.ts";

type OpenTurn = Pick<StoredTurnMessage, "id" | "stage" | "seam">;

function hasEntered(stage: TurnInboxStage): boolean {
  return stage === "entered" || stage === "returned";
}

function isWaiting(row: OpenTurn): boolean {
  if (row.seam.kind === "terminal") {
    const { typingAt, enterAt, attempts } = row.seam;
    return (
      typingAt === undefined &&
      enterAt === undefined &&
      (row.stage === "waiting" || (row.stage === "entering" && attempts === 0))
    );
  }
  return row.stage === "waiting" && row.seam.phase === "waiting" && row.seam.write === "none";
}

function endedRunAnswer(row: OpenTurn, reason: string): InboxMessageAnswer {
  if (hasEntered(row.stage)) {
    return { id: row.id, receipt: "unconfirmed", reason };
  }
  if (isWaiting(row)) {
    return { id: row.id, receipt: "refused", reason };
  }
  return { id: row.id, receipt: "uncertain", reason };
}

function restartedAnswer(row: OpenTurn): InboxMessageAnswer {
  const detail = "seatd restarted";
  if (hasEntered(row.stage)) {
    return { id: row.id, receipt: "unconfirmed", reason: "watch-interrupted", detail };
  }
  return { id: row.id, receipt: "uncertain", reason: "write-unconfirmed", detail };
}

export { endedRunAnswer, isWaiting, restartedAnswer };
