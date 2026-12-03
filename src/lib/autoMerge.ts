import { prisma } from "@/lib/prisma";
import { callGroqChat } from "@/lib/ai";
import { buildAiContext } from "@/lib/projectContext";
import { mergeIssueInto } from "@/lib/mergeIssue";
import { maskSensitiveForAi } from "@/lib/textClean";
import { formatTimeAlmaty } from "@/lib/date";
import { pickRecipient } from "@/lib/dailyReview";
import { startDedupeReviewForGroups } from "@/lib/dedupeReview";

// Авто-репорт сам сливает дубли дня перед разбором (21:30, 23:00, 08:30).
//
// Боль: про одну проблему приходит много тикетов, а в отчёт боссам уходит
// столько же строк. Два вида:
// - повтор одного обращения — тот же запрос переслали ещё раз, без реплая,
//   и бот завёл второй тикет (30.11: два «ПФ істемей қалды» в IELTS);
// - общий сбой — разные кураторы, часто из разных групп, пишут про один
//   симптом за несколько часов (02.12: «видео ашылмайды / ақ экран» — шесть
//   тикетов в двух группах).
// Старые механизмы этого не ловили: «продолжение тикета» (findSplitOriginal)
// ищет только того же автора в том же чате, а «Найти дубли»
// (findDuplicateGroups) прямо запрещает объединять одну тему у разных людей,
// и оба только предлагают кнопку — окно авто-репорта вечером никто не
// открывает.
//
// Модель группирует незакрытые тикеты дня и про каждую группу говорит,
// уверена ли: «same» — сливаем сами в самый ранний тикет (тот же
// mergeIssueInto, что у кнопки «Объединить»; ссылки, сообщения, заявки и
// ответы бота переезжают), «likely» — спрашиваем дежурного в Telegram
// кнопками, как «🔗 Найти дубли». Каждое своё слияние пишем в AutoMerge:
// источник удалён, а по журналу видно, что слито и почему.
//
// Выключается AUTO_MERGE=off.

export function autoMergeEnabled(): boolean {
  return process.env.AUTO_MERGE?.trim().toLowerCase() !== "off";
}

export const AUTO_MERGE_PROMPT = `Ты помогаешь поддержке онлайн-школы JUZ40 убрать дубли из вечернего отчёта. Тебе дан список НЕЗАКРЫТЫХ обращений кураторов за день: номер, время, рабочая группа, описание. Найди группы обращений про ОДНУ И ТУ ЖЕ проблему — такие, что одно действие поддержки (одна починка, один ответ) закрывает их все. Ответ — JSON.

Одна проблема — это:
1. Повтор одного обращения: тот же ученик или та же просьба пришли ещё раз — переслали, продублировали в другую группу, дописали без реплая. Формулировки могут отличаться.
2. Общий сбой платформы: разные кураторы, часто из разных групп, в пределах нескольких часов пишут об одном и том же симптоме у учеников («видео ашылмайды», «ақ экран», «ПФ істемей қалды», «файл жүктелмейді», «жауап серверге сақталмай жатыр», «сайт ашылмайды») — и в обращении нет признаков причины у конкретного ученика.

НЕ одна проблема (не группируй):
- одна тема, но у каждого ученика своя причина и своё действие: закрыт доступ к следующему месяцу или неделе (не сдан ПС, перевод потока, оплата), сменить почту, номер, курс, роль, сбросить ДТ/БТ, поправить оценку или ответ, оплата не видна. Такие обращения про разных учеников — разные, как бы похоже ни звучали;
- похожий симптом в разных местах: «видео не открывается» и «тест не завершается», «ПС» и «куиз»;
- общий запрос про платформу (выгрузка, отчёт, роль куратора) и просьба про конкретного ученика.

confidence у группы:
- "same" — уверен: явный повтор того же обращения (тот же ученик или та же просьба), либо два и больше обращений с одинаковым симптомом общего сбоя в один день без признаков индивидуальной причины;
- "likely" — скорее одно, но есть сомнение: симптом назван разными словами, у одного указан конкретный ученик с деталями, или непонятно, сбой ли это. Если сомнений больше — не группируй вовсе.

Формат ответа — только JSON:
{"groups":[{"tickets":[номера],"confidence":"same" или "likely","reason":"одно предложение по-русски: почему это одна проблема"}]}
Каждый номер — не больше чем в одной группе, в группе от двух номеров. Групп нет — {"groups":[]}.`;

export type MergeCandidate = {
  id: string;
  groupName: string;
  description: string;
  createdAt: Date;
};

export type ProposedGroup = { ids: string[]; confidence: "same" | "likely"; reason: string };

// Слишком большая «группа» — почти наверняка модель слепила тему, а не один
// сбой; такое не сливаем сами, а спрашиваем.
const MAX_AUTO_GROUP = 12;
const MAX_TICKETS = 80;

