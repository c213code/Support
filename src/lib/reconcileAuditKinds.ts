// Виды расхождений аудита «Авто-репорта» — отдельно от reconcileAudit.ts,
// чтобы окно (клиентский код) не тянуло за ними Prisma.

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
