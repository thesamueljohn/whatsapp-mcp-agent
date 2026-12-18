const PATHS = {
  overview: "M4 11.5 12 4l8 7.5M6 10v10h12V10",
  approvals: "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-11.5.5 2.5 2.5 4.5-5",
  drafts: "M5 19h4L19 9l-4-4L5 15v4Zm8-12 4 4",
  scheduled: "M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-8-4.5V12l3 2",
  bulk: "M21 4 3 11l6 2.5L11.5 20 21 4ZM9 13.500 21 4",
  polls: "M5 20V10m7 10V4m7 16v-7",
  chats: "M5 18.500V6a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 2.500ZM9 10h6M9 12.500h4",
  contacts: "M15.500 8a3.500 3.500 0 1 1-7 0 3.500 3.500 0 0 1 7 0ZM5 20c.8-3.5 3.500-5.500 7-5.500s6.200 2 7 5.500",
  media: "M5 5h14v14H5V5Zm0 11 4.500-4.500L14 16l2.500-2.500L19 16M15 9.500h.01",
  pairing: "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm3 15h2",
  settings: "M4 7h10m4 0h2M4 17h2m4 0h10M16 5v4M8 15v4",
  logout: "M14 4H6v16h8M10 12h10m-3-3 3 3-3 3",
  sidebar: "M4 5h16v14H4V5Zm5 0v14",
  menu: "M4 7h16M4 12h16M4 17h10",
  close: "M6 6l12 12M18 6 6 18",
} as const;

export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={PATHS[name]} />
  </svg>
);
