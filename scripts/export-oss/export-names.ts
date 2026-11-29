// How the public export holds a name: by a key that keeps its bytes and gives them back, and by the text every rule
// is compared with. A name is git's bytes, which need not be UTF-8; its key holds one character a byte, whose code is
// the byte's value, so no two names a byte apart share a key. Its text is those bytes read as UTF-8.

/** Reads a name's bytes as UTF-8, a byte that is none as U+FFFD, never failing: the text every rule is compared with. */
const UTF8 = new TextDecoder("utf-8", Object.fromEntries([["fatal", false]]));
/** How many bytes a key is made of at a time, under the engine's limit on a call's arguments. */
const KEY_CHUNK = 8192;

/**
 * The key of a name's bytes: one character a byte, whose code is the byte's value, 0x80 to 0x9F among them. It is not
 * windows-1252, which TextDecoder's "latin1" is and which reads those bytes as other characters, so it gives back the
 * very bytes the name was made of.
 */
function keyOf(name: Uint8Array): string {
  let key = "";
  for (let at = 0; at < name.length; at += KEY_CHUNK) {
    key += String.fromCharCode(...name.subarray(at, at + KEY_CHUNK));
  }
  return key;
}

/** The bytes a key was made from: each of its characters is one byte, by its code. */
function nameOf(key: string): Uint8Array {
  return Uint8Array.from(key, (character) => character.charCodeAt(0));
}

/**
 * `text` in the form every comparison reads, NFC, so a rule and a name that spell the same text in other forms, NFD
 * or composed, compare as one. A rule is put in it when the markers file is loaded, and a text before it is matched.
 */
function canonical(text: string): string {
  return text.normalize("NFC");
}

/**
 * The forms of `text` a marker is looked for in: its canonical form, and NFKC, which reads a compatibility form, a
 * fullwidth letter or a ligature, as the plain letters. An exclusion and an allowance read the canonical form alone,
 * so no public file is excluded, or private one passed, by a lookalike.
 */
function markerForms(text: string): string[] {
  return [...new Set([canonical(text), text.normalize("NFKC")])];
}

/**
 * A key's text, the bytes it was made from read as UTF-8 and put in canonical form: what an exclusion, a marker and an
 * allowance are compared with. The key itself stays the bytes, for copying, hashing and identity.
 */
function textOf(key: string): string {
  return canonical(UTF8.decode(nameOf(key)));
}

export { canonical, keyOf, markerForms, nameOf, textOf };
