import { prisma } from "@/lib/prisma";
import { shiftDateString } from "@/lib/date";

// Аудит «Авто-репорта»: что ИИ предложил по тикету и что с этим потом сделали
// люди. Разбор применяется сам (cron 21:30), а до отправки репорта (10:30)
// дежурный поправляет руками — каждая такая поправка и есть ошибка модели,
// найденная бесплатно, без ручной разметки эталона. Аудит собирает их в один
// список, чтобы по нему править правила (RECONCILE_RULES) и пополнять
// scripts/eval-reconcile-gold.json.
//
// Модель здесь не вызывается — только база: ReconcileVerdict (что предложил
// ИИ), IssueEvent (кто и когда двигал статус после), Issue (итог и заметка).

export type AuditKind =
  // ИИ применил, человек потом поставил другой статус.
  | "overridden"
  // При применении человек сам выбрал другой статус («Поставить: …»).
  | "chosen_other"
  // ИИ предложил, не применили, человек поставил другое.
  | "rejected"
  // ИИ не решил («Непонятно», пропуск, ошибка), а человек поставил статус.
  | "missed"
  // Статус оставили, но заметку ИИ переписали.
  | "note_edited"
  // Человек согласился: применил как есть или сам поставил то же.
  | "confirmed"
  // Никто ничего не трогал — сигнала нет.
  | "untouched";

export const AUDIT_KIND_LABEL: Record<AuditKind, string> = {
  overridden: "Применили, потом исправили",
  chosen_other: "При применении выбрали другой статус",
  rejected: "Не применили, поставили другое",
  missed: "ИИ не решил, человек решил",
  note_edited: "Переписали заметку",
  confirmed: "Совпало",
  untouched: "Не трогали",
};

// Порядок в отчёте: сначала то, что ушло бы боссам неверно.
export const AUDIT_KIND_ORDER: AuditKind[] = [
  "overridden",
  "chosen_other",
  "rejected",
  "missed",
  "note_edited",
  "confirmed",
  "untouched",
];

const ERROR_KINDS = new Set<AuditKind>(["overridden", "chosen_other", "rejected", "missed"]);

export type AuditEvent = { from: string | null; to: string; actor: string; source: string; at: Date };

// Откуда смена статуса: само «Применить» (ИИ), правка человека на сайте или
// кнопкой в Telegram (source "app": канбан, карточка, разбор по одному) или
// реплика/реакция в рабочем чате (source "chat" — новая информация из чата,
// а не исправление ИИ).
// "later_apply" — применение решения ДРУГОГО разбора (обычно вечерний
// авто-разбор следующего дня, который подхватил вчерашний тикет): это снова
// решение ИИ, а не правка человека. У него source "chat" и автор — тот, кто
// ответил в чате, поэтому без этой проверки оно выглядело бы как реплика.
export type AuditEventRole = "apply" | "later_apply" | "manual" | "chat";
export type AuditTrailEvent = AuditEvent & { role: AuditEventRole; afterReport: boolean };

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
  // Когда применялись решения других разборов этого тикета.
  otherApplies?: Date[];
  // Когда ушёл репорт за этот день (null — ещё не ушёл). Правки после него
  // тоже считаются — дежурный часто применяет всё разом, а поправляет в
  // канбане позже, — но в цепочке помечены.
  reportSentAt: Date | null;
};

