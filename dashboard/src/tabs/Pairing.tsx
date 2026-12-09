import { useState } from "react";
import { api, fmtTime } from "../api";
import { Card, StatePill, useAction, usePoll } from "../ui";

interface Status { state: string; lastConnectedAt: number | null; lastError: string | null; reconnectAttempt: number; pairingRequired: boolean }

export function Pairing({ notify, onChange }: { notify: (m: string, bad?: boolean) => void; onChange: () => void }) {
  const status = usePoll(() => api.get<Status>("/api/whatsapp/status"), 2500);
  const s = status.data;
  const pairing = s?.state === "PAIRING_REQUIRED";
  const qr = usePoll(() => (pairing ? api.get<{ qr: string | null }>("/api/whatsapp/qr") : Promise.resolve({ qr: null })), pairing ? 2500 : 0, [pairing]);
  const { busy, run } = useAction(notify);
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const act = (path: string, ok: string) => run(async () => { await api.post(`/api/whatsapp/${path}`); await status.reload(); onChange(); }, ok);

  return (
    <div className="grid gap-4">
      <Card title="Connection">
        <div className="flex flex-wrap items-center gap-3">
          {s ? <StatePill state={s.state} /> : <span className="mut">Loading...</span>}
          {s && <span className="mut">Last connected: {fmtTime(s.lastConnectedAt)}</span>}
        </div>
        {s?.lastError && <p className="mt-2 text-sm text-red-700 dark:text-red-400">{s.lastError}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="btn" disabled={busy} onClick={() => act("start", "Connecting...")}>
            {s?.state === "LOGGED_OUT" ? "Re-pair" : "Connect"}
          </button>
          <button className="btn-sec" disabled={busy} onClick={() => act("reconnect", "Reconnecting...")}>Reconnect</button>
          <button className="btn-sec" disabled={busy} onClick={() => act("disconnect", "Disconnected")}>Disconnect</button>
        </div>
      </Card>

      {pairing && (
        <Card title="Link this server to your WhatsApp">
          <ol className="mut mb-3 list-decimal space-y-1 pl-5">
            <li>On your phone open WhatsApp, then <b>Settings - Linked devices - Link a device</b>.</li>
            <li>Scan this QR code. It refreshes automatically.</li>
          </ol>
          {qr.data?.qr ? (
            <img src={qr.data.qr} alt="WhatsApp pairing QR code" className="mx-auto h-auto w-full max-w-72 rounded-lg bg-white p-2" />
          ) : (
            <p className="mut">Waiting for a QR code...</p>
          )}
          <p className="mut mt-3">Never share this QR code or any pairing code with anyone, and never paste them into an AI chat.</p>
        </Card>
      )}

      {pairing && (
        <Card title="Or use a pairing code">
          <p className="mut mb-2">Enter the phone number of the WhatsApp account, then enter the code in WhatsApp under <b>Link with phone number instead</b>.</p>
          <div className="flex gap-2">
            <input className="input" inputMode="tel" placeholder="08031234567 or +234..." value={phone} onChange={(e) => setPhone(e.target.value)} />
            <button className="btn" disabled={busy || !phone} onClick={() => run(async () => setCode((await api.post<{ code: string }>("/api/whatsapp/pairing-code", { phone })).code))}>Get code</button>
          </div>
          {code && <p className="mt-3 text-center font-mono text-3xl font-bold tracking-widest">{code}</p>}
        </Card>
      )}

      <Card title="Danger zone">
        <p className="mut mb-2">Deleting the session unlinks this server from your WhatsApp and starts pairing again. This needs a recent sign-in.</p>
        <button
          className="btn-bad"
          disabled={busy}
          onClick={() => { if (confirm("Delete the stored WhatsApp session and re-pair from scratch?")) void act("reset", "Session reset - scan the new QR code"); }}
        >
          Reset session and re-pair
        </button>
      </Card>
    </div>
  );
}
