import { api } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface Item {
  id: string;
  recipient: { name: string; isGroup: boolean };
  messageType: string;
  text: string | null;
  caption: string | null;
  poll: { question: string; options: string[]; multiple: boolean } | null;
  resultsOf: { question: string } | null;
  sendAt: string;
  repeat: "none" | "daily" | "weekly";
  status: string;
  lastResult: string | null;
}

export function Scheduled({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const list = usePoll(() => api.get<{ items: Item[] }>("/api/schedules"), 5000);
  const { busy, run } = useAction(notify);
  const act = (id: string, what: "approve" | "cancel", ok: string) => run(async () => { await api.post(`/api/schedules/${id}/${what}`); await list.reload(); }, ok);

  if (!list.data) return <p className="mut">Loading...</p>;
  if (list.data.items.length === 0) return <Card><p className="mut">Nothing scheduled. Ask your assistant, for example: "send the choir group this reminder every Saturday at 7am".</p></Card>;

  return (
    <div className="grid gap-4">
      {list.data.items.map((s) => (
        <Card key={s.id}>
          <h2 className="font-bold">{s.recipient.name}{s.recipient.isGroup && <span className="mut"> (group)</span>}</h2>
          <p className="mut">{new Date(s.sendAt).toLocaleString()}{s.repeat !== "none" && `, repeats ${s.repeat}`} - <b>{s.status.replace("_", " ")}</b></p>
          <pre className="mt-2 pre">{s.resultsOf ? `Results of the poll: ${s.resultsOf.question}` : s.poll ? [s.poll.question, ...s.poll.options.map((o) => `- ${o}`)].join(String.fromCharCode(10)) : (s.text ?? s.caption ?? `(${s.messageType.replace("_", " ")})`)}</pre>
          {s.messageType !== "text" && !s.poll && !s.resultsOf && <p className="mut">Attachment sent as {s.messageType.replace("_", " ")}</p>}
          {s.lastResult && <p className="mut text-xs">Last run: {s.lastResult}</p>}
          {(s.status === "SCHEDULED" || s.status === "PENDING_APPROVAL") && (
            <div className="mt-3 flex gap-2">
              {s.status === "PENDING_APPROVAL" && <button className="btn flex-1" disabled={busy} onClick={() => act(s.id, "approve", "Approved")}>Approve</button>}
              <button className="btn-bad flex-1" disabled={busy} onClick={() => act(s.id, "cancel", "Cancelled")}>Cancel</button>
            </div>
          )}
        </Card>
      ))}
    </div>
  );
}