export type AuditClassification = {
  kind: AuditKind;
  // Статус, который поставили при применении (может отличаться от proposed).
  appliedStatus: string | null;
  // Последний статус от людей в пределах окна аудита.
  humanStatus: string | null;
  humanEvent: AuditTrailEvent | null;
  // Всё, что было с тикетом после разбора, по порядку.
  trail: AuditTrailEvent[];
  // Смены уже за окном аудита (в классификации не участвуют).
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
// Сколько после разбора смена статуса ещё считается ответом на решение ИИ,
// а не новым поворотом: вечер, утро до репорта и следующий рабочий день.
export const AUDIT_HORIZON_MS = 48 * 60 * 60 * 1000;

export function classifyVerdict(input: AuditInput): AuditClassification {
  const startMs = input.verdictCreatedAt.getTime();
  const horizonMs = startMs + AUDIT_HORIZON_MS;
  const sentMs = input.reportSentAt?.getTime() ?? Infinity;
  const after = input.events.filter((e) => e.at.getTime() >= startMs);
  const lateEvents = after.filter((e) => e.at.getTime() > horizonMs);
  const inWindow = after.filter((e) => e.at.getTime() <= horizonMs);

  let applyEvent: AuditEvent | null = null;
  if (input.appliedAt) {
    const appliedMs = input.appliedAt.getTime();
    applyEvent =
      inWindow.find((e) => e.at.getTime() >= appliedMs - 2_000 && e.at.getTime() <= appliedMs + APPLY_WINDOW_MS) ??
      null;
  }
  const nearOtherApply = (e: AuditEvent) =>
    (input.otherApplies ?? []).some(
      (t) => e.at.getTime() >= t.getTime() - 2_000 && e.at.getTime() <= t.getTime() + APPLY_WINDOW_MS
    );
  const trail: AuditTrailEvent[] = inWindow.map((e) => ({
    ...e,
    role:
      e === applyEvent
        ? "apply"
        : e.source !== "app" && nearOtherApply(e)
          ? "later_apply"
          : e.source === "app"
            ? "manual"
            : "chat",
    afterReport: e.at.getTime() > sentMs,
  }));
  const appliedStatus = input.appliedAt ? (applyEvent?.to ?? input.proposed) : null;
  const humanEvents = trail.filter((e) => e.role === "manual" || e.role === "chat");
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
    trail,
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
  // Дубли, которые авто-репорт слил сам (AutoMerge): ошибочное слияние
  // видно только здесь — источник удалён.
  merges: AuditMerge[];
};

export type AuditMerge = {
  reportDate: string;
  actor: string;
  reason: string;
  target: { id: string; groupName: string; description: string; status: string } | null;
  source: { id: string; groupName: string; description: string; status: string };
  createdAt: Date;
};

export const AUDIT_MAX_DAYS = 31;

export function summarizeAudit(from: string, to: string, items: AuditItem[], merges: AuditMerge[] = []): ReconcileAudit {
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
    merges,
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
  // Применения всех разборов этих тикетов, включая разборы других дней.
  const issueIds = [...new Set(runs.flatMap((r) => r.verdicts.map((v) => v.issueId)))];
  const applies = issueIds.length
    ? await prisma.reconcileVerdict.findMany({
        where: { issueId: { in: issueIds }, appliedAt: { not: null } },
        select: { id: true, issueId: true, appliedAt: true },
      })
    : [];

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
      otherApplies: applies
        .filter((a) => a.issueId === verdict.issueId && a.id !== verdict.id && a.appliedAt)
        .map((a) => a.appliedAt as Date),
      reportSentAt: sentAt.get(run.reportDate) ?? null,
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

  const autoMerges = await prisma.autoMerge.findMany({
    where: { reportDate: { in: dates } },
    orderBy: { createdAt: "asc" },
    include: { target: { select: { id: true, groupName: true, description: true, status: true } } },
  });
  const merges: AuditMerge[] = autoMerges.map((m) => ({
    reportDate: m.reportDate,
    actor: m.actor,
    reason: m.reason,
    target: m.target,
    source: { id: m.sourceId, groupName: m.sourceGroup, description: m.sourceDescription, status: m.sourceStatus },
    createdAt: m.createdAt,
  }));

  return summarizeAudit(from, to, items, merges);
}

function fmt(date: Date): string {
  return date.toLocaleString("ru-RU", { timeZone: "Asia/Almaty", dateStyle: "short", timeStyle: "short" });
}

function oneLine(text: string | null | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim() || "—";
}

const ROLE_LABEL: Record<AuditEventRole, string> = {
  apply: "применение решения ИИ",
  later_apply: "применение другого разбора ИИ (позже)",
  manual: "человек на сайте/в канбане или кнопкой в Telegram",
  chat: "реплика или реакция в рабочем чате",
};

// Markdown для ИИ-разработчика этого сайта (Claude Code в репозитории), а не
// для дежурного: по нему решают, какое правило промпта, какое знание о
// платформе или какой кусок сбора переписки дать модели разбора. Поэтому
// вместе с каждым расхождением — ровно то, что видела модель, и вся цепочка
// правок после разбора.
// all — ещё и совпавшие решения (с тем, что видела модель): контрольная
// выборка для scripts/replay-reconcile-audit.ts, чтобы новая правка правил не
// сломала то, что ИИ уже решал верно.
export function auditToMarkdown(audit: ReconcileAudit, { all = false }: { all?: boolean } = {}): string {
  const period = audit.from === audit.to ? audit.to : `${audit.from} … ${audit.to}`;
  const lines: string[] = [
    `# Аудит авто-репорта: ${period}`,
    "",
    "> Для ИИ-разработчика. Это правки людей поверх решений модели разбора",
    "> (`src/lib/reconcilePrompt.ts`). По каждому расхождению определи причину:",
    "> правило промпта, недостающее знание о платформе/жаргоне, неполная",
    "> переписка (сбор контекста), шум человека или новый поворот после разбора.",
    "> Порядок работы — CLAUDE.md → «Аудит авто-репорта».",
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
  const shown = all ? audit.items.filter((i) => i.kind !== "untouched") : problems;
  for (const item of shown) {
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
      `- Цитата ИИ: ${oneLine(item.evidence)}`,
      `- Итог у людей: ${item.humanStatus ?? item.issueStatus} · заметка сейчас «${oneLine(item.issueNote)}»`
    );
    if (item.trail.length) {
      lines.push("- Что было после разбора:");
      for (const e of item.trail) {
        lines.push(
          `  - ${fmt(e.at)} ${e.from ?? "—"} → ${e.to} · ${e.actor} · ${ROLE_LABEL[e.role]}${e.afterReport ? " · после отправки репорта" : ""}`
        );
      }
    }
    if (item.lateEvents.length) {
      lines.push(
        `- Позже 48 ч (не считается): ${item.lateEvents.map((e) => `${e.to} (${e.actor}, ${fmt(e.at)})`).join(", ")}`
      );
    }
    if (item.input) {
      lines.push("", "<details><summary>Что видела модель</summary>", "", "```", item.input, "```", "", "</details>");
    }
  }
  if (!problems.length) lines.push("", "Расхождений нет.");
  if (audit.merges.length) {
    lines.push(
      "",
      `## Слияния дублей ИИ: ${audit.merges.length}`,
      "",
      "> Источник удалён и влит в цель. Проверь, правда ли это одна проблема: разные ученики со",
      "> своей причиной (доступ, почта, оплата) — ошибочное слияние, правило — `AUTO_MERGE_PROMPT`",
      "> в `src/lib/autoMerge.ts`."
    );
    for (const m of audit.merges) {
      lines.push(
        "",
        `- ${m.reportDate} · ${m.actor} · ${oneLine(m.reason)}`,
        `  - цель: ${m.target ? `\`${m.target.id}\` · ${m.target.groupName} · ${m.target.status} · ${oneLine(m.target.description)}` : "удалена"}`,
        `  - влит: \`${m.source.id}\` · ${m.source.groupName} · был ${m.source.status} · ${oneLine(m.source.description)}`
      );
    }
  }
  return lines.join("\n");
}
