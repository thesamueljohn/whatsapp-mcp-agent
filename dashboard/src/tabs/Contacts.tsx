import { useEffect, useState } from "react";
import { api, fmtTime } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface Cand { jid: string; name: string; phone: string | null; isGroup: boolean }
interface Data {
  results: Cand[];
  recent: { jid: string; name: string; isGroup: boolean; lastMessageAt: number | null }[];
  counts: { contacts: number; groups: number; chats: number };
  aliases: { alias: string; jid: string }[];
  sync: { note: string };
}

export function Contacts({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const [q, setQ] = useState("");
  const [dq, setDq] = useState("");
  const [target, setTarget] = useState<Cand | null>(null);
  const [alias, setAlias] = useState("");
  useEffect(() => { const t = setTimeout(() => setDq(q), 250); return () => clearTimeout(t); }, [q]);
  const d = usePoll(() => api.get<Data>(`/api/contacts?q=${encodeURIComponent(dq)}`), 0, [dq]);
  const { busy, run } = useAction(notify);
  const name = (jid: string) => d.data?.recent.find((r) => r.jid === jid)?.name ?? jid.split("@")[0];

  return (
    <div className="grid gap-4">
      <Card title="Search contacts and groups">
        <input className="input" type="search" placeholder="Name, group or phone number" value={q} onChange={(e) => setQ(e.target.value)} />
        {d.data && dq && (
          <ul className="mt-3 divide-y divide-neutral-200 dark:divide-neutral-800">
            {d.data.results.length === 0 && <li className="mut py-2">No matches in the synced directory.</li>}
            {d.data.results.map((c) => (
              <li key={c.jid} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <div className="truncate font-semibold">{c.name}{c.isGroup && <span className="mut"> (group)</span>}</div>
                  <div className="mut truncate">{c.phone ?? c.jid}</div>
                </div>
                <button className="btn-sec" onClick={() => setTarget(c)}>Make alias</button>
              </li>
            ))}
          </ul>
        )}
        {d.data && <p className="mut mt-3">{d.data.sync.note} Known: {d.data.counts.contacts} contacts, {d.data.counts.groups} groups.</p>}
      </Card>

      {target && (
        <Card title={`Alias for ${target.name}`}>
          <div className="flex gap-2">
            <input className="input" placeholder="e.g. boss, committee" value={alias} onChange={(e) => setAlias(e.target.value)} />
            <button className="btn" disabled={busy || !alias.trim()} onClick={() => run(async () => { await api.put("/api/aliases", { alias, jid: target.jid }); setAlias(""); setTarget(null); await d.reload(); }, "Alias saved")}>Save</button>
          </div>
        </Card>
      )}

      <Card title="Aliases">
        {!d.data || d.data.aliases.length === 0 ? <p className="mut">No aliases yet. Your AI assistant can use an alias as a recipient name.</p> : (
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {d.data.aliases.map((a) => (
              <li key={a.alias} className="flex items-center justify-between gap-2 py-2">
                <div className="min-w-0"><b>{a.alias}</b> <span className="mut">to {name(a.jid)}</span></div>
                <button className="btn-sec" disabled={busy} onClick={() => run(async () => { await api.del(`/api/aliases/${encodeURIComponent(a.alias)}`); await d.reload(); }, "Alias removed")}>Remove</button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Recent chats">
        {!d.data || d.data.recent.length === 0 ? <p className="mut">No chats synced yet.</p> : (
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {d.data.recent.map((r) => (
              <li key={r.jid} className="flex justify-between gap-2 py-2">
                <span className="truncate">{r.name}{r.isGroup && <span className="mut"> (group)</span>}</span>
                <span className="mut shrink-0 text-xs">{fmtTime(r.lastMessageAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
