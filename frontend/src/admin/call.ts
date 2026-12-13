import { ApiError, apiGet, apiPost, apiPut } from "../api";

/** A 401 means the stored key is wrong: forget it and tell AdminApp to show the prompt again. */
async function guard<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      sessionStorage.removeItem("adminKey");
      window.dispatchEvent(new Event("admin-unauthorized"));
    }
    throw e;
  }
}

export const aGet = <T,>(path: string) => guard(apiGet<T>(path, { admin: true }));
export const aPost = <T,>(path: string, body: unknown = {}) => guard(apiPost<T>(path, body, { admin: true }));
export const aPut = <T,>(path: string, body: unknown) => guard(apiPut<T>(path, body, { admin: true }));
