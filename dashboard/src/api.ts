export class ReauthError extends Error {
  constructor() {
    super("Please re-authenticate to do this.");
  }
}

let csrf = "";

async function raw(method: string, url: string, body?: unknown, form?: FormData): Promise<Response> {
  if (!csrf && url !== "/api/me") await refreshCsrf();
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: { ...(form ? {} : body !== undefined ? { "content-type": "application/json" } : {}), "x-csrf-token": csrf },
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  if (res.status === 401) {
    const j = (await res.clone().json().catch(() => ({}))) as { error?: string };
    if (j.error === "reauth" || /fresh|sign in again/i.test(j.error ?? "")) throw new ReauthError();
    location.href = `/login?next=${encodeURIComponent("/")}`;
    throw new Error("Signed out");
  }
  return res;
}

export async function refreshCsrf(): Promise<{ csrf: string; fresh: boolean; freshUntil: number }> {
  const res = await fetch("/api/me", { credentials: "same-origin" });
  if (res.status === 401) {
    location.href = `/login?next=${encodeURIComponent("/")}`;
    throw new Error("Signed out");
  }
  const j = (await res.json()) as { csrf: string; fresh: boolean; freshUntil: number };
  csrf = j.csrf;
  return j;
}

async function json<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await raw(method, url, body);
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

export const api = {
  get: <T,>(url: string) => json<T>("GET", url),
  post: <T,>(url: string, body?: unknown) => json<T>("POST", url, body ?? {}),
  put: <T,>(url: string, body: unknown) => json<T>("PUT", url, body),
  patch: <T,>(url: string, body: unknown) => json<T>("PATCH", url, body),
  del: <T,>(url: string) => json<T>("DELETE", url),
  async upload(file: File): Promise<{ id: string; name: string }> {
    const fd = new FormData();
    fd.append("file", file);
    const res = await raw("POST", "/media/upload", undefined, fd);
    const j = (await res.json().catch(() => ({}))) as { id: string; name: string; error?: string };
    if (!res.ok) throw new Error(j.error ?? `Upload failed (${res.status})`);
    return j;
  },
};

export const fmtTime = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : "never");
export const fmtSize = (n: number) => (n > 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
