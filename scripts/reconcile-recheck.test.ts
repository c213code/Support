import assert from "node:assert/strict";
import { test } from "node:test";
import { needsRecheck, type RecheckIssue } from "../src/lib/autoReconcile";

const day = "2026-11-30";
const dayStart = new Date("2026-11-29T19:00:00Z"); // 00:00 по Алматы
const t = (hhmm: string, date = "2026-11-30") => new Date(`${date}T${hhmm}:00+05:00`);
const issue = (over: Partial<RecheckIssue>): RecheckIssue => ({
  id: "ТЕСТ",
  reportDate: day,
  lastVerdictAt: t("21:30"),
  lastMessageAt: t("22:40"),
  lastManualAt: null,
  ...over,
});

test("a reply after the evening run is rechecked", () => {
  assert.equal(needsRecheck(issue({}), day, dayStart), true);
});

test("nothing new since the AI last judged — skip", () => {
  assert.equal(needsRecheck(issue({ lastMessageAt: t("21:10") }), day, dayStart), false);
});

test("the human moved it on the kanban after the newest message — skip", () => {
  assert.equal(needsRecheck(issue({ lastManualAt: t("23:05") }), day, dayStart), false);
});

test("a manual change before the newest reply does not block the recheck", () => {
  assert.equal(needsRecheck(issue({ lastManualAt: t("22:00") }), day, dayStart), true);
});

test("a ticket that arrived after the evening run (no verdict yet) with a reply is rechecked", () => {
  assert.equal(needsRecheck(issue({ lastVerdictAt: null, lastMessageAt: t("22:30") }), day, dayStart), true);
});

test("an older ticket with no verdict and no messages that day — skip", () => {
  assert.equal(
    needsRecheck(issue({ reportDate: "2026-11-28", lastVerdictAt: null, lastMessageAt: t("12:00", "2026-11-28") }), day, dayStart),
    false
  );
});

test("no messages at all — skip", () => {
  assert.equal(needsRecheck(issue({ lastMessageAt: null }), day, dayStart), false);
});
