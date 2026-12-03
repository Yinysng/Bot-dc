import assert from "node:assert/strict";
import test from "node:test";
import { countValidWords, getPeriodBoundaries, getPeriodRange } from "../src/metrics.js";

test("counts words with at least three letters but excludes repeated-letter words", () => {
  assert.equal(countValidWords("Oi, mundo! aaaa bbbbb oooo café ABc xyz"), 4);
  assert.equal(countValidWords("e\u0301e\u0301e\u0301 éé"), 0);
});

test("weekly and monthly boundaries use Brasilia calendar time", () => {
  const now = Date.parse("2026-12-02T13:00:00.000Z");
  const week = getPeriodRange("week", now);
  const month = getPeriodRange("month", now);

  assert.equal(new Date(week.start).toISOString(), "2026-11-30T03:00:00.000Z");
  assert.equal(new Date(week.end).toISOString(), "2026-12-07T03:00:00.000Z");
  assert.equal(new Date(month.start).toISOString(), "2026-12-01T03:00:00.000Z");
  assert.equal(new Date(month.end).toISOString(), "2027-01-01T03:00:00.000Z");
});

test("finds calendar boundaries missed between scheduler checks", () => {
  const start = Date.parse("2026-11-29T03:00:00.000Z");
  const end = Date.parse("2026-12-07T03:00:00.000Z");
  assert.deepEqual(getPeriodBoundaries("week", start, end), [
    Date.parse("2026-11-30T03:00:00.000Z"),
    Date.parse("2026-12-07T03:00:00.000Z"),
  ]);
  assert.deepEqual(getPeriodBoundaries("month", start, end), [
    Date.parse("2026-12-01T03:00:00.000Z"),
  ]);
});
