// KAI-082 job 3 (KAI-073 risk 3): the human IME and clipboard drill page.
// Synthetic composition events skip macOS's native input path, so a person
// types. The page shows one real xterm with local echo and bracketed paste on,
// lists the steps from IME_CLIPBOARD_DRILL.md, and records for each step every
// byte xterm sent (onData) and every composition event on its textarea, plus
// the operator's Pass or Fail. run.mjs writes the record to --out.
import "@xterm/xterm/css/xterm.css";
import { Terminal } from "@xterm/xterm";
import { EditorView } from "@codemirror/view";

export const STEPS = [
  { id: "kotoeri-commit", text: "Japanese (Kotoeri, Romaji): type nihongo, press Space to convert to 日本語, press Return to commit.", expect: "日本語 appears once; the log shows one commit of 日本語 and no stray romaji." },
  { id: "kotoeri-cancel", text: "Japanese: type kanji, press Space twice to cycle candidates, then press Escape until the composition is gone.", expect: "Nothing is committed; the log shows no data bytes for this step." },
  { id: "pinyin-commit", text: "Chinese (Pinyin - Simplified): type zhongwen, pick 中文 with 1 or Space.", expect: "中文 appears once; no stray pinyin letters." },
  { id: "korean-commit", text: "Korean (2-Set): type gksrmf to compose 한글, then press Space.", expect: "한글 followed by a space appears once; no doubled or split jamo." },
  { id: "candidate-position", text: "With any IME, start a composition and look at the candidate window.", expect: "The candidate window sits at the terminal cursor, not at the window corner." },
  { id: "copy", text: "Drag to select the line 'copy-me: 漢字 ✓ end' in the terminal, press Cmd+C, and paste into TextEdit.", expect: "TextEdit shows exactly: copy-me: 漢字 ✓ end" },
  { id: "paste", text: "Copy the text 'paste-me 日本 ✓' from TextEdit, click the terminal, press Cmd+V.", expect: "The log shows one bracketed paste: ESC[200~paste-me 日本 ✓ESC[201~" },
  { id: "paste-codemirror", text: "With 'paste-me 日本 ✓' still on the clipboard, click the editor box under the terminal and press Cmd+V.", expect: "The editor shows exactly: paste-me 日本 ✓ (the log records the editor text)." },
  { id: "edit-menu", text: "Open the menu bar's Edit menu.", expect: "Copy, Paste, and Select All are present and enabled." },
];

const hex = (s) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join(" ");

export async function runDrill(_params, say) {
  const hosts = document.getElementById("hosts");
  const host = document.createElement("div");
  host.id = "drill";
  hosts.appendChild(host);
  // M13 section 9.5 Q4: paste must also reach CodeMirror through the system clipboard.
  const editorHost = document.createElement("div");
  editorHost.id = "drill-editor";
  hosts.appendChild(editorHost);
  const editor = new EditorView({ doc: "", parent: editorHost });
  const help = document.createElement("div");
  help.id = "drill-help";
  hosts.appendChild(help);

  const term = new Terminal({ cols: 100, rows: 24, allowProposedApi: true, fontSize: 16 });
  term.open(host);
  // Local echo only: no shell runs. Bracketed paste is on so pastes are visible as such.
  term.write("\x1b[?2004hKAI-082 IME and clipboard drill. Typed text echoes here.\r\ncopy-me: 漢字 ✓ end\r\n> ");

  const records = STEPS.map((s) => ({ id: s.id, data: [], composition: [], verdict: null, note: "" }));
  let current = 0;
  term.onData((data) => {
    const at = performance.now();
    records[current]?.data.push({ at: Math.round(at), text: data, hex: hex(data) });
    say({ drill_data: { step: STEPS[current]?.id, text: data, hex: hex(data) } });
    // Show bracketed-paste markers as visible <200~ and <201~ text.
    term.write(data.replace(/\r/g, "\r\n").replaceAll("\x1b[200~", "<200~").replaceAll("\x1b[201~", "<201~"));
  });
  const textarea = host.querySelector("textarea");
  for (const type of ["compositionstart", "compositionupdate", "compositionend"]) {
    textarea?.addEventListener(type, (e) => {
      records[current]?.composition.push({ type, data: e.data });
    });
  }

  return await new Promise((resolve) => {
    const render = () => {
      help.replaceChildren();
      if (current >= STEPS.length) {
        const failed = records.filter((r) => r.verdict !== "pass").length;
        help.textContent = `Drill complete: ${STEPS.length - failed} pass, ${failed} fail. The window will close.`;
        resolve({ ok: failed === 0, failed, steps: records });
        return;
      }
      const step = STEPS[current];
      const title = document.createElement("h3");
      title.textContent = `Step ${current + 1} of ${STEPS.length} (${step.id})`;
      const what = document.createElement("p");
      what.textContent = step.text;
      const expect = document.createElement("p");
      expect.textContent = `Expected: ${step.expect}`;
      const note = document.createElement("input");
      note.placeholder = "Optional note (what you saw)";
      note.size = 80;
      const buttons = document.createElement("p");
      for (const verdict of ["pass", "fail"]) {
        const button = document.createElement("button");
        button.textContent = verdict === "pass" ? "Pass" : "Fail";
        button.addEventListener("click", () => {
          records[current].verdict = verdict;
          records[current].note = note.value;
          records[current].editor_text = editor.state.doc.toString();
          say({ summary: `${verdict === "pass" ? "pass" : "FAIL"} drill ${step.id}${note.value ? `: ${note.value}` : ""}`, record: records[current] });
          current += 1;
          render();
          term.focus();
        });
        buttons.appendChild(button);
      }
      help.append(title, what, expect, note, buttons);
      term.focus();
    };
    render();
  });
}
