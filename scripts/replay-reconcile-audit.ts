// Прогнать расхождения из аудита авто-репорта (npm run audit:reconcile) через
// модель ещё раз — на текущих правилах или на варианте (--rules=файл) — и
// сравнить с тем, что поставили люди. Тот же текст, что видела модель
// (ReconcileVerdict.input), поэтому сравнение честное: меняются только правила.
//
//   npx tsx --env-file=.env scripts/replay-reconcile-audit.ts \
//     --file=.reconcile-audits/2026-11-27_2026-11-30.md \
//     [--rules=rules.txt] [--skip=<id>,<id>] [--model=claude-opus-5-5] [--runs=2]
//
// Ожидание — итог у людей. Тикеты, где модель была права, а поправили по
// новым данным или по ошибке («новый поворот», шум), исключай через --skip.
// Метрика — как в eval:reconcile: «решено / не решено» и ложные «Решено».
import { readFileSync } from "node:fs";
import { overrideReconcileRules } from "@/lib/reconcilePrompt";
import { reconcileUserText } from "@/lib/dayReconcile";
import { prisma } from "@/lib/prisma";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

type Case = { id: string; human: string; ai: string; input: string; title: string };

function parse(markdown: string): Case[] {
  const cases: Case[] = [];
  for (const block of markdown.split("\n## ").slice(1)) {
    const id = block.match(/- Тикет: `([^`]+)`/)?.[1];
    const human = block.match(/- Итог у людей: ([A-Z_]+)/)?.[1];
    const ai = block.match(/- ИИ: ([A-Za-z_]+)/)?.[1] ?? "";
    const input = block.match(/```\n([\s\S]*?)\n```/)?.[1];
    const title = block.match(/- Обращение: (.*)/)?.[1]?.slice(0, 60) ?? "";
    if (id && human && input) cases.push({ id, human, ai, input, title });
  }
  return cases;
}

async function main() {
  const file = arg("file", "");
  if (!file) throw new Error("--file=.reconcile-audits/<…>.md");
  const rulesFile = arg("rules", "");
  if (rulesFile) overrideReconcileRules(readFileSync(rulesFile, "utf8"));
  const skip = new Set(arg("skip", "").split(",").filter(Boolean));
  const runs = Math.max(1, Number(arg("runs", "1")));
  const model = arg("model", "claude-opus-5-5");
  const cases = parse(readFileSync(file, "utf8")).filter((c) => !skip.has(c.id));
  // Дубли тикета (тот же id в разных файлах/днях) — один раз.
  const unique = [...new Map(cases.map((c) => [c.id, c])).values()];

  let correct = 0;
  let falseResolved = 0;
  let total = 0;
  for (const c of unique) {
    const answers: string[] = [];
    for (let i = 0; i < runs; i++) {
      const result = await reconcileUserText({ kind: "anthropic", model }, c.input);
      answers.push(result.ok ? result.verdict.status : `ERR`);
      total++;
      const solved = result.ok && result.verdict.status === "RESOLVED";
      if (solved === (c.human === "RESOLVED")) correct++;
      if (solved && c.human !== "RESOLVED") falseResolved++;
      if (result.ok && i === 0) {
        console.log(`${c.human.padEnd(11)} был ${c.ai.padEnd(11)} → ${answers[0].padEnd(11)} ${c.title}`);
        console.log(`             ${result.verdict.reason.slice(0, 160)}`);
      }
    }
    if (runs > 1) console.log(`             все прогоны: ${answers.join(", ")}`);
  }
  console.log(`\nВерно (решено/не решено): ${correct}/${total}. Ложных «Решено»: ${falseResolved}.`);
  await prisma.$disconnect();
}

main();
