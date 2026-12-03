import { prisma } from "@/lib/prisma";
import { dayRangeUtc, shiftDateString } from "@/lib/date";
import {
  applyVerdicts,
  CARRY_OVER_DAYS,
  isAutoApplicable,
  startRun,
  startRunForIssues,
  stepRun,
} from "@/lib/reconcileRun";
import { autoMergeDay, type AutoMergeResult } from "@/lib/autoMerge";

// Вечерний авто-разбор: в 21:30 по Алматы (cron /api/cron/auto-reconcile)
// тот же разбор дня, что кнопка «Разобрать день» в окне «Авто-репорт», и
// сразу — применение того, что окно отметило бы галочкой само
// (isAutoApplicable). В 22:00 дежурный получает уже обновлённую сводку и до
// отправки в 10:30 может поправить руками.
//
// Защиты те же, что у ручного «Применить» (applyVerdicts): «Непонятно» и
// «Передано» не применяются, тикет, который человек тронул во время разбора,
// не перезаписывается. Выключается переменной AUTO_RECONCILE=off.
//
// Если дежурный в этот день уже сам нажимал «Разобрать день» — авто-разбор
// пропускается целиком.
//
// Повторный вызов за тот же день (cron в 21:45 — на случай, если первый не
// успел за 300 с) продолжает тот же запуск, а не начинает новый за те же
// деньги; уже применённое второй раз не применяется.

export const AUTO_RECONCILE_ACTOR = "Авто-репорт";

// Повторная проверка — те же решения ИИ, поэтому и имя то же, с пометкой
// прохода: в журнале окна видно, какой проход что применил.
export const RECHECK_ACTORS = {
  late: "Авто-репорт · 23:00",
  morning: "Авто-репорт · утро",
} as const;
export type RecheckPass = keyof typeof RECHECK_ACTORS;
const AUTO_ACTORS = [AUTO_RECONCILE_ACTOR, ...Object.values(RECHECK_ACTORS)];

export function autoReconcileEnabled(): boolean {
  return process.env.AUTO_RECONCILE?.trim().toLowerCase() !== "off";
}

export function recheckEnabled(): boolean {
  return autoReconcileEnabled() && process.env.RECONCILE_RECHECK?.trim().toLowerCase() !== "off";
}

export type AutoReconcileResult = {
  runId: string | null;
  remaining: number;
  applied: number;
  skipped: number;
  // Почему авто-разбор не запускался вовсе.
  skippedRun?: string;
  // Сколько тикетов взяла повторная проверка.
  candidates?: number;
  // Что слил авто-поиск дублей перед разбором (lib/autoMerge.ts).
  merge?: AutoMergeResult;
};

// Слить дубли дня перед разбором — тогда статус ставится уже по общей
// переписке. Сбой слияния разбор не останавливает: дубли останутся как были.
async function mergeBeforeRun(reportDate: string, actor: string, ask: boolean): Promise<AutoMergeResult> {
  try {
    return await autoMergeDay(reportDate, actor, { ask });
  } catch (error) {
    console.error("[autoReconcile] auto-merge failed", error instanceof Error ? error.name : "unknown");
    return { merged: 0, groups: 0, asked: 0, skipped: "ошибка слияния" };
  }
}

// Шаг длится как самый долгий тикет (до ~2 мин с повтором к запасной
// модели), поэтому новый шаг начинаем, только если до deadline больше
// этого. Не успели — доделает повторный вызов cron через 15 минут.
const STEP_BUDGET_MS = 130_000;

async function finishAndApply(runId: string, actor: string, deadline: number) {
  let remaining = await prisma.reconcileVerdict.count({ where: { runId, state: "pending" } });
  while (remaining > 0 && Date.now() + STEP_BUDGET_MS < deadline) {
    ({ remaining } = await stepRun(runId));
  }
  const verdicts = await prisma.reconcileVerdict.findMany({
    where: { runId },
    select: { id: true, state: true, appliedAt: true, proposed: true, statusBefore: true },
  });
  const items = verdicts.filter(isAutoApplicable).map((v) => ({ verdictId: v.id }));
  const outcomes = items.length ? await applyVerdicts(runId, items, actor, { automatic: true }) : [];
  return {
    remaining,
    applied: outcomes.filter((o) => o.applied).length,
    skipped: outcomes.filter((o) => !o.applied).length,
  };
}

