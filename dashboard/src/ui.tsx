import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ReauthError } from "./api";

export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const reload = useCallback(async () => {
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void reload();
    if (!ms) return;
    const t = setInterval(() => void reload(), ms);
    return () => clearInterval(t);
  }, [ms, reload, ...deps]);
  return { data, error, reload, setData };
}

export function Toast({ msg, bad, onClose }: { msg: string; bad?: boolean; onClose: () => void }) {
  useEffect(() => {
    const t = setTimeout(onClose, 6000);
    return () => clearTimeout(t);
  }, [msg, onClose]);
  return (
    <div role="status" className={`fixed inset-x-4 bottom-4 z-50 mx-auto max-w-md rounded-lg p-3 text-sm text-white shadow-lg ${bad ? "bg-red-700" : "bg-neutral-800"}`}>
      {msg}{" "}
      {msg.includes("re-authenticate") && (
        <a className="font-semibold underline" href="/login?next=/">
          Re-authenticate
        </a>
      )}
    </div>
  );
}

/** Runs async actions, tracking busy state and surfacing errors (including re-auth) as a toast. */
export function useAction(notify: (msg: string, bad?: boolean) => void) {
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, okMsg?: string): Promise<T | undefined> => {
      setBusy(true);
      try {
        const r = await fn();
        if (okMsg) notify(okMsg);
        return r;
      } catch (e) {
        notify(e instanceof ReauthError ? "Please re-authenticate to do this." : (e as Error).message, true);
      } finally {
        setBusy(false);
      }
    },
    [notify],
  );
  return { busy, run };
}

const PILL: Record<string, string> = {
  CONNECTED: "bg-emerald-600",
  CONNECTING: "bg-amber-600",
  RECONNECTING: "bg-amber-600",
  PAIRING_REQUIRED: "bg-sky-700",
  DISCONNECTED: "bg-neutral-600",
  LOGGED_OUT: "bg-red-700",
  ERROR: "bg-red-700",
};
export const StatePill = ({ state }: { state: string }) => (
  <span className={`inline-block rounded-full px-3 py-1 text-xs font-bold tracking-wide text-white ${PILL[state] ?? "bg-neutral-600"}`}>{state.replace("_", " ")}</span>
);

export const Card = ({ title, children, className = "" }: { title?: string; children: ReactNode; className?: string }) => (
  <section className={`card ${className}`}>
    {title && <h2 className="h2">{title}</h2>}
    {children}
  </section>
);

export function CopyButton({ text, label = "Copy", notify }: { text: string; label?: string; notify: (m: string, bad?: boolean) => void }) {
  return (
    <button
      className="btn-sec"
      onClick={() => navigator.clipboard.writeText(text).then(() => notify("Copied"), () => notify("Copy failed - select and copy manually", true))}
    >
      {label}
    </button>
  );
}
