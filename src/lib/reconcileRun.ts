import { prisma } from "@/lib/prisma";
import { dayRangeUtc, shiftDateString } from "@/lib/date";
import type { IssueStatus } from "@/lib/status";
import { changeIssueStatus } from "@/lib/issueStatus";
import { collectResolutionContext, resolverName } from "@/lib/resolutionNote";
import { findResolvedSiblings, findSplitOriginal, type ResolvedSibling } from "@/lib/relatedIssue";
import { buildUserText, reconcileIssue, type ReconcileProvider } from "@/lib/dayReconcile";
import { isReconcileScope, MAX_CHAT_TURNS, type ReconcileChatOptions, type ReconcileScope } from "@/lib/reconcileChat";
import { maskSensitiveForAi } from "@/lib/textClean";

// «Авто-репорт» по кнопке на доске: запуск, пошаговый разбор и применение.
//
// Разбор идёт шагами по несколько тикетов, а не одним запросом на весь день:
// на тикет уходит 3–8 секунд модели, и тридцать тикетов одним вызовом
// упёрлись бы в лимит функции Vercel, а человек смотрел бы на вечный
// спиннер. Шагами — и прогресс виден, и ничего не обрывается.
//
// Ничего не меняется само. Статус тикета меняется только в applyVerdicts —
// когда человек отметил решения и нажал «Применить».

// Модель разбора — переменной RECONCILE_MODEL: «anthropic:<модель>» (Claude,
// нужен ANTHROPIC_API_KEY; «claude:» — то же самое), «gemini:<модель>» (нужен
// GEMINI_REPORT_KEY), «openrouter:<модель>» (нужен OPENROUTER_API_KEY) или
// «groq».
// Запасная модель для повтора: другая, чем основная, чтобы сбой одной не
// оставлял тикет с «ИИ не ответил». RECONCILE_FALLBACK — «anthropic:<модель>»,
// «openrouter:<модель>», «groq» или «none»; по умолчанию DeepSeek Flash через
// OpenRouter (дешёвый и на наших тикетах почти не хуже MiMo), без ключа
// OpenRouter — Groq.
function anthropicModel(spec: string | undefined): string | null {
  const match = spec?.match(/^(?:anthropic|claude):(.+)$/);
  return match && process.env.ANTHROPIC_API_KEY ? match[1].trim() : null;
}

export function fallbackProvider(primary: ReconcileProvider): ReconcileProvider | null {
  const spec = process.env.RECONCILE_FALLBACK?.trim();
  if (spec === "none") return null;
  const claude = anthropicModel(spec);
  const candidate: ReconcileProvider | null =
    spec === "groq"
      ? { kind: "groq", model: "groq" }
      : claude
        ? { kind: "anthropic", model: claude }
        : process.env.OPENROUTER_API_KEY
        ? {
            kind: "openrouter",
            model: spec?.startsWith("openrouter:")
              ? spec.slice("openrouter:".length)
              : "deepseek/deepseek-v4.1-flash",
          }
        : process.env.GROQ_API_KEY
          ? { kind: "groq", model: "groq" }
          : null;
  if (!candidate) return null;
  if (candidate.kind !== primary.kind || candidate.model !== primary.model) return candidate;
  // Запасная совпала с основной — тогда Groq, если основная не он.
  return primary.kind !== "groq" && process.env.GROQ_API_KEY ? { kind: "groq", model: "groq" } : null;
}

export function reconcileProvider(): ReconcileProvider {
  const spec = process.env.RECONCILE_MODEL?.trim();
  if (spec === "groq") return { kind: "groq", model: "groq" };
  const claude = anthropicModel(spec);
  if (claude) return { kind: "anthropic", model: claude };
  if (spec?.startsWith("gemini:") && process.env.GEMINI_REPORT_KEY) {
    return { kind: "gemini", model: spec.slice("gemini:".length) };
  }
  if (spec?.startsWith("openrouter:") && process.env.OPENROUTER_API_KEY) {
    return { kind: "openrouter", model: spec.slice("openrouter:".length) };
  }
  // По умолчанию — Groq, которым проект уже пользуется. Бесплатный ключ
  // Gemini упирается в дневную квоту (429) посреди разбора, поэтому Gemini
  // включается только явно: RECONCILE_MODEL=gemini:gemini-flash-latest.
  return { kind: "groq", model: "groq" };
}

