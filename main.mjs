// Fast bulk IBAN checksum validator.
//
// Input : every "<id>.in" file in MAKEFUN_INPUT_DIR (fallback /input),
//         one IBAN per line. If that directory is unavailable, stdin is
//         processed as a single stream instead.
// Output: "<id>.out" in MAKEFUN_OUTPUT_DIR (fallback /output), one line
//         per input line: "<CC> VALID" / "<CC> INVALID", or "XX INVALID"
//         when the first two non-space characters are not ASCII letters.
//
// Method: a single byte-level pass over each file buffer, line by line,
// with no per-line string allocation. Lookup tables do all the work:
//
//   IDX[byte]            value 0-35 for alphanumerics (digits 0-9,
//                        letters 10-35, lowercase folded in), -1 for
//                        newline, -2 for space/CR (stripped), -3 other.
//   PAIR[(b1<<8)|b2]     for two alphanumeric bytes: va*36+vb plus a
//                        kind tag in bits 12-13 (1 = both letters,
//                        2 = both digits); -1 otherwise. One lookup
//                        classifies and encodes two characters at once.
//   TRANS1[(rem<<6)|v]   remainder after folding one character value v.
//   TRANS2[(rem<<11)|p]  remainder after folding the character pair p.
//                        The hot loop is therefore just table lookups:
//                        no multiplication or modulo per character.
//
// The mod-97 rearrangement (first 4 characters moved to the end) needs
// no line storage: a well-formed IBAN starts with two letters and two
// digits, so the moved prefix is always exactly 6 decimal digits and
// the rearranged value equals suffix * 10^6 + prefix. Prefix and suffix
// remainders are accumulated separately and combined at end of line via
// NEED[suffixRem], the unique prefix remainder that makes the total
// congruent to 1 mod 97 (since 10^6 mod 97 = 27).
//
// Each line first tries a fast prefix path (two PAIR lookups prove the
// LLDD shape with no spaces); anything else falls back to a careful
// per-character prefix scan. The suffix then runs a tight loop folding
// two pairs (4 characters) per iteration, dropping to single pairs and
// single characters around spaces, the line end, and the 34-character
// limit. A line known to be malformed is skipped with a native
// indexOf('\n') scan. Output lines are written as two 32-bit words via
// DataView into a preallocated Buffer that grows only when a file of
// very short lines needs more room than estimated.

import { readdirSync, readFileSync, writeFileSync, fstatSync } from 'node:fs';
import { join } from 'node:path';

const IDX = new Int16Array(256).fill(-3);
const ALNUM = [];
for (let c = 48; c <= 57; c++) { IDX[c] = c - 48; ALNUM.push(c); }        // '0'..'9'
for (let c = 65; c <= 90; c++) { IDX[c] = c - 55; ALNUM.push(c); }        // 'A'..'Z'
for (let c = 97; c <= 122; c++) { IDX[c] = c - 87; ALNUM.push(c); }       // 'a'..'z'
IDX[32] = -2;  // space (stripped)
IDX[13] = -2;  // CR (stripped, tolerates CRLF)
IDX[10] = -1;  // LF

const PAIR = new Int16Array(65536).fill(-1);
for (const x of ALNUM) {
  for (const y of ALNUM) {
    const va = IDX[x], vb = IDX[y];
    const kind = va >= 10 ? (vb >= 10 ? 1 : 0) : (vb >= 10 ? 0 : 2);
    PAIR[(x << 8) | y] = va * 36 + vb + kind * 4096;
  }
}

// Transition tables, built by recurrence: folding a fixed character or
// pair maps rem -> (rem * mult + add) mod 97, so successive remainders
// differ by the constant step mult (mod 97) and no division is needed.
const TRANS1 = new Uint8Array(97 << 6);
for (let v = 0; v < 36; v++) {
  const step = v < 10 ? 10 : 3;  // decimal width 10 or 100, mod 97
  let r = v;
  for (let rem = 0; rem < 97; rem++) {
    TRANS1[(rem << 6) | v] = r;
    r += step;
    if (r >= 97) r -= 97;
  }
}
const TRANS2 = new Uint8Array(97 << 11);
for (let va = 0; va < 36; va++) {
  const pa = va < 10 ? 10 : 100;
  for (let vb = 0; vb < 36; vb++) {
    const pb = vb < 10 ? 10 : 100;
    const mult = (pa * pb) % 97;
    const pair = va * 36 + vb;
    let r = (va * pb + vb) % 97;
    for (let rem = 0; rem < 97; rem++) {
      TRANS2[(rem << 11) | pair] = r;
      r += mult;
      if (r >= 97) r -= 97;
    }
  }
}

// NEED[s] = prefix remainder required for validity given suffix
// remainder s: (s * 27 + NEED[s]) % 97 === 1.
const NEED = new Uint8Array(97);
for (let s = 0; s < 97; s++) NEED[s] = (1 - ((s * 27) % 97) + 97) % 97;

const NL = Buffer.from([10]);

