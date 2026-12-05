import { useEffect, useRef, useState, type ReactElement } from "react";
import * as QRCode from "qrcode";
import type { FileItem, TransferNotice } from "@thebkht/rtc-file-transfer";
import type { DataConnection } from "peerjs";
import { COMPOSER_BATCH_MAX_FILE_BYTES, parseComposerBatch, sameComposerBatch, type ComposerBatch } from "./composer-peer-batch.js";
import { COMPOSER_PEER_TEXT_FILE_NAME, createComposerPeerManager, type ComposerPeerManager } from "./composer-peer-transfer-manager.js";
import { createComposerPeerTransferQr, createComposerPeerTransferToken, formatComposerPeerBytes } from "./composer-peer-transfer.js";
import { useComposerPeerRuntime } from "./composer-peer-runtime.js";
import { getBridgeOrigin } from "./mobile-runtime.js";
import "./composer-transfer.css";

type ComposerPeerTransferPanelProps = {
  sessionId: string | null;
  sessionCreatedAt: number | null;
  onImportText: (text: string) => void;
  onImportFile: (file: File) => Promise<void>;
  onClose: () => void;
};

type PendingRequest = { resolve: (file: File) => void; reject: (error: Error) => void };
type BatchSource = { itemId: string; connection: DataConnection };
type ActiveBatch = {
  manifest: ComposerBatch;
  approved: boolean;
  completed: Set<string>;
  offers: Map<string, { item: FileItem; source: BatchSource }>;
  processing: boolean;
  failed: boolean;
};
type BatchView = { files: ComposerBatch["files"]; approved: boolean; completed: string[]; failed: boolean };