export async function runAutoReconcile(reportDate: string, deadline: number): Promise<AutoReconcileResult> {
  const existing = await prisma.reconcileRun.findFirst({
    where: { reportDate, startedBy: AUTO_RECONCILE_ACTOR, instructions: { isEmpty: true } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  // Дежурный уже разбирал этот день сам (кнопка «Разобрать день») — он и
  // решил, что применять. Второй разбор за деньги и поверх его выбора не
  // нужен. Уточнения из чата окна (instructions) — не разбор дня, их не
  // считаем. Свой начатый запуск (21:30 → добор в 21:45) доделываем всегда.
  if (!existing) {
    const manual = await prisma.reconcileRun.findFirst({
      where: { reportDate, startedBy: { notIn: AUTO_ACTORS }, instructions: { isEmpty: true }, scope: "day" },
      orderBy: { createdAt: "desc" },
      select: { startedBy: true },
    });
    if (manual) {
      return { runId: null, remaining: 0, applied: 0, skipped: 0, skippedRun: `день уже разбирал ${manual.startedBy}` };
    }
  }
  // Дубли — до заведения запуска: в него попадут уже слитые тикеты. В 21:30
  // про сомнительные группы спрашиваем дежурного в Telegram.
  const merge = existing ? undefined : await mergeBeforeRun(reportDate, AUTO_RECONCILE_ACTOR, true);
  const run = existing ?? (await startRun(reportDate, AUTO_RECONCILE_ACTOR));
  return { runId: run.id, merge, ...(await finishAndApply(run.id, AUTO_RECONCILE_ACTOR, deadline)) };
}

// ── Повторная проверка ──────────────────────────────────────────────────
// Вечерний разбор в 21:30 идёт раньше, чем дежурный успевает ответить: он
// отвечает в чатах до ночи, а в 21:30 модель видит только «қарап жатырмыз»
// и ставит «В работе». 30.11.2026 так 9 тикетов, решённых в 23:00, остались
// у ИИ нерешёнными, и дежурный двигал их руками (аудит, README → «Аудит»).
//
// Поэтому в 23:00 (за сегодня) и в 08:30 (за вчера — до утреннего вопроса
// дежурному в 09:00 и отправки репорта в 10:30) ИИ ещё раз смотрит только тикеты, по которым после его последнего
// решения пришли новые сообщения. Тикет, который человек после этих
// сообщений двигал сам (сайт, канбан, кнопка в Telegram), не трогаем: его
// решение важнее.

export type RecheckIssue = {
  id: string;
  reportDate: string;
  lastVerdictAt: Date | null;
  lastMessageAt: Date | null;
  lastManualAt: Date | null;
};

// Чистая проверка — отдельно, чтобы покрыть тестом.
export function needsRecheck(issue: RecheckIssue, reportDate: string, dayStart: Date): boolean {
  if (!issue.lastMessageAt) return false;
  // Ничего нового с последнего решения ИИ.
  if (issue.lastVerdictAt && issue.lastMessageAt <= issue.lastVerdictAt) return false;
  // Старший тикет без решения ИИ — только если о нём писали в этот день.
  if (!issue.lastVerdictAt && issue.reportDate < reportDate && issue.lastMessageAt < dayStart) return false;
  // Человек сам решил уже после последнего сообщения.
  if (issue.lastManualAt && issue.lastManualAt >= issue.lastMessageAt) return false;
  return true;
}

export async function recheckCandidates(reportDate: string): Promise<string[]> {
  const { start } = dayRangeUtc(reportDate);
  const issues = await prisma.issue.findMany({
    where: {
      status: { not: "RESOLVED" },
      reportDate: { gte: shiftDateString(reportDate, -CARRY_OVER_DAYS), lte: reportDate },
    },
    select: {
      id: true,
      reportDate: true,
      reconcileVerdicts: {
        where: { state: { not: "pending" } },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { createdAt: true },
      },
      events: { where: { source: "app" }, orderBy: { at: "desc" }, take: 1, select: { at: true } },
      sourceMessages: { orderBy: { receivedAt: "desc" }, take: 1, select: { receivedAt: true } },
      agentReplies: { orderBy: { receivedAt: "desc" }, take: 1, select: { receivedAt: true } },
    },
  });
  return issues
    .filter((issue) => {
      const messages = [issue.sourceMessages[0]?.receivedAt, issue.agentReplies[0]?.receivedAt].filter(
        (d): d is Date => !!d
      );
      return needsRecheck(
        {
          id: issue.id,
          reportDate: issue.reportDate,
          lastVerdictAt: issue.reconcileVerdicts[0]?.createdAt ?? null,
          lastMessageAt: messages.length ? new Date(Math.max(...messages.map((d) => d.getTime()))) : null,
          lastManualAt: issue.events[0]?.at ?? null,
        },
        reportDate,
        start
      );
    })
    .map((issue) => issue.id);
}

// Повторный вызов того же прохода (cron через 15 минут) доделывает свой
// запуск, а не заводит новый.
const RECHECK_CONTINUE_MS = 60 * 60 * 1000;

export async function runRecheck(reportDate: string, pass: RecheckPass, deadline: number): Promise<AutoReconcileResult> {
  const actor = RECHECK_ACTORS[pass];
  const empty = { runId: null, remaining: 0, applied: 0, skipped: 0 };
  // Утром — только пока вчерашний репорт не ушёл: после отправки править
  // статусы уже незачем, боссы прочитали.
  if (pass === "morning" && (await prisma.reportSendLog.findUnique({ where: { reportDate } }))) {
    return { ...empty, skippedRun: "репорт уже отправлен" };
  }
  const existing = await prisma.reconcileRun.findFirst({
    where: { reportDate, startedBy: actor, createdAt: { gte: new Date(Date.now() - RECHECK_CONTINUE_MS) } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (existing) return { runId: existing.id, ...(await finishAndApply(existing.id, actor, deadline)) };

  // Дубли, пришедшие после 21:30, — сливаем только уверенные, без вопросов.
  const merge = await mergeBeforeRun(reportDate, actor, false);
  const ids = await recheckCandidates(reportDate);
  if (!ids.length) return { ...empty, merge, candidates: 0, skippedRun: "нет тикетов с новыми сообщениями" };
  const run = await startRunForIssues(reportDate, actor, ids);
  return { runId: run.id, merge, candidates: ids.length, ...(await finishAndApply(run.id, actor, deadline)) };
}
