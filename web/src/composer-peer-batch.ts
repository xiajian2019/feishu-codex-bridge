export type ComposerBatchFile = { id: string; name: string; size: number; mime: string };
export type ComposerBatch = { version: 1; id: string; itemId: string; files: ComposerBatchFile[] };

const UUID = /^[a-f0-9-]{36}$/i;
// The existing Composer manager receives a Blob in memory when no sink is supplied.
export const COMPOSER_BATCH_MAX_FILE_BYTES = 500 * 1024 * 1024;

/** Validate the full manifest before asking the user to approve a batch. */
export function parseComposerBatch(value: unknown): ComposerBatch | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1 || typeof candidate.id !== "string" || !UUID.test(candidate.id)
      || typeof candidate.itemId !== "string" || !UUID.test(candidate.itemId)
      || !Array.isArray(candidate.files) || candidate.files.length < 1 || candidate.files.length > 100) return null;
  try { if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength > 48_000) return null; } catch { return null; }
  const ids = new Set<string>();
  const files: ComposerBatchFile[] = [];
  for (const raw of candidate.files) {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !UUID.test(item.id) || ids.has(item.id)
        || typeof item.name !== "string" || !item.name || item.name.length > 256
        || typeof item.mime !== "string" || item.mime.length > 255
        || typeof item.size !== "number" || !Number.isSafeInteger(item.size) || item.size <= 0) return null;
    ids.add(item.id);
    files.push({ id: item.id, name: item.name, size: item.size, mime: item.mime });
  }
  if (!ids.has(candidate.itemId)) return null;
  return { version: 1, id: candidate.id, itemId: candidate.itemId, files };
}

export function sameComposerBatch(a: ComposerBatch, b: ComposerBatch): boolean {
  return a.id === b.id && JSON.stringify(a.files) === JSON.stringify(b.files);
}