export function ComposerPeerTransferPanel({ sessionId, sessionCreatedAt, onImportText, onImportFile, onClose }: ComposerPeerTransferPanelProps): ReactElement {
  const runtime = useComposerPeerRuntime();
  // A fresh capability per panel isolates multiple Sessions sharing the same PeerJS singleton.
  const [targetToken] = useState(createComposerPeerTransferToken);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [offers, setOffers] = useState<FileItem[]>([]);
  const [batchView, setBatchView] = useState<BatchView | null>(null);
  const [status, setStatus] = useState("正在创建 WebRTC 接收端…");
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const managerRef = useRef<ComposerPeerManager | null>(null);
  const receivedRef = useRef(new Map<string, File>());
  const pendingRef = useRef(new Map<string, PendingRequest>());
  const batchRef = useRef<ActiveBatch | null>(null);
  const sourceRef = useRef(new Map<string, BatchSource>());
  const activeRef = useRef(false);
  const importFileRef = useRef(onImportFile);
  importFileRef.current = onImportFile;

  const showBatch = (batch: ActiveBatch): void => {
    setBatchView({ files: batch.manifest.files, approved: batch.approved, completed: [...batch.completed], failed: batch.failed });
  };

  const sendReceipt = (connection: DataConnection, batchId: string, itemId: string, status: "imported" | "failed"): void => {
    try { if (connection.open) connection.send({ wqdropBatchReceipt: { id: batchId, itemId, status } }); }
    catch { /* The sender will report an unconfirmed result. */ }
  };

  const requestFile = (item: FileItem): Promise<File> => {
    const ready = receivedRef.current.get(item.id);
    if (ready) return Promise.resolve(ready);
    return new Promise<File>((resolve, reject) => {
      pendingRef.current.set(item.id, { resolve, reject });
      if (!managerRef.current?.manager.request(item.id)) {
        pendingRef.current.delete(item.id);
        reject(new Error(`${item.name} 无法开始接收。`));
      }
    });
  };

  const pumpBatch = async (): Promise<void> => {
    const batch = batchRef.current;
    if (!activeRef.current || !batch || !batch.approved || batch.processing || batch.failed) return;
    const next = batch.manifest.files.find((item) => !batch.completed.has(item.id));
    if (!next) {
      setStatus("所有文件已加入当前 Composer 草稿。");
      showBatch(batch);
      return;
    }
    const offered = batch.offers.get(next.id);
    if (!offered) {
      setStatus(`等待手机发送 ${batch.completed.size + 1}/${batch.manifest.files.length}…`);
      return;
    }
    batch.processing = true;
    setImporting(true);
    setStatus(`正在接收 ${batch.completed.size + 1}/${batch.manifest.files.length}：${next.name}`);
    try {
      const file = await requestFile(offered.item);
      if (!activeRef.current || batchRef.current !== batch) return;
      await importFileRef.current(file);
      if (!activeRef.current || batchRef.current !== batch) return;
      // Remove the completed offer before acknowledging it. Otherwise the file
      // library can merge an identical next file into the old incoming item.
      const manager = managerRef.current?.manager;
      if (!manager) throw new Error("接收会话已关闭。");
      const deadline = Date.now() + 6_000;
      while (manager.getItem(offered.item.id) && Date.now() < deadline && activeRef.current) {
        manager.dismiss(offered.item.id);
        if (manager.getItem(offered.item.id)) await new Promise((resolve) => window.setTimeout(resolve, 50));
      }
      if (!activeRef.current || batchRef.current !== batch) return;
      if (manager.getItem(offered.item.id)) throw new Error("无法释放已接收文件，请结束后重新发送。");
      receivedRef.current.delete(offered.item.id);
      batch.offers.delete(next.id);
      batch.completed.add(next.id);
      showBatch(batch);
      sendReceipt(offered.source.connection, batch.manifest.id, next.id, "imported");
    } catch (cause) {
      batch.failed = true;
      showBatch(batch);
      setError(cause instanceof Error ? cause.message : "接收或加入草稿失败。请检查当前草稿。");
      sendReceipt(offered.source.connection, batch.manifest.id, next.id, "failed");
    } finally {
      batch.processing = false;
      if (activeRef.current) {
        setImporting(false);
        if (!batch.failed) void pumpBatch();
      }
    }
  };

  const handleBatchData = (connection: DataConnection, data: unknown): void => {
    if (!data || typeof data !== "object" || !("wqdropBatch" in data)) return;
    const raw = (data as { wqdropBatch?: unknown }).wqdropBatch;
    const manifest = parseComposerBatch(raw);
    if (!manifest) { connection.close(); setError("手机发送的批次信息无效。"); return; }
    if (manifest.files.some((item) => item.size > COMPOSER_BATCH_MAX_FILE_BYTES)) {
      sendReceipt(connection, manifest.id, manifest.itemId, "failed");
      setError("Composer 当前单个文件最多接收 500 MiB，请移除过大的文件后重试。");
      return;
    }
    let batch = batchRef.current;
    if (!batch) {
      batch = { manifest, approved: false, completed: new Set(), offers: new Map(), processing: false, failed: false };
      batchRef.current = batch;
      setError(null);
      setStatus(`手机准备发送 ${manifest.files.length} 个文件，等待确认接收。`);
      showBatch(batch);
    } else if (!sameComposerBatch(batch.manifest, manifest)) {
      sendReceipt(connection, manifest.id, manifest.itemId, "failed");
      return;
    }
    if (batch.completed.has(manifest.itemId)) {
      sendReceipt(connection, manifest.id, manifest.itemId, "imported");
      return;
    }
    const next = batch.manifest.files.find((item) => !batch.completed.has(item.id));
    if (batch.failed || next?.id !== manifest.itemId || batch.offers.has(manifest.itemId)) {
      sendReceipt(connection, manifest.id, manifest.itemId, "failed");
      return;
    }
    sourceRef.current.set(connection.peer, { itemId: manifest.itemId, connection });
  };

  const handleNotice = (notice: TransferNotice): void => {
    if (notice.type === "incoming-offer") {
      const source = sourceRef.current.get(notice.item.peerId);
      const batch = batchRef.current;
      if (source && batch) {
        const expected = batch.manifest.files.find((item) => item.id === source.itemId);
        if (!expected || expected.size !== notice.item.size || !/^[0-9a-f]{64}$/i.test(notice.item.digest || "")) {
          batch.failed = true;
          showBatch(batch);
          setError("手机发送的文件与批次清单不匹配。");
          sendReceipt(source.connection, batch.manifest.id, source.itemId, "failed");
          return;
        }
        batch.offers.set(source.itemId, { item: notice.item, source });
        void pumpBatch();
      } else if (!batch) {
        setError(null);
        setStatus(`收到 ${notice.item.name === COMPOSER_PEER_TEXT_FILE_NAME ? "文字" : notice.item.name}，等待确认接收。`);
      }
      return;
    }
    if (notice.type === "failed") {
      pendingRef.current.get(notice.item.id)?.reject(new Error(notice.message || "PeerJS 文件传输失败。"));
      pendingRef.current.delete(notice.item.id);
      const batch = batchRef.current;
      const source = sourceRef.current.get(notice.item.peerId);
      if (batch && source) {
        batch.failed = true;
        showBatch(batch);
        sendReceipt(source.connection, batch.manifest.id, source.itemId, "failed");
      }
      setError(`${notice.item.name}：${notice.message || notice.code}`);
      return;
    }
    if (notice.type !== "received") return;
    const blob = notice.item.blob;
    if (!blob) {
      pendingRef.current.get(notice.item.id)?.reject(new Error("接收端没有拿到文件内容。"));
      pendingRef.current.delete(notice.item.id);
      return;
    }
    const file = new File([blob], notice.item.name, { type: notice.item.mime || blob.type || "application/octet-stream" });
    receivedRef.current.set(notice.item.id, file);
    pendingRef.current.get(notice.item.id)?.resolve(file);
    pendingRef.current.delete(notice.item.id);
    setStatus(`已接收 ${notice.item.name} · ${formatComposerPeerBytes(notice.item.size)}。`);
  };

  useEffect(() => {
    if (!sessionId || sessionCreatedAt === null) {
      setError("请先选择一个有效的 Session。");
      return;
    }
    if (!window.isSecureContext || !globalThis.crypto?.subtle || !globalThis.RTCPeerConnection) {
      setError("当前页面不是安全上下文，无法接收 WebRTC 直传。请使用 HTTPS、localhost 或 VPN 地址打开。");
      setStatus("WebRTC 不可用。");
      return;
    }
    if (runtime.status !== "ready" || !runtime.peer || !runtime.peerId || !runtime.token) {
      if (runtime.status === "disconnected") setStatus("PeerJS Cloud 已断开，正在重连…");
      else if (runtime.status === "error") setStatus("WebRTC 接收端不可用。");
      else if (runtime.status === "connecting") setStatus("正在连接 PeerJS Cloud…");
      return;
    }
    let cancelled = false;
    activeRef.current = true;
    batchRef.current = null;
    sourceRef.current.clear();
    receivedRef.current.clear();
    setOffers([]);
    setBatchView(null);
    const qr = createComposerPeerTransferQr(getBridgeOrigin(), runtime.peerId, targetToken, sessionId, 1);
    void QRCode.toDataURL(qr, { errorCorrectionLevel: "M", margin: 2, width: 240, color: { dark: "#111827", light: "#ffffff" } })
      .then((dataUrl) => { if (!cancelled) setQrDataUrl(dataUrl); })
      .catch(() => { if (!cancelled) setQrDataUrl(null); });
    const composer = createComposerPeerManager({
      peer: runtime.peer,
      token: targetToken,
      destroyPeer: false,
      onConnection: (connection) => {
        connection.on("data", (data: unknown) => {
          // This handler is installed only after the panel capability is checked.
          // A shared PeerJS ID alone does not prove this Composer is still open.
          const presence = data && typeof data === "object"
            ? (data as { wqdropPresence?: { type?: unknown; nonce?: unknown } }).wqdropPresence : undefined;
          if (!cancelled && activeRef.current && presence?.type === "ping"
              && typeof presence.nonce === "string" && /^[a-f0-9-]{36}$/i.test(presence.nonce)) {
            try { if (connection.open) connection.send({ wqdropPresence: { type: "pong", nonce: presence.nonce } }); }
            catch { /* A disconnected sender will retry its status check. */ }
          }
          handleBatchData(connection, data);
        });
      },
      onItemsChange: (items) => {
        if (cancelled) return;
        const incoming = items.filter((item) => item.direction === "incoming" && item.status !== "revoked");
        setOffers(incoming);
        if (!batchRef.current && incoming.length && !incoming.some((item) => item.status === "done")) {
          setStatus(`手机已发送 ${incoming.length} 项，点击“接收并加入 Composer”。`);
        }
      },
      onNotice: (notice) => handleNotice(notice),
    });
    managerRef.current = composer;
    setError(null);
    setStatus("请用 WQDrop 或 Bridge 手机 App 扫描二维码。");
    return () => {
      cancelled = true;
      activeRef.current = false;
      for (const pending of pendingRef.current.values()) pending.reject(new Error("直传已结束。"));
      pendingRef.current.clear();
      composer.dispose();
      if (managerRef.current === composer) managerRef.current = null;
    };
  }, [runtime.peer, runtime.peerId, runtime.status, runtime.token, targetToken, sessionId, sessionCreatedAt]);

  const importTransfer = async (): Promise<void> => {
    if (!offers.length || importing) return;
    setImporting(true);
    setError(null);
    try {
      for (const item of offers) {
        const file = await requestFile(item);
        if (item.name === COMPOSER_PEER_TEXT_FILE_NAME) onImportText(await file.text());
        else await onImportFile(file);
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加入 Composer 失败，请重试。");
    } finally { setImporting(false); }
  };

  const approveBatch = (): void => {
    const batch = batchRef.current;
    if (!batch || batch.approved) return;
    batch.approved = true;
    showBatch(batch);
    void pumpBatch();
  };

  const batchDone = !!batchView && batchView.completed.length === batchView.files.length;
  return <div className="composer-peer-transfer-panel">
    {qrDataUrl ? <img className="composer-transfer-qr" src={qrDataUrl} alt="WebRTC 直传二维码" /> : null}
    <p className="composer-peer-transfer-status" role="status">{status}</p>
    {runtime.peerId ? <p className="composer-transfer-hint">Peer ID：<code>{runtime.peerId}</code></p> : null}
    {error || runtime.error ? <p className="composer-transfer-error" role="alert">{error || runtime.error}</p> : null}
    {batchView ? <article className="composer-transfer-card">
      <strong>手机准备发送 {batchView.files.length} 个文件</strong>
      <ul>{batchView.files.map((item) => <li key={item.id}>{item.name} · {formatComposerPeerBytes(item.size)}{batchView.completed.includes(item.id) ? " · 已加入" : ""}</li>)}</ul>
      {!batchView.approved ? <button type="button" className="primary" onClick={approveBatch}>接收并加入 Composer</button> : null}
      {batchDone || batchView.failed ? <button type="button" className="primary" onClick={onClose}>完成</button> : null}
    </article> : offers.length ? <article className="composer-transfer-card">
      <strong>手机直传内容已准备好</strong>
      <ul>{offers.map((item) => <li key={item.id}>{item.name === COMPOSER_PEER_TEXT_FILE_NAME ? "文字" : item.name} · {formatComposerPeerBytes(item.size)}</li>)}</ul>
      <button type="button" className="primary" disabled={importing} onClick={() => void importTransfer()}>{importing ? "正在接收并加入…" : "接收并加入 Composer"}</button>
    </article> : null}
    <p className="composer-peer-transfer-footnote">文件通过 PeerJS Cloud 协商，接收后加入当前 Composer 草稿。</p>
  </div>;
}
