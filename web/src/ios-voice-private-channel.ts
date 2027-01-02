import type { IosVoiceEvent, IosVoiceListener } from "./ios-voice-contract.js";

export const IOS_VOICE_PRIVATE_EVENT = "bridge:ios-voice-private";
type VoiceTarget = Pick<Window, "addEventListener" | "removeEventListener"> & {
  __bridgeVoiceConsumePayload?: (id: string) => string | null;
};
type NativeIDCall = (options: { id: string }) => Promise<unknown>;

/** Keep dictated text and terms out of Capacitor's debug-logged argument/result channel. */
export function createIosVoicePrivateChannel(target: VoiceTarget) {
  const payloads = new Map<string, string>();
  target.__bridgeVoiceConsumePayload = (id) => {
    const payload = payloads.get(id) ?? null;
    payloads.delete(id);
    return payload;
  };
  const listen = (handler: (event: IosVoiceEvent) => void): IosVoiceListener => {
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<IosVoiceEvent>).detail;
      if (detail && typeof detail.id === "string" && typeof detail.kind === "string") handler(detail);
    };
    target.addEventListener(IOS_VOICE_PRIVATE_EVENT, listener);
    return { remove: async () => { target.removeEventListener(IOS_VOICE_PRIVATE_EVENT, listener); } };
  };
  const start = async (id: string, terms: string[], call: NativeIDCall): Promise<{ branch: string }> => {
    payloads.set(id, JSON.stringify({ terms }));
    try { return await call({ id }) as { branch: string }; }
    finally { payloads.delete(id); }
  };
  const enhance = (id: string, text: string, call: NativeIDCall): Promise<{ text: string }> => new Promise((resolve, reject) => {
    payloads.set(id, JSON.stringify({ text }));
    let timer = 0;
    const cleanup = (): void => { payloads.delete(id); target.removeEventListener(IOS_VOICE_PRIVATE_EVENT, listener); clearTimeout(timer); };
    const listener = (event: Event): void => {
      const detail = (event as CustomEvent<{ id?: string; kind?: string; text?: string }>).detail;
      if (detail?.id !== id || detail.kind !== "enhanced" || typeof detail.text !== "string") return;
      cleanup(); resolve({ text: detail.text });
    };
    target.addEventListener(IOS_VOICE_PRIVATE_EVENT, listener);
    timer = setTimeout(() => { cleanup(); reject(new Error("处理响应超时，原稿已保留。")); }, 90_000) as unknown as number;
    void Promise.resolve().then(() => call({ id })).catch((error: unknown) => { cleanup(); reject(error); });
  });
  return { listen, start, enhance };
}
