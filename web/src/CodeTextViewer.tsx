import { useEffect, useImperativeHandle, useRef, type ReactElement, type Ref } from "react";

import { openSearchPanel } from "@codemirror/search";
import { basicSetup, EditorView } from "codemirror";
import { EditorState, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";

const highContrastSelection = EditorView.theme({
  "&": { height: "100%", color: "#d8dee9", backgroundColor: "#171e27", fontSize: "12px" },
  ".cm-scroller": { overflow: "auto", fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace' },
  ".cm-content": { color: "#d8dee9", caretColor: "transparent", userSelect: "text", webkitUserSelect: "text" },
  ".cm-gutters": { color: "#8995a3", backgroundColor: "#171e27", border: "none" },
  ".cm-line": { padding: "0 14px" },
  ".cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "#365f90 !important",
  },
  ".cm-content ::selection": { color: "#ffffff !important", backgroundColor: "#365f90 !important" },
}, { dark: true });

async function loadLanguage(fileName: string): Promise<Extension | null> {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (["js", "mjs", "cjs", "jsx"].includes(extension)) {
    const { javascript } = await import("@codemirror/lang-javascript");
    return javascript({ jsx: extension === "jsx" });
  }
  if (["ts", "mts", "cts", "tsx"].includes(extension)) {
    const { javascript } = await import("@codemirror/lang-javascript");
    return javascript({ typescript: true, jsx: extension === "tsx" });
  }
  switch (extension) {
    case "go":
    case "rb": {
      const { StreamLanguage } = await import("@codemirror/language");
      return StreamLanguage.define(extension === "go"
        ? (await import("@codemirror/legacy-modes/mode/go")).go
        : (await import("@codemirror/legacy-modes/mode/ruby")).ruby);
    }
    case "json": return (await import("@codemirror/lang-json")).json();
    case "md":
    case "markdown": return (await import("@codemirror/lang-markdown")).markdown();
    case "py": return (await import("@codemirror/lang-python")).python();
    case "yaml":
    case "yml": return (await import("@codemirror/lang-yaml")).yaml();
    case "html":
    case "htm": return (await import("@codemirror/lang-html")).html();
    case "css": return (await import("@codemirror/lang-css")).css();
    case "svg":
    case "xml": return (await import("@codemirror/lang-xml")).xml();
    default: return null;
  }
}

export function CodeTextViewer({ fileName, text, lineNumber, searchRef }: {
  fileName: string; text: string; lineNumber?: number; searchRef?: Ref<() => void>;
}): ReactElement {
  const active = useRef<EditorView | null>(null);
  useImperativeHandle(searchRef, () => () => {
    if (active.current) openSearchPanel(active.current);
  }, []);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let disposed = false;
    let editor: EditorView | null = null;
    const mount = (language: Extension | null): void => {
      const parent = containerRef.current;
      if (disposed || !parent) return;
      editor = new EditorView({
        parent,
        state: EditorState.create({
          doc: text,
          extensions: [
            basicSetup,
            EditorView.cspNonce.of(document.querySelector<HTMLMetaElement>('meta[name="bridge-style-nonce"]')?.nonce ?? ""),
            oneDark,
            ...(language ? [language] : []),
            EditorState.readOnly.of(true),
            EditorView.editable.of(false),
            EditorView.lineWrapping,
            EditorView.contentAttributes.of({ tabindex: "0", "aria-label": `Preview ${fileName}` }),
            highContrastSelection,
          ],
        }),
      });
      active.current = editor;
      if (lineNumber && editor.state.doc.lines > 0) {
        const line = editor.state.doc.line(Math.min(editor.state.doc.lines, Math.max(1, Math.floor(lineNumber))));
        editor.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
      }
    };
    void loadLanguage(fileName).then(mount).catch(() => mount(null));
    return () => {
      disposed = true;
      active.current = null;
      editor?.destroy();
    };
  }, [fileName, lineNumber, text]);

  return <div className="tmux-code-editor" ref={containerRef} />;
}
