/** A line's plan as the API names it (listing title, Data and Days); null for an unmapped SKU. */
export interface Plan {
  title: string;
  data: string;
  days: string;
}

export function planText(plan: Plan | null): string | null {
  return plan ? `${plan.data}, ${plan.days} ${plan.days === "1" ? "day" : "days"}` : null;
}

const STATUS: Record<string, string> = {
  RECEIVED: "Preparing your eSIMs",
  FULFILLING: "Preparing your eSIMs",
  COMPLETED: "Complete",
  CANCELLED: "Cancelled and refunded",
};

/** The order status in words; PARTIALLY_FAILED says whether any eSIM was issued at all. */
export function orderStatusText(status: string, units: { status: string }[]): string {
  if (status === "PARTIALLY_FAILED") {
    return units.every((u) => u.status === "FAILED") ? "We could not issue your eSIMs; they are refunded" : "Some eSIMs could not be issued; those are refunded";
  }
  return STATUS[status] ?? status;
}
