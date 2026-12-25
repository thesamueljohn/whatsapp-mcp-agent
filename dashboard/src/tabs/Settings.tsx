import { useEffect, useState } from "react";
import { api, fmtTime } from "../api";
import { Card, useAction, usePoll } from "../ui";

interface S { historySyncEnabled: boolean; messageRetentionDays: number; mediaRetentionHours: number; sendingDisabled: boolean; requireApproval: boolean; maxSendsPerHour: number; maxBatchSize: number; maxBulkPerDay: number; defaultRegion: string; voiceTranscription: boolean }
interface Client { clientId: string; name: string; grantedAt: number; scopes: string[] }
interface Audit { id: number; ts: number; actor: string; action: string; target: string | null }

function StatusCard({ notify }: { notify: (m: string, bad?: boolean) => void }) {
  const a = usePoll(() => api.get<{ viewers: number; excluded: { jid: string; name: string }[] }>("/api/status-audience"), 0);
  const { busy, run } = useAction(notify);
  const [name, setName] = useState("");
  const change = (body: { add?: string; remove?: string }, ok: string) => run(async () => { await api.post("/api/status-audience", body); setName(""); await a.reload(); }, ok);
  return (
    <Card title="Status posts">
      <p className="mut mb-3">A status posted through your assistant is seen by your saved contacts{a.data ? ` (${a.data.viewers} now)` : ""}, except the people below.</p>
      <div className="flex gap-2">
        <input className="input" placeholder="Name or number to exclude" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="btn" disabled={busy || !name.trim()} onClick={() => change({ add: name.trim() }, "Excluded")}>Exclude</button>
      </div>
      <ul className="mt-2 divide-y divide-neutral-200 dark:divide-neutral-800">
        {a.data?.excluded.map((p) => (
          <li key={p.jid} className="flex items-center justify-between gap-2 py-2">
            <span className="min-w-0 truncate">{p.name}</span>
            <button className="btn-sec" disabled={busy} onClick={() => change({ remove: p.jid }, "Removed")}>Remove</button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export function Settings({ notify, onChange }: { notify: (m: string, bad?: boolean) => void; onChange: () => void }) {
  const settings = usePoll(() => api.get<S>("/api/settings"), 0);
  const clients = usePoll(() => api.get<{ clients: Client[] }>("/api/clients"), 0);
  const audit = usePoll(() => api.get<{ items: Audit[] }>("/api/audit?limit=30"), 0);
  const { busy, run } = useAction(notify);
  const [form, setForm] = useState<S | null>(null);
  useEffect(() => { if (settings.data) setForm(settings.data); }, [settings.data]);
  if (!form) return <p className="mut">Loading...</p>;

  const save = (patch: Partial<S> & { purgeHistory?: boolean }, ok: string) =>
    run(async () => { settings.setData(await api.patch<S>("/api/settings", patch)); onChange(); }, ok);
  const num = (k: keyof S, label: string, min: number, max: number) => (
    <label className="block">
      <span className="mut">{label}</span>
      <input className="input" type="number" min={min} max={max} value={form[k] as number} onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} />
    </label>
  );

  return (
    <div className="grid gap-4">
      <Card title="Emergency sending kill switch" className={form.sendingDisabled ? "!border-red-700" : ""}>
        <p className="mut mb-3">{form.sendingDisabled ? "Sending is OFF. No message can be sent, even if approved." : "Immediately blocks every outgoing message. Turning it on needs no re-sign-in; turning it back off does."}</p>
        <button className={form.sendingDisabled ? "btn" : "btn-bad"} disabled={busy} onClick={() => save({ sendingDisabled: !form.sendingDisabled }, form.sendingDisabled ? "Sending re-enabled" : "Sending disabled")}>
          {form.sendingDisabled ? "Re-enable sending" : "Disable all sending now"}
        </button>
      </Card>

      <Card title="Message approval" className={form.requireApproval ? "" : "!border-amber-600"}>
        <p className="mut mb-3">
          {form.requireApproval
            ? "Every message your AI assistant prepares waits for you to approve it here before it can be sent."
            : "Approval is OFF: when you ask your AI assistant to send a message, it sends it without a confirmation step. The kill switch, hourly limit and audit log still apply. Risk: if the assistant reads a malicious message or file, it could be tricked into sending something you did not ask for."}
        </p>
        <button className={form.requireApproval ? "btn-sec" : "btn"} disabled={busy} onClick={() => save({ requireApproval: !form.requireApproval }, form.requireApproval ? "Approval turned off" : "Approval turned back on")}>
          {form.requireApproval ? "Turn off approval (needs recent sign-in)" : "Turn approval back on"}
        </button>
      </Card>

      <Card title="Message history">
        <label className="flex items-start gap-3">
          <input type="checkbox" className="mt-1 size-5" checked={form.historySyncEnabled} onChange={(e) => setForm({ ...form, historySyncEnabled: e.target.checked })} />
          <span>Store message contents locally (encrypted) so your assistant can search recent conversations. Off by default; only new messages are kept, for the retention period below.</span>
        </label>
        {num("messageRetentionDays", "Keep messages for (days)", 1, 365)}
        {num("mediaRetentionHours", "Keep uploaded files for (hours)", 1, 168)}
      </Card>

      <Card title="Voice notes">
        <label className="flex items-start gap-3">
          <input type="checkbox" className="mt-1 size-5" checked={form.voiceTranscription} onChange={(e) => setForm({ ...form, voiceTranscription: e.target.checked })} />
          <span>Turn incoming voice notes into text on this server. Uses some memory for a few seconds per note. Turn it off if the server runs short of memory.</span>
        </label>
      </Card>

      <StatusCard notify={notify} />

      <Card title="Limits">
        {num("maxSendsPerHour", "Maximum messages sent per hour", 1, 200)}
        {num("maxBatchSize", "Maximum recipients per bulk message", 1, 200)}
        {num("maxBulkPerDay", "Maximum bulk recipients per day", 1, 500)}
        <label className="mt-2 block">
          <span className="mut">Default phone region (ISO country code)</span>
          <input className="input" maxLength={2} value={form.defaultRegion} onChange={(e) => setForm({ ...form, defaultRegion: e.target.value.toUpperCase() })} />
        </label>
      </Card>

      <div className="flex flex-wrap gap-2">
        <button className="btn" disabled={busy} onClick={() => save({ historySyncEnabled: form.historySyncEnabled, messageRetentionDays: form.messageRetentionDays, mediaRetentionHours: form.mediaRetentionHours, maxSendsPerHour: form.maxSendsPerHour, maxBatchSize: form.maxBatchSize, maxBulkPerDay: form.maxBulkPerDay, defaultRegion: form.defaultRegion, voiceTranscription: form.voiceTranscription }, "Settings saved")}>Save settings</button>
        {settings.data?.historySyncEnabled && !form.historySyncEnabled && (
          <button className="btn-bad" disabled={busy} onClick={() => save({ historySyncEnabled: false, purgeHistory: true }, "History disabled and deleted")}>Turn off and delete stored messages</button>
        )}
      </div>

      <Card title="Authorised AI clients">
        {!clients.data || clients.data.clients.length === 0 ? <p className="mut">No AI client is currently authorised.</p> : (
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {clients.data.clients.map((c) => (
              <li key={c.clientId} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="truncate font-semibold">{c.name}</div>
                  <div className="mut text-xs">{c.scopes.join(", ") || "no scopes"} - authorised {fmtTime(c.grantedAt)}</div>
                </div>
                <button className="btn-bad" disabled={busy} onClick={() => run(async () => { await api.post(`/api/clients/${encodeURIComponent(c.clientId)}/revoke`); await clients.reload(); }, "Access revoked")}>Revoke</button>
              </li>
            ))}
          </ul>
        )}
        {clients.data && clients.data.clients.length > 1 && (
          <button className="btn-bad mt-3" disabled={busy} onClick={() => { if (confirm("Revoke access for every AI client?")) void run(async () => { await api.post("/api/clients/revoke-all"); await clients.reload(); }, "All access revoked"); }}>Revoke all</button>
        )}
        <p className="mut mt-3">Revoking needs a recent sign-in. <a className="link" href="/security">Security page</a> (passkeys)</p>
      </Card>

      <Card title="Audit log">
        <ul className="divide-y divide-neutral-200 text-sm dark:divide-neutral-800">
          {audit.data?.items.map((a) => (
            <li key={a.id} className="flex justify-between gap-2 py-1.5">
              <span className="min-w-0 truncate"><b>{a.action}</b> <span className="mut">{a.actor}{a.target ? ` - ${a.target.slice(0, 18)}` : ""}</span></span>
              <span className="mut shrink-0 text-xs">{fmtTime(a.ts)}</span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
