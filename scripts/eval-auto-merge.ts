// Что авто-слияние дублей (lib/autoMerge.ts) предложило бы на прошлых днях —
// без слияния, только печать групп. Тикеты дня берутся из аудита
// авто-репорта с прода (то, что было открыто на момент разбора):
//
//   AI_MODEL=claude-opus-5-5 npx tsx --env-file=.env scripts/eval-auto-merge.ts \
//     --dates=2026-11-30,2026-12-02 [--prompt=файл]
//
// Нужны AUDIT_SITE_URL и RECONCILE_AUDIT_TOKEN в .env (как у audit:reconcile).
// Времени создания в аудите нет, поэтому у всех тикетов одно время — модель
// судит только по тексту и группе; на проде она видит и время.
import { proposeMergeGroups, type MergeCandidate } from "@/lib/autoMerge";
import { prisma } from "@/lib/prisma";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

async function main() {
  const base = process.env.AUDIT_SITE_URL?.replace(/\/+$/, "");
  const token = process.env.RECONCILE_AUDIT_TOKEN?.trim();
  if (!base || !token) throw new Error("Нужны AUDIT_SITE_URL и RECONCILE_AUDIT_TOKEN в .env");
  for (const date of arg("dates", "").split(",").filter(Boolean)) {
    const res = await fetch(`${base}/api/reconcile/audit?date=${date}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const audit = (await res.json()) as {
      items: { issueId: string; groupName: string; description: string; reportDate: string; statusBefore: string }[];
    };
    const seen = new Set<string>();
    const issues: MergeCandidate[] = audit.items
      .filter((i) => i.reportDate === date && i.statusBefore !== "RESOLVED" && !seen.has(i.issueId) && seen.add(i.issueId))
      .map((i) => ({ id: i.issueId, groupName: i.groupName, description: i.description, createdAt: new Date(`${date}T12:00:00+05:00`) }));
    const groups = await proposeMergeGroups(issues);
    console.log(`\n══ ${date}: открытых ${issues.length}, групп ${groups?.length ?? "ИИ недоступен"}`);
    const byId = new Map(issues.map((i) => [i.id, i]));
    for (const g of groups ?? []) {
      console.log(`\n[${g.confidence}] ${g.reason}`);
      for (const id of g.ids) {
        const i = byId.get(id)!;
        console.log(`   - ${i.groupName.slice(0, 14).padEnd(14)} ${i.description.replace(/\s+/g, " ").slice(0, 110)}`);
      }
    }
  }
  await prisma.$disconnect();
}

main();
