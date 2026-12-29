import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement, type ReactNode } from "react";

import type { TerminalShortcut } from "./tmux-shortcuts.js";
import "./tmux-direction-pad.css";

type Position = { left: number; top: number };
type Drag = { pointerId: number; startX: number; startY: number; position: Position };

type TmuxDirectionPadProps = {
  disabled: boolean;
  onClose: () => void;
  onTerminalShortcut: (shortcut: TerminalShortcut) => Promise<{ ok: boolean; message?: string }>;
  actions?: ReactNode;
};

const keys: Array<{ className: string; label: string; shortcut: TerminalShortcut; content: ReactElement | string }> = [
  { className: "is-escape", label: "发送 Esc", shortcut: "codex-escape", content: "Esc" },
  { className: "is-up", label: "发送上方向键", shortcut: "codex-up", content: <svg viewBox="0 0 24 24"><path d="m5 15 7-7 7 7" /></svg> },
  { className: "is-left", label: "发送左方向键", shortcut: "codex-left", content: <svg viewBox="0 0 24 24"><path d="m15 5-7 7 7 7" /></svg> },
  { className: "is-enter", label: "发送回车", shortcut: "codex-enter", content: <svg viewBox="0 0 24 24"><path d="M20 4v7a4 4 0 0 1-4 4H4m5-5-5 5 5 5" /></svg> },
  { className: "is-right", label: "发送右方向键", shortcut: "codex-right", content: <svg viewBox="0 0 24 24"><path d="m9 5 7 7-7 7" /></svg> },
  { className: "is-down", label: "发送下方向键", shortcut: "codex-down", content: <svg viewBox="0 0 24 24"><path d="m5 9 7 7 7-7" /></svg> },
];

function clampPosition(panel: HTMLElement, position?: Position): Position | null {
  const workspace = panel.parentElement;
  const terminal = workspace?.querySelector<HTMLElement>(".dashboard-terminal-frame");
  if (!workspace || !terminal) return null;
  const workspaceRect = workspace.getBoundingClientRect();
  const terminalRect = terminal.getBoundingClientRect();
  if (terminalRect.width === 0 || terminalRect.height === 0) return null;

  // Put the handle and close button in unused grid cells when the terminal is short.
  const compact = terminalRect.height < 250;
  panel.dataset.compact = String(compact);
  const panelRect = panel.getBoundingClientRect();
  const horizontalInset = Math.max(0, Math.min(16, (terminalRect.width - panelRect.width) / 2));
  const verticalInset = Math.max(0, Math.min(16, (terminalRect.height - panelRect.height) / 2));
  const minLeft = terminalRect.left - workspaceRect.left + horizontalInset;
  const minTop = terminalRect.top - workspaceRect.top + verticalInset;
  const maxLeft = Math.max(minLeft, terminalRect.right - workspaceRect.left - panelRect.width - horizontalInset);
  const maxTop = Math.max(minTop, terminalRect.bottom - workspaceRect.top - panelRect.height - verticalInset);
  return {
    left: Math.max(minLeft, Math.min(maxLeft, position?.left ?? maxLeft)),
    top: Math.max(minTop, Math.min(maxTop, position?.top ?? maxTop)),
  };
}

export function TmuxDirectionPad({ disabled, onClose, onTerminalShortcut, actions }: TmuxDirectionPadProps): ReactElement {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [position, setPosition] = useState<Position | null>(null);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const workspace = panel?.parentElement;
    const terminal = workspace?.querySelector<HTMLElement>(".dashboard-terminal-frame");
    if (!panel || !workspace || !terminal) return;
    const update = (): void => {
      setPosition((current) => {
        const next = clampPosition(panel, current ?? undefined);
        return next && current && next.left === current.left && next.top === current.top ? current : next;
      });
    };
    const observer = new ResizeObserver(update);
    observer.observe(workspace);
    observer.observe(terminal);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    update();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, []);

  const moveTo = (next: Position): void => {
    if (!panelRef.current) return;
    const clamped = clampPosition(panelRef.current, next);
    if (clamped) setPosition(clamped);
  };

  const startDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    if (!position || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, position };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    moveTo({ left: drag.position.left + event.clientX - drag.startX, top: drag.position.top + event.clientY - drag.startY });
  };

  const endDrag = (event: PointerEvent<HTMLButtonElement>): void => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  const moveWithKeyboard = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (!position) return;
    const delta = 16;
    const movement: Record<string, Position> = {
      ArrowUp: { left: 0, top: -delta }, ArrowDown: { left: 0, top: delta },
      ArrowLeft: { left: -delta, top: 0 }, ArrowRight: { left: delta, top: 0 },
    };
    const offset = movement[event.key];
    if (!offset) return;
    event.preventDefault();
    moveTo({ left: position.left + offset.left, top: position.top + offset.top });
  };

  return (
    <div
      id="tmux-direction-pad"
      ref={panelRef}
      className="dashboard-direction-pad"
      role="group"
      aria-label="终端方向键面板"
      style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
    >
      <div className="dashboard-direction-pad-header">
        <button
          type="button"
          className="dashboard-direction-pad-handle"
          aria-label="拖动方向键面板，或使用方向键移动"
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onKeyDown={moveWithKeyboard}
        ><span aria-hidden="true" />拖动</button>
        <button type="button" className="dashboard-direction-pad-close" aria-label="关闭方向键面板" onClick={onClose}>×</button>
      </div>
      <div className="dashboard-direction-pad-grid">
        {keys.map((key) => (
          <button
            key={key.shortcut}
            type="button"
            className={`dashboard-direction-pad-key ${key.className}`}
            aria-label={key.label}
            title={key.label}
            disabled={disabled}
            onClick={() => { void onTerminalShortcut(key.shortcut); }}
          >{key.content}</button>
        ))}
      </div>
      {actions ? <div className="dashboard-direction-pad-actions" role="toolbar" aria-label="Composer 辅助操作">{actions}</div> : null}
    </div>
  );
}
