import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyVerdict, summarizeAudit, auditToMarkdown, type AuditEvent, type AuditItem } from "../src/lib/reconcileAudit";

const t0 = new Date("2026-11-28T16:30:00Z"); // разбор (21:30 Алматы)
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const ev = (to: string, min: number, actor = "Ерош", from: string | null = null, source = "app"): AuditEvent =>
  ({ from, to, actor, source, at: at(min) });
const base = {
  verdictCreatedAt: t0,
  state: "done",
  proposed: "RESOLVED",
  note: "ДТ қайта ашылды",
  statusBefore: "SENT",
  appliedAt: null as Date | null,
  issueNote: null as string | null,
  events: [] as AuditEvent[],
  reportSentAt: null as Date | null,
};

test("applied and later changed by a human is overridden and a false RESOLVED", () => {
  const r = classifyVerdict({
    ...base,
    appliedAt: at(1),
    issueNote: "Алпа шешті, ДТ қайта ашылды",
    events: [ev("SENT", -60), ev("RESOLVED", 1, "Алпа", "SENT"), ev("IN_PROGRESS", 600, "Ерош", "RESOLVED")],
  });
  assert.equal(r.kind, "overridden");
  assert.equal(r.appliedStatus, "RESOLVED");
  assert.equal(r.humanStatus, "IN_PROGRESS");
  assert.equal(r.falseResolved, true);
});

test("applied as proposed and untouched is confirmed; the apply event is not a human edit", () => {
  const r = classifyVerdict({
    ...base,
    appliedAt: at(1),
    issueNote: "Алпа шешті, ДТ қайта ашылды",
    events: [ev("RESOLVED", 1, "Алпа", "SENT", "chat")],
  });
  assert.equal(r.kind, "confirmed");
  assert.equal(r.humanEvent, null);
});

test("choosing another status in the window is chosen_other", () => {
  const r = classifyVerdict({ ...base, appliedAt: at(1), events: [ev("PENDING", 1, "Ерош", "SENT", "chat")] });
  assert.equal(r.kind, "chosen_other");
  assert.equal(r.appliedStatus, "PENDING");
  assert.equal(r.falseResolved, true);
});

test("rewritten note is note_edited", () => {
  const r = classifyVerdict({
    ...base,
    appliedAt: at(1),
    issueNote: "Ерош шешті, құпия сөз жіберілді",
    events: [ev("RESOLVED", 1, "Ерош", "SENT")],
  });
  assert.equal(r.kind, "note_edited");
});

test("UNCLEAR then resolved by a human is missed and a missed RESOLVED", () => {
  const r = classifyVerdict({ ...base, proposed: "UNCLEAR", note: null, events: [ev("RESOLVED", 30, "Ерош", "SENT")] });
  assert.equal(r.kind, "missed");
  assert.equal(r.missedResolved, true);
});

test("not applied, human set something else is rejected; same thing is confirmed", () => {
  assert.equal(classifyVerdict({ ...base, proposed: "IN_PROGRESS", events: [ev("RESOLVED", 30)] }).kind, "rejected");
  assert.equal(classifyVerdict({ ...base, events: [ev("RESOLVED", 30)] }).kind, "confirmed");
});

test("apply, then fix it on the kanban next morning (after the report went out) is overridden", () => {
  const r = classifyVerdict({
    ...base,
    appliedAt: at(1),
    issueNote: "Ерош: оқушы почтасын күтеміз",
    reportSentAt: at(13 * 60),
    events: [ev("RESOLVED", 1, "Алпа", "SENT", "chat"), ev("PENDING", 14 * 60, "Ерош", "RESOLVED", "app")],
  });
  assert.equal(r.kind, "overridden");
  assert.equal(r.humanStatus, "PENDING");
  assert.equal(r.falseResolved, true);
  assert.deepEqual(r.trail.map((e) => [e.role, e.afterReport]), [["apply", false], ["manual", true]]);
});

test("changes later than 48h after the run do not count, but are listed", () => {
  const r = classifyVerdict({ ...base, proposed: "IN_PROGRESS", events: [ev("RESOLVED", 49 * 60)] });
  assert.equal(r.kind, "untouched");
  assert.equal(r.lateEvents.length, 1);
});

test("a status moved by an agent's chat reply is marked as chat, not a manual fix", () => {
  const r = classifyVerdict({ ...base, proposed: "IN_PROGRESS", events: [ev("RESOLVED", 30, "Алпа", "SENT", "chat")] });
  assert.equal(r.kind, "rejected");
  assert.equal(r.humanEvent?.role, "chat");
});

test("next day's auto-apply of another run is the AI again, not a human fix", () => {
  const nextRun = at(24 * 60);
  const r = classifyVerdict({
    ...base,
    proposed: "IN_PROGRESS",
    otherApplies: [nextRun],
    events: [ev("RESOLVED", 24 * 60, "Ораз", "IN_PROGRESS", "chat")],
  });
  assert.equal(r.kind, "untouched");
  assert.equal(r.trail[0].role, "later_apply");
});

test("events before the run are ignored", () => {
  assert.equal(classifyVerdict({ ...base, events: [ev("IN_PROGRESS", -30)] }).kind, "untouched");
});

test("summary counts kinds, agreement and confusion pairs; markdown lists only problems", () => {
  const item = (kind: AuditItem["kind"], proposed: string, humanStatus: string | null): AuditItem => ({
    ...classifyVerdict(base),
    kind,
    humanStatus,
    falseResolved: proposed === "RESOLVED" && kind === "overridden",
    missedResolved: false,
    verdictId: kind + proposed,
    runId: "r",
    reportDate: "2026-11-28",
    model: "anthropic:claude-opus-5-5",
    startedBy: "Авто-репорт",
    instructions: [],
    issueId: "ТЕСТ-" + kind,
    groupName: "Сервис",
    description: "ДТ ашылмай тұр",
    telegramLink: null,
    state: "done",
    proposed,
    statusBefore: "SENT",
    aiNote: null,
    evidence: null,
    reason: "реплика 3",
    error: null,
    issueStatus: humanStatus ?? "SENT",
    issueNote: null,
    appliedBy: null,
  });
  const audit = summarizeAudit("2026-11-28", "2026-11-28", [
    item("confirmed", "RESOLVED", "RESOLVED"),
    item("overridden", "RESOLVED", "IN_PROGRESS"),
    item("untouched", "PENDING", null),
  ]);
  assert.equal(audit.items[0].kind, "overridden");
  assert.equal(audit.counts.confirmed, 1);
  assert.equal(audit.agreement, 0.5);
  assert.equal(audit.falseResolved, 1);
  assert.deepEqual(audit.confusions, [{ from: "RESOLVED", to: "IN_PROGRESS", count: 1 }]);
  const md = auditToMarkdown(audit);
  assert.match(md, /ЛОЖНОЕ «РЕШЕНО»/);
  assert.match(md, /ТЕСТ-overridden/);
  assert.doesNotMatch(md, /ТЕСТ-confirmed/);
});