function providerLabel(provider: ReconcileProvider): string {
  return provider.kind === "groq" ? "groq" : `${provider.kind}:${provider.model}`;
}

// Какие тикеты разбирать: все нерешённые тикеты дня. «Отправлено» тоже —
// часто по нему уже ответили в чате, просто карточку не тронули.
// Сколько дней назад ещё смотрим на незакрытые тикеты, по которым в
// разбираемый день была переписка.
export const CARRY_OVER_DAYS = 7;

// Шаг не живёт дольше maxDuration маршрута (300 с): метка claimedAt старше
// этого — шаг умер, тикет снова свободен.
const CLAIM_STALE_MS = 330_000;

function claimFree(now: Date) {
  return [{ claimedAt: null }, { claimedAt: { lt: new Date(now.getTime() - CLAIM_STALE_MS) } }];
}

// Разбор этого дня, который кто-то гоняет прямо сейчас: только что заведён
// или его шаг взял тикеты недавно. Второй «Разобрать день» из другой
// вкладки (или у коллеги) присоединяется к нему, а не разбирает те же
// тикеты заново за те же деньги.
async function activeRunFor(reportDate: string) {
  const now = Date.now();
  return prisma.reconcileRun.findFirst({
    where: {
      reportDate,
      instructions: { isEmpty: true },
      finishedAt: null,
      OR: [
        { createdAt: { gte: new Date(now - 120_000) } },
        { verdicts: { some: { claimedAt: { gte: new Date(now - CLAIM_STALE_MS) } } } },
      ],
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
}

export async function startRun(reportDate: string, startedBy: string, options: ReconcileChatOptions = {}) {
  const instruction = options.instruction?.trim();
  let instructions: string[] = [];
  let previousScope: ReconcileScope | undefined;
  if (instruction) {
    if (options.previousRunId) {
      const previous = await prisma.reconcileRun.findFirst({
        where: { id: options.previousRunId, reportDate, startedBy },
        select: { instructions: true, scope: true },
      });
      if (!previous) throw new Error("Диалог не найден. Начните новый диалог.");
      if (previous.instructions.length >= MAX_CHAT_TURNS) throw new Error("В диалоге уже 8 сообщений. Начните новый и укажите тему целиком.");
      instructions = previous.instructions;
      previousScope = isReconcileScope(previous.scope) ? previous.scope : "day";
    }
    instructions = [...instructions, maskSensitiveForAi(instruction)];
  }
  const scope = instruction ? previousScope ?? options.scope ?? "day" : "day";
  const active = instruction ? null : await activeRunFor(reportDate);
  if (active) return active;
  const days = scope === "last_3" ? 3 : scope === "last_7" ? 7 : scope === "last_14" ? 14 : null;
  const today = await prisma.issue.findMany({
    where: {
      reportDate: scope === "all_open" ? { lte: reportDate } : days ? {
        gte: shiftDateString(reportDate, 1 - days), lte: reportDate,
      } : reportDate,
      status: { not: "RESOLVED" },
    },
    select: { id: true, status: true, updatedAt: true },
    orderBy: { createdAt: "asc" },
  });
  // Плюс вчерашние (и старше, до недели) незакрытые тикеты, по которым в
  // ЭТОТ день писали в чате. Иначе ответ дежурного на вчерашнее обращение
  // («<почта> <пароль> — осымен кіреді» 25.09 на тикет от 24.09) не видел
  // ни один разбор: вчерашний уже прошёл, а сегодняшний берёт только
  // сегодняшние тикеты.
  const { start, end } = dayRangeUtc(reportDate);
  const earlier = instruction ? [] : await prisma.issue.findMany({
    where: {
      reportDate: { gte: shiftDateString(reportDate, -CARRY_OVER_DAYS), lt: reportDate },
      status: { not: "RESOLVED" },
      OR: [
        { sourceMessages: { some: { receivedAt: { gte: start, lt: end } } } },
        { agentReplies: { some: { receivedAt: { gte: start, lt: end } } } },
      ],
    },
    select: { id: true, status: true, updatedAt: true },
    orderBy: { createdAt: "asc" },
  });
  const issues = [...earlier, ...today];
  return prisma.reconcileRun.create({
    data: {
      reportDate,
      startedBy,
      instructions,
      scope,
      model: providerLabel(reconcileProvider()),
      finishedAt: issues.length === 0 ? new Date() : null,
      verdicts: {
        create: issues.map((issue) => ({ issueId: issue.id, statusBefore: issue.status, issueUpdatedAt: issue.updatedAt })),
      },
    },
  });
}

// Повторная проверка (23:00 и утром, см. lib/autoReconcile.ts): запуск только
// по выбранным тикетам, а не по всему дню.
export async function startRunForIssues(reportDate: string, startedBy: string, issueIds: string[]) {
  const issues = await prisma.issue.findMany({
    where: { id: { in: issueIds }, status: { not: "RESOLVED" } },
    select: { id: true, status: true, updatedAt: true },
    orderBy: { createdAt: "asc" },
  });
  return prisma.reconcileRun.create({
    data: {
      reportDate,
      startedBy,
      model: providerLabel(reconcileProvider()),
      finishedAt: issues.length === 0 ? new Date() : null,
      verdicts: {
        create: issues.map((issue) => ({ issueId: issue.id, statusBefore: issue.status, issueUpdatedAt: issue.updatedAt })),
      },
    },
  });
}

// Почему тикет пропущен — словами для окна, а не кодом.
const SKIP_REASON: Record<"no-agent-ids" | "no-issue-messages" | "no-agent-messages", string> = {
  "no-agent-ids": "не задан список агентов (OWN_AGENT_TELEGRAM_IDS) — своих реплик не отличить",
  "no-issue-messages": "к тикету не привязано ни одного сообщения из чата",
  "no-agent-messages": "в чате по нему никто из агентов не отвечал",
};

// Чьё имя пойдёт в «X шешті». Решено по соседней группе (цитата — из её
// решения) — решал тот, кто решал там: «Тикош шешті, …» в заметке соседа.
// Иначе — кто ответил в этом чате; без точной переписки — никто (подставится
// тот, кто применит).
function resolverFor(
  verdict: { status: string; evidence: string },
  siblings: ResolvedSibling[],
  general: { text: string; author: string | null }[],
  context: Awaited<ReturnType<typeof collectResolutionContext>>
): string | null {
  if (verdict.status === "RESOLVED" && verdict.evidence) {
    // Модель видела заметку соседа уже замаскированной (buildUserText) —
    // и цитирует её такой же: сравнивать надо с маской, а не с сырой.
    const source = siblings.find((s) => s.note && maskSensitiveForAi(s.note).includes(verdict.evidence));
    const name = source?.note?.match(/^\s*([^,]+?)\s+шешті/)?.[1];
    if (source) return name ?? null;
    // Решено общим сообщением агента — его автор и решал.
    const said = general.find((g) => g.text.includes(verdict.evidence));
    if (said) return said.author;
  }
  if (!context.ok || !context.context.exact) return null;
  // Наши не писали, решил сам куратор («тауып алдым») — в репорт не должно
  // уйти «Ерош шешті» от того, кто нажал «Применить».
  const thread = context.context.thread;
  if (thread.length > 0 && thread.every((line) => line.from === "curator")) return "Куратор өзі";
  return resolverName(context.context);
}

type PendingVerdict = { id: string; issueId: string; issue: { description: string; groupName: string; reportDate: string } };

// Суждение по одному тикету запуска — пишет результат в его строку журнала.
async function judgeVerdict(verdict: PendingVerdict, provider: ReconcileProvider, instructions: string[] = []): Promise<void> {
  // Всё, что нужно модели, — одновременно: проверка «не продолжение ли»
  // ходит в Groq до трёх раз подряд, и раньше модель разбора ждала её.
  //
  // Та же общая поломка могла быть решена в другой группе (см.
  // findResolvedSiblings) — тогда есть о чём судить даже без нашего ответа
  // в этом чате: часто здесь и не отвечали, ответили там. Не продолжение ли
  // это другого открытого тикета того же автора — тогда окно предложит
  // объединить (как тикеты Амины за 24 и 25.09); сбой этой проверки разбор
  // не роняет.
  const [context, siblings, mergeTargetId] = await Promise.all([
    collectResolutionContext(verdict.issueId),
    instructions.length ? Promise.resolve([] as ResolvedSibling[]) : findResolvedSiblings(verdict.issueId),
    instructions.length ? Promise.resolve(null) : findSplitOriginal(verdict.issueId).then(
      (original) => original?.id ?? null,
      () => null
    ),
  ]);
  const thread = context.ok && context.context.exact ? context.context.thread : [];
  // Общие сообщения агентов в чате — даже при неточной переписке: ответ
  // «всем сразу» без стрелки и есть типичный случай, когда точной нет.
  const general = context.ok ? context.context.general : [];
  // Судим только по точно привязанным репликам: найденные догадкой по окну
  // времени могут быть о соседнем тикете, а ошибка тут уходит в репорт.
  if (!instructions.length && (!context.ok || !context.context.exact) && siblings.length === 0 && general.length === 0) {
    // updateMany, а не update: тикет могли объединить посреди разбора, и его
    // строка журнала ушла каскадом — тогда писать некуда, и это не ошибка.
    await prisma.reconcileVerdict.updateMany({
      where: { id: verdict.id },
      data: {
        state: "skipped",
        proposed: "UNCLEAR",
        error: context.ok ? "переписка найдена только догадкой — судить рискованно" : SKIP_REASON[context.reason],
        mergeTargetId,
      },
    });
    return;
  }

  // Что видела модель — в журнал: по нему ошибка разбора видна сразу.
  const description = `${verdict.issue.description}\nГруппа: ${verdict.issue.groupName}\nДата тикета: ${verdict.issue.reportDate}`;
  const input = buildUserText(description, thread, siblings, general, instructions);
  let result = await reconcileIssue(provider, description, thread, siblings, general, instructions);
  // Сетевой сбой, «модель перегружена» (503), пустой ответ и минутный лимит
  // Groq проходят сами — один повтор (на прогонах по прошлым дням так падало
  // 2–14% запросов). Groq считает лимит поминутно (8000 токенов на ключ,
  // с рассуждениями high это 3 тикета) — ему пауза 15 секунд; у остальных
  // сбой случайный, хватит 3. Исчерпанную квоту (429) повтор к той же
  // модели не спасёт — но запасная другая, со своим ключом и лимитом, и к
  // ней идём и после 429.
  //
  // Повтор — к запасной модели (fallbackProvider): у MiMo бывают серии пустых
  // ответов, и повтор к ней же 25.09 дважды подряд вернул пусто по тикету,
  // который она же через минуту разобрала верно.
  let answeredBy: ReconcileProvider = provider;
  const retry = fallbackProvider(provider) ?? provider;
  const exhausted = !result.ok && /^429|quota|RESOURCE_EXHAUSTED/i.test(result.error);
  if (!result.ok && !(exhausted && retry === provider)) {
    await new Promise((resolve) => setTimeout(resolve, retry.kind === "groq" ? 15_000 : 3000));
    result = await reconcileIssue(retry, description, thread, siblings, general, instructions);
    answeredBy = retry;
  }
  if (result.ok && answeredBy !== provider) {
    result.verdict.reason = `${result.verdict.reason} (ответила запасная модель: ${providerLabel(answeredBy)})`.trim();
  }
  await prisma.reconcileVerdict.updateMany({
    where: { id: verdict.id },
    data: result.ok
      ? {
          state: "done",
          proposed: result.verdict.status,
          note: result.verdict.note,
          evidence: result.verdict.evidence,
          reason: result.verdict.reason || null,
          resolver: instructions.length ? null : resolverFor(result.verdict, siblings, general, context),
          input,
          mergeTargetId,
        }
      : { state: "error", error: result.error.slice(0, 300), input, mergeTargetId },
  });
}

// Разобрать следующие несколько тикетов запуска.
export async function stepRun(runId: string): Promise<{ remaining: number }> {
  const run = await prisma.reconcileRun.findUnique({ where: { id: runId }, select: { id: true, instructions: true } });
  if (!run) return { remaining: 0 };

  const provider = reconcileProvider();
  // Шаг ждёт самый медленный ответ: медиана у моделей ~1 с, но каждый
  // десятый — 5–25 с. Чем больше тикетов в шаге, тем реже этот хвост
  // повторяется. Groq держим на 3 — его лимит 8000 токенов в минуту на ключ;
  // у OpenRouter такого лимита нет. Тикеты шага идут одновременно, поэтому
  // шаг длится как самый долгий тикет (110 с + повтор к запасной), а не
  // как их сумма — в maxDuration маршрута (300 с) влезает и 10. Хвост
  // долгих размышлений MiMo обрезан (max_tokens в askOpenRouter), так что
  // 30 тикетов — три шага вместо пяти.
  const batch = provider.kind === "groq" ? 3 : 10;
  const now = new Date();
  const free = await prisma.reconcileVerdict.findMany({
    where: { runId, state: "pending", OR: claimFree(now) },
    orderBy: { createdAt: "asc" },
    take: batch,
    select: { id: true, issueId: true, issue: { select: { description: true, groupName: true, reportDate: true } } },
  });
  // Берём тикеты за собой условной записью: если этот же запуск гоняет
  // вторая вкладка, её шаг возьмёт следующие, а не те же (раньше оба
  // разбирали одни и те же тикеты — вдвое дороже, и побеждал последний).
  const claims = await Promise.all(
    free.map((verdict) =>
      prisma.reconcileVerdict.updateMany({
        where: { id: verdict.id, state: "pending", OR: claimFree(now) },
        data: { claimedAt: now },
      })
    )
  );
  const pending = free.filter((_, i) => claims[i].count === 1);

  // Тикеты шага — одновременно: по очереди вечер в 40 тикетов ждал бы
  // минуты. Упёршийся в лимит ключ Groq сменяет следующий.
  await Promise.all(pending.map(async (verdict) => {
    try {
      await judgeVerdict(verdict, provider, run.instructions);
    } catch {
      await prisma.reconcileVerdict.updateMany({
        where: { id: verdict.id, state: "pending" },
        data: { state: "error", error: "Не удалось проверить тикет. Запустите новый разбор." },
      });
    }
  }));

  // Всё оставшееся разбирает чужой шаг — не крутим пустые шаги подряд,
  // ждём, пока он допишет.
  if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 5000));

  const remaining = await prisma.reconcileVerdict.count({ where: { runId, state: "pending" } });
  if (remaining === 0) {
    // updateMany с условием: два шага могут закончить одновременно.
    await prisma.reconcileRun.updateMany({
      where: { id: runId, finishedAt: null },
      data: { finishedAt: new Date() },
    });
  }
  return { remaining };
}

// Статусы, которые разбор может поставить сам. «Передано» — нет: для него
// нужна команда, а её из чата надёжно не вытащить. «Непонятно» — не статус.
const APPLICABLE = new Set<IssueStatus>(["RESOLVED", "IN_PROGRESS", "PENDING", "NEXT_DAY"]);

export type ApplyOutcome = { verdictId: string; applied: boolean; reason?: string };

// Применить отмеченные человеком решения.
// status — статус, который выбрал человек, если модель ошиблась или не
// поняла («Непонятно», «Передано»). Без него применяется предложенный.
export type ApplyItem = { verdictId: string; status?: IssueStatus };

// Что вечерний авто-разбор (lib/autoReconcile.ts) применяет сам — то же, что
// окно «Авто-репорт» отмечает галочкой по умолчанию (preselect в
// AutoReportDialog.tsx): разобрано, ещё не применено, статус из APPLICABLE и
// отличается от текущего. «Непонятно» и «Передано» — никогда.
export function isAutoApplicable(verdict: {
  state: string;
  appliedAt: Date | null;
  proposed: string | null;
  statusBefore: string;
}): boolean {
  return (
    verdict.state === "done" &&
    !verdict.appliedAt &&
    !!verdict.proposed &&
    APPLICABLE.has(verdict.proposed as IssueStatus) &&
    verdict.proposed !== verdict.statusBefore
  );
}

// automatic — применяет не человек, а вечерний cron. Тогда автором смены
// статуса считается тот, кто ответил в чате (resolver), а не «Авто-репорт»:
// иначе в репорт ушло бы «Авто-репорт шешті», а авто-тикет переоформился
// бы на несуществующего агента.
export async function applyVerdicts(
  runId: string,
  items: ApplyItem[],
  actor: string,
  { automatic = false }: { automatic?: boolean } = {}
): Promise<ApplyOutcome[]> {
  const chosen = new Map(items.map((item) => [item.verdictId, item.status]));
  const verdicts = await prisma.reconcileVerdict.findMany({
    where: { runId, id: { in: [...chosen.keys()] } },
    select: {
      id: true,
      issueId: true,
      state: true,
      proposed: true,
      note: true,
      resolver: true,
      statusBefore: true,
      issueUpdatedAt: true,
      appliedAt: true,
      issue: { select: { status: true } },
    },
  });

  const outcomes: ApplyOutcome[] = [];
  for (const verdict of verdicts) {
    const override = chosen.get(verdict.id);
    const status = override ?? (verdict.proposed as IssueStatus | null);
    // Свой статус человек может поставить и тикету, который модель
    // пропустила или не разобрала, — он сам посмотрел переписку.
    const judged = override ? verdict.state !== "pending" : verdict.state === "done";
    if (!judged || !status || !APPLICABLE.has(status)) {
      outcomes.push({ verdictId: verdict.id, applied: false, reason: "это не статус для применения" });
      continue;
    }
    // Пока разбор шёл, тикет могли тронуть руками — тогда решение человека
    // важнее догадки модели.
    if (verdict.issue.status !== verdict.statusBefore) {
      outcomes.push({ verdictId: verdict.id, applied: false, reason: "статус уже поменяли вручную" });
      continue;
    }

    // Заметка модели описывает её вывод; если человек выбрал другой статус,
    // она не про то («Мәселенің шешілгені нақты емес» под «Решено»).
    const modelNote = status === verdict.proposed ? verdict.note : null;
    const resolvedBy = verdict.resolver ?? (automatic ? null : actor);
    const note =
      status === "RESOLVED"
        ? resolvedBy
          ? `${resolvedBy} шешті${modelNote ? `, ${modelNote}` : ""}`
          : modelNote || undefined
        : modelNote || undefined;
    // Сначала застолбить решение условной записью, потом менять статус:
    // два «Применить» одновременно (две вкладки, два агента) иначе оба
    // видели appliedAt пустым, и куратор получал «шешілді» в личку дважды.
    const claim = await prisma.reconcileVerdict.updateMany({
      where: { id: verdict.id, appliedAt: null },
      data: { appliedAt: new Date(), appliedBy: actor },
    });
    if (verdict.appliedAt || claim.count === 0) {
      outcomes.push({ verdictId: verdict.id, applied: false, reason: "уже применено" });
      continue;
    }
    // source "chat": в группе ответ дежурного уже прозвучал — повторять его
    // словами бота незачем (правило одной строки в CLAUDE.md).
    const result = await changeIssueStatus({
      issueId: verdict.issueId,
      status,
      actor: automatic ? verdict.resolver : actor,
      source: "chat",
      expectedUpdatedAt: verdict.issueUpdatedAt ?? undefined,
      expectedStatus: verdict.statusBefore,
      note,
    });
    if (!result.ok) {
      await prisma.reconcileVerdict.updateMany({
        where: { id: verdict.id },
        data: { appliedAt: null, appliedBy: null },
      });
      outcomes.push({ verdictId: verdict.id, applied: false, reason: result.reason === "conflict" ? "тикет изменился после разбора" : "тикет не найден" });
      continue;
    }
    outcomes.push({ verdictId: verdict.id, applied: true });
  }
  return outcomes;
}

// Журнал: запуски дня с решениями — для окна «Авто-репорт» и для вечерней
// сверки «что ИИ посчитал сделанным и что из этого применили».
// Запуски дня и тикеты, с которыми окно предлагает объединить (описание и
// дата — чтобы человек видел, с чем именно).
export async function runsForDay(reportDate: string) {
  const runs = await runsOnly(reportDate);
  const targetIds = [
    ...new Set(runs.flatMap((r) => r.verdicts.map((v) => v.mergeTargetId)).filter((id): id is string => !!id)),
  ];
  const targets = targetIds.length
    ? await prisma.issue.findMany({
        where: { id: { in: targetIds } },
        select: { id: true, description: true, reportDate: true, groupName: true, status: true },
      })
    : [];
  return { runs, mergeTargets: Object.fromEntries(targets.map((t) => [t.id, t])) };
}

async function runsOnly(reportDate: string) {
  return prisma.reconcileRun.findMany({
    where: { reportDate },
    orderBy: { createdAt: "desc" },
    take: 10,
    include: {
      verdicts: {
        orderBy: { createdAt: "asc" },
        // input (что видела модель) — не здесь: это килобайты на тикет, а
        // журнал перечитывается на каждом шаге разбора. Его отдаёт
        // verdictInput по запросу, когда человек раскрыл «Почему так?».
        omit: { input: true },
        include: {
          issue: {
            select: {
              description: true,
              groupName: true,
              groupEmoji: true,
              status: true,
              telegramLink: true,
              reportDate: true,
            },
          },
        },
      },
    },
  });
}

// Что видела модель по одному решению — для «Почему так?» в окне.
export async function verdictInput(verdictId: string): Promise<string | null> {
  const verdict = await prisma.reconcileVerdict.findUnique({
    where: { id: verdictId },
    select: { input: true },
  });
  return verdict?.input ?? null;
}
