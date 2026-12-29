import { scopedStorageKey } from "../local-draft-scope.js";
import { statusLabels, type SessionSort, type SessionFilter } from "./model.js";

export interface ListView {
  query: string;
  status: SessionFilter;
  sort: SessionSort;
  collapsed: string[];
  searchCollapsed: string[];
  selected: string | null;
  scrollTop: number;
}

export const defaultView: ListView = {
  query: "", status: "available", sort: "recent", collapsed: [], searchCollapsed: [], selected: null, scrollTop: 0,
};

// Keep only navigation preferences in this tab. No submitted text, account
// data, attachment metadata or terminal content is copied from the dashboard.
export function readView(key: string | null): ListView {
  if (!key || key !== scopedStorageKey("session-manager-view")) return defaultView;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null") as ListView | null;
    if (saved && typeof saved.query === "string" && typeof saved.status === "string" && Object.hasOwn(statusLabels, saved.status)
        && (saved.sort === "recent" || saved.sort === "frequent")
        && [saved.collapsed, saved.searchCollapsed].every(items => Array.isArray(items) && items.every(root => typeof root === "string"))
        && (saved.selected === null || typeof saved.selected === "string")
        && Number.isFinite(saved.scrollTop) && saved.scrollTop >= 0) return saved;
  } catch { /* A missing or stale view should never block navigation. */ }
  return defaultView;
}

export function saveView(key: string | null, view: ListView) {
  if (!key || key !== scopedStorageKey("session-manager-view")) return;
  try { sessionStorage.setItem(key, JSON.stringify(view)); }
  catch { /* Browser storage is optional. */ }
}
