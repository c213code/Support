import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getCurrentIdentity } from "@/lib/auth";
import { AUDIT_MAX_DAYS, auditToMarkdown, buildReconcileAudit } from "@/lib/reconcileAudit";

// Аудит «Авто-репорта»: что ИИ предложил и что потом поменяли люди.
//   ?date=YYYY-MM-DD — последний день периода
//   ?days=N          — сколько дней назад от date (по умолчанию 1, максимум 31)
//   ?format=md       — markdown для Claude, вместе с тем, что видела модель
export async function GET(request: NextRequest) {
  const identity = await getCurrentIdentity();
  if (!identity) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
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
    return new NextResponse(auditToMarkdown(audit), {
      headers: { "content-type": "text/markdown; charset=utf-8" },
    });
  }
  return NextResponse.json(audit);
}
