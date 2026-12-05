import { afterEach, expect, it } from "bun:test";
import type { Attachment } from "@assistant-ui/react";
import { getLocalDraftScope, setLocalDraftScope } from "../web/src/local-draft-scope.js";
import { prepareSharedSpaceComposerImport, sharedSpaceComposerAttachment, sharedSpaceComposerFromAttachment } from "../web/src/shared-space-composer.js";
import { serializeComposerDraftAttachments } from "../web/src/composer-asset-draft.js";
import { verifySharedDirectMessage } from "../web/src/shared-space-api.js";
import { setBridgeCapabilities } from "../web/src/client-capabilities.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; setLocalDraftScope(null); setBridgeCapabilities(null); });
const scopeA = "A".repeat(43), scopeB = "B".repeat(43);
const id = "00000000-0000-4000-8000-000000000001", id2 = "00000000-0000-4000-8000-000000000002";
const message = { id, text: "first context", createdAt: 10,
  attachment: { id, name: "image.png", mime: "image/png", size: 3, sha256: "a".repeat(64) } };
const message2 = { ...message, id: id2, text: "second context", attachment: { ...message.attachment, id: id2 } };
function response(value: unknown) { return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } }); }

it("imports multiple messages in order as persistent Bridge references without downloading their attachments", async () => {
  setLocalDraftScope(scopeA);
  setBridgeCapabilities({ schemaVersion: 1, protocolVersion: 1, minimumClientProtocol: 1, version: "fixture", features: ["shared-space-composer-references"] });
  const paths: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input); paths.push(path);
    if (path.endsWith(`/messages/${id}`)) return response({ message });
    if (path.endsWith(`/messages/${id2}`)) return response({ message: message2 });
    if (path.startsWith("/tmux-dashboard/api/sessions")) return response({ sessions: [{ id: "$41", createdAt: 41, windows: 1 }] });
    throw new Error("attachment must not be downloaded");
  }) as typeof fetch;
  const result = await prepareSharedSpaceComposerImport(scopeA, [id, id2], "$41", 41);
  expect(result.text).toBe("first context\n\nsecond context");
  expect(result.attachments.map((item) => item.messageId)).toEqual([id, id2]);
  expect(paths).toHaveLength(4);
  expect(paths.some((path) => path.endsWith("/content"))).toBe(false);
  const attachments = result.attachments.map((item) => sharedSpaceComposerAttachment(item) as Attachment);
  expect(attachments.map((item) => sharedSpaceComposerFromAttachment(item)?.messageId)).toEqual([id, id2]);
  expect(serializeComposerDraftAttachments(attachments).map((item) => item.shared?.messageId)).toEqual([id, id2]);
});

it("keeps the existing file import path when connected to an older Bridge", async () => {
  setLocalDraftScope(scopeA);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path.endsWith(`/messages/${id}`)) return response({ message });
    if (path.endsWith("/content")) return new Response(new Uint8Array([1, 2, 3]));
    if (path.startsWith("/tmux-dashboard/api/sessions")) return response({ sessions: [{ id: "$41", createdAt: 41, windows: 1 }] });
    throw new Error("unexpected request");
  }) as typeof fetch;
  const result = await prepareSharedSpaceComposerImport(scopeA, [id], "$41", 41);
  expect(result.attachments).toEqual([]);
  expect(result.legacyFiles[0]?.name).toBe("image.png");
  expect(result.legacyFiles[0]?.size).toBe(3);
});

it("rejects recreated Sessions and scope changes before importing shared content", async () => {
  setLocalDraftScope(scopeA);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).startsWith("/tmux-dashboard/api/sessions")) return response({ sessions: [{ id: "$41", createdAt: 42, windows: 1 }] });
    throw new Error("unexpected message read");
  }) as typeof fetch;
  await expect(prepareSharedSpaceComposerImport(scopeA, [id], "$41", 41)).rejects.toThrow("Session");
  globalThis.fetch = (async () => { setLocalDraftScope(scopeB); return response({ sessions: [{ id: "$41", createdAt: 41, windows: 1 }] }); }) as typeof fetch;
  await expect(prepareSharedSpaceComposerImport(scopeA, [id], "$41", 41)).rejects.toThrow();
  expect(getLocalDraftScope()).toBe(scopeB);
});

it("rejects direct payloads that do not match Bridge's authorized message proof", async () => {
  setLocalDraftScope(scopeA);
  globalThis.fetch = (async () => response({ message: { id, senderId: "device-a", recipientId: null, textSha256: "0".repeat(64),
    seq: 1, senderName: "A", createdAt: 10, attachment: null, delivery: { total: 1, delivered: 0 }, deliveredAt: null } })) as typeof fetch;
  await expect(verifySharedDirectMessage(scopeA, { id, senderId: "device-a", recipientId: null, text: "tampered" })).rejects.toThrow("校验失败");
  await expect(verifySharedDirectMessage(scopeA, { id, senderId: "device-b", recipientId: null, text: "tampered" })).rejects.toThrow("来源不匹配");
});
