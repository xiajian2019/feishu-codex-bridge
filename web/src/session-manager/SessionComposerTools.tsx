import { useEffect, useId, useRef, useState } from "react";
import type { useComposerSkills } from "../ComposerSkillPicker.js";
import { useCompactComposerActions, useComposerShortcuts } from "../use-composer-shortcuts.js";
import { useMobileBack } from "../use-mobile-back.js";
import { sessionComposerTools, type ComposerTool } from "./composer.js";
import { Icon, type IconName } from "./SessionIcon.js";

export type ReaderActions = {
  onFiles: () => void;
  filesOpen: boolean;
  onTop: () => void;
  onBottom: () => void;
};

type Props = ReaderActions & {
  disabled: boolean;
  expanded: boolean;
  toggleEditor: () => void;
  attach: () => void;
  importPhone: () => void;
  skills: ReturnType<typeof useComposerSkills>;
};

export function SessionComposerTools(props: Props) {
  const { skills, expanded, disabled } = props;
  const { composerShortcuts } = useComposerShortcuts();
  const compact = useCompactComposerActions();
  const { inline, more } = sessionComposerTools(composerShortcuts, compact);
  const [open, setOpen] = useState(false);
  const tools = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  useMobileBack(open, close, 55, { restoreFocus: false });
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!tools.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  const actions: Record<ComposerTool | "editor", {
    label: string; icon?: IconName; run: () => void; active?: boolean;
  }> = {
    attachment: { label: "添加附件", icon: "add", run: props.attach },
    "phone-transfer": { label: "从手机导入", icon: "phone", run: props.importPhone },
    "skill-picker": { label: "选择 Codex 技能", run: skills.toggle, active: skills.isOpen },
    "session-files": { label: "浏览 Session 文件", icon: "folder", run: props.onFiles, active: props.filesOpen },
    "scroll-top": { label: "滚动到顶部", icon: "top", run: props.onTop },
    "scroll-bottom": { label: "滚动到底部", icon: "bottom", run: props.onBottom },
    editor: { label: expanded ? "收起编辑区域" : "全屏编辑", icon: expanded ? "minimize" : "maximize",
      run: props.toggleEditor, active: expanded },
  };
  function render(key: keyof typeof actions, menu = false) {
    const { label, icon, run, active } = actions[key];
    const skill = key === "skill-picker";
    return <button key={key} type="button" className={"sc-tool sc-tool-" + key} title={label} aria-label={label}
      ref={skill ? skills.button : undefined} aria-haspopup={skill ? "dialog" : undefined}
      aria-expanded={active} disabled={disabled && key !== "editor"}
      onPointerDown={event => {
        if (skill) skills.rememberSelection();
        if (key === "editor") event.preventDefault();
      }}
      onClick={() => { setOpen(false); run(); }}>
      {icon ? <Icon name={icon} /> : <b aria-hidden="true">$</b>}
      {menu && label}
    </button>;
  }
  const compactEditor = compact && !expanded;
  return <>
    <div className="sc-keybar" role="group" aria-label="输入工具">
      {inline.map(key => render(key))}
    </div>
    {(more.length > 0 || compactEditor) && <div ref={tools} className="sc-more" onKeyDown={event => {
      if (open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
      <button type="button" className="sc-tool" ref={trigger} aria-label="更多输入工具" title="更多输入工具"
        aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(value => !value)}><Icon name="more" /></button>
      {open && <div className="sc-tools-menu" role="dialog" aria-label="更多输入工具" id={id}>
        {compactEditor && render("editor", true)}
        {more.map(key => render(key, true))}
      </div>}
    </div>}
    {!compactEditor && render("editor")}
  </>;
}
