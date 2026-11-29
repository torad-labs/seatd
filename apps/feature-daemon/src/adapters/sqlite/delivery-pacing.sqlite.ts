import type { Database } from "bun:sqlite";
import type { ChannelPacing } from "#features/messaging/delivery.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";

interface ChannelReceiptRow {
  readonly text: string;
  readonly at: number;
}

/** The two native-lane reads a channel preparation needs for one recipient. */
export function createChannelPacingQuery(database: Database): (recipient: SeatName) => ChannelPacing {
  const outstanding = database.query<{ readonly outstanding: number }, [string]>(
    "SELECT COUNT(*) AS outstanding FROM message_outbox WHERE recipient = ? AND delivery = 'channel' AND state = 'actuated'",
  );
  const latestReceipt = database.query<ChannelReceiptRow, [string]>(
    "SELECT text, updated_at AS at FROM message_outbox WHERE recipient = ? AND delivery = 'channel' AND state = 'confirmed' ORDER BY updated_at DESC, rowid DESC LIMIT 1",
  );
  return (recipient: SeatName): ChannelPacing => {
    const counted = outstanding.get(recipient);
    const receipt = latestReceipt.get(recipient);
    let pending = 0;
    if (counted !== null) {
      pending = counted.outstanding;
    }
    if (receipt === null) {
      return { outstanding: pending };
    }
    return { outstanding: pending, receipt };
  };
}
