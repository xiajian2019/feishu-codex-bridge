import { useEffect, useRef, useState, type ReactElement } from "react";
import { useLocation, useNavigate } from "react-router";
import { getLocalDraftScope, LOCAL_DRAFT_SCOPE_EVENT } from "./local-draft-scope.js";
import { iosVoiceAvailable, iosVoicePolish, iosVoiceStatus, iosVoiceTranslate } from "./mobile-runtime.js";
import { DEFAULT_VOICE_TERMS, validateIosVoiceSettings, voiceDraft, voiceDraftExceedsTerminalLimit, type IosVoiceStatus } from "./ios-voice-contract.js";
import { applyVoiceReview, listVoiceReviews, readVoiceReview, readVoiceTerms, writeVoiceReview, writeVoiceTerms, type VoiceReviewEntry, type VoiceReviewTarget } from "./ios-voice-store.js";
import "./ios-voice-management.css";

const targetKey = (target: VoiceReviewTarget): string => JSON.stringify([target.sessionId, target.createdAt]);
function initialTarget(state: unknown): string {
  const target = (state as { voiceTarget?: Partial<VoiceReviewTarget> } | null)?.voiceTarget;
  return target && typeof target.sessionId === "string" && Number.isSafeInteger(target.createdAt)
    ? targetKey({ sessionId: target.sessionId, createdAt: target.createdAt! }) : "";
}

