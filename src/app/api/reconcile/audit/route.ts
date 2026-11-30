import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getCurrentIdentity } from "@/lib/auth";
import { AUDIT_MAX_DAYS, auditToMarkdown, buildReconcileAudit } from "@/lib/reconcileAudit";

// Аудит «Авто-репорта»: что ИИ предложил и что потом поменяли люди. Читает
// его ИИ-разработчик сайта (`npm run audit:reconcile` с ноутбука), поэтому
// кроме сессии агента пускает по Bearer-токену RECONCILE_AUDIT_TOKEN —
// путь исключён из проверки сессии в src/proxy.ts. Только чтение.
//   ?date=YYYY-MM-DD — последний день периода
//   ?days=N          — сколько дней назад от date (по умолчанию 1, максимум 31)
//   ?format=md       — markdown вместе с тем, что видела модель
//   &all=1           — в markdown ещё и совпавшие решения (контрольная выборка)
function hasAuditToken(request: NextRequest): boolean {
  const token = process.env.RECONCILE_AUDIT_TOKEN?.trim();
  const header = request.headers.get("authorization");
  if (!token || token.length < 24 || !header) return false;
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${token}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function GET(request: NextRequest) {
  if (!hasAuditToken(request) && !(await getCurrentIdentity())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const params = request.nextUrl.searchParams;
  const date = params.get("date") ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return NextResponse.json({ error: "date must be YYYY-MM-DD" }, { status: 400 });
  }
  const days = Number(params.get("days") ?? "1");
  if (!Number.isInteger(days) || days < 1 || days > AUDIT_MAX_DAYS) {
    return NextResponse.json({ error: `days must be 1..${AUDIT_MAX_DAYS}` }, { status: 400 });
  }
  const markdown = params.get("format") === "md";
  const audit = await buildReconcileAudit(date, { days, withInput: markdown });
  if (markdown) {
    return new NextResponse(auditToMarkdown(audit, { all: params.get("all") === "1" }), {
      headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return NextResponse.json(audit, { headers: { "cache-control": "no-store" } });
}
