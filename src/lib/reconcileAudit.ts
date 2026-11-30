import { prisma } from "@/lib/prisma";
import { shiftDateString } from "@/lib/date";
import { AUDIT_KIND_LABEL, AUDIT_KIND_ORDER, type AuditKind } from "@/lib/reconcileAuditKinds";

export { AUDIT_KIND_LABEL, AUDIT_KIND_ORDER, type AuditKind };

// Аудит «Авто-репорта»: что ИИ предложил по тикету и что с этим потом сделали
// люди. Разбор применяется сам (cron 21:30), а до отправки репорта (10:30)
// дежурный поправляет руками — каждая такая поправка и есть ошибка модели,
// найденная бесплатно, без ручной разметки эталона. Аудит собирает их в один
// список, чтобы по нему править правила (RECONCILE_RULES) и пополнять
// scripts/eval-reconcile-gold.json.
//
// Модель здесь не вызывается — только база: ReconcileVerdict (что предложил
// ИИ), IssueEvent (кто и когда двигал статус после), Issue (итог и заметка).

const ERROR_KINDS = new Set<AuditKind>(["overridden", "chosen_other", "rejected", "missed"]);

export type AuditEvent = { from: string | null; to: string; actor: string; source: string; at: Date };

export type AuditInput = {
  verdictCreatedAt: Date;
  state: string;
  proposed: string | null;
  note: string | null;
  statusBefore: string;
  appliedAt: Date | null;
  issueNote: string | null;
  // События тикета, отсортированные по времени.
  events: AuditEvent[];
  // После этого момента правки уже не попали в репорт (он отправлен) — это
  // скорее новый поворот, чем исправление ИИ. null — репорт ещё не ушёл.
  cutoff: Date | null;
};

export type AuditClassification = {
  kind: AuditKind;
  // Статус, который поставили при применении (может отличаться от proposed).
  appliedStatus: string | null;
  // Итог человека к моменту отправки репорта.
  humanStatus: string | null;
  humanEvent: AuditEvent | null;
  // Правки уже после отправки репорта (в классификации не участвуют).
  lateEvents: AuditEvent[];
  // Самая дорогая ошибка: ИИ сказал «Решено», человек — нет.
  falseResolved: boolean;
  // ИИ не увидел решения, человек закрыл.
  missedResolved: boolean;
};

// Событие самого применения пишет changeIssueStatus сразу после записи
// appliedAt — в пределах секунд. Автор у cron-применения — тот, кто ответил в
// чате, то есть живое имя, поэтому применение отличаем по времени, а не по
// автору.
const APPLY_WINDOW_MS = 60_000;

export function classifyVerdict(input: AuditInput): AuditClassification {
  const startMs = input.verdictCreatedAt.getTime();
  const cutoffMs = input.cutoff?.getTime() ?? Infinity;
  const after = input.events.filter((e) => e.at.getTime() >= startMs);
  const inTime = after.filter((e) => e.at.getTime() <= cutoffMs);
  const lateEvents = after.filter((e) => e.at.getTime() > cutoffMs);

  let applyEvent: AuditEvent | null = null;
  if (input.appliedAt) {
    const appliedMs = input.appliedAt.getTime();
    applyEvent =
      inTime.find((e) => e.at.getTime() >= appliedMs - 2_000 && e.at.getTime() <= appliedMs + APPLY_WINDOW_MS) ??
      null;
  }
  const appliedStatus = input.appliedAt ? (applyEvent?.to ?? input.proposed) : null;
  const humanEvents = inTime.filter((e) => e !== applyEvent);
  const lastHuman = humanEvents.length ? humanEvents[humanEvents.length - 1] : null;

  const decided = input.state === "done" && !!input.proposed && input.proposed !== "UNCLEAR";
  let kind: AuditKind;
  let humanStatus: string | null = null;

  if (input.appliedAt) {
    humanStatus = lastHuman?.to ?? appliedStatus;
    if (appliedStatus !== input.proposed) kind = "chosen_other";
    else if (lastHuman && lastHuman.to !== appliedStatus) kind = "overridden";
    else if (input.note && !(input.issueNote ?? "").includes(input.note)) kind = "note_edited";
    else kind = "confirmed";
  } else if (lastHuman && lastHuman.to !== input.statusBefore) {
    humanStatus = lastHuman.to;
    if (!decided) kind = "missed";
    else kind = lastHuman.to === input.proposed ? "confirmed" : "rejected";
  } else {
    kind = "untouched";
  }

  return {
    kind,
    appliedStatus,
    humanStatus,
    humanEvent: lastHuman,
    lateEvents,
    falseResolved: input.proposed === "RESOLVED" && ERROR_KINDS.has(kind) && humanStatus !== "RESOLVED",
    missedResolved: input.proposed !== "RESOLVED" && ERROR_KINDS.has(kind) && humanStatus === "RESOLVED",
  };
}

