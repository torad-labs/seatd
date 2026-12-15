/** A run's id on the wire: `seat_` and its episode, a positive whole number. */
const EPISODE_ID = /^seat_[1-9]\d*$/u;

/** Whether the value is a run's id, `seat_<episode>`, whose episode is a safe integer. */
export function isSeatEpisodeId(value: unknown): value is `seat_${number}` {
  return (
    typeof value === "string" &&
    EPISODE_ID.test(value) &&
    Number.isSafeInteger(Number(value.slice("seat_".length)))
  );
}
