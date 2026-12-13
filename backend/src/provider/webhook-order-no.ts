const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** A non-empty string or a number, as text; anything else is null. */
const text = (v: unknown): string | null => ((typeof v === "string" && v !== "") || typeof v === "number" ? String(v) : null);

/**
 * The provider order number a webhook's `data` names: `orderInfo.orderNo` (eventType 1), else the first entry's `orderNo`
 * (eventType 5) or `iccidOrderList[0]` (eventType 4); null when it names none.
 */
export function webhookOrderNo(data: unknown): string | null {
  const d = record(data);
  const entry = record(Array.isArray(d.data) ? d.data[0] : undefined);
  return text(record(d.orderInfo).orderNo) ?? text(entry.orderNo) ?? text(Array.isArray(entry.iccidOrderList) ? entry.iccidOrderList[0] : undefined);
}
