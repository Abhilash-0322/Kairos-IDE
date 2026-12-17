// KAI-240: what kairosd takes for a person's unsent text (src/schedule/input-draft.ts). The screens have the
// shapes Claude Code 2.1.351, Codex 0.177.4 and Kimi Code 2.9 drew when measured; the hint of an empty box is dim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { screenLines } from "../dist/schedule/deliver.js";
import { TypedInput, inputBoxText, withoutDim } from "../dist/schedule/input-draft.js";

const ESC = "\u001b";
const RULE = `${ESC}[38;5;244m${"─".repeat(40)}${ESC}[39m`;
const read = (...rows) => inputBoxText(screenLines(withoutDim(rows.join("\r\n"))));

test("the input box: its text, empty when only the dim hint shows, null when there is no known box", () => {
  for (const mark of ["❯", "›"]) {
    assert.equal(read("● ok", RULE, `${mark} ${ESC}[2mTry "edit a file"${ESC}[22m`, RULE, "  footer"), "", "a dim hint");
    assert.equal(read("● ok", RULE, `${mark} `, RULE), "");
    assert.equal(read("● ok", RULE, `${mark} hello draft`, RULE, "  footer"), "hello draft");
    assert.equal(read(RULE, `${mark} one`, "  two", RULE), "one\n  two");
    assert.equal(read(RULE, `${mark} `, "  two", RULE), "two", "a first line left empty");
    assert.equal(read(RULE, `${mark} old prompt`, RULE, "● ok", RULE, `${mark} ${ESC}[2mhint${ESC}[0m`, RULE), "", "the last box counts");
    assert.equal(read("● ok", `${mark} hello draft`, "  footer"), null, "no lines around it");
  }
  assert.equal(read(RULE, "! ", RULE), "! ", "Claude's shell mode would run the message");
  const top = `╭${"─".repeat(20)}╮`, bottom = `╰${"─".repeat(20)}╯`;
  assert.equal(read(top, "│ >                  │", bottom), "");
  assert.equal(read(top, "│ > hi               │", bottom), "hi");
  assert.notEqual(read(top, "│ >                  │", "│   two              │", bottom), "");
  assert.equal(read(top, "│ Welcome            │", bottom), null);
  assert.equal(withoutDim(`${ESC}[38;2;1;2;3mred${ESC}[0;2mdim${ESC}[22mtext`), "redtext", "a color's own 2 is not dim");
});

test("typed input: text stays unsent until Enter, Ctrl+C, Ctrl+U or deleting it; a terminal's own answers are not typing", () => {
  const after = (...frames) => {
    const typed = new TypedInput(() => 5);
    for (const f of frames) typed.note("s", Buffer.from(f));
    return typed.pending("s");
  };
  const yes = [["hi"], ["h", "i"], ["é"], ["hi\u007f"], [`${ESC}[200~pasted\r${ESC}[201~`], [`${ESC}[200~pas`, `ted${ESC}[20`, "1~"], ["hi", ESC], [`hi${ESC}\r`], [`hi${ESC}[13;2u`],
    ["hi\\\r"], [`${ESC}[A`], ["sent\rnext"], ["one\ntwo\u0015"], ["hi", "\n"], [`${ESC}[104u`]];
  const no = [[""], ["a program's line\n"], ["hi\r"], ["hi\u0003"], ["hi\u0015"], ["hi\u007f\u007f"], ["é\u007f"], ["hi", ESC, ESC], [`hi${ESC}${ESC}`], [`hi${ESC}[99;5u`], [`hi${ESC}[13u`],
    [`${ESC}[I${ESC}[O`], [`${ESC}[12;40R`], [`${ESC}[?62;22c`], [`${ESC}]11;rgb:0000/0000/0000${ESC}\\`], [`${ESC}]11;rgb:00`, "00/0000/0000\u0007"], [`${ESC}P1$r0m${ESC}\\`], [`${ESC}[<0;10;5M`], [`${ESC}[M !!`], [`${ESC}[200~gone${ESC}[201~\u0003`]];
  for (const frames of yes) assert.equal(after(...frames), true, JSON.stringify(frames));
  for (const frames of no) assert.equal(after(...frames), false, JSON.stringify(frames));

  const typed = new TypedInput(() => 5);
  typed.note("s", Buffer.from(`${ESC}[I`));
  assert.equal(typed.at("s") > 0, false, "a focus report is no key");
  typed.note("s", Buffer.from("a"));
  assert.equal(typed.at("s"), 5);
  typed.forget("s");
  assert.deepEqual([typed.at("s"), typed.pending("s")], [null, false]);
});
