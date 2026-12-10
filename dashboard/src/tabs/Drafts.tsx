import { useState } from "react";
import { api, fmtTime } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface Draft { id: string; recipient: { name: string }; text: string; createdAt: number; theyWroteSince: boolean }
interface FollowUp { id: string; recipient: { name: string }; note: string; dueAt: string; state: string; nudge: { text: string | null; status: string; result: string | null } | null }

export function Drafts({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const list = usePoll(() => api.get<{ drafts: Draft[]; followUps: FollowUp[] }>("/api/assistant"), 5000);
  const { busy, run } = useAction(notify);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const act = (path: string, ok: string, body?: object) => run(async () => { await api.post(path, body); await list.reload(); }, ok);

  if (!list.data) return <p className="mut">Loading...</p>;
  const { drafts, followUps } = list.data;

  return (
    <div className="grid gap-4">
      {drafts.length === 0 && <Card><p className="mut">No drafted replies. Ask your assistant: "draft replies to everyone waiting for me".</p></Card>}
      {drafts.map((d) => (
        <Card key={d.id}>
          <h2 className="font-bold">To {d.recipient.name}</h2>
          <p className="mut text-xs">Drafted {fmtTime(d.createdAt)}</p>
          {d.theyWroteSince && <p className="mt-1 text-sm">They have written again since this was drafted. Check the chat first.</p>}
          <textarea className="mt-2 w-full" rows={3} maxLength={4000} aria-label={`Reply to ${d.recipient.name}`} value={edits[d.id] ?? d.text} onChange={(e) => setEdits({ ...edits, [d.id]: e.target.value })} />
          <div className="mt-2 flex gap-2">
            <button className="btn flex-1" disabled={busy} onClick={() => act(`/api/reply-drafts/${d.id}/send`, "Sent", { text: edits[d.id] ?? d.text })}>Send</button>
            <button className="btn-bad flex-1" disabled={busy} onClick={() => act(`/api/reply-drafts/${d.id}/discard`, "Discarded")}>Discard</button>
          </div>
        </Card>
      ))}
      {followUps.map((f) => (
        <Card key={f.id}>
          <h2 className="font-bold">Follow-up: {f.recipient.name} - {f.state === "due" ? "no reply yet" : f.state}</h2>
          <p className="mut">{f.note}</p>
          <p className="mut text-xs">By {fmtTime(Date.parse(f.dueAt))}{f.nudge ? `; nudge ${f.nudge.result ?? f.nudge.status.toLowerCase()}` : ""}</p>
          <button className="btn-bad mt-2 w-full" disabled={busy} onClick={() => act(`/api/follow-ups/${f.id}/close`, "Closed")}>Close</button>
        </Card>
      ))}
    </div>
  );
}
