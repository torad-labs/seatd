const MS_PER_SECOND = 1000;
/** The units an age is said in, each with how many of the one before it make one. */
const AGE_UNITS = [
  { suffix: "s", per: 60 },
  { suffix: "m", per: 60 },
  { suffix: "h", per: 24 },
  { suffix: "d", per: Number.POSITIVE_INFINITY },
] as const;

const CLOCK_DIGITS = 2;

/** How long from one time to a later one, in the largest whole unit: "12s", "3m", "2d". */
export function spanText(input: { readonly at: number; readonly now: number }): string {
  let amount = Math.max(0, Math.floor((input.now - input.at) / MS_PER_SECOND));
  for (const unit of AGE_UNITS) {
    if (amount < unit.per) {
      return `${amount}${unit.suffix}`;
    }
    amount = Math.floor(amount / unit.per);
  }
  return `${amount}d`;
}

/** How long ago a time was, in the largest whole unit: "12s ago", "3m ago", "2d ago". */
export function agoText(input: { readonly at: number; readonly now: number }): string {
  return `${spanText(input)} ago`;
}

/** A time of day on this machine's clock: "14:03:15". */
export function clockText(at: number): string {
  const time = new Date(at);
  return [time.getHours(), time.getMinutes(), time.getSeconds()]
    .map((part) => String(part).padStart(CLOCK_DIGITS, "0"))
    .join(":");
}
