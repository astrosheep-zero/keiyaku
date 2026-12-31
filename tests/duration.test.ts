import assert from "node:assert/strict";
import test from "node:test";
import { formatDuration, parseDuration } from "../src/duration.js";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

test("parseDuration admits zero and exact limits, refusing malformed or overflowed input", () => {
  for (const unit of ["ms", "s", "m", "h"])
    assert.deepEqual(parseDuration(`0${unit}`), { kind: "parsed", milliseconds: 0 });
  for (const text of [
    "0",
    "000",
    "00ms",
    "01s",
    "00s",
    "",
    "1",
    "ms",
    "s",
    "1 s",
    " 1s",
    "1s ",
    "1S",
    "1MS",
    "-1s",
    "+1s",
    "1.5s",
    "0.5s",
    "1,000ms",
    "1_000ms",
    "1e3s",
    "0x10ms",
    "NaNms",
    "Infinityms",
    "1d",
    "1w",
    "1y",
    "1ss",
    "1sms",
    "1s2",
    "s1",
    "1ms2s",
    "\uFF11s",
    "\u0661s",
  ])
    assert.deepEqual(parseDuration(text), { kind: "invalid" }, JSON.stringify(text));
  const limits = [
    [`${MAX_SAFE}ms`, MAX_SAFE],
    ["9007199254740992ms", "overflow"],
    ["9007199254740s", 9_007_199_254_740_000],
    ["9007199254741s", "overflow"],
    ["150119987579m", 9_007_199_254_740_000],
    ["150119987580m", "overflow"],
    ["2501999792h", 9_007_199_251_200_000],
    ["2501999793h", "overflow"],
  ] as const;
  for (const [text, expected] of limits)
    assert.deepEqual(
      parseDuration(text),
      expected === "overflow" ? { kind: "overflow" } : { kind: "parsed", milliseconds: expected },
      text,
    );
});

test("formatDuration uses the coarsest exact unit and round-trips canonical text", () => {
  const canonical = [
    ["0ms", 0],
    ["1ms", 1],
    ["500ms", 500],
    ["1s", 1_000],
    ["45s", 45_000],
    ["1m", 60_000],
    ["90m", 5_400_000],
    ["1h", 3_600_000],
    ["24h", 86_400_000],
  ] as const;
  for (const [text, milliseconds] of canonical) {
    assert.equal(formatDuration(milliseconds), text);
    assert.deepEqual(parseDuration(text), { kind: "parsed", milliseconds });
  }
  for (const [milliseconds, text] of [
    [90_000, "90s"],
    [61_000, "61s"],
    [5_400_000, "90m"],
    [7_200_000, "2h"],
  ] as const)
    assert.equal(formatDuration(milliseconds), text);
  for (const milliseconds of [
    0,
    1,
    999,
    1_000,
    1_500,
    59_999,
    60_000,
    61_000,
    90_000,
    3_599_999,
    3_600_000,
    3_600_001,
    5_400_000,
    7_200_000,
    86_400_000,
    MAX_SAFE,
  ])
    assert.deepEqual(
      parseDuration(formatDuration(milliseconds)),
      { kind: "parsed", milliseconds },
      String(milliseconds),
    );
});
