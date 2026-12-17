# IME and clipboard drill on WKWebView (KAI-082 job 3)

**What:** a 10-minute hands-on check that Japanese, Chinese, and Korean input methods and Cmd+C and Cmd+V work in a real xterm.js terminal inside Tauri's WKWebView.
**Why:** WKWebView is the desktop engine now (KAI-073 risk 3; M13 section 9.5 items Q3 IME and Q4 clipboard). Synthetic composition events skip macOS's native input path, so only a person typing can prove that a composition commits once, with no lost or doubled characters.
**How:** the harness opens one terminal with local echo (no shell runs) and a step list. You follow each step and press Pass or Fail. The harness logs every byte the terminal sent and every composition event, so a reviewer can check your verdict against the raw record.

**Status: pending.** The maintainer has not run this drill yet. Until a result file exists, criterion 3 of KAI-082 is "drill script ready, not run".

## Before you start

1. In System Settings, Keyboard, Text Input, add these input sources: Japanese (Romaji), Chinese Simplified (Pinyin - Simplified), and Korean (2-Set Korean).
2. Open TextEdit with an empty document; steps 6 and 7 use it.
3. Agents may keep running; this drill measures correctness, not timing.

## Run

From the repository root, in Terminal.app. The first command compiles (heavy, a few minutes at most); the second is the drill itself and holds no lock:

```sh
pnpm run heavy -- --label "KAI-082 wk build" -- node conformance/terminal/tauri/run.mjs drill --build-only
node conformance/terminal/tauri/run.mjs drill --no-build --out conformance/terminal/tauri/results/wk-ime-clipboard-drill.json
```

A window titled "KAI-082 WKWebView harness" opens with a terminal at the top and the current step below it. Switch input sources with Ctrl+Space or the menu bar's input menu.

## Steps

| # | Step | Pass when |
|---|---|---|
| 1 | Japanese: type `nihongo`, press Space to convert to 日本語, press Return | 日本語 appears once; no stray romaji |
| 2 | Japanese: type `kanji`, press Space twice, then Escape until the composition is gone | Nothing is committed |
| 3 | Chinese Pinyin: type `zhongwen`, pick 中文 with 1 or Space | 中文 appears once; no stray pinyin |
| 4 | Korean 2-Set: type `gksrmf` (composes 한글), press Space | 한글 and a space appear once; no doubled or split jamo |
| 5 | Any IME: start a composition and look at the candidate window | It sits at the terminal cursor, not at a window corner |
| 6 | Drag-select `copy-me: 漢字 ✓ end` in the terminal, press Cmd+C, paste into TextEdit | TextEdit shows exactly `copy-me: 漢字 ✓ end` |
| 7 | In TextEdit, copy `paste-me 日本 ✓`; click the terminal; press Cmd+V | The terminal shows `<200~paste-me 日本 ✓<201~` (a bracketed paste, once) |
| 8 | Click the editor box under the terminal; press Cmd+V (clipboard still holds step 7's text) | The editor shows exactly `paste-me 日本 ✓` |
| 9 | Open the menu bar's Edit menu | Copy, Paste, and Select All are present and enabled |

Type a note in the box when something looks wrong (for example, "ni stayed on screen after commit"). After step 9 the window closes and the result file is written.

## What the record proves

`conformance/terminal/tauri/results/wk-ime-clipboard-drill.json` holds, per step: your verdict and note, every `onData` payload with its UTF-8 bytes, and every `compositionstart`, `compositionupdate`, and `compositionend` event, and the editor's text at each verdict. A reviewer checks steps 1 to 4 for exactly one commit of the expected text, and step 7 for exactly one `ESC[200~ ... ESC[201~` pair.

If step 6, 8, or 9 fails, the likely cause is Tauri's macOS menu: copy needs an Edit menu item with the Cmd+C key equivalent. Report it to the desktop shell owner (KAI-075 routes it).