export function buildMergeList(issues: MergeCandidate[]): string {
  return issues
    .map(
      (issue, i) =>
        `${i + 1}. [${formatTimeAlmaty(issue.createdAt)}, ${issue.groupName}] ${maskSensitiveForAi(issue.description)
          .replace(/\s+/g, " ")
          .slice(0, 300)}`
    )
    .join("\n");
}

// Ответ модели → группы id. Чистая функция: номера вне списка, повторы
// номера в двух группах и группы из одного тикета отбрасываются; слишком
// большая уверенная группа понижается до «likely».
export function parseMergeGroups(text: string, issues: MergeCandidate[]): ProposedGroup[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
  } catch {
    return [];
  }
  const raw = (parsed as { groups?: unknown } | null)?.groups;
  if (!Array.isArray(raw)) return [];
  const used = new Set<number>();
  const groups: ProposedGroup[] = [];
  for (const entry of raw) {
    const g = entry as { tickets?: unknown; confidence?: unknown; reason?: unknown };
    if (!Array.isArray(g.tickets)) continue;
    const numbers = [
      ...new Set(
        g.tickets.filter((n): n is number => Number.isInteger(n) && n >= 1 && n <= issues.length)
      ),
    ].filter((n) => !used.has(n));
    if (numbers.length < 2) continue;
    numbers.forEach((n) => used.add(n));
    let confidence: ProposedGroup["confidence"] = g.confidence === "same" ? "same" : "likely";
    if (numbers.length > MAX_AUTO_GROUP) confidence = "likely";
    groups.push({
      ids: numbers.map((n) => issues[n - 1].id),
      confidence,
      reason: typeof g.reason === "string" ? g.reason.slice(0, 300) : "",
    });
  }
  return groups;
}

const MERGE_TIMEOUT_MS = 90_000;

export async function proposeMergeGroups(issues: MergeCandidate[]): Promise<ProposedGroup[] | null> {
  if (issues.length < 2) return [];
  const list = issues.slice(0, MAX_TICKETS);
  const text = buildMergeList(list);
  const data = (await callGroqChat(
    {
      // Модель — та же, что у остальных ИИ-функций: на проде Claude
      // (AI_MODEL), при сбое — Groq.
      model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
      temperature: 0,
      max_tokens: 4000,
      reasoning_effort: "high",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: AUTO_MERGE_PROMPT + (await buildAiContext(text)) },
        { role: "user", content: text },
      ],
    },
    MERGE_TIMEOUT_MS
  )) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") return null;
  return parseMergeGroups(content, list);
}

export type AutoMergeResult = {
  merged: number;
  groups: number;
  asked: number;
  skipped?: string;
};

// ask — спрашивать ли дежурного про «likely» в Telegram. Только вечером в
// 21:30: в 23:00 и утром повторно слать карточки незачем.
export async function autoMergeDay(
  reportDate: string,
  actor: string,
  { ask = false }: { ask?: boolean } = {}
): Promise<AutoMergeResult> {
  if (!autoMergeEnabled()) return { merged: 0, groups: 0, asked: 0, skipped: "AUTO_MERGE=off" };
  const issues = await prisma.issue.findMany({
    where: { reportDate, status: { not: "RESOLVED" } },
    orderBy: { createdAt: "asc" },
    select: { id: true, groupName: true, description: true, createdAt: true, status: true },
  });
  if (issues.length < 2) return { merged: 0, groups: 0, asked: 0 };

  const groups = await proposeMergeGroups(issues);
  if (!groups) return { merged: 0, groups: 0, asked: 0, skipped: "ИИ недоступен" };

  const byId = new Map(issues.map((issue) => [issue.id, issue]));
  const byTime = (a: string, b: string) => byId.get(a)!.createdAt.getTime() - byId.get(b)!.createdAt.getTime();
  let merged = 0;
  for (const group of groups.filter((g) => g.confidence === "same")) {
    // В самый ранний — у него обычно уже есть переписка и ответ.
    const [targetId, ...sourceIds] = group.ids.slice().sort(byTime);
    for (const sourceId of sourceIds) {
      const source = byId.get(sourceId)!;
      const result = await mergeIssueInto(sourceId, targetId, actor).catch((error: unknown) => {
        console.error("[autoMerge] merge failed", error instanceof Error ? error.name : "unknown");
        return null;
      });
      if (!result) continue;
      merged++;
      await prisma.autoMerge.create({
        data: {
          reportDate,
          targetId,
          sourceId,
          sourceGroup: source.groupName,
          sourceDescription: source.description,
          sourceStatus: source.status,
          reason: group.reason,
          actor,
        },
      });
    }
  }

  const likely = groups.filter((g) => g.confidence === "likely");
  let asked = 0;
  if (ask && likely.length) {
    const recipient = await pickRecipient(reportDate);
    if (
      recipient != null &&
      (await startDedupeReviewForGroups(recipient, reportDate, likely.map((g) => g.ids.slice().sort(byTime)), "🤖 Авто-репорт: похоже на дубли"))
    ) {
      asked = likely.length;
    }
  }
  return { merged, groups: groups.length, asked };
}
