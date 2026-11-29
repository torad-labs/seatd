// The credential the export's tests hide: an AWS access key ID made at random in each test, so that no file holds one.
//
// gitleaks passes over a key ID whose letters repeat enough to bring its entropy to 3 bits or under. Of 60,000 drawn
// freely from the alphabet, gitleaks 8.30.1 left 12 unreported, one in 5,000, and a test that hid such a key failed
// though the export was right. So the letters after the "AKIA" start all differ, and none is a letter of that start:
// the key's entropy is then 4.2 bits whatever is drawn, and gitleaks reports every one.

const START = "AKIA";
const ALPHABET_LENGTH = 26;
const CAPITAL_A = 0x41;
/** The base32 alphabet, as an AWS access key ID spells its letters: A to Z, then 2 to 7. */
const ALPHABET = `${String.fromCodePoint(...Array.from({ length: ALPHABET_LENGTH }, (_, at) => CAPITAL_A + at))}234567`;
/** How many letters follow the start. */
const KEY_LENGTH = 16;

/** A random AWS access key ID that gitleaks always reports. */
function awsKey(): string {
  const left = [...ALPHABET].filter((letter) => !START.includes(letter));
  const draws = crypto.getRandomValues(new Uint32Array(KEY_LENGTH));
  const letters = Array.from(draws, (draw) => left.splice(draw % left.length, 1).join(""));
  return `${START}${letters.join("")}`;
}

export { awsKey };
