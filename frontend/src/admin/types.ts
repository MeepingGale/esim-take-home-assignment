import type { UsageAtRefund } from "../lib/admin";

export interface AdminVariation {
  id: string;
  productCode: string;
  tier1Value: string;
  tier2Value: string;
  priceMyr: string;
  priceOverrideMyr: string | null;
  pushedPriceMyr: string | null;
  pushError: string | null;
  onSale: boolean;
  /** The provider's cost (USD). */
  netPriceUsd: string;
}
export interface AdminListing {
  id: string;
  title: string;
  destinationKey: string;
  productType: string;
  status: string;
  ratio: string;
  skuCount: number;
  limitCheck: { ok: boolean; violations: string[] };
  variations: AdminVariation[];
}
export interface AdminUnit {
  id: string;
  orderItemId: string;
  unitIndex: number;
  status: string;
  qrCode: string | null;
  iccid: string | null;
  productCode: string;
  providerOrderStatus: string | null;
  profileState: string | null;
  holdReason: string | null;
  refundHold: boolean;
  costUsd: string;
  attempts?: Attempt[];
}
/** A purchase attempt (detail view only): the idempotency key shortened to its last 8 characters. */
export interface Attempt {
  attemptNo: number;
  idempotencyKeyTail: string;
  channelOrderNo: string;
  status: string;
  errorCode: string | null;
  sendCount: number;
  createdAt: string;
}
export interface AdminOrder {
  id: string;
  channel: string;
  externalOrderId: string;
  status: string;
  totalPaidMyr: string;
  paidAt: string;
  units: AdminUnit[];
}
export interface Profit {
  revenueMyr: string;
  revenueSource: string;
  revenueFinal: boolean;
  esimCostMyr: string;
  providerCreditsMyr: string;
  providerCreditsPending: number;
  buyerRefundsMyr: string;
  profitMyr: string;
  fxNote: string;
}
export interface RefundUnitView {
  id: string;
  unitId: string;
  unitIndex: number;
  productCode: string;
  buyerAmountMyr: string;
  paidMyr: string;
  costUsd: string;
  exceedsPaid: boolean;
  providerCreditUsd: string | null;
  usageAtRefund: UsageAtRefund | null;
  terminateResult: string | null;
  /** The provider issued (we bought) the eSIM; otherwise there is no provider credit to ask for. */
  issued: boolean;
}
export interface RefundView {
  id: string;
  orderId: string;
  status: string;
  channel: string;
  externalRefundId: string;
  externalOrderId: string;
  refundCase: string;
  buyerRefundMyr: string;
  units: RefundUnitView[];
}
export interface ReportTotals {
  orders: number;
  unitsOrdered: number;
  unitsSold: number;
  unitsFailed: number;
  unitsRefunded: number;
  refundRate: string;
  revenueMyr: string;
  costMyr: string;
  creditsMyr: string;
  profitMyr: string;
  provisional: boolean;
}
export interface ReportRow extends ReportTotals {
  dayMyt: string;
  channel: string;
  destinationKey: string;
}
export interface Report {
  rows: ReportRow[];
  totals: ReportTotals;
}
export interface Coverage {
  channel: string;
  placed: number;
  dropped: { productCode: string; reason: string }[];
  unassigned: string[];
}
export interface PricingConfig {
  markup: string;
  fxUsdMyr: string;
  updatedAt: string;
}
export interface SyncResult {
  fetched: number;
  created: number;
  updated: number;
  offSale: number;
  repriced: number;
  violations: string[];
  violationTitles: string[];
}
export interface InboundEventView {
  id: string;
  source: string;
  kind: string;
  kindLabel: string;
  /** The order (or provider key tail) the event is about; null for an invalid signature. */
  ref: string | null;
  dedupeKeyShort: string;
  signatureValid: boolean;
  receivedAt: string;
  processedAt: string | null;
  attempts: number;
  lastError: string | null;
}
export interface SimStatus {
  enabled: boolean;
  providerMode: string;
  marketplaceMode: string;
  reconcileAfterMs: number;
  mockCheckoutEnabled: boolean;
  secretsConfigured: { shopee: boolean; lazada: boolean };
}
export interface InboxMessage {
  at: string;
  channel: string;
  orderId: string;
  unitId: string;
  iccid: string;
  orderLink: string;
}
