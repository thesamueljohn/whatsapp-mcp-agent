import { useCallback, useEffect, useState } from "react";
import { api, refreshCsrf } from "./api";
import { StatePill, Toast, usePoll } from "./ui";
import { Overview, type OverviewData } from "./tabs/Overview";
import { Pairing } from "./tabs/Pairing";
import { Contacts } from "./tabs/Contacts";
import { Media } from "./tabs/Media";
import { Approvals } from "./tabs/Approvals";
import { Settings } from "./tabs/Settings";
import { Scheduled } from "./tabs/Scheduled";
import { Bulk } from "./tabs/Bulk";
import { Conversations } from "./tabs/Conversations";
import { Drafts } from "./tabs/Drafts";

const TABS = ["overview", "pairing", "contacts", "media", "approvals", "drafts", "scheduled", "bulk", "chats", "settings"] as const;
type Tab = (typeof TABS)[number];
const LABEL: Record<Tab, string> = { overview: "Overview", pairing: "Pairing", contacts: "Contacts", media: "Media", approvals: "Approvals", drafts: "Drafts", scheduled: "Scheduled", bulk: "Bulk", chats: "Auto chats", settings: "Settings" };

const fromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "") as Tab;
  return TABS.includes(h) ? h : "overview";
};

export function App() {
  const [tab, setTab] = useState<Tab>(fromHash);
  const [toast, setToast] = useState<{ msg: string; bad?: boolean } | null>(null);
  const notify = useCallback((msg: string, bad?: boolean) => setToast({ msg, bad }), []);
  const overview = usePoll(() => api.get<OverviewData>("/api/overview"), 5000);

  useEffect(() => {
    void refreshCsrf();
    const on = () => setTab(fromHash());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);

  const o = overview.data;
  return (
    <div className="mx-auto min-h-dvh max-w-3xl px-4 pb-24">
      <header className="flex flex-wrap items-center justify-between gap-2 py-4">
        <h1 className="text-lg font-bold">WhatsApp Agent</h1>
        <div className="flex items-center gap-2">
          {o && <StatePill state={o.connection.state} />}
          <form method="post" action="/logout">
            <LogoutBtn />
          </form>
        </div>
      </header>

      {o?.sendingDisabled && (
        <div role="alert" className="mb-3 rounded-lg bg-red-700 p-3 text-sm font-semibold text-white">
          Sending is DISABLED (emergency kill switch). Nothing can be sent until you re-enable it in Settings.
        </div>
      )}
      {o && !o.requireApproval && !o.sendingDisabled && (
        <div role="note" className="mb-3 rounded-lg bg-amber-600 p-3 text-sm font-semibold text-white">
          Per-message approval is OFF: messages you ask your AI assistant to send go out immediately. <a className="underline" href="#/settings">Change in Settings</a>
        </div>
      )}
      {overview.error &&<div role="alert" className="mb-3 rounded-lg bg-amber-600 p-3 text-sm text-white">Cannot reach the server: {overview.error}</div>}

      <nav aria-label="Sections" className="sticky top-0 z-10 -mx-4 mb-4 flex gap-1 overflow-x-auto border-b border-neutral-200 bg-white/95 px-4 py-2 backdrop-blur dark:border-neutral-800 dark:bg-neutral-950/95">
        {TABS.map((t) => (
          <a
            key={t}
            href={`#/${t}`}
            aria-current={tab === t ? "page" : undefined}
            className={`whitespace-nowrap rounded-lg px-3 py-2 text-sm font-semibold ${tab === t ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900" : "text-neutral-600 dark:text-neutral-400"}`}
          >
            {LABEL[t]}
            {t === "approvals" && o && o.pendingApprovals > 0 && <span className="ml-1 rounded-full bg-red-700 px-1.5 text-xs text-white">{o.pendingApprovals}</span>}
          </a>
        ))}
      </nav>

      <main>
        {tab === "overview" && <Overview data={o} notify={notify} />}
        {tab === "pairing" && <Pairing notify={notify} onChange={overview.reload} />}
        {tab === "contacts" && <Contacts notify={notify} />}
        {tab === "media" && <Media notify={notify} />}
        {tab === "approvals" && <Approvals notify={notify} onChange={overview.reload} />}
        {tab === "drafts" && <Drafts notify={notify} />}
        {tab === "chats" && <Conversations notify={notify} />}
        {tab === "bulk" && <Bulk notify={notify} />}
        {tab === "scheduled" && <Scheduled notify={notify} />}
        {tab === "settings" && <Settings notify={notify} onChange={overview.reload} />}
      </main>
      {toast && <Toast msg={toast.msg} bad={toast.bad} onClose={() => setToast(null)} />}
    </div>
  );
}

function LogoutBtn() {
  const [csrf, setCsrf] = useState("");
  useEffect(() => {
    void refreshCsrf().then((m) => setCsrf(m.csrf));
  }, []);
  return (
    <>
      <input type="hidden" name="_csrf" value={csrf} />
      <button className="btn-sec" disabled={!csrf}>Sign out</button>
    </>
  );
}
