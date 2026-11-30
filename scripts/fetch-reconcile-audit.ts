// Забрать аудит «Авто-репорта» с прода — для ИИ-разработчика сайта:
//
//   npm run audit:reconcile                     # вчера
//   npm run audit:reconcile -- --days=7         # неделя по вчера
//   npm run audit:reconcile -- --date=2026-11-28 --days=3
//   npm run audit:reconcile -- --days=7 --all   # и совпавшие — для replay
//
// Нужны в .env: AUDIT_SITE_URL (адрес прода, напр. https://<проект>.vercel.app;
// не PUBLIC_APP_URL — тот локально переводит кнопку мини-аппа на прод) и
// RECONCILE_AUDIT_TOKEN (тот же, что в Vercel). Пишет .reconcile-audits/<from>_<to>.md — папка в .gitignore:
// там живая переписка, а репозиторий публичный. Только чтение.
import { mkdirSync, writeFileSync } from "node:fs";
import { shiftDateString, todayDateString } from "@/lib/date";

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

async function main() {
  const base = (arg("url", process.env.AUDIT_SITE_URL || process.env.PUBLIC_APP_URL || "")).replace(/\/+$/, "");
  const token = process.env.RECONCILE_AUDIT_TOKEN?.trim();
  if (!base || !token) {
    console.error("Нужны AUDIT_SITE_URL (адрес прода) и RECONCILE_AUDIT_TOKEN в .env (токен — тот же, что в Vercel).");
    process.exit(1);
  }
  const date = arg("date", shiftDateString(todayDateString(), -1));
  const days = Number(arg("days", "1"));
  const all = process.argv.includes("--all");
  const res = await fetch(`${base}/api/reconcile/audit?date=${date}&days=${days}&format=md${all ? "&all=1" : ""}`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "manual",
  });
  if (!res.ok) {
    console.error(`Аудит не получен: HTTP ${res.status}${res.status === 401 ? " — токен не совпадает с Vercel или там не задан" : ""}`);
    process.exit(1);
  }
  const text = await res.text();
  const from = shiftDateString(date, -(days - 1));
  mkdirSync(".reconcile-audits", { recursive: true });
  const file = `.reconcile-audits/${from}_${date}${all ? "_all" : ""}.md`;
  writeFileSync(file, text);
  // Сводка — первые строки после заголовка и пояснения.
  const summary = text.split("\n").filter((l) => l && !l.startsWith(">") && !l.startsWith("## ")).slice(0, 14);
  console.log(summary.join("\n"));
  console.log(`\nПолностью: ${file}`);
}

main();