export type AuditItem = AuditClassification & {
  verdictId: string;
  runId: string;
  reportDate: string;
  model: string;
  startedBy: string;
  instructions: string[];
  issueId: string;
  groupName: string;
  description: string;
  telegramLink: string | null;
  state: string;
  proposed: string | null;
  statusBefore: string;
  aiNote: string | null;
  evidence: string | null;
  reason: string | null;
  error: string | null;
  issueStatus: string;
  issueNote: string | null;
  appliedBy: string | null;
  input?: string | null;
};

export type ReconcileAudit = {
  from: string;
  to: string;
  items: AuditItem[];
  counts: Record<AuditKind, number>;
  falseResolved: number;
  missedResolved: number;
  // Доля «совпало» среди тикетов, где человек дал сигнал (без «не трогали»).
  agreement: number | null;
  // «RESOLVED → IN_PROGRESS: 3» — куда чаще всего ошибается модель.
  confusions: { from: string; to: string; count: number }[];
};

export const AUDIT_MAX_DAYS = 31;

export function summarizeAudit(from: string, to: string, items: AuditItem[]): ReconcileAudit {
  const sorted = [...items].sort(
    (a, b) =>
      AUDIT_KIND_ORDER.indexOf(a.kind) - AUDIT_KIND_ORDER.indexOf(b.kind) || a.reportDate.localeCompare(b.reportDate)
  );
  const counts = Object.fromEntries(AUDIT_KIND_ORDER.map((k) => [k, 0])) as Record<AuditKind, number>;
  const confusionMap = new Map<string, { from: string; to: string; count: number }>();
  for (const item of sorted) {
    counts[item.kind]++;
    if (!ERROR_KINDS.has(item.kind)) continue;
    const fromStatus = item.state === "done" ? (item.proposed ?? "—") : item.state.toUpperCase();
    const toStatus = item.humanStatus ?? "—";
    const key = `${fromStatus}|${toStatus}`;
    const entry = confusionMap.get(key) ?? { from: fromStatus, to: toStatus, count: 0 };
    entry.count++;
    confusionMap.set(key, entry);
  }
  const signalled = sorted.length - counts.untouched;
  return {
    from,
    to,
    items: sorted,
    counts,
    falseResolved: sorted.filter((i) => i.falseResolved).length,
    missedResolved: sorted.filter((i) => i.missedResolved).length,
    agreement: signalled ? counts.confirmed / signalled : null,
    confusions: [...confusionMap.values()].sort((a, b) => b.count - a.count),
  };
}

export async function buildReconcileAudit(
  to: string,
  { days = 1, withInput = false }: { days?: number; withInput?: boolean } = {}
): Promise<ReconcileAudit> {
  const span = Math.min(Math.max(1, Math.floor(days)), AUDIT_MAX_DAYS);
  const from = shiftDateString(to, -(span - 1));
  const dates: string[] = [];
  for (let d = from; d <= to; d = shiftDateString(d, 1)) dates.push(d);

  const [runs, sendLogs] = await Promise.all([
    prisma.reconcileRun.findMany({
      where: { reportDate: { in: dates } },
      orderBy: { createdAt: "desc" },
      include: {
        verdicts: {
          where: { state: { not: "pending" } },
          // input — килобайты на тикет; нужен только для выгрузки Claude.
          omit: { input: !withInput },
          include: {
            issue: {
              select: {
                groupName: true,
                description: true,
                telegramLink: true,
                status: true,
                note: true,
                events: {
                  orderBy: { at: "asc" },
                  select: { from: true, to: true, actor: true, source: true, at: true },
                },
              },
            },
          },
        },
      },
    }),
    prisma.reportSendLog.findMany({ where: { reportDate: { in: dates } } }),
  ]);
  const sentAt = new Map(sendLogs.map((log) => [log.reportDate, log.sentAt]));

  // Тикет мог разбираться несколькими запусками (кнопка, cron, уточнение в
  // чате окна). Берём применённое решение — именно оно попало в статус, — а
  // если такого нет, самое позднее. Запуски отсортированы от новых к старым.
  type Run = (typeof runs)[number];
  type Verdict = Run["verdicts"][number];
  const latest = new Map<string, { run: Run; verdict: Verdict }>();
  for (const run of runs) {
    for (const verdict of run.verdicts) {
      const key = `${run.reportDate}:${verdict.issueId}`;
      const seen = latest.get(key);
      if (!seen || (!seen.verdict.appliedAt && verdict.appliedAt)) latest.set(key, { run, verdict });
    }
  }

  const items: AuditItem[] = [...latest.values()].map(({ run, verdict }) => ({
    ...classifyVerdict({
      verdictCreatedAt: verdict.createdAt,
      state: verdict.state,
      proposed: verdict.proposed,
      note: verdict.note,
      statusBefore: verdict.statusBefore,
      appliedAt: verdict.appliedAt,
      issueNote: verdict.issue.note,
      events: verdict.issue.events,
      cutoff: sentAt.get(run.reportDate) ?? null,
    }),
    verdictId: verdict.id,
    runId: run.id,
    reportDate: run.reportDate,
    model: run.model,
    startedBy: run.startedBy,
    instructions: run.instructions,
    issueId: verdict.issueId,
    groupName: verdict.issue.groupName,
    description: verdict.issue.description,
    telegramLink: verdict.issue.telegramLink,
    state: verdict.state,
    proposed: verdict.proposed,
    statusBefore: verdict.statusBefore,
    aiNote: verdict.note,
    evidence: verdict.evidence,
    reason: verdict.reason,
    error: verdict.error,
    issueStatus: verdict.issue.status,
    issueNote: verdict.issue.note,
    appliedBy: verdict.appliedBy,
    ...(withInput ? { input: (verdict as { input?: string | null }).input ?? null } : {}),
  }));

  return summarizeAudit(from, to, items);
}

