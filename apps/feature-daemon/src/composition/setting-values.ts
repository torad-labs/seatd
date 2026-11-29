const WHOLE_NUMBER = /^[-+]?\d+$/u;

/** An operator timing knob, expressed as a whole number of milliseconds. */
export function numberSettingOf(
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly name: string; readonly fallback: number; readonly minimum?: number },
): number {
  const { name, fallback, minimum = 1 } = options;
  const raw = env[name]?.trim();
  if (raw === undefined || raw.length === 0) {
    return fallback;
  }
  const value = Number(raw);
  if (!(WHOLE_NUMBER.test(raw) && Number.isSafeInteger(value)) || value < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  }
  return value;
}