function processBuffer(buf) {
  // Sentinel newline: every line ends with '\n' inside the buffer, so
  // the scans below always terminate and indexOf('\n') always succeeds.
  // Reads one or two bytes past the current position may run off the
  // end of the buffer; those yield undefined, which bitwise operators
  // coerce to 0, and PAIR entries with a 0 byte are -1, as required.
  if (buf.length && buf[buf.length - 1] !== 10) buf = Buffer.concat([buf, NL]);
  let out = Buffer.allocUnsafe(Math.max(1024, buf.length >> 1));
  let dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let outPos = 0;
  const n = buf.length;
  let i = 0;
  while (i < n) {
    let count = 0, bad = 0, cc1 = 0, cc2 = 0;
    let prefixRem = 0, suffixRem = 0;

    // Prefix fast path: LLDD with no spaces, proven by the kind tags.
    const e1 = PAIR[(buf[i] << 8) | buf[i + 1]];
    const e2 = PAIR[(buf[i + 2] << 8) | buf[i + 3]];
    if (e1 >= 4096 && e1 < 8192 && e2 >= 8192) {
      cc1 = buf[i] & 223;      // uppercase (byte is known to be a letter)
      cc2 = buf[i + 1] & 223;
      prefixRem = TRANS2[(TRANS2[e1 & 2047] << 11) | (e2 & 2047)];
      count = 4;
      i += 4;
    } else {
      // Careful prefix scan: first 4 non-space characters.
      while (count < 4) {
        const a = IDX[buf[i]];
        if (a >= 0) {
          if (count < 2) {
            if (a >= 10) {
              if (count === 0) cc1 = buf[i] & 223; else cc2 = buf[i] & 223;
            } else { bad = 1; cc1 = 0; i = buf.indexOf(10, i); break; }
          } else if (a >= 10) { bad = 1; i = buf.indexOf(10, i); break; }
          prefixRem = TRANS1[(prefixRem << 6) | a];
          count++;
          i++;
        } else if (a === -2) {
          i++;
        } else if (a === -1) {
          break;
        } else {
          bad = 1;
          if (count < 2) cc1 = 0;
          i = buf.indexOf(10, i);
          break;
        }
      }
    }

    if (count === 4) {
      // Suffix: tight pair loop, two pairs per iteration when possible.
      for (;;) {
        const p1 = PAIR[(buf[i] << 8) | buf[i + 1]];
        if (p1 >= 0 && count <= 30) {
          const p2 = PAIR[(buf[i + 2] << 8) | buf[i + 3]];
          if (p2 >= 0) {
            suffixRem = TRANS2[(TRANS2[(suffixRem << 11) | (p1 & 2047)] << 11) | (p2 & 2047)];
            count += 4;
            i += 4;
            continue;
          }
        }
        if (p1 >= 0 && count <= 32) {
          suffixRem = TRANS2[(suffixRem << 11) | (p1 & 2047)];
          count += 2;
          i += 2;
          continue;
        }
        const a = IDX[buf[i]];
        if (a >= 0) {
          if (count > 33) { bad = 1; i = buf.indexOf(10, i); break; }
          suffixRem = TRANS1[(suffixRem << 6) | a];
          count++;
          i++;
        } else if (a === -2) {
          i++;
        } else if (a === -1) {
          break;
        } else {
          bad = 1;
          i = buf.indexOf(10, i);
          break;
        }
      }
    }

    const valid = (!bad && count >= 15 && count <= 34 &&
      prefixRem === NEED[suffixRem]) ? 1 : 0;
    if (outPos + 11 > out.length) {
      const bigger = Buffer.allocUnsafe(out.length * 2 + 64);
      out.copy(bigger, 0, 0, outPos);
      out = bigger;
      dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    }
    let c1 = 88, c2 = 88;  // 'X', 'X' unless both country letters seen
    if (cc1 && cc2) { c1 = cc1; c2 = cc2; }
    if (valid) {
      dv.setUint32(outPos, c1 | (c2 << 8) | (32 << 16) | (86 << 24), true);
      dv.setUint32(outPos + 4, 65 | (76 << 8) | (73 << 16) | (68 << 24), true);
      out[outPos + 8] = 10;
      outPos += 9;
    } else {
      dv.setUint32(outPos, c1 | (c2 << 8) | (32 << 16) | (73 << 24), true);
      dv.setUint32(outPos + 4, 78 | (86 << 8) | (65 << 16) | (76 << 24), true);
      out[outPos + 8] = 73;
      out[outPos + 9] = 68;
      out[outPos + 10] = 10;
      outPos += 11;
    }
    i++;  // skip the newline
  }
  return out.subarray(0, outPos);
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

let names = null;
try {
  names = readdirSync(inputDir).filter((name) => name.endsWith('.in'));
} catch {
  names = null;
}

if (names && names.length > 0) {
  for (const name of names) {
    const data = readFileSync(join(inputDir, name));
    writeFileSync(join(outputDir, name.slice(0, -3) + '.out'), processBuffer(data));
  }
} else {
  // No input directory/files: fall back to stdin -> stdout when stdin is
  // piped or redirected (never block waiting on a terminal).
  let useStdin = false;
  try {
    const st = fstatSync(0);
    useStdin = st.isFIFO() || st.isFile();
  } catch {
    useStdin = false;
  }
  if (useStdin) {
    process.stdout.write(processBuffer(readFileSync(0)));
  }
}
