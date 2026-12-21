[![make.fun · u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9](https://make.fun/badge/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9.svg)](https://make.fun/bounty/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9)
[![rank](https://make.fun/badge/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9/tungviperls-rgb/iban-checksum-validator-v7/rank.svg)](https://make.fun/bounty/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9)
[![reward](https://make.fun/badge/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9/tungviperls-rgb/iban-checksum-validator-v7/reward.svg)](https://make.fun/bounty/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9)

# Fastest Bulk IBAN Checksum Validator

Entry for the make.fun bounty: https://make.fun/bounty/u-bryanphan-fastest-bulk-iban-checksum-validator-in-689658c9

Reads every `<id>.in` file from `MAKEFUN_INPUT_DIR` (fallback `/input`),
one IBAN per line, and writes `<id>.out` to `MAKEFUN_OUTPUT_DIR`
(fallback `/output`) with one line per input line: `<CC> VALID` or
`<CC> INVALID`, using `XX INVALID` when the first two non-space
characters are not ASCII letters. Spaces are stripped and letters are
uppercased before checking. An IBAN is valid when its stripped length
is 15–34, it matches `^[A-Z]{2}\d{2}[A-Z0-9]+$`, and the standard
mod-97 check (first four characters moved to the end, A–Z mapped to
10–35) leaves remainder 1.

## Algorithm

A single byte-level pass over each file buffer, line by line — no
per-line strings are allocated, and lookup tables do all the work. A
256-entry table maps each byte to its mod-97 value (digits 0–9,
letters 10–35, lowercase folded in) or a marker for newline, space/CR
(stripped), or other. A 65536-entry pair table classifies and encodes
two bytes at once, including a tag for "both letters" / "both digits".
Precomputed transition tables give the new remainder after folding one
character or one character pair into any of the 97 remainders, so the
hot loop is pure table lookups — no multiplication or modulo per
character.

The rearrangement is handled without storing the line: a well-formed
IBAN starts with two letters and two digits, so the moved four-character
prefix is always exactly six decimal digits and the rearranged value
equals `suffix * 10^6 + prefix`. The prefix remainder (characters 0–3)
and suffix remainder (characters 4+) are accumulated separately and
combined at end of line using `10^6 mod 97 = 27`.

Each line first tries a fast prefix path (two pair lookups prove the
`LLDD` shape with no spaces); anything else falls back to a careful
per-character prefix scan. The suffix runs a tight loop folding two
pairs (four characters) per iteration, dropping to single pairs and
single characters around spaces, the line end, and the 34-character
limit. Malformed lines are skipped with a native newline scan, and
output lines are written as 32-bit words into a preallocated Buffer.

## Run

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.mjs
```

With no input directory available, piped stdin is processed to stdout
instead:

```sh
printf 'GB82 WEST 1234 5698 7654 32\n12345\n' | node main.mjs
```
