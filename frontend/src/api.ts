export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    readonly details?: unknown,
  ) {
    super(error);
  }
}

async function request<T>(method: string, path: string, body?: unknown, opts?: { admin?: boolean }): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (opts?.admin) headers["x-admin-key"] = sessionStorage.getItem("adminKey") ?? "";
  const res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? data?.message ?? res.statusText, data?.details);
  return data as T;
}

export const apiGet = <T>(path: string, opts?: { admin?: boolean }) => request<T>("GET", path, undefined, opts);
export const apiPost = <T>(path: string, body: unknown, opts?: { admin?: boolean }) => request<T>("POST", path, body, opts);
export const apiPut = <T>(path: string, body: unknown, opts?: { admin?: boolean }) => request<T>("PUT", path, body, opts);
