import { api } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface Batch {
  batchId: string;
  status: string;
  template: string;
  attachments: number;
  note: string | null;
  total: number;
  counts: Record<string, number>;
  recipients: { jid: string; name: string; message: string; status: string; note: string | null }[];
}

export function Bulk({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const list = usePoll(() => api.get<{ items: Batch[] }>("/api/batches"), 5000);
  const { busy, run } = useAction(notify);
  const act = (b: Batch, what: "confirm" | "pause" | "resume" | "cancel", ok: string) =>
    run(async () => { await api.post(`/api/batches/${b.batchId}/${what}`, what === "confirm" ? { count: b.total } : {}); await list.reload(); }, ok);

  if (!list.data) return <p className="mut">Loading...</p>;
  if (list.data.items.length === 0) return <Card><p className="mut">No bulk messages yet. Ask your assistant, for example: "send this reminder to Tolu, Ada and the choir group".</p></Card>;

  return (
    <div className="grid gap-4">
      {list.data.items.map((b) => (
        <Card key={b.batchId}>
          <h2 className="font-bold">{b.total} recipients - {b.status.replace("_", " ")}</h2>
          <p className="mut">{Object.entries(b.counts).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", ")}</p>
          {b.note && <p className="mut">{b.note}</p>}
          <pre className="mt-2 whitespace-pre-wrap break-words rounded-lg bg-white p-3 text-sm dark:bg-neutral-950">{b.template || "(attachment only)"}</pre>
          {b.attachments > 0 && <p className="mut">Includes an attachment</p>}
          <details className="mt-2" open={b.status === "PENDING_CONFIRM"}>
            <summary className="mut cursor-pointer">Recipients</summary>
            <ul className="mt-1 max-h-72 overflow-y-auto text-sm">
              {b.recipients.map((r) => (
                <li key={r.jid} className="flex justify-between gap-2 py-1">
                  <span className="min-w-0 truncate">{r.name}</span>
                  <span className="mut shrink-0 text-xs">{r.status.toLowerCase()}{r.note ? `: ${r.note}` : ""}</span>
                </li>
              ))}
            </ul>
          </details>
          <div className="mt-3 flex gap-2">
            {b.status === "PENDING_CONFIRM" && <button className="btn flex-1" disabled={busy} onClick={() => act(b, "confirm", "Sending started")}>Confirm: send to {b.total}</button>}
            {b.status === "RUNNING" && <button className="btn-sec flex-1" disabled={busy} onClick={() => act(b, "pause", "Paused")}>Pause</button>}
            {b.status === "PAUSED" && <button className="btn flex-1" disabled={busy} onClick={() => act(b, "resume", "Resumed")}>Resume</button>}
            {["PENDING_CONFIRM", "RUNNING", "PAUSED"].includes(b.status) && <button className="btn-bad flex-1" disabled={busy} onClick={() => act(b, "cancel", "Cancelled")}>Cancel</button>}
          </div>
        </Card>
      ))}
    </div>
  );
}
