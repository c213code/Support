import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMergeList, parseMergeGroups, type MergeCandidate } from "../src/lib/autoMerge";

const at = (hhmm: string) => new Date(`2026-12-02T${hhmm}:00+05:00`);
const issues: MergeCandidate[] = [
  { id: "a", groupName: "IELTS", description: "ПФ істемей қалды", createdAt: at("10:00") },
  { id: "b", groupName: "IELTS", description: "ПФ істемей қалды", createdAt: at("10:20") },
  { id: "c", groupName: "IT & Product", description: "Видео ашылмайды, ақ экран", createdAt: at("11:00") },
  { id: "d", groupName: "IT + Сервис", description: "Видеосабақ орнында ақ экран", createdAt: at("11:30") },
];

test("list numbers tickets with Almaty time and group, masking emails", () => {
  const list = buildMergeList([{ ...issues[0], description: "ПФ істемей қалды test@mail.kz" }]);
  assert.match(list, /^1\. \[10:00, IELTS\] ПФ істемей қалды/);
  assert.doesNotMatch(list, /test@mail\.kz/);
});

test("groups map back to ids; same and likely kept", () => {
  const groups = parseMergeGroups(
    JSON.stringify({ groups: [
      { tickets: [1, 2], confidence: "same", reason: "повтор" },
      { tickets: [3, 4], confidence: "likely", reason: "сбой видео?" },
    ] }),
    issues
  );
  assert.deepEqual(groups, [
    { ids: ["a", "b"], confidence: "same", reason: "повтор" },
    { ids: ["c", "d"], confidence: "likely", reason: "сбой видео?" },
  ]);
});

test("out-of-range numbers, repeats across groups and single-ticket groups are dropped", () => {
  const groups = parseMergeGroups(
    JSON.stringify({ groups: [
      { tickets: [1, 2, 9], confidence: "same", reason: "" },
      { tickets: [2, 3], confidence: "same", reason: "" },
      { tickets: [4], confidence: "same", reason: "" },
    ] }),
    issues
  );
  assert.deepEqual(groups.map((g) => g.ids), [["a", "b"]]);
});

test("unknown confidence is treated as likely, never as auto-merge", () => {
  const [g] = parseMergeGroups(JSON.stringify({ groups: [{ tickets: [1, 2], confidence: "high" }] }), issues);
  assert.equal(g.confidence, "likely");
});

test("a huge confident group is downgraded to likely", () => {
  const many: MergeCandidate[] = Array.from({ length: 14 }, (_, i) => ({ ...issues[0], id: `x${i}` }));
  const [g] = parseMergeGroups(
    JSON.stringify({ groups: [{ tickets: many.map((_, i) => i + 1), confidence: "same" }] }),
    many
  );
  assert.equal(g.confidence, "likely");
});

test("code-fenced and broken JSON", () => {
  assert.equal(parseMergeGroups('```json\n{"groups":[{"tickets":[1,2],"confidence":"same"}]}\n```', issues).length, 1);
  assert.deepEqual(parseMergeGroups("not json", issues), []);
  assert.deepEqual(parseMergeGroups('{"groups":[]}', issues), []);
});