function fmt(date: Date): string {
  return date.toLocaleString("ru-RU", { timeZone: "Asia/Almaty", dateStyle: "short", timeStyle: "short" });
}

function oneLine(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim() || "—";
}

// Markdown для Claude: вставить в чат Claude Code — по нему видно, где ошибся
// промпт. С input — ровно то, что видела модель, по каждому расхождению.
export function auditToMarkdown(audit: ReconcileAudit): string {
  const period = audit.from === audit.to ? audit.to : `${audit.from} … ${audit.to}`;
  const lines: string[] = [
    `# Аудит авто-репорта: ${period}`,
    "",
    `Тикетов с решением ИИ: ${audit.items.length}. ` +
      (audit.agreement === null
        ? "Люди ничего не трогали — сигнала нет."
        : `Совпало с людьми: ${Math.round(audit.agreement * 100)}% (без «не трогали»).`),
    `Ложных «Решено»: ${audit.falseResolved}. Пропущенных «Решено»: ${audit.missedResolved}.`,
    "",
    ...AUDIT_KIND_ORDER.filter((k) => audit.counts[k]).map((k) => `- ${AUDIT_KIND_LABEL[k]}: ${audit.counts[k]}`),
  ];
  if (audit.confusions.length) {
    lines.push("", "Куда ошибается (ИИ → человек):");
    for (const c of audit.confusions) lines.push(`- ${c.from} → ${c.to}: ${c.count}`);
  }

  const problems = audit.items.filter((i) => i.kind !== "confirmed" && i.kind !== "untouched");
  for (const item of problems) {
    lines.push(
      "",
      `## ${AUDIT_KIND_LABEL[item.kind]}${item.falseResolved ? " · ЛОЖНОЕ «РЕШЕНО»" : ""}`,
      "",
      `- Тикет: \`${item.issueId}\` · ${item.reportDate} · ${item.groupName}${item.telegramLink ? ` · ${item.telegramLink}` : ""}`,
      `- Обращение: ${oneLine(item.description)}`,
      `- Модель: ${item.model} · запуск: ${item.startedBy}` +
        (item.instructions.length ? ` · указания: ${item.instructions.map(oneLine).join(" / ")}` : ""),
      `- Было до разбора: ${item.statusBefore}`,
      `- ИИ: ${item.state === "done" ? item.proposed : item.state}${item.aiNote ? ` · заметка «${oneLine(item.aiNote)}»` : ""}`,
      `- Почему ИИ: ${oneLine(item.reason ?? item.error)}`,
      `- Цитата ИИ: ${oneLine(item.evidence)}`
    );
    if (item.appliedStatus) lines.push(`- Применено: ${item.appliedStatus} · ${item.appliedBy ?? "—"}`);
    if (item.humanEvent) {
      const e = item.humanEvent;
      lines.push(
        `- Человек: ${e.from ?? "—"} → ${e.to} · ${e.actor} · ${e.source === "chat" ? "репликой в чате" : "на сайте"} · ${fmt(e.at)}`
      );
    }
    lines.push(`- Итог сейчас: ${item.issueStatus} · заметка «${oneLine(item.issueNote)}»`);
    if (item.lateEvents.length) {
      lines.push(
        `- После отправки репорта: ${item.lateEvents.map((e) => `${e.to} (${e.actor}, ${fmt(e.at)})`).join(", ")}`
      );
    }
    if (item.input) {
      lines.push("", "<details><summary>Что видела модель</summary>", "", "```", item.input, "```", "", "</details>");
    }
  }
  if (!problems.length) lines.push("", "Расхождений нет.");
  return lines.join("\n");
}