export function IosVoiceManagement(): ReactElement {
  const location = useLocation();
  const navigate = useNavigate();
  const [scope, setScope] = useState(getLocalDraftScope);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [status, setStatus] = useState<IosVoiceStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [terms, setTerms] = useState(() => readVoiceTerms());
  const [entries, setEntries] = useState<VoiceReviewEntry[]>(() => listVoiceReviews());
  const [selected, setSelected] = useState(() => initialTarget(location.state));
  const [termsNotice, setTermsNotice] = useState("");
  const [reviewNotice, setReviewNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const operationGeneration = useRef(0);
  const current = entries.find((entry) => targetKey(entry.target) === selected) ?? entries[0] ?? null;
  const currentRef = useRef(current); currentRef.current = current;
  const refreshReviews = (nextScope = getLocalDraftScope()): void => {
    const next = listVoiceReviews(nextScope);
    setEntries(next);
    setSelected((value) => next.some((entry) => targetKey(entry.target) === value) ? value : next[0] ? targetKey(next[0].target) : "");
  };
  useEffect(() => {
    mounted.current = true;
    let active = true;
    void iosVoiceAvailable().then((ready) => {
      if (!active) return;
      setAvailable(ready);
      if (!ready) return;
      void iosVoiceStatus().then((result) => { if (active) setStatus(result); })
        .catch((error: unknown) => { if (active) setStatusError(error instanceof Error ? error.message : "无法读取设备状态。"); });
    }).catch(() => { if (active) setAvailable(false); });
    const changed = (): void => {
      const nextScope = getLocalDraftScope();
      operationGeneration.current += 1; setBusy(false);
      setScope(nextScope); setTerms(readVoiceTerms(nextScope)); setTermsNotice(""); setReviewNotice("");
      setEntries(listVoiceReviews(nextScope)); setSelected("");
    };
    window.addEventListener(LOCAL_DRAFT_SCOPE_EVENT, changed);
    return () => { active = false; mounted.current = false; operationGeneration.current += 1; window.removeEventListener(LOCAL_DRAFT_SCOPE_EVENT, changed); };
  }, []);

  const refreshStatus = (): void => {
    setStatus(null); setStatusError("");
    void iosVoiceStatus().then((result) => { if (mounted.current) setStatus(result); })
      .catch((error: unknown) => { if (mounted.current) setStatusError(error instanceof Error ? error.message : "无法读取设备状态。"); });
  };
  const enhance = (kind: "polish" | "translate"): void => {
    if (!current || !scope || busy) return;
    const chosen = current;
    const chosenKey = targetKey(chosen.target);
    const generation = ++operationGeneration.current;
    setBusy(true); setReviewNotice("");
    const action = kind === "polish" ? iosVoicePolish : iosVoiceTranslate;
    void action(chosen.review.raw).then(({ text }) => {
      if (!mounted.current || operationGeneration.current !== generation || getLocalDraftScope() !== scope || targetKey(currentRef.current?.target ?? { sessionId: "", createdAt: 0 }) !== chosenKey) return;
      const latest = readVoiceReview(chosen.target, scope);
      if (!latest || latest.updatedAt !== chosen.review.updatedAt || latest.draft !== chosen.review.draft || latest.raw !== chosen.review.raw) {
        setReviewNotice("原稿已变化，请重新选择后处理。"); return;
      }
      if (!text.trim()) { setReviewNotice("处理结果为空，原稿已保留。"); return; }
      const saved = writeVoiceReview(chosen.target, { ...latest, candidate: text, candidateKind: kind === "polish" ? "整理结果" : "英文译文" }, scope);
      refreshReviews(scope);
      setReviewNotice(saved ? "处理完成，请核对结果后再应用到草稿。" : "处理结果仅保留在当前页面，请勿刷新。");
    }).catch((error: unknown) => {
      if (mounted.current && operationGeneration.current === generation && getLocalDraftScope() === scope) setReviewNotice(error instanceof Error ? error.message : "处理不可用，原稿已保留。");
    }).finally(() => { if (mounted.current && operationGeneration.current === generation) setBusy(false); });
  };
  const applyCandidate = (): void => {
    if (!current?.review.candidate || !scope || busy) return;
    const latest = readVoiceReview(current.target, scope);
    if (!latest || latest.updatedAt !== current.review.updatedAt || latest.draft !== current.review.draft || latest.candidate !== current.review.candidate) {
      refreshReviews(scope); setReviewNotice("原稿已变化，请确认后重试。"); return;
    }
    const next = voiceDraft(latest.base, latest.candidate!);
    const result = applyVoiceReview({ ...current.target, scope, expected: latest.draft, replacement: next });
    if (result === "not-open") { setReviewNotice("原 Session 尚未在当前 App 中打开，请先打开对应 Session，再返回此页应用。"); return; }
    if (result === "scope-changed") { setReviewNotice("设备或 Bridge 环境已变化，请重新选择原稿。"); return; }
    if (result === "draft-changed") { setReviewNotice("原 Session 草稿已变化，请手动复制结果，避免覆盖现有内容。"); return; }
    if (result === "busy") { setReviewNotice("原 Session 正在录音或处理发送，请稍后再应用。"); return; }
    const saved = writeVoiceReview(current.target, { ...latest, draft: next }, scope);
    refreshReviews(scope);
    setReviewNotice(!saved ? "已写入草稿，但原稿未能持久保存，请勿刷新。" : voiceDraftExceedsTerminalLimit(next) ? "已写入草稿；内容超过 32 KiB，请拆分后发送。" : "已写入原 Session 草稿，请返回检查后发送。");
  };
  const openSession = (target: VoiceReviewTarget): void => {
    navigate(`/tmux-dashboard?session=${encodeURIComponent(target.sessionId)}`, { state: { personalSession: { id: target.sessionId, createdAt: target.createdAt } } });
  };

  return <main className="page-main voice-management-page">
    <header className="voice-management-heading"><h1>语音词表</h1><p>词表保存在当前设备和 Bridge 环境，用于 iOS 端侧语音输入。</p></header>
    {available === null ? <p>正在检查设备能力…</p> : available === false ? <p className="voice-management-message">当前环境不支持原生语音输入，请使用支持该功能的 iOS App。</p> : <>
      <section className="voice-management-panel" aria-labelledby="voice-terms-title">
        <h2 id="voice-terms-title">个人词表与错词映射</h2>
        <p>每行输入一个词，或使用「错词 =&gt; 正词」；最多处理 100 行，每项最多 80 字。识别提示最多 100 个词，含内置词。</p>
        <label htmlFor="voice-terms">词表</label>
        <textarea id="voice-terms" value={terms} onChange={(event) => { setTerms(event.target.value); setTermsNotice(""); }} rows={8} placeholder={'每行一个词，或 错词 => 正词\n例如：口德克斯 => Codex'} />
        <div className="voice-management-actions"><button type="button" onClick={() => {
          const error = validateIosVoiceSettings(terms);
          setTermsNotice(error || (writeVoiceTerms(terms, scope) ? "词表已保存。" : "无法保存词表，请检查当前设备和存储空间。"));
        }} disabled={!scope}>保存词表</button></div>
        {termsNotice ? <p className="voice-management-message" role="status">{termsNotice}</p> : null}
        <p className="voice-management-muted">内置词：{DEFAULT_VOICE_TERMS.join("、")}</p>
      </section>
      <section className="voice-management-panel" aria-labelledby="voice-status-title">
        <div className="voice-management-panel-heading"><h2 id="voice-status-title">设备能力</h2><button type="button" onClick={refreshStatus}>刷新状态</button></div>
        {status ? <dl className="voice-management-status">
          <div><dt>设备与语言</dt><dd>iOS {status.system} · {status.device} · {status.locale}</dd></div>
          <div><dt>权限</dt><dd>语音：{status.speechPermission}；麦克风：{status.microphonePermission}</dd></div>
          <div><dt>设备端识别</dt><dd>SpeechAnalyzer：{status.analyzer}；旧版：{status.legacyOnDevice && status.legacyAvailable ? "可用" : "不可用"}</dd></div>
          {status.polish ? <div><dt>Apple 智能整理</dt><dd>{status.polish}</dd></div> : null}
          {status.translation ? <div><dt>中译英</dt><dd>{status.translation}</dd></div> : null}
        </dl> : <p>{statusError || "正在读取设备状态…"}</p>}
        <p className="voice-management-muted">按住空白输入区或发送按钮说话，语音在设备上识别。直接松手会发送识别结果及已有草稿和附件；滑到“编辑”可先检查文字，滑到“取消”则放弃本次语音并保留原草稿和附件。</p>
      </section>
      <section className="voice-management-panel" aria-labelledby="voice-review-title">
        <h2 id="voice-review-title">语音原稿与处理</h2>
        {reviewNotice ? <p className="voice-management-message" role="status">{reviewNotice}</p> : null}
        {current ? <>
          <label htmlFor="voice-review-session">选择 Session</label>
          <select id="voice-review-session" value={targetKey(current.target)} disabled={busy} onChange={(event) => { setSelected(event.target.value); setReviewNotice(""); }}>
            {entries.map((entry) => <option key={targetKey(entry.target)} value={targetKey(entry.target)}>Session {entry.target.sessionId} · {new Date(entry.review.updatedAt).toLocaleString()}</option>)}
          </select>
          {current.review.branch ? <p className="voice-management-muted">最近使用：{current.review.branch}</p> : null}
          <label htmlFor="voice-original">语音原稿</label><textarea id="voice-original" readOnly rows={5} value={current.review.raw} />
          <div className="voice-management-actions"><button type="button" disabled={busy} onClick={() => enhance("polish")}>Apple 智能整理</button><button type="button" disabled={busy} onClick={() => enhance("translate")}>译成英文</button><button type="button" onClick={() => openSession(current.target)}>打开原 Session</button></div>
          {busy ? <p role="status">正在设备上处理，原稿会保留…</p> : null}
          {current.review.candidate ? <><label htmlFor="voice-candidate">{current.review.candidateKind || "处理结果"}</label><textarea id="voice-candidate" readOnly rows={5} value={current.review.candidate} />
            <div className="voice-management-actions"><button type="button" disabled={busy} onClick={applyCandidate}>将结果替换到草稿</button></div></> : null}
        </> : <p className="voice-management-muted">完成一次语音识别后，可在这里查看原稿并选择整理或翻译。</p>}
      </section>
    </>}
  </main>;
}
