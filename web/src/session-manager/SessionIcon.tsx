const paths = {
  todo: "m3 6 1.5 1.5L7 4.5M11 6h10M3 12l1.5 1.5L7 10.5M11 12h10M3 18l1.5 1.5L7 16.5M11 18h10",
  edit: "M4 16l-1 5 5-1L21 7l-4-4zM14 6l4 4",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
  terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
  refresh: "M20 5v5h-5M4 19v-5h5M5 9a8 8 0 0 1 15 1M4 14a8 8 0 0 0 15 1",
  folder: "M3 5h7l2 2h9v12H3z",
  search: "M18 10a7 7 0 1 0-14 0 7 7 0 1 0 14 0m-2 5 5 6",
  branch: "M6 3v12m3 3a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M18 9q0 8-9 9",
  expand: "m9 6 6 6-6 6",
  back: "m15 5-7 7 7 7M8 12h13",
  arrow: "M4 12h15m-6-6 6 6-6 6",
  sort: "M4 6h11M4 11h8M4 16h5M17 10v10m-4-4 4 4 4-4",
  message: "M3 4h18v13H9l-6 4zM8 9h8m-8 4h4",
  overview: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5M12 7.6v.4",
  history: "M3 12a9 9 0 1 0 2.7-6.4L3 8M3 3v5h5M12 7v5l3 2",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  open: "M10 5H4v15h15v-6M13 4h7v7m0-7L10 14",
  more: "M5.8 12a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0M12.8 12a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0M19.8 12a.8.8 0 1 1-1.6 0 .8.8 0 1 1 1.6 0",
  close: "M6 6l12 12M6 18 18 6",
  pause: "M6 5h3v14H6zM15 5h3v14h-3z",
  play: "M6 4l13 8-13 8z",
  details: "M3 6h.5M3 12h.5M3 18h.5M8 6h13M8 12h13M8 18h13",
  compact: "M4 9h16M4 15h16",
  send: "M12 20V4M5 11l7-7 7 7",
  add: "M12 5v14M5 12h14",
  phone: "M7 2.5h10a1 1 0 0 1 1 1v17a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1M10 18.5h4",
  maximize: "M4 9V4h5m6 0h5v5M4 15v5h5m6 0h5v-5",
  minimize: "M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5",
  top: "M12 21V7M5 14l7-7 7 7M5 3h14",
  bottom: "M12 3v14M5 10l7 7 7-7M5 21h14",
};

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"
    strokeLinejoin="round" width="17" height="17" aria-hidden="true"><path d={paths[name]} /></svg>;
}
