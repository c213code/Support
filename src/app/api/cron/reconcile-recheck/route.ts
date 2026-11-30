import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { shiftDateString, todayDateString } from "@/lib/date";
import { recheckEnabled, runRecheck } from "@/lib/autoReconcile";

// Повторная проверка авто-репорта (lib/autoReconcile.ts → runRecheck):
//   23:00 по Алматы ("0 18 * * *" UTC, добор "15 18") — за сегодня;
//   08:30 по Алматы ("30 3 * * *" UTC, добор "45 3") — за вчера: до
//   утреннего вопроса дежурному в 09:00 и отправки репорта в 10:30.
// Какой проход — по часу в Алматы, а не параметром: расписание Vercel в UTC,
// так проще не ошибиться. Выключается RECONCILE_RECHECK=off (и AUTO_RECONCILE=off).
export const maxDuration = 300;

function almatyHour(now = new Date()): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Almaty", hour: "2-digit", hour12: false }).format(now)
  );
}

export async function GET(request: NextRequest) {
  const auth = request.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const pass = almatyHour() >= 12 ? "late" : "morning";
  const reportDate = pass === "late" ? todayDateString() : shiftDateString(todayDateString(), -1);
  if (!recheckEnabled()) {
    return NextResponse.json({ ok: true, skipped: "RECONCILE_RECHECK=off", pass, reportDate });
  }
  const deadline = Date.now() + (maxDuration - 20) * 1000;
  const result = await runRecheck(reportDate, pass, deadline);
  return NextResponse.json({ ok: true, pass, reportDate, ...result });
}
