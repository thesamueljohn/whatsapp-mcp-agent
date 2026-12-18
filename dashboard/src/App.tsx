import { useCallback, useEffect, useState } from "react";
import { api, refreshCsrf } from "./api";
import { Icon } from "./icons";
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
import { Polls } from "./tabs/Polls";

const GROUPS = [
  ["overview", "approvals", "drafts", "scheduled", "polls", "bulk", "chats"],
  ["contacts", "media", "pairing", "settings"],
] as const;
type Tab = (typeof GROUPS)[number][number];
const LABEL: Record<Tab, string> = { overview: "Overview", pairing: "Pairing", contacts: "Contacts", media: "Media", approvals: "Approvals", drafts: "Drafts", scheduled: "Scheduled", polls: "Polls", bulk: "Bulk", chats: "Auto chats", settings: "Settings" };

const fromHash = (): Tab => {
  const h = location.hash.replace(/^#\/?/, "");
  return h in LABEL ? (h as Tab) : "overview";
};

/** Remembered per browser; the page still works if storage is blocked. */
function useStored(key: string): [boolean, (v: boolean) => void] {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const set = useCallback((v: boolean) => {
    setValue(v);
    try {
      localStorage.setItem(key, v ? "1" : "0");
    } catch {
      /* not remembered */
    }
  }, [key]);
  return [value, set];
}

export function App() {
  const [tab, setTab] = useState<Tab>(fromHash);
  const [toast, setToast] = useState<{ msg: string; bad?: boolean } | null>(null);
  const notify = useCallback((msg: string, bad?: boolean) => setToast({ msg, bad }), []);
  const overview = usePoll(() => api.get<OverviewData>("/api/overview"), 5000);
  const [collapsed, setCollapsed] = useStored("sidebar-collapsed");
  const [noticeHidden, setNoticeHidden] = useStored("approval-notice-hidden");
  const [open, setOpen] = useState(false); // phone drawer

  useEffect(() => {
    void refreshCsrf();
    const on = () => { setTab(fromHash()); setOpen(false); scrollTo(0, 0); };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    addEventListener("hashchange", on);
    addEventListener("keydown", key);
    return () => { removeEventListener("hashchange", on); removeEventListener("keydown", key); };
  }, []);

  const o = overview.data;
  // Once approval is turned back on, the next time it goes off is worth saying again.
  useEffect(() => {
    if (o?.requireApproval && noticeHidden) setNoticeHidden(false);
  }, [o?.requireApproval, noticeHidden, setNoticeHidden]);

  const hide = collapsed ? "md:hidden" : "";
  return (
    <div className="flex min-h-dvh">
      {open && <div aria-hidden="true" className="fixed inset-0 z-30 bg-black/50 md:hidden" onClick={() => setOpen(false)} />}

      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-65 flex-col gap-1 bg-(--side) p-2 transition-[translate,width,visibility] duration-200 motion-reduce:transition-none md:visible md:sticky md:top-0 md:h-dvh md:translate-x-0 ${open ? "visible translate-x-0" : "invisible -translate-x-full"} ${collapsed ? "md:w-15" : ""}`}
      >
        <div className={`flex items-center justify-between gap-2 ${collapsed ? "md:justify-center" : ""}`}>
          <span className={`truncate pl-2.5 font-semibold ${hide}`}>WhatsApp Agent</span>
          <button type="button" className="icon-btn md:hidden" aria-label="Close menu" onClick={() => setOpen(false)}><Icon name="close" /></button>
          <button type="button" className="icon-btn max-md:hidden" aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed} title={collapsed ? "Expand sidebar" : "Collapse sidebar"} onClick={() => setCollapsed(!collapsed)}>
            <Icon name="sidebar" />
          </button>
        </div>

        <nav aria-label="Sections" className="min-h-0 flex-1 overflow-y-auto">
          {GROUPS.map((group, i) => (
            <ul key={i} className="mt-2 grid gap-0.5 border-t border-(--line) pt-2 first:border-0 first:pt-0">
              {group.map((t) => {
                const count = t === "approvals" ? (o?.pendingApprovals ?? 0) : 0;
                return (
                  <li key={t}>
                    <a href={`#/${t}`} aria-current={tab === t ? "page" : undefined} aria-label={collapsed ? LABEL[t] : undefined} title={collapsed ? LABEL[t] : undefined} className={`nav-item relative ${collapsed ? "md:justify-center" : ""}`} onClick={() => setOpen(false)}>
                      <Icon name={t} />
                      <span className={`flex-1 truncate ${hide}`}>{LABEL[t]}</span>
                      {count > 0 && <span className={`rounded-full bg-red-700 px-1.5 text-xs font-semibold text-white ${collapsed ? "md:absolute md:top-0 md:right-0" : ""}`}>{count}</span>}
                    </a>
                  </li>
                );
              })}
            </ul>
          ))}
        </nav>

        <form method="post" action="/logout" className="border-t border-(--line) pt-2">
          <LogoutBtn collapsed={collapsed} />
        </form>
      </aside>

      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex min-h-14 items-center gap-2 border-b border-(--line) bg-(--bg) px-3 md:px-6">
          <button type="button" className="icon-btn md:hidden" aria-label="Open menu" aria-expanded={open} onClick={() => setOpen(true)}><Icon name="menu" /></button>
          <h1 className="flex-1 truncate text-lg font-semibold">{LABEL[tab]}</h1>
          {o && <StatePill state={o.connection.state} />}
        </header>

        <main className="mx-auto max-w-3xl px-4 pt-5 pb-24">
          {o?.sendingDisabled && (
            <div role="alert" className="mb-4 rounded-2xl bg-red-700 p-3 text-sm font-semibold text-white">
              Sending is DISABLED (emergency kill switch). Nothing can be sent until you re-enable it in <a className="underline" href="#/settings">Settings</a>.
            </div>
          )}
          {overview.error && <div role="alert" className="mb-4 rounded-2xl border border-amber-600 p-3 text-sm">Cannot reach the server: {overview.error}</div>}
          {tab === "overview" && o && !o.requireApproval && !o.sendingDisabled && !noticeHidden && (
            <div role="note" className="mb-4 flex items-start gap-2 rounded-2xl border border-amber-600 py-1 pr-1 pl-4 text-sm">
              <p className="flex-1 py-2">Approval is off, so messages you ask your assistant to send go out straight away. <a className="link" href="#/settings">Change in Settings</a></p>
              <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => setNoticeHidden(true)}><Icon name="close" /></button>
            </div>
          )}

          {tab === "overview" && <Overview data={o} notify={notify} />}
          {tab === "pairing" && <Pairing notify={notify} onChange={overview.reload} />}
          {tab === "contacts" && <Contacts notify={notify} />}
          {tab === "media" && <Media notify={notify} />}
          {tab === "approvals" && <Approvals notify={notify} onChange={overview.reload} />}
          {tab === "drafts" && <Drafts notify={notify} />}
          {tab === "chats" && <Conversations notify={notify} />}
          {tab === "polls" && <Polls />}
          {tab === "bulk" && <Bulk notify={notify} />}
          {tab === "scheduled" && <Scheduled notify={notify} />}
          {tab === "settings" && <Settings notify={notify} onChange={overview.reload} />}
        </main>
      </div>
      {toast && <Toast msg={toast.msg} bad={toast.bad} onClose={() => setToast(null)} />}
    </div>
  );
}

function LogoutBtn({ collapsed }: { collapsed: boolean }) {
  const [csrf, setCsrf] = useState("");
  useEffect(() => {
    void refreshCsrf().then((m) => setCsrf(m.csrf));
  }, []);
  return (
    <>
      <input type="hidden" name="_csrf" value={csrf} />
      <button className={`nav-item cursor-pointer disabled:opacity-40 ${collapsed ? "md:justify-center" : ""}`} aria-label="Sign out" title="Sign out" disabled={!csrf}>
        <Icon name="logout" />
        <span className={collapsed ? "md:hidden" : ""}>Sign out</span>
      </button>
    </>
  );
}
