const SGR = {
  reset: 0,
  bold: 1,
  dim: 2,
  italic: 3,
  underline: 4,
  blink: 5,
  inverse: 7,
  strike: 9,
  normalIntensity: 22,
  normalItalic: 23,
  normalUnderline: 24,
  normalBlink: 25,
  normalInverse: 27,
  normalStrike: 29,
  foreground: 38,
  defaultForeground: 39,
  background: 48,
  defaultBackground: 49,
  overline: 53,
  normalOverline: 55,
  underlineColor: 58,
  defaultUnderlineColor: 59,
};
const COLOR = { rgb: 2, palette: 5, channels: 3, maximum: 255 };
const COLOR_AXES = new Set([SGR.foreground, SGR.background, SGR.underlineColor]);
const KNOWN_SGR = new Set(Object.values(SGR));
const COLOR_RANGES = {
  foreground: { first: 30, last: 37 },
  background: { first: 40, last: 47 },
  brightForeground: { first: 90, last: 97 },
  brightBackground: { first: 100, last: 107 },
};

function isKnown(value: number): boolean {
  return (
    KNOWN_SGR.has(value) ||
    Object.values(COLOR_RANGES).some(({ first, last }) => value >= first && value <= last)
  );
}

function colorLength(values: readonly number[], index: number): number | undefined {
  const mode = values[index + 1];
  let count = 1;
  if (mode === COLOR.rgb) {
    count = COLOR.channels;
  } else if (mode !== COLOR.palette) {
    return undefined;
  }
  const channels = values.slice(index + 2, index + 2 + count);
  if (
    channels.length !== count ||
    channels.some((channel) => !Number.isInteger(channel) || channel < 0 || channel > COLOR.maximum)
  ) {
    return undefined;
  }
  return count + 1;
}

/** Consume color payloads atomically: an RGB component of 2 is not a dim attribute. */
export function dimAfter(parameters: string, isDimBefore: boolean): boolean | undefined {
  let values = [SGR.reset];
  if (parameters !== "") {
    values = parameters.split(";").map(Number);
  }
  let dim = isDimBefore;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === undefined || !Number.isSafeInteger(value) || !isKnown(value)) {
      return undefined;
    }
    if (COLOR_AXES.has(value)) {
      const length = colorLength(values, i);
      if (length === undefined) {
        return undefined;
      }
      i += length;
    } else if (value === SGR.reset || value === SGR.normalIntensity) {
      dim = false;
    } else if (value === SGR.dim) {
      dim = true;
    }
  }
  return dim;
}
