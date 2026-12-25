import { api, fmtTime } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface Draft {
  draftId: string;
  recipient: { jid: string; name: string; isGroup: boolean };
  messageType: "text" | "image" | "document" | "audio" | "video" | "voice_note" | "poll" | "reaction" | "unsend" | "status";
  preview: string;
  poll: { question: string; options: string[]; multiple: boolean } | null;
  text: string | null;
  caption: string | null;
  attachments: { id: string; name: string; mime: string; size: number }[];
  expiresAt: number;
}

export function Approvals({ notify, onChange }: { notify: (m: string, bad?: boolean) => void; onChange: () => void }) {
  const list = usePoll(() => api.get<{ pending: Draft[] }>("/api/approvals"), 4000);
  const { busy, run } = useAction(notify);
  const done = async () => { await list.reload(); onChange(); };

  if (!list.data) return <p className="mut">Loading...</p>;
  if (list.data.pending.length === 0) return <Card><p className="mut">Nothing is waiting for approval. When your assistant prepares a message it appears here.</p></Card>;

  return (
    <div className="grid gap-4">
      {list.data.pending.map((d) => (
        <Card key={d.draftId}>
          <p className="mut">Sending to</p>
          <h2 className="text-xl font-bold">{d.recipient.name}{d.recipient.isGroup && <span className="mut"> (group)</span>}</h2>
          <p className="mut break-all">{d.recipient.jid}</p>
          {d.messageType === "reaction" || d.messageType === "unsend" || d.messageType === "status" ? (
            <pre className="pre mt-3">{d.preview.split(String.fromCharCode(10)).filter((l) => !l.startsWith("To:") && !l.startsWith("Status:")).join(String.fromCharCode(10))}</pre>
          ) : d.poll ? (
            <>
              <p className="mut mt-3">Poll{d.poll.multiple ? " (several choices)" : ""}</p>
              <pre className="pre">{[d.poll.question, ...d.poll.options.map((o) => `- ${o}`)].join(String.fromCharCode(10))}</pre>
            </>
          ) : (
            <>
              <p className="mut mt-3">{d.messageType === "text" ? "Message" : "Caption"}</p>
              <pre className="pre">{d.text ?? d.caption ?? "(none)"}</pre>
            </>
          )}
          {d.attachments.map((a) => (
            <div key={a.id} className="mt-3">
              <p className="mut">Attachment: <b>{a.name}</b> ({a.mime})</p>
              {d.messageType === "image" && <img src={`/approve/${d.draftId}/media/${a.id}`} alt={a.name} className="mt-1 max-h-72 w-full rounded-lg object-contain" />}
            </div>
          ))}
          <p className="mut mt-3 text-xs">Expires {fmtTime(d.expiresAt)}. Approval is single-use and bound to exactly this content.</p>
          <div className="mt-3 flex gap-2">
            <button className="btn flex-1" disabled={busy} onClick={() => run(async () => { await api.post(`/api/approvals/${d.draftId}/approve`); await done(); }, "Approved - tell your assistant to send it")}>Approve</button>
            <button className="btn-sec flex-1" disabled={busy} onClick={() => run(async () => { await api.post(`/api/approvals/${d.draftId}/reject`); await done(); }, "Rejected")}>Reject</button>
          </div>
        </Card>
      ))}
    </div>
  );
}
