# Concept declaration guideline

**Status:** Kairos version (2026-12-02). Shown when a project turns on Planning guidelines. It replaces Focus Queue's concept guideline: the concept is a record of the owner's own words, not an AI draft.

- **What:** the format of `concept.md`, the project's verbatim record of the owner's brainstorm and initial prompts.
- **Why:** every later planning file traces to what the owner actually said. A summary or rewrite would put the AI's reading in place of the owner's intent.
- **How:** Kairos extracts each task's first prompt and every prompt of the tasks linked to the concept step, and appends them word for word in time order. Nothing is summarized, rewritten, reordered, or questioned. The owner may add notes and marks the file reviewed.

**Step:** `concept`. **Produces:** `concept.md`. **Owner gate:** reads the record, adds any missing notes in their own words, then marks the file reviewed.

## Format

| Section | Content | Limit |
|---|---|---|
| Title | `# Concept: <project>` | — |
| Lead | Two lines saying the file is a verbatim record and that Kairos appends to it | 2 lines |
| Recorded prompts | `## Recorded prompts`, then one entry per prompt in time order | All recorded prompts |
| Entry | `### <time UTC> · <task> · <where it was typed>`, a `<!-- kairos:prompt <sha256> -->` marker, then the prompt in a `text` fence exactly as typed | One per prompt |
| Owner notes | Anything the owner writes, anywhere in the file | — |

Rules:

- **Extract, never process.** Each prompt is copied byte for byte. No summary, rewrite, translation, correction, reordering, merging, or added structure.
- **No question round.** Nothing asks the owner clarifying questions for this file; intent is whatever the owner wrote.
- **Append only.** Recorded entries and the owner's notes are never changed or removed. New prompts go after the existing text.
- **One entry per prompt.** The marker's SHA-256 identifies the prompt, so a rerun never records it twice.
- **A cut prompt says so.** A prompt the capture shortened ends with `_Cut at Kairos's prompt capture limit._`
- **No limit on length.** The record holds every prompt that belongs in it.

## Inputs

| Placeholder | Filled with |
|---|---|
| `{{PROJECT}}`, `{{OWNER}}` | Project name; the person whose words are recorded |
| `{{PROJECT_DIR}}` | Absolute path of the project folder |
| `{{PROMPTS}}` | The owner's prompts to record, each with its time, task, source, and text, exactly as typed |
| `{{EXISTING}}` | The current `concept.md`. May be empty |

## Prompt

```text
You maintain concept.md for {{PROJECT}}: a verbatim record of {{OWNER}}'s brainstorm and initial prompts. You are a recorder, not an author.

Read {{EXISTING}} and {{PROMPTS}}. Do not read code. Do not ask questions.

Step 1. If {{EXISTING}} is empty, start the file with:
  # Concept: {{PROJECT}}
  (blank line)
  Your brainstorm, recorded: the prompts and notes you gave, extracted word for word, not rewritten.
  Kairos appends each new prompt below in time order. Add your own notes anywhere; recorded entries are never changed.
  (blank line)
  ## Recorded prompts

Step 2. For each prompt in {{PROMPTS}}, in time order, skip it if {{EXISTING}} already holds its <!-- kairos:prompt <sha256> --> marker. Otherwise append:
  ### <time UTC> · <task> · <where it was typed>
  <!-- kairos:prompt <sha256> -->
  a text fence longer than any backtick run in the prompt, holding the prompt exactly as typed

Rules:
- Copy each prompt byte for byte. Never summarize, rewrite, correct, translate, reorder, merge, or add headings inside it.
- Never change or remove existing text, including {{OWNER}}'s notes.
- Add nothing of your own: no analysis, criteria, questions, or conclusions.

Step 3. Run the self-check below and fix every failure before returning.
```

## Self-check

- Every recorded prompt matches its source text exactly, character for character.
- Entries are in time order, after all existing text, one per marker.
- No existing line changed; nothing was added except the title, lead, and entries.

## Owner review checklist

- The record holds the prompts that started this project, in your words.
- Anything you said elsewhere that belongs here is added as your own note.
- Nothing in the file is the AI's interpretation of what you meant.
