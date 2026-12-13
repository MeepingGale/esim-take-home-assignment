export const SELF_POST = Symbol("SELF_POST");

/** POSTs the exact raw body to one of our own routes (the real HTTP path, so signature checks and the inbox run). */
export type SelfPost = (path: string, rawBody: string, headers: Record<string, string>) => Promise<{ status: number }>;
