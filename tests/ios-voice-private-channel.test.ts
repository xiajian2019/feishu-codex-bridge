import { expect, it } from "bun:test";
import { createIosVoicePrivateChannel, IOS_VOICE_PRIVATE_EVENT } from "../web/src/ios-voice-private-channel.js";

function fixture() {
  const target = new EventTarget() as EventTarget & { __bridgeVoiceConsumePayload?: (id: string) => string | null };
  return { target, channel: createIosVoicePrivateChannel(target as unknown as Window) };
}

it("sends only request IDs through the native plugin and consumes terms once", async () => {
  const { target, channel } = fixture();
  const calls: unknown[] = [];
  await channel.start("request-1", ["私人口述词"], async (options) => {
    calls.push(options);
    expect(JSON.parse(target.__bridgeVoiceConsumePayload!(options.id)!)).toEqual({ terms: ["私人口述词"] });
    expect(target.__bridgeVoiceConsumePayload!(options.id)).toBeNull();
    return { branch: "SpeechAnalyzer" };
  });
  expect(calls).toEqual([{ id: "request-1" }]);
  expect(JSON.stringify(calls)).not.toContain("私人口述词");
});

it("returns enhancement results through the private event and removes rejected payloads", async () => {
  const { target, channel } = fixture();
  const calls: unknown[] = [];
  const original = '敏感原文\n"quoted"';
  const result = await channel.enhance("request-2", original, async (options) => {
    calls.push(options);
    expect(JSON.parse(target.__bridgeVoiceConsumePayload!(options.id)!)).toEqual({ text: original });
    target.dispatchEvent(new CustomEvent(IOS_VOICE_PRIVATE_EVENT, { detail: { id: "other", kind: "enhanced", text: "wrong" } }));
    target.dispatchEvent(new CustomEvent(IOS_VOICE_PRIVATE_EVENT, { detail: { id: options.id, kind: "enhanced", text: "处理结果" } }));
  });
  expect(result.text).toBe("处理结果");
  expect(JSON.stringify(calls)).not.toContain(original);
  await expect(channel.enhance("request-3", original, async () => { throw new Error("unavailable"); })).rejects.toThrow("unavailable");
  expect(target.__bridgeVoiceConsumePayload!("request-3")).toBeNull();
});
