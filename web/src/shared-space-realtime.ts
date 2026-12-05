import { mobileStreamUrl } from "./mobile-runtime.js";
import { getLocalDraftScope } from "./local-draft-scope.js";
import { readSharedSpace, type SharedSpaceDirectMessage, type SharedSpaceMessage, type SharedSpaceState } from "./shared-space-api.js";

export type SharedSpacePeer = { id: string; deviceId: string; name: string; path: "connecting" | "direct" | "relay" | "unknown" | "unavailable" };
type WirePeer = { id: string; deviceId: string; name: string };
type Signal = { description?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit; endOfCandidates?: boolean };
type PeerConnection = { info: WirePeer; pc: RTCPeerConnection; channel: RTCDataChannel | null; candidates: Array<RTCIceCandidateInit | undefined>; queue: Promise<void>; stats: number | null; partials: Map<string, { total: number; parts: Map<number, string>; at: number; senderId: string; recipientId: string | null }> };
type Callbacks = {
  onState: (state: SharedSpaceState) => void;
  onStatus: (status: "connecting" | "connected" | "disconnected") => void;
  onPeers: (peers: SharedSpacePeer[]) => void;
  onUpdate: (id: string) => void;
  onDirect: (message: SharedSpaceDirectMessage) => void;
  onReceipt: () => void;
};

/** Uses a dedicated WebRTC connection and Bridge signaling; it never touches Composer's PeerJS singleton. */
export class SharedSpaceRealtime {
  private socket: WebSocket | null = null;
  private selfId = "";
  private deviceId = "";
  private peers = new Map<string, PeerConnection>();
  private roster: WirePeer[] = [];
  private iceServers: RTCIceServer[] = [];
  private retryTimer: number | null = null;
  private rtcRestartTimer: number | null = null;
  private stopped = false;
  private attempt = 0;
  private generation = 0;
  private readonly rtcAvailable = typeof RTCPeerConnection !== "undefined" && window.isSecureContext;

  constructor(private readonly scope: string, private readonly callbacks: Callbacks) {}

  start(): void { void this.connect(); }

