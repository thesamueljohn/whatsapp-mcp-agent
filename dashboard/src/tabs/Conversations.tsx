import { api, fmtTime } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface Item {
  conversationId: string;
  contact: { name: string };
  goal: string;
  openingMessage: string | null;
  status: string;
  endReason: string | null;
  summary: string | null;
  turnsUsed: number;
  maxTurns: number;
  expiresAt: number;
  transcript: { from: "them" | "me"; text: string; at: number }[];
}

export function Conversations({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const list = usePoll(() => api.get<{ items: Item[] }>("/api/conversations"), 5000);
  const { busy, run } = useAction(notify);
  const act = (id: string, what: "approve" | "stop", ok: string) => run(async () => { await api.post(`/api/conversations/${id}/${what}`); await list.reload(); }, ok);

  if (!list.data) return <p className="mut">Loading...</p>;
  if (list.data.items.length === 0) return <Card><p className="mut">No automated chats yet. In Claude Code, ask for example: "chat with Tolu until you find out when she arrives".</p></Card>;

  return (
    <div className="grid gap-4">
      {list.data.items.map((c) => (
        <Card key={c.conversationId}>
          <h2 className="font-bold">{c.contact.name} - {c.status.replace("_", " ")}</h2>
          <p className="mut">Goal: {c.goal}</p>
          <p className="mut text-xs">{c.turnsUsed} of {c.maxTurns} messages sent; {c.status === "ENDED" ? c.endReason : `ends ${fmtTime(c.expiresAt)}`}</p>
          {c.status === "PENDING_APPROVAL" && <p className="mt-2 text-sm">Opening message: {c.openingMessage ?? "(none)"}. Approving lets your assistant reply for you within these limits.</p>}
          {c.summary && <p className="mt-2 text-sm">{c.summary}</p>}
          {c.transcript.length > 0 && (
            <details className="mt-2" open={c.status === "ACTIVE"}>
              <summary className="mut cursor-pointer">Messages</summary>
              <ul className="mt-1 max-h-72 overflow-y-auto text-sm">
                {c.transcript.map((l, i) => (
                  <li key={i} className="py-1 break-words"><b>{l.from === "me" ? "You" : c.contact.name}:</b> {l.text}</li>
                ))}
              </ul>
            </details>
          )}
          {c.status !== "ENDED" && (
            <div className="mt-3 flex gap-2">
              {c.status === "PENDING_APPROVAL" && <button className="btn flex-1" disabled={busy} onClick={() => act(c.conversationId, "approve", "Approved")}>Approve</button>}
              <button className="btn-bad flex-1" disabled={busy} onClick={() => act(c.conversationId, "stop", "Stopped")}>Stop</button>
            </div>
          )}
        </Card>
      ))}
    </div>
  );
}
