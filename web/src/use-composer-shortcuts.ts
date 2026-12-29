import { useEffect, useMemo, useState } from "react";
import { isMobileApp } from "./mobile-runtime.js";
import { fetchShortcutConfig, recordShortcutUse } from "./api.js";
import { readShortcutConfigCache, subscribeShortcutConfigInvalidation } from "./shortcut-config-cache.js";
import { DEFAULT_COMPOSER_SHORTCUTS, type ShortcutStore } from "./tmux-shortcuts.js";

const COMPACT_COMPOSER_QUERY = "(max-width: 760px), (pointer: coarse) and (max-width: 1024px)";

export function useCompactComposerActions(): boolean {
  const [compact, setCompact] = useState(() => typeof window !== "undefined" && (isMobileApp() || window.matchMedia(COMPACT_COMPOSER_QUERY).matches));
  useEffect(() => {
    const media = window.matchMedia(COMPACT_COMPOSER_QUERY);
    const update = (): void => setCompact(isMobileApp() || media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return compact;
}

export function useComposerShortcuts() {
  const [shortcutStore, setShortcutStore] = useState<ShortcutStore>(() => readShortcutConfigCache() ?? { groups: [], shortcuts: [] });
  const composerShortcuts = useMemo(() => {
    const hasComposerGroup = shortcutStore.groups.some((group) => group.surface === "composer");
    const composerGroupIds = new Set(shortcutStore.groups
      .filter((group) => group.surface === "composer" && group.enabled)
      .map((group) => group.id));
    const source = hasComposerGroup
      ? shortcutStore.shortcuts.filter((shortcut) => composerGroupIds.has(shortcut.groupId))
      : [...DEFAULT_COMPOSER_SHORTCUTS];
    return source.filter((shortcut) => shortcut.enabled).sort((left, right) => left.sortOrder - right.sortOrder);
  }, [shortcutStore]);

  useEffect(() => {
    let cancelled = false;
    let requestId = 0;
    const refresh = (): void => {
      const currentRequest = ++requestId;
      void fetchShortcutConfig()
        .then((nextStore) => {
          if (!cancelled && currentRequest === requestId) setShortcutStore(nextStore);
        })
        .catch(() => {
          // Keep a valid cached configuration; an empty store selects built-in defaults.
        });
    };
    const unsubscribe = subscribeShortcutConfigInvalidation(() => {
      setShortcutStore(readShortcutConfigCache() ?? { groups: [], shortcuts: [] });
      refresh();
    });
    refresh();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const handleShortcutUse = async (id: string): Promise<void> => {
    setShortcutStore((current) => ({
      ...current,
      shortcuts: current.shortcuts.map((shortcut) => shortcut.id === id
        ? { ...shortcut, operationCount: shortcut.operationCount + 1 }
        : shortcut),
    }));
    try {
      const updated = await recordShortcutUse(id);
      setShortcutStore((current) => ({
        ...current,
        shortcuts: current.shortcuts.map((shortcut) => shortcut.id === id ? updated : shortcut),
      }));
    } catch {
      // Keep the optimistic count; the next config refresh reconciles it.
    }
  };

  return { shortcutStore, composerShortcuts, handleShortcutUse };
}