  retry(): void {
    if (this.stopped) return;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.socket?.close();
    if (!this.socket) void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.rtcRestartTimer !== null) window.clearTimeout(this.rtcRestartTimer);
    this.rtcRestartTimer = null;
    this.closePeers();
    this.socket?.close();
    this.socket = null;
  }

  /** Message content also stays on Bridge for offline synchronization. */
  send(message: SharedSpaceMessage): number {
    const whole = JSON.stringify({ type: "message", message });
    const payloads: string[] = [];
    if (new TextEncoder().encode(whole).byteLength <= 32 * 1024) payloads.push(whole);
    else {
      const chunks = message.text.match(/[\s\S]{1,4000}/g) ?? [""];
      for (let index = 0; index < chunks.length; index += 1) payloads.push(JSON.stringify({ type: "message-part", id: message.id,
        senderId: message.senderId, recipientId: message.recipientId, index, total: chunks.length, text: chunks[index] }));
    }
    let sent = 0;
    for (const peer of this.peers.values()) {
      if (message.recipientId !== null && peer.info.deviceId !== message.recipientId && peer.info.deviceId !== message.senderId) continue;
      if (peer.channel?.readyState !== "open" || peer.channel.bufferedAmount > 1024 * 1024) continue;
      try { for (const payload of payloads) peer.channel.send(payload); sent += 1; } catch { /* The server notice remains the fallback. */ }
    }
    return sent;
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.socket || getLocalDraftScope() !== this.scope) return;
    const generation = ++this.generation;
    this.callbacks.onStatus("connecting");
    try {
      const state = await readSharedSpace(this.scope);
      if (!this.current(generation)) return;
      this.deviceId = state.me.id;
      this.iceServers = state.iceServers;
      this.callbacks.onState(state);
      const address = new URL(await mobileStreamUrl("/shared-space/stream"));
      if (!this.current(generation)) return;
      address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(address);
      this.socket = socket;
      socket.onopen = () => { if (this.current(generation)) { this.attempt = 0; this.callbacks.onStatus("connected"); } };
      socket.onmessage = (event) => {
        if (!this.current(generation) || typeof event.data !== "string") return;
        let value: unknown;
        try { value = JSON.parse(event.data); } catch { return; }
        this.onServerMessage(value);
      };
      socket.onerror = () => { /* onclose owns retry. */ };
      socket.onclose = () => {
        if (this.socket === socket) this.socket = null;
        if (!this.current(generation)) return;
        if (this.rtcRestartTimer !== null) window.clearTimeout(this.rtcRestartTimer);
        this.rtcRestartTimer = null;
        this.closePeers();
        this.selfId = "";
        this.roster = [];
        this.callbacks.onPeers([]);
        this.callbacks.onStatus("disconnected");
        this.scheduleRetry();
      };
    } catch {
      if (!this.current(generation)) return;
      this.callbacks.onStatus("disconnected");
      this.scheduleRetry();
    }
  }

  private current(generation: number): boolean { return !this.stopped && generation === this.generation && getLocalDraftScope() === this.scope; }
  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer !== null || getLocalDraftScope() !== this.scope) return;
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.attempt++, 4));
    this.retryTimer = window.setTimeout(() => { this.retryTimer = null; void this.connect(); }, delay);
  }

  private onServerMessage(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const data = value as Record<string, unknown>;
    if (data.type === "welcome" && typeof data.peerId === "string") {
      this.selfId = data.peerId;
      this.updateRoster(data.peers);
    } else if (data.type === "peers") {
      this.updateRoster(data.peers);
    } else if (data.type === "signal" && typeof data.from === "string" && data.signal && typeof data.signal === "object") {
      this.receiveSignal(data.from, data.signal as Signal);
    } else if (data.type === "message" && typeof data.id === "string") {
      this.callbacks.onUpdate(data.id);
    } else if (data.type === "receipt") {
      this.callbacks.onReceipt();
    }
  }

  private updateRoster(value: unknown): void {
    if (!Array.isArray(value)) return;
    this.roster = value.filter((peer): peer is WirePeer => !!peer && typeof peer === "object"
      && typeof peer.id === "string" && typeof peer.deviceId === "string" && typeof peer.name === "string");
    const active = new Set(this.roster.map((peer) => peer.id));
    for (const [id, peer] of this.peers) if (!active.has(id)) { this.closePeer(peer); this.peers.delete(id); }
    if (this.selfId && this.rtcAvailable) for (const info of this.roster) {
      if (info.id === this.selfId || this.peers.has(info.id)) continue;
      const peer = this.makePeer(info);
      if (this.selfId < info.id) {
        this.setChannel(peer, peer.pc.createDataChannel("bridge-shared-space", { ordered: true }));
        void this.offer(peer);
      }
    }
    this.publishPeers();
  }

  private makePeer(info: WirePeer): PeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer: PeerConnection = { info, pc, channel: null, candidates: [], queue: Promise.resolve(), stats: null, partials: new Map() };
    this.peers.set(info.id, peer);
    pc.onicecandidate = (event) => {
      this.signal(info.id, event.candidate ? { candidate: event.candidate.toJSON() } : { endOfCandidates: true });
    };
    pc.ondatachannel = (event) => { if (event.channel.label === "bridge-shared-space") this.setChannel(peer, event.channel); else event.channel.close(); };
    pc.onconnectionstatechange = () => {
      this.publishPeers();
      if (pc.connectionState === "failed") {
        this.closePeer(peer);
        this.peers.delete(info.id);
        this.publishPeers();
        // Reopen signaling to exchange fresh ICE credentials after a network change.
        // Persisted messages continue to synchronize through Bridge meanwhile.
        if (this.rtcRestartTimer === null && !this.stopped) this.rtcRestartTimer = window.setTimeout(() => {
          this.rtcRestartTimer = null;
          this.socket?.close();
        }, 10_000);
      }
    };
    return peer;
  }

  private setChannel(peer: PeerConnection, channel: RTCDataChannel): void {
    peer.channel?.close();
    peer.channel = channel;
    channel.onopen = () => { this.publishPeers(); void this.measure(peer); };
    channel.onclose = () => this.publishPeers();
    channel.onerror = () => this.publishPeers();
    channel.onmessage = (event) => {
      if (typeof event.data !== "string" || event.data.length > 32_000) return;
      let value: unknown;
      try { value = JSON.parse(event.data); } catch { return; }
      if (!value || typeof value !== "object") return;
      const data = value as { type?: unknown; message?: Partial<SharedSpaceMessage>; id?: unknown; senderId?: unknown; recipientId?: unknown; index?: unknown; total?: unknown; text?: unknown };
      if (data.type === "message") {
        const message = data.message;
        if (!message || typeof message.id !== "string" || typeof message.text !== "string" || message.senderId !== peer.info.deviceId
          || (message.recipientId !== null && message.recipientId !== this.deviceId)) return;
        this.callbacks.onDirect({ id: message.id, senderId: message.senderId, recipientId: message.recipientId, text: message.text });
      } else if (data.type === "message-part") {
        if (typeof data.id !== "string" || data.senderId !== peer.info.deviceId || (data.recipientId !== null && data.recipientId !== this.deviceId)
          || !Number.isInteger(data.index) || !Number.isInteger(data.total) || Number(data.total) < 1 || Number(data.total) > 32
          || Number(data.index) < 0 || Number(data.index) >= Number(data.total) || typeof data.text !== "string" || data.text.length > 4000) return;
        for (const [id, part] of peer.partials) if (Date.now() - part.at > 60_000) peer.partials.delete(id);
        if (peer.partials.size >= 100 && !peer.partials.has(data.id)) return;
        const part = peer.partials.get(data.id) ?? { total: Number(data.total), parts: new Map<number, string>(), at: Date.now(), senderId: peer.info.deviceId, recipientId: data.recipientId as string | null };
        if (part.total !== data.total || part.recipientId !== data.recipientId) { peer.partials.delete(data.id); return; }
        part.parts.set(Number(data.index), data.text); peer.partials.set(data.id, part);
        if (part.parts.size === part.total) {
          peer.partials.delete(data.id);
          const text = Array.from({ length: part.total }, (_, index) => part.parts.get(index) ?? "").join("");
          this.callbacks.onDirect({ id: data.id, senderId: part.senderId, recipientId: part.recipientId, text });
        }
      }
      // The receiving page verifies the direct payload against Bridge before displaying it.
    };
  }

  private async offer(peer: PeerConnection): Promise<void> {
    try {
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      this.signal(peer.info.id, { description: { type: offer.type, sdp: offer.sdp } });
    } catch { this.publishPeers(); }
  }

  private receiveSignal(from: string, signal: Signal): void {
    if (!this.rtcAvailable || !this.selfId) return;
    const info = this.roster.find((item) => item.id === from);
    if (!info || from === this.selfId) return;
    let peer = this.peers.get(from);
    if (!peer) peer = this.makePeer(info);
    const target = peer;
    target.queue = target.queue.then(async () => {
      if (signal.description) {
        await target.pc.setRemoteDescription(signal.description);
        for (const candidate of target.candidates.splice(0)) await target.pc.addIceCandidate(candidate);
        if (signal.description.type === "offer") {
          const answer = await target.pc.createAnswer();
          await target.pc.setLocalDescription(answer);
          this.signal(from, { description: { type: answer.type, sdp: answer.sdp } });
        }
      } else if (signal.candidate || signal.endOfCandidates) {
        const candidate = signal.candidate ?? undefined;
        if (target.pc.remoteDescription) await target.pc.addIceCandidate(candidate);
        else target.candidates.push(candidate);
      }
    }).catch(() => { this.publishPeers(); });
  }

  private signal(to: string, signal: Signal): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: "signal", to, signal }));
  }

  private publishPeers(): void {
    const peers: SharedSpacePeer[] = this.roster.filter((info) => info.id !== this.selfId).map((info) => {
      const peer = this.peers.get(info.id);
      return { ...info, path: !this.rtcAvailable ? "unavailable" : peer?.channel?.readyState === "open"
        ? (peer.pc.connectionState === "connected" ? "unknown" : "connecting") : "connecting" };
    });
    for (const item of peers) {
      const peer = this.peers.get(item.id) as (PeerConnection & { selectedPath?: SharedSpacePeer["path"] }) | undefined;
      if (peer?.channel?.readyState === "open" && peer.selectedPath) item.path = peer.selectedPath;
    }
    this.callbacks.onPeers(peers);
  }

  private async measure(peer: PeerConnection): Promise<void> {
    try {
      const report = await peer.pc.getStats();
      let selected: { localCandidateId?: string; remoteCandidateId?: string } | undefined;
      report.forEach((value) => {
        if (value.type === "transport" && value.selectedCandidatePairId) selected = report.get(value.selectedCandidatePairId);
      });
      const pair = selected as { localCandidateId?: string; remoteCandidateId?: string } | undefined;
      const local = pair?.localCandidateId ? report.get(pair.localCandidateId) : undefined;
      const remote = pair?.remoteCandidateId ? report.get(pair.remoteCandidateId) : undefined;
      const localType = local?.candidateType, remoteType = remote?.candidateType;
      const path: SharedSpacePeer["path"] = localType === "relay" || remoteType === "relay" ? "relay"
        : localType && remoteType ? "direct" : "unknown";
      (peer as PeerConnection & { selectedPath?: SharedSpacePeer["path"] }).selectedPath = path;
      this.publishPeers();
    } catch { /* Some WebViews do not expose the selected candidate pair. */ }
    if (peer.channel?.readyState === "open" && this.peers.get(peer.info.id) === peer) {
      peer.stats = window.setTimeout(() => { peer.stats = null; void this.measure(peer); }, 10_000);
    }
  }

  private closePeer(peer: PeerConnection): void {
    if (peer.stats !== null) window.clearTimeout(peer.stats);
    peer.channel?.close();
    peer.pc.onconnectionstatechange = null;
    peer.pc.close();
  }
  private closePeers(): void { for (const peer of this.peers.values()) this.closePeer(peer); this.peers.clear(); }
}
