"use client";

import { useState } from "react";
import { STATUS_META, isIssueStatus } from "@/lib/status";
import { AUDIT_KIND_LABEL, AUDIT_KIND_ORDER, type AuditKind } from "@/lib/reconcileAuditKinds";

// «Аудит»: что ИИ предложил по тикетам дня и что люди потом поменяли сами.
// Каждая поправка — ошибка модели; «Скопировать для Claude» отдаёт их
// markdown'ом вместе с тем, что видела модель, — по нему правят промпт.

type AuditItem = {
  verdictId: string;
  issueId: string;
  reportDate: string;
  groupName: string;
  description: string;
  kind: AuditKind;
  state: string;
  proposed: string | null;
  humanStatus: string | null;
  humanEvent: { actor: string } | null;
  falseResolved: boolean;
  aiNote: string | null;
  issueNote: string | null;
};

type Audit = {
  items: AuditItem[];
  counts: Record<AuditKind, number>;
  falseResolved: number;
  missedResolved: number;
  agreement: number | null;
  confusions: { from: string; to: string; count: number }[];
};

const AI_LABEL: Record<string, string> = {
  RESOLVED: "✅ Решено",
  IN_PROGRESS: "🔄 В работе",
  PENDING: "⚠️ Пендинг",
  NEXT_DAY: "📅 На завтра",
  ESCALATED: "📤 Передано",
  UNCLEAR: "❔ Непонятно",
  SKIPPED: "⏭ Пропущен",
  ERROR: "⛔ Ошибка",
};

function label(status: string | null): string {
  if (!status) return "—";
  if (AI_LABEL[status]) return AI_LABEL[status];
  return isIssueStatus(status) ? `${STATUS_META[status].emoji} ${STATUS_META[status].label}` : status;
}

export function AutoReportAudit({ date }: { date: string }) {
  const [days, setDays] = useState(1);
  const [audit, setAudit] = useState<Audit | null | undefined>(undefined);
  const [copyState, setCopyState] = useState<"idle" | "busy" | "done" | "failed">("idle");
  const [fallbackText, setFallbackText] = useState<string | null>(null);

  async function load(span: number) {
    setAudit(undefined);
    const res = await fetch(`/api/reconcile/audit?date=${date}&days=${span}`).catch(() => null);
    setAudit(res?.ok ? ((await res.json().catch(() => null)) as Audit | null) : null);
  }

  async function copyForClaude() {
    setCopyState("busy");
    setFallbackText(null);
    const res = await fetch(`/api/reconcile/audit?date=${date}&days=${days}&format=md`).catch(() => null);
    const text = res?.ok ? await res.text() : null;
    if (!text) {
      setCopyState("failed");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("done");
    } catch {
      // Safari не даёт писать в буфер после await — тогда текст копируют руками.
      setFallbackText(text);
      setCopyState("idle");
    }
  }

  const problems = audit?.items.filter((i) => i.kind !== "confirmed" && i.kind !== "untouched") ?? [];

  return (
    <details
      className="mt-5"
      onToggle={(e) => {
        if ((e.currentTarget as HTMLDetailsElement).open && audit === undefined) void load(days);
      }}
    >
      <summary className="cursor-pointer select-none text-xs font-semibold text-slate-500 hover:text-slate-700">
        🔍 Аудит: что поправили люди после ИИ
      </summary>
      <div className="mt-2 space-y-2 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={days}
            onChange={(e) => {
              const span = Number(e.target.value);
              setDays(span);
              setCopyState("idle");
              setFallbackText(null);
              void load(span);
            }}
            className="rounded-md border border-slate-300 bg-white px-1.5 py-1 text-xs text-slate-800"
          >
            <option value={1}>за этот день</option>
            <option value={7}>за 7 дней</option>
            <option value={14}>за 14 дней</option>
            <option value={30}>за 30 дней</option>
          </select>
          <button
            type="button"
            onClick={copyForClaude}
            disabled={copyState === "busy" || !audit}
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {copyState === "busy"
              ? "Собираю…"
              : copyState === "done"
                ? "✓ Скопировано — вставь в Claude"
                : copyState === "failed"
                  ? "Не удалось, ещё раз"
                  : "📋 Скопировать для Claude"}
          </button>
        </div>

        {fallbackText && (
          <textarea
            readOnly
            value={fallbackText}
            onFocus={(e) => e.currentTarget.select()}
            className="h-32 w-full rounded-md border border-slate-300 bg-white p-2 font-mono text-[11px]"
          />
        )}

        {audit === undefined ? (
          <p className="text-slate-400">Считаю…</p>
        ) : audit === null ? (
          <p className="text-rose-600">Не удалось загрузить аудит.</p>
        ) : audit.items.length === 0 ? (
          <p className="text-slate-400">За этот период ИИ ничего не разбирал.</p>
        ) : (
          <>
            <p>
              Решений ИИ: {audit.items.length}
              {audit.agreement !== null && <> · совпало с людьми {Math.round(audit.agreement * 100)}%</>}
              {" · "}
              <span className={audit.falseResolved ? "font-semibold text-rose-700" : ""}>
                ложных «Решено»: {audit.falseResolved}
              </span>
              {" · "}пропущенных «Решено»: {audit.missedResolved}
            </p>
            <p className="text-slate-500">
              {AUDIT_KIND_ORDER.filter((k) => audit.counts[k])
                .map((k) => `${AUDIT_KIND_LABEL[k]}: ${audit.counts[k]}`)
                .join(" · ")}
            </p>
            {audit.confusions.length > 0 && (
              <p className="text-slate-500">
                Ошибается чаще всего:{" "}
                {audit.confusions
                  .slice(0, 4)
                  .map((c) => `${label(c.from)} → ${label(c.to)} (${c.count})`)
                  .join(", ")}
              </p>
            )}
            {problems.length === 0 ? (
              <p className="text-emerald-700">Расхождений нет: всё, что люди тронули, совпало с ИИ.</p>
            ) : (
              <ul className="space-y-1.5">
                {problems.map((item) => (
                  <li
                    key={item.verdictId}
                    className={`rounded-md border bg-white p-2 ${item.falseResolved ? "border-rose-300" : "border-slate-200"}`}
                  >
                    <p className="text-[11px] text-slate-400">
                      {AUDIT_KIND_LABEL[item.kind]} · {item.reportDate} · {item.groupName}
                    </p>
                    <a
                      href={`/inbox?issue=${encodeURIComponent(item.issueId)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="line-clamp-2 text-slate-700 hover:underline"
                    >
                      {item.description}
                    </a>
                    <p className="mt-0.5">
                      ИИ: {label(item.state === "done" ? item.proposed : item.state.toUpperCase())} → человек:{" "}
                      {label(item.humanStatus)}
                      {item.humanEvent && <span className="text-slate-400"> ({item.humanEvent.actor})</span>}
                    </p>
                    {item.kind === "note_edited" && (
                      <p className="mt-0.5 text-slate-500">
                        «{item.aiNote}» → «{item.issueNote}»
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </details>
  );
}
