// Live recording scenarios for record.mjs. Each drives a real program through
// the states its fixture exists to catch. Prompts sent to Codex and Claude
// Code are fixed, neutral, and contain nothing private.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function sampleC(lines) {
  const out = ["#include <stdio.h>", "", "/* sample source for the KAI-007 vim fixture */", ""];
  for (let i = 0; out.length < lines; i++) {
    out.push(`static int helper_${i}(int value) {`, `  int total = value * ${i + 2};`, `  if (total > ${i * 10}) { return total - ${i}; }`, "  return total;", "}", "");
  }
  out.push("int main(void) {", '  printf("%d\\n", helper_1(3));', "  return 0;", "}");
  return out.join("\n");
}

function sampleLog(lines) {
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
  const colors = [31, 32, 33, 34, 35, 36];
  return Array.from({ length: lines }, (_, i) => {
    const w = words[i % words.length];
    return `${String(i).padStart(4, "0")} \x1b[${colors[i % colors.length]}m${w}\x1b[0m line with \x1b[1mbold\x1b[0m and 中文 text ${"=".repeat(i % 50)}`;
  }).join("\n");
}

const CLAUDE_BIN = process.env.KAI007_CLAUDE_BIN ?? join(homedir(), ".local/bin/claude");

export const SCENARIOS = {
  vim: {
    name: "vim-edit-session",
    program: "vim",
    purpose: "vim with SGR mouse (1006), split windows that scroll through DECSTBM regions, syntax colours, visual mode, a mid-session resize, and alternate-screen exit.",
    catches: ["mode 1006 lost on restore", "scroll region lost while a split scrolls", "alt-screen exit restores the wrong saved cursor"],
    covers: ["vim"],
    cols: 90,
    rows: 28,
    versionArgs: ["--version"],
    setup(dir) {
      writeFileSync(join(dir, "sample.c"), sampleC(220));
      writeFileSync(
        join(dir, "vimrc"),
        ["set nocompatible", "syntax on", "set number", "set mouse=a", "set ttymouse=sgr", "set laststatus=2", "set ruler", "set hlsearch", "set termguicolors", ""].join("\n"),
      );
    },
    command: () => ({ file: "/usr/bin/vim", args: ["-u", "vimrc", "-i", "NONE", "--noplugin", "sample.c"] }),
    steps: [
      { until: "sample\\.c", timeout: 10000 },
      { wait: 300, send: "G" },
      { wait: 300, send: "gg" },
      { wait: 200, send: "40j" },
      { wait: 200, send: ":split\r" },
      { wait: 300, send: "\x05\x05\x05\x05\x05" },
      { wait: 300, send: "\x17j" },
      { wait: 200, send: "/helper_7\r" },
      { wait: 300, send: "\x19\x19\x19" },
      { wait: 200, send: "Vjjj" },
      { wait: 300, send: "\x1b" },
      { wait: 200, send: ":vsplit\r" },
      { wait: 300, resize: [110, 34] },
      { wait: 500, send: ":set cursorline\r" },
      { wait: 300, send: "20\x05" },
      { wait: 300, send: ":qa!\r" },
      { exit: 3000 },
    ],
  },
  less: {
    name: "less-pager",
    program: "less",
    purpose: "less -R paging forward and back, reverse-index scrolling, search highlights, a resize, and alternate-screen exit.",
    catches: ["reverse index at the top margin restores wrong", "search highlight attributes lost", "cut at alt-screen exit"],
    covers: ["less"],
    cols: 80,
    rows: 24,
    versionArgs: ["--version"],
    env: { LESS: "", LESSHISTFILE: "-" },
    setup(dir) {
      writeFileSync(join(dir, "long.txt"), sampleLog(400));
    },
    command: () => ({ file: "/usr/bin/less", args: ["-R", "long.txt"] }),
    steps: [
      { until: "0000", timeout: 8000 },
      { wait: 300, send: " " },
      { wait: 300, send: " " },
      { wait: 300, send: "kkkkkkkk" },
      { wait: 300, send: "b" },
      { wait: 300, send: "/delta\r" },
      { wait: 300, send: "n" },
      { wait: 300, send: "G" },
      { wait: 300, resize: [100, 30] },
      { wait: 400, send: "g" },
      { wait: 300, send: "q" },
      { exit: 3000 },
    ],
  },
  htop: {
    name: "htop-monitor",
    program: "htop",
    purpose: "htop full-screen redraws with colour bars, tree view, sort changes, and a resize, under live process churn.",
    catches: ["dense colour redraws restore wrong", "partial redraw at a cut leaves stray glyphs"],
    covers: ["htop"],
    cols: 120,
    rows: 32,
    versionArgs: ["--version"],
    // Only dummy processes this scenario starts, so no other command line is recorded.
    setup() {
      const children = [0, 1, 2].map(() => spawn("/bin/sleep", ["120"], { stdio: "ignore", detached: false }));
      return { pids: children.map((c) => c.pid), cleanup: () => children.forEach((c) => c.kill()) };
    },
    command: (_dir, ctx) => ({ file: "/opt/homebrew/bin/htop", args: ["-d", "5", "-p", ctx.pids.join(",")] }),
    steps: [
      { until: "Load average|Tasks", timeout: 10000 },
      { wait: 1500, send: "t" },
      { wait: 1200, send: "P" },
      { wait: 1200, resize: [100, 28] },
      { wait: 1500, send: "M" },
      { wait: 1200, send: "q" },
      { exit: 3000 },
    ],
  },
  codex: {
    name: "codex-session",
    program: "codex",
    purpose: "Codex CLI interactive TUI answering one neutral prompt with hooks, plugins, apps, and MCP servers off: inline redraws, colour themes, terminal colour queries, and exit.",
    catches: ["agent TUI redraw restores wrong", "OSC colour query answered by the client", "bracketed paste or focus modes lost"],
    covers: ["codex"],
    scrub: ["ChatGPT Plus", "ChatGPT Pro", "ChatGPT Team", "ChatGPT Enterprise"],
    cols: 100,
    rows: 30,
    versionArgs: ["--version"],
    command: () => ({ file: "/opt/homebrew/bin/codex", args: ["-c", "mcp_servers={}", "--disable", "hooks", "--disable", "plugins", "--disable", "apps", "Spell the word corpus backwards in lowercase and reply with only that word."] }),
    steps: [
      { until: "trust|allow|Do you", timeout: 15000, optional: true, send: "\r" },
      { until: "suproc", timeout: 90000 },
      { wait: 2000, send: "\x03" },
      { wait: 600, send: "\x03" },
      { exit: 5000 },
    ],
  },
  claude: {
    name: "claude-code-session",
    program: "claude-code",
    purpose: "Claude Code interactive TUI answering one neutral prompt with hooks and MCP servers off: synchronized-output redraws, spinner updates, and exit.",
    catches: ["torn frame at a cut inside synchronized output", "spinner redraw leaves stray glyphs", "agent TUI modes lost"],
    covers: ["claude-code"],
    // Subscription plan names are account details.
    scrub: ["Claude Max", "Claude Pro", "Claude Team", "Claude Enterprise"],
    cols: 100,
    rows: 30,
    versionArgs: ["--version"],
    command: () => ({
      file: CLAUDE_BIN,
      args: ["--settings", '{"disableAllHooks":true}', "--strict-mcp-config", "Spell the word corpus backwards in lowercase and reply with only that word."],
    }),
    steps: [
      { until: "I trust this folder", timeout: 20000, optional: true, wait: 0 },
      { wait: 800, send: "\x1b[B" },
      { wait: 500, send: "\r" },
      { until: "suproc", timeout: 120000 },
      { wait: 2500, send: "/exit\r" },
      { exit: 6000 },
    ],
  },
};
