import { fmtTime } from "../api";
import { Card, CopyButton, StatePill } from "../ui";

export interface OverviewData {
  connection: { state: string; pairingRequired: boolean; lastConnectedAt: number | null; reconnectAttempt: number; lastError: string | null };
  mcpUrl: string;
  sendingDisabled: boolean;
  requireApproval: boolean;
  pendingApprovals: number;
  recent: { draftId: string; recipientName: string; type: string; preview: string; status: string; createdAt: number }[];
  directory: { contacts: number; groups: number; chats: number };
  historySyncEnabled: boolean;
  health: { database: string; uptimeSeconds: number };
}

export function Overview({ data, notify }: { data: OverviewData | null; notify: (m: string, bad?: boolean) => void }) {
  if (!data) return <p className="mut">Loading...</p>;
  const c = data.connection;
  return (
    <div className="grid gap-4">
      <Card title="WhatsApp connection">
        <div className="flex flex-wrap items-center gap-3">
          <StatePill state={c.state} />
          <span className="mut">Last connected: {fmtTime(c.lastConnectedAt)}</span>
        </div>
        {c.lastError && <p className="mt-2 text-sm text-red-700 dark:text-red-400">{c.lastError}</p>}
        {c.pairingRequired && (
          <p className="mt-2 text-sm">
            Re-pairing is required. <a className="font-semibold underline" href="#/pairing">Go to Pairing</a>
          </p>
        )}
        {c.state === "DISCONNECTED" && !c.pairingRequired && (
          <p className="mt-2 text-sm">
            Not connected. <a className="font-semibold underline" href="#/pairing">Open Pairing</a> to connect.
          </p>
        )}
      </Card>

      <Card title="MCP endpoint">
        <p className="mut mb-2">Add this URL as a custom connector in Claude, ChatGPT or Codex.</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-lg bg-neutral-200 px-3 py-2 text-sm dark:bg-neutral-800">{data.mcpUrl}</code>
          <CopyButton text={data.mcpUrl} notify={notify} />
        </div>
      </Card>

      <div className="grid grid-cols-3 gap-3 text-center">
        <Stat label="Contacts" value={data.directory.contacts} />
        <Stat label="Groups" value={data.directory.groups} />
        <Stat label="Pending approvals" value={data.pendingApprovals} href="#/approvals" />
      </div>

      <Card title="Recent outgoing activity">
        {data.recent.length === 0 ? (
          <p className="mut">Nothing sent yet.</p>
        ) : (
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {data.recent.map((r) => (
              <li key={r.draftId} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="truncate font-semibold">{r.recipientName}</div>
                  <div className="mut truncate">{r.type !== "text" ? `[${r.type}] ` : ""}{r.preview}</div>
                </div>
                <div className="shrink-0 text-right">
                  <div className="text-xs font-bold">{r.status}</div>
                  <div className="mut text-xs">{fmtTime(r.createdAt)}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Service health">
        <p className="mut">Database: {data.health.database} - uptime {Math.floor(data.health.uptimeSeconds / 60)} min - message history storage: {data.historySyncEnabled ? "on" : "off"}</p>
      </Card>
    </div>
  );
}

function Stat({ label, value, href }: { label: string; value: number; href?: string }) {
  const inner = (
    <div className="card">
      <div className="text-2xl font-bold">{value}</div>
      <div className="mut">{label}</div>
    </div>
  );
  return href ? <a href={href}>{inner}</a> : inner;
}
