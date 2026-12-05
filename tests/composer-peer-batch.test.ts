import { expect, test } from "bun:test";
import { parseComposerBatch, sameComposerBatch } from "../web/src/composer-peer-batch.js";
import { createComposerPeerTransferQr, parseComposerPeerTransferQr } from "../web/src/composer-peer-transfer.js";

const first = "11111111-1111-4111-8111-111111111111";
const second = "22222222-2222-4222-8222-222222222222";
const batchId = "33333333-3333-4333-8333-333333333333";
const manifest = { version: 1, id: batchId, itemId: first, files: [
  { id: first, name: "same.png", mime: "image/png", size: 4 },
  { id: second, name: "same.png", mime: "image/png", size: 4 },
] };

test("batch capability is advertised without changing legacy QR parsing", () => {
  const qr = createComposerPeerTransferQr("https://bridge.example", "peer-a", "abcdefghijklmnopqrstuvwxyz", "Session A", 1);
  const parsed = parseComposerPeerTransferQr(qr);
  expect(parsed?.sessionName).toBe("Session A");
  expect(parsed?.batchVersion).toBe(1);
  expect(parseComposerPeerTransferQr(createComposerPeerTransferQr("https://bridge.example", "peer-a", "abcdefghijklmnopqrstuvwxyz"))?.batchVersion).toBeUndefined();
});

test("batch validates independent item IDs and the entire manifest", () => {
  const parsed = parseComposerBatch(manifest);
  expect(parsed?.files).toHaveLength(2);
  expect(parseComposerBatch({ ...manifest, itemId: second })).not.toBeNull();
  expect(sameComposerBatch(parsed!, parseComposerBatch({ ...manifest, itemId: second })!)).toBe(true);
  expect(parseComposerBatch({ ...manifest, itemId: "missing" })).toBeNull();
  expect(parseComposerBatch({ ...manifest, files: [manifest.files[0], manifest.files[0]] })).toBeNull();
  expect(parseComposerBatch({ ...manifest, files: [{ ...manifest.files[0], size: 0 }] })).toBeNull();
  expect(sameComposerBatch(parsed!, parseComposerBatch({ ...manifest, files: [{ ...manifest.files[0], size: 9 }, manifest.files[1]] })!)).toBe(false);
});
