# Task matching: analysis and options

KAI-152, 2026-12-06. Analysis and design options only; nothing here changes code or settings. Decisions for the maintainer are collected in [section 9](#9-decisions-needed).

**Update, 2026-12-11: trial strategies implemented.** The maintainer asked for several matching prompts to try, chosen from a dropdown in Settings and editable in Review. Settings › Harness Configs › Task placement agent › Task matching now offers Off (the default), Strict, Balanced, Group by feature, and Group by development module (master plan M8; M8 section 3.6 step 2a). Each one is a prompt file with its rule in front matter, at `user/task-matching/<id>.md` in the All project's folder. Every decision goes to `placement-matches.jsonl`, which is the start of the ledger in section 7. Not built yet: asking the user when unsure (decision 4), the grouped queue (decision 3b), and filling the module list (decision 5).

**Terms.** *Placement* is the step that decides which task a new agent launch belongs to (M8, task and agent organization, section 3.6). *Joining* means adding the agent to an existing task. *Self-reported confidence* is the 0-to-1 number a model writes in its own JSON answer. *Measured confidence* is a number Kairos computes from evidence it can check, such as how often repeated model calls agree. FQ is Focus Queue, the app Kairos ports from.

## 1. Summary

- **Why related prompts become new tasks.** Kairos has no task matcher. Placement joins an existing task only on a resumed session, an explicit `--task`, or a ticket key such as `KAI-123` in the prompt; anything else creates a task. The Focus Queue model match, the step that used the 0.85, was not ported. All 48 Kairos placements on record created a new task (section 2.1).
- **What the 0.85 is.** In Focus Queue, the placement model writes a "confidence" into its own JSON answer, and FQ joins when that number is 0.85 or more. The cut was picked by hand on 51 launches (2026-10-19) to avoid wrong joins, so it trades away matches. FQ's ledger shows the numbers bunch on round values, 0.8 and 0.9 above all, and only 18 of 157 launches joined (section 2.2).
- **How accurate the self-reported number is.** I replayed 116 real launches through the model and scored the 101 whose prompts stand on their own. The number is coarse but in the right order: above 0.5 it roughly matches how often the answer is right. The cut is what loses matches. At 0.85 it finds 33% of the joins (94% precision). At 0.5 to 0.6 it finds 67 to 73% (82% precision), and most of the extra joins that miss the label put the work with a task of the same feature (sections 4.2, 4.3).
- **What can measure confidence instead.** Repeating the call shows little: haiku gives the same answer about 80% of the time, so votes alone are a weak signal. Votes combined with the reported number ranked best (AUROC 0.90 against 0.76, on a small set), and keyword relevance (BM25) is a strong free signal. The measure that settles accuracy is outcomes: a placement ledger of each decision and what the user did next (sections 4.4, 4.5, 7).
- **What was missed.** Of the last 40 Kairos launches that made a new task, 4 should have joined an open task, and 16 more belong with an open task of the same feature: supervise view, prototyping, the iPhone app, terminal appearance and others (section 3).
- **Recommendation.** One placement prompt that labels each likely task `same`, `feature` or `related` with a confidence, run three times in parallel over a 20-task keyword shortlist. Kairos turns the votes, keyword rank and, when a development plan is on, module agreement into the decision. Four levels in Settings: Off, Strict, Balanced and Group by feature. Kairos asks the user in the gray zone, and a ledger measures real precision over time. On the Kairos launches, Group by feature put 64% of the joins and same-feature work together at 84% precision, against 8% for FQ's default and 0% today (sections 7, 8).
- **Decisions for the maintainer** are in section 9. The first is whether to depart from the 2026-11-26 placement decision at all.

## 2. How placement works today

### 2.1 Kairos never matches by meaning

`placement.resolve` (`packages/domain/src/placement.ts`, `decidePlacement`) joins an existing task only on one of three exact signals. Anything else creates a new task:

```mermaid
flowchart TD
  L["New Task prompt or<br/>session.create without task_id"] --> S{"Resumed provider<br/>session known?"}
  S -- yes --> J1["Join that agent's task<br/>(session-match)"]
  S -- no --> E{"--task given?"}
  E -- yes --> J2["Join that task<br/>(explicit-task)"]
  E -- no --> T{"Prompt names exactly one<br/>open task key, e.g. KAI-123?"}
  T -- yes --> J3["Join it<br/>(prompt-ticket)"]
  T -- no --> N["Create a new PREFIX-NNN task<br/>(created-task)"]
  N --> M["Placement model call<br/>names the task only:<br/>title, summary, priority, plan"]
  J1 & J2 & J3 --> M2["Placement model call<br/>names the agent's scope"]
```

The model call that follows (`services/kairosd/src/core-agents/index.ts`, `name`) never chooses a task. Its prompt (`PLACEMENT_INSTRUCTIONS` in `packages/domain/src/builtin-agent-instructions.ts`) asks only for a title, summary, priority, agent title and description, role, and plan sentences. The port says so directly: "Kairos routes a launch to its task deterministically (M8 section 3.6), so the placement call here only names the work: it keeps Focus Queue's title, summary, and priority fields and drops taskID, confidence, and reason" (`services/kairosd/src/core-agents/prompts.ts`, header). Settings › Harness Configs records the same choice: "Focus Queue's confidence threshold and heuristic timeout are left out: kairosd's placement has neither" (`apps/desktop/src/renderer/settings/sections/HarnessTab.tsx`).

The decision traces to plan.md, "Focus Queue-style agent placement and Git lifecycle" (the maintainer, 2026-11-26, KAI-088). It lists the explicit ID, resumed session and ticket ID rules, "and otherwise creates a `<PREFIX>-NNN` task from the prompt". That matches Focus Queue's *heuristic* layer. Focus Queue's *model* layer, the semantic match described next, was not carried over.

**Effect on record.** Every placement Kairos has written agrees. All 48 records in `<support>/placements/` (2026-11-30 to 2026-12-06) say `created-task`, and so do all 48 `placement.resolve` receipts in `kairos.db`. No prompt-driven launch has joined an existing task.

### 2.2 Where the 0.85 came from: Focus Queue's model layer

Focus Queue (`ECCFocusQueue/Scripts/focus_queue_placement.py`, commit `4a519aa`, 2026-10-19) sends the prompt plus up to 120 open tasks to one small model call (Claude `haiku`, low effort). The model answers `{taskID or null, confidence, title, reason, summary, priority}`. The only instruction about the number is "confidence: 0 to 1, how sure you are that taskID is right (0 when taskID is null)". The script joins when `taskID` names a listed task and `confidence >= placementConfidenceThreshold`. The threshold defaults to 0.85 and is editable in FQ's settings. Any other answer creates a new task.

**The 0.85 is a self-reported number compared to a hand-picked cut.** Nothing in FQ checks the number itself. The commit that set it gives the whole evidence base. On 51 labeled launches (31 real, 20 synthetic), haiku at 0.85 placed 41 correctly against 34 for the heuristic, and raising the cut from 0.6 to 0.85 "cut false matches from 13 to 2–6 per run at the cost of 2–3 follow-ups scored 0.80–0.82 becoming new tasks". The code comment adds the reason: "Joining the wrong task costs more than a duplicate; 0.85 scored best in the eval." The threshold was chosen to avoid wrong joins, so it deliberately favors new tasks, which is the opposite of the bias this task asks for.

Kairos still has one 0.85: `DEFAULT_CONFIDENCE_THRESHOLD` in `services/kairosd/src/core-agents/prompts.ts`. It gates the *data extraction* agent's atoms, the facts it saves from prompts to user, project or task data, not task placement, and Kairos does not expose it in Settings.

### 2.3 What Focus Queue's own ledger shows

FQ writes every placement to `placement-ledger.sqlite`. Its 157 model decisions (2026-10-16 to 2026-12-05) show how the self-reported number behaves in production:

| Outcome | Decisions | Share |
| --- | ---: | ---: |
| Joined an existing task (confidence ≥ 0.85) | 18 | 11% |
| New task, confidence 0.5–0.84 (a weak match was likely named) | 47 | 30% |
| New task, confidence < 0.5 | 85 | 54% |
| New task, confidence ≥ 0.85 with no task named | 7 | 4% |

```mermaid
xychart-beta
  title "FQ ledger: self-reported confidence values (157 model decisions)"
  x-axis ["0", "0.2-0.45", "0.5", "0.55", "0.6", "0.7-0.75", "0.8", "0.82", "0.85", "0.88", "0.9", "0.93", "0.95"]
  y-axis "decisions" 0 --> 80
  bar [75, 10, 4, 5, 14, 5, 18, 1, 7, 1, 14, 1, 2]
```

Three things stand out:

1. **The values are quantized.** 0.6, 0.8, 0.85 and 0.9 make up 53 of the 82 nonzero answers (65%). The model picks round numbers, not probabilities.
2. **The cut falls between two favorite values.** 18 answers sit at 0.8, just under the line, and 14 at 0.9, just over it. Whether a launch joined came down to which round number the model wrote.
3. **The meaning drifts.** Seven answers named no task but reported 0.85 to 0.9, although the prompt says to report 0 when no task is named. The model was rating its confidence in "this is new work", not in a match.

The ledger does not store which task a below-threshold answer named (`nearestTaskID` is printed but never saved), so it cannot say how many of the 47 gray-zone launches should have joined. The replay in section 4 measures that directly.

## 3. What should have grouped

To see what the user lost, I reviewed by hand all 40 Kairos launches from 2026-12-02 to 2026-12-06 that created a new task and have a recorded first prompt. The source is the agents in `kairos.db` plus each agent's first prompt in `agent-labels.json`. Prompts with a ticket key are left out because they route deterministically. For each one I compared the prompt with the tasks open at launch time. One rater (me), so read these as estimates.

```mermaid
pie showData
  title "40 Kairos launches that created a new task"
  "Should have joined an open task" : 4
  "Same feature as an open task" : 16
  "Loosely related to an open task" : 3
  "Genuinely new work" : 17
```

**Should have joined (4).** KAI-124 (view config menu in the top bar) says the user already has an agent redesigning that bar, which is KAI-123. KAI-144 reports the prototyping issue is "still" there, continuing KAI-137. KAI-147 (provider sandbox permissions) continues KAI-139's permission modes. KAI-151 installs the iPhone patch KAI-150 built.

**Same feature (16).** These belong to a few product features that each ended up spread across several tasks:

| Feature | Tasks created separately | Master plan module |
| --- | --- | --- |
| Supervise view layout and panes | KAI-120, 121, 123, 124, 125, 136, 138 | M14 workbench, M15 agent panes |
| Rapid UI prototyping | KAI-119, 137, 144, 145, 150 | M19 prototype editor |
| iPhone app | KAI-111, 114, 150, 151 | M12 remote access |
| Agent status display | KAI-105, 116, 127 | M16 sidebar tracker |
| Terminal appearance | KAI-126, 128, 146 | M15 agent panes and terminal |
| Task views | KAI-130, 133 | M16 sidebar tracker |
| Provider permissions | KAI-139, 147 | M8 section 3.5 |
| Contracts in Harness settings | KAI-140, 142 | M13 desktop shell (Settings) |
| Review tab | KAI-118, 122 | M17 files, M18 viewers |

**Follow-ups to closed tasks (3).** KAI-122 repeats KAI-118's Review tab change list after KAI-118 was resolved. KAI-146 follows up KAI-128's terminal settings, and KAI-149 points back to the same prompt-delivery bug fixed for Kimi in KAI-117. Kairos never joins a closed task (KAI-099 rule P1), and should not, but it could link these as follow-ups and group them with their feature.

The feature table also answers whether the development plan can supply categories. These clusters map onto master plan modules M12 to M19. However, the Kairos project's `development.json` currently lists only 4 modules (M1 to M4), and only 6 of its 150 task links carry a module. Module-based grouping would need the module list filled in first; see option D.

## 4. How accurate is the confidence? A replay

Rather than assume, I replayed real launches through the model and checked each answer against where the work actually belonged.

### 4.1 Method

- **Cases (116).** 56 Kairos launches: every agent with a recorded first prompt, except prompts under 30 characters or naming a ticket key. Plus a seeded random sample of 60 FQ launches (44 joins, 16 new) built with FQ's own eval rules. A task's first agent is a "new" case, with that task hidden from the candidates. A later agent on the same task is a "join" case.
- **Candidates.** The project's tasks that were open at launch time: on average 39 for Kairos cases (up to 92) and 21 for FQ cases.
- **Labels.** Where the work ended up, plus the four relabels from section 3. I also marked 15 join cases as *context-dependent*: they are New Agent prompts written for a task the user had already opened, such as "install this" or "finish what the other agent was working on". No text matcher can place those, so the main scores use the other **101 standalone cases (45 joins, 56 new)**.
- **Prompts.** A is FQ's prompt, with `taskID` and self-reported `confidence`, sampled 5 times. B is a rubric prompt that names up to 3 related tasks with a relation `same`, `feature` or `related`, sampled 3 times. Both run on `claude -p --model haiku --effort low` without tools, settings, hooks or a saved session, as kairosd's core agents run. All 928 calls succeeded.
- **Signals compared.** The model's self-reported confidence; the vote share across repeated samples (measured); and BM25 keyword relevance (free, no model).

### 4.2 Is self-reported confidence accurate?

Partly, and better than expected. Over all 266 A answers that named a task on the standalone cases, the right task was named this often:

| Self-reported confidence | Answers | Mean reported | Actually right |
| --- | ---: | ---: | ---: |
| below 0.5 | 43 | 0.40 | 23% |
| 0.5 to 0.69 | 76 | 0.56 | 59% |
| 0.7 to 0.84 | 56 | 0.76 | 82% |
| 0.85 to 0.94 | 69 | 0.89 | 93% |
| 0.95 and up | 22 | 0.95 | 100% |

```mermaid
xychart-beta
  title "Self-reported confidence vs how often it was right (haiku, 266 answers)"
  x-axis ["below 0.5", "0.5-0.69", "0.7-0.84", "0.85-0.94", "0.95+"]
  y-axis "percent" 0 --> 100
  bar [23, 59, 82, 93, 100]
  line [40, 56, 76, 89, 95]
```

The bars show how often the answer was right; the line shows the confidence the model reported. Above 0.5 the two track each other. Below 0.5 the model is overconfident. So the number *ranks* answers usefully. Its area under the ROC curve (AUROC: the chance a right answer outscores a wrong one, where 0.5 is a coin flip) is 0.77.

Three problems remain, and they explain why it fails as a hard cut:

1. **It moves in steps.** 0.6, 0.8, 0.85 and 0.9 dominate again, as in FQ's ledger, so the cut has only a few positions that change anything. Moving it from 0.81 to 0.84 changes no decision.
2. **Its meaning slips.** 32 of 260 "no match" answers (12%) reported 0.5 or more, despite the instruction to report 0. One follow-up to KAI-021 got "no match" at 0.9.
3. **It answers only "continues this task?"** It cannot express "different work, same feature", which is the grouping this task asks for.

### 4.3 The threshold is where the matches go

On the standalone cases, sweeping FQ's cut:

| Join when self-report is at least | Right joins | Join precision | Join recall | Overall accuracy |
| --- | ---: | ---: | ---: | ---: |
| 0.5 | 36 of 49 | 82% | 73% | 80% |
| 0.6 | 33 | 82% | 67% | 78% |
| 0.7 | 26 | 87% | 53% | 74% |
| 0.8 | 20 | 87% | 41% | 69% |
| **0.85 (FQ default)** | **16** | **94%** | **33%** | **66%** |
| 0.9 | 12 | 100% | 24% | 63% |

```mermaid
xychart-beta
  title "Join precision (top) and recall (bottom) by self-report cut"
  x-axis ["0.5", "0.6", "0.7", "0.8", "0.85", "0.9", "0.95"]
  y-axis "percent" 0 --> 100
  line [82, 82, 87, 87, 94, 100, 100]
  line [73, 67, 53, 41, 33, 24, 6]
```

At 0.85 the matcher misses two of every three joins. That is the user's experience in FQ, and Kairos has no matcher at all. Dropping the cut to 0.5 more than doubles recall. Of the 8 joins at 0.5 that did not match the label, 5 put the work with a task of the same feature (KAI-116 with KAI-105, KAI-127 with KAI-116, KAI-142 with KAI-140, KAI-145 with KAI-137, and QA-007 with QA-006), which a grouping bias wants. The other 3 are mistakes or debatable. The clearest is this task, KAI-152, matched to scheduling (KAI-135) at 0.55.

### 4.4 Do measured signals beat self-report?

Not on their own, with this model:

| Signal | AUROC for "the named task is right" | Cost |
| --- | ---: | --- |
| Mean self-report over the samples that agree | **0.81** | K calls |
| Self-report, one sample | 0.77 | 1 call |
| BM25 keyword margin | 0.73 | none |
| Rubric prompt `same` vote share (3 samples) | 0.71 | 3 calls |
| FQ prompt vote share (5 samples) | 0.69 | 5 calls |

- **Repeated sampling has little to measure.** Haiku at low effort gave the same answer in all five samples for 94 of 116 cases, so vote shares are nearly always 0 or 1. Votes catch the rare unstable case, but they are a weak confidence on their own. Shuffling the candidate order between samples is the usual way to make votes informative; section 4.5 tests it.
- **Keywords are a strong free signal and a safe shortlist.** BM25's first choice was the right task in 38 of 60 joins, and the right task was always in its top 20. A model call can therefore see 20 candidates instead of 90, with no loss on this data.
- **The rubric prompt separates "same" from "feature".** `same` alone is strict: precision 86%, recall 49% at 3 of 3 votes. `same` or `feature` at 3 of 3 catches 82% of the joins and same-feature groupings among Kairos launches (feature-level scoring, section 3 labels), but alone it also joins too much (precision 62%). Requiring one more signal, either FQ's prompt naming the same task or the task being in BM25's top 3, raises precision to 68 to 76%.

**Cost.** One call took 3.4 s at the median and 4.8 s at p95, with about 4,300 input tokens for an average of 30 candidates. Parallel samples add tokens, not wait.

### 4.5 One prompt for every level

The design asked for in KAI-152 keeps a single prompt and changes only the bar per level. I tested that prompt directly as variant C. It is B's relation rubric plus a confidence for each listed task, sampled 3 times with the candidate order shuffled each time so that votes measure more than a repeat. All 348 calls succeeded.

- **The relation carries the signal; the number mostly restates it.** `same` answers report 0.8 to 0.95, `feature` answers 0.5 to 0.6 (71 of 211 say exactly 0.6), and `related` answers 0.2 to 0.35. A bar of 0.7 on `feature` therefore removes almost every feature grouping, while 0.6 keeps them: feature-level recall falls from 64% to 16%. A level should pick relations, not fine-tune a number.
- **Shuffling barely changes the answers.** There was one distinct answer in 92 of 116 cases.
- **Agreement times confidence ranks best.** For `same` proposals, mean confidence × vote share scored AUROC 0.90, against 0.76 for one sample's confidence. That rests on 31 proposals with 7 wrong, so treat it as a direction, not a measurement.

The resulting levels, scored like section 4.3:

| Rule (prompt C, 3 samples) | Task-level precision | Task-level recall | Feature-level precision (Kairos) | Feature-level recall (Kairos) |
| --- | ---: | ---: | ---: | ---: |
| Kairos today: always a new task | – | 0% | – | 0% |
| FQ default: FQ prompt, self-report ≥ 0.85 | 94% | 33% | 100% | 8% |
| `same`, 2 of 3 votes, confidence ≥ 0.85 | 94% | 31% | 100% | 8% |
| `same`, 2 of 3 votes, confidence ≥ 0.6 | 89% | 51% | 100% | 16% |
| `same` or `feature`, 2 of 3 votes, confidence ≥ 0.6 | 61% | 67% | 84% | 64% |

*Task-level* counts a join as right only if it is the exact task the work ended up in. *Feature-level* also accepts a task of the same feature from section 3. It exists only for the Kairos cases, which explains why the last row looks weak on the first measure and strong on the second.

### 4.6 Limits of this replay

- 101 standalone cases is small. Each figure moves a few points with a handful of cases, so read differences under about 10 points as ties.
- I am the only rater for the section 3 relabels and the feature groups.
- FQ cases use FQ dashboards, which lack creation times for some tasks. Their candidate lists are approximate.
- Only Claude haiku at low effort was tested. FQ's 2026-10-19 eval found Codex luna slower and more eager to match.

## 5. Design goals

From the KAI-152 request:

1. **Bias toward grouping.** A prompt about work an agent already owns should join that agent's task. Separate work on the same product feature should end up together too.
2. **Configurable in Settings** with named levels, not one raw number.
3. **One placement prompt.** Levels change the cut on a confidence score, not the prompt text.
4. **Measured confidence.** The score must come from evidence Kairos checks, not from the model's own number.
5. **Development-plan categories** (modules, phases) are used when the project's development process is enabled.

Two constraints from the existing design shape every option:

- **Decide before the agent starts.** An agent's worktree and branch (`kairos/<task-slug>-<agent-id>`, M9) are tied to its task when it launches. Moving a running agent to another task is not a cheap fix, so the join decision, or the question to the user, must come before provisioning.
- **Open tasks only.** KAI-099 rule P1 keeps closed tasks closed. A follow-up to a resolved task can be *linked* to it and grouped with its feature, but not joined.

## 6. Options

Measured numbers come from the standalone replay cases (section 4); "–" means not measured.

| Option | Join recall | Join precision | Same-feature grouping (Kairos) | Added wait at launch | Model calls per launch | Build size |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Today | 0% | – | 0% | none | 1 (naming) | – |
| A. FQ matcher at 0.85 | 33% | 94% | 8% | about 3.5 s | 1 | small |
| A. FQ matcher at 0.6 | 67% | 82% | 36% | about 3.5 s | 1 | small |
| B. Rubric prompt, `same` at 3 of 3 | 49% | 86% | 12% | about 4.5 s | 3 in parallel | medium |
| C. BM25 alone (top score at least 2× the next) | 45% | 79% | 12% | none | 0 | small |
| D. Development-plan modules | – | – | – | none | 0 extra | medium, plus module data |
| E. Ask when unsure, plus ledger | raises any row; see section 8 | | | user's click | 0 extra | medium (UI) |
| F. Background consolidation | after the fact | | | none | background | large |

```mermaid
quadrantChart
  title Options by build effort and grouping gain, author estimate
  x-axis Low effort --> High effort
  y-axis Small grouping gain --> Large grouping gain
  quadrant-1 Plan it
  quadrant-2 Quick wins
  quadrant-3 Skip
  quadrant-4 Costly
  A low cut: [0.2, 0.55]
  A FQ default: [0.2, 0.2]
  B votes: [0.45, 0.4]
  C BM25 shortlist: [0.25, 0.3]
  D modules: [0.65, 0.75]
  E ask and ledger: [0.55, 0.65]
  F consolidation: [0.85, 0.5]
  Recommended: [0.6, 0.85]
```

### Option A: restore Focus Queue's matcher

Add `taskID`, `confidence` and `reason` back to the placement schema, list the selected project's open tasks, and join when the self-reported confidence clears a Settings slider. Settings gets FQ's `placementConfidenceThreshold` back.

- **For:** smallest change, since FQ's prompt, validator and eval script exist. One call, which can also do the naming.
- **Against:** the number is the weak part (sections 2.3 and 4). The slider has about four positions that do anything (0.6, 0.8, 0.85, 0.9), and nothing in production says whether a setting is right.

### Option B: one rubric prompt, confidence from votes

One prompt asks for up to three related open tasks, each labeled with a *relation*: `same` (continues, fixes, tests or reports on that task's deliverable), `feature` (separate work in the same product feature or module) or `related` (only touches its area). Kairos sends the same prompt K times in parallel (K = 3 by default) and measures confidence as the **vote share**: how many of the K answers name the same task with the same relation. A Settings level picks which relations may join and how many votes they need. The prompt never changes.

- **For:** Kairos measures the confidence; the model's own number is never used. One prompt serves every level. The `feature` relation gives a direct way to group by feature.
- **Against:** K times the tokens of one call (small on haiku; see section 4.4). Latency is that of the slowest of K parallel calls.

### Option C: keyword retrieval first, model second

Rank open tasks by BM25 (a standard keyword-relevance score; no new engine, it fits in a few dozen lines of TypeScript) over each task's title, summary, agent titles and descriptions, and plan.md "What". Send only the top 20 to the model. The same ranking can power instant "Did you mean KAI-123?" suggestions in the New Task sheet while the user types.

- **For:** fewer tokens per call, and suggestions without any model call. In the replay, the right task was always in BM25's top 20.
- **Against:** BM25 alone is not precise enough to join on (section 4). Embeddings would rank better, but plan.md's indexing decision ruled out a vector engine without proven need. Revisit only if top-20 recall drops.

### Option D: feature groups from the development plan

When the project's development process is enabled and has modules, the prompt also names the module the work belongs to, and each candidate task shows its module link from `development.json`. A candidate in the predicted module gets a confidence boost. A new task gets its module link at creation instead of waiting for the development steward's next pass, and the queue can group tasks under module headings. Phases and steps can be shown the same way, but modules are the useful level for "same feature". Projects without a development plan fall back to the model's `feature` relation.

- **For:** this is the most literal form of "general features grouped together", and it reuses data the development steward already keeps.
- **Against:** the Kairos project's module list is incomplete (4 of M1 to M20), so it needs filling from the master plan first. Modules are coarse: M15 covers both supervise panes and terminal appearance.

### Option E: ask when unsure, and log every answer

The New Task sheet shows the best match before launch, for example "Add to KAI-123 · Supervise header bars (3 of 3 votes)", with one click to accept or keep a new task. Confident matches can apply automatically, and gray-zone matches ask. Every decision, the scores behind it and the user's choice go to a placement ledger. That ledger is the measuring hook: it turns each accept or override into a label, and a nightly pass reports precision per level and suggests a cut.

- **For:** the only way to learn real accuracy in production, and the user keeps control at the moment it matters.
- **Against:** UI work. The sheet waits a few seconds for the votes; local BM25 suggestions can fill that wait.

### Option F: background consolidation

The development steward, or a new pass on the same model settings, periodically proposes merging duplicate tasks and linking follow-ups, for the maintainer to approve.

- **For:** no launch delay; it can use a larger model, and it can clean up existing clusters such as the nine in section 3.
- **Against:** it acts after the fact, when agents already hold separate worktrees, and Kairos has no task-merge mutation yet.

## 7. Recommendation

Build **B and C as one pipeline, with E's ask-and-ledger loop**, and add **D** wherever a project's development process is on. Leave F for later; it can clean up the clusters that already exist. Skip A as a separate step: it would add a second prompt and a threshold this design replaces.

```mermaid
flowchart TD
  P["New Task prompt, or session.create<br/>without task_id"] --> D{"Session, --task,<br/>or ticket key?"}
  D -- yes --> J["Join that task (unchanged)"]
  D -- no --> L{"Match level<br/>is Off?"}
  L -- yes --> N0["New task (today's behavior)"]
  L -- no --> R["BM25 shortlist: top 20 open tasks<br/>+ tasks resolved in the last 14 days,<br/>marked closed (link only)<br/>+ module links when the plan is on"]
  R --> V["Placement prompt × 3 in parallel,<br/>candidate order shuffled each time<br/>(relation and confidence per task;<br/>module when the plan is on)"]
  V --> S["Kairos measures:<br/>votes per task and relation,<br/>mean confidence, BM25 rank,<br/>module agreement"]
  S --> B{"Clears the level's<br/>join bar?"}
  B -- yes --> J2["Join: add the agent,<br/>narrow sibling scopes (KAI-104)"]
  B -- "gray zone and<br/>Ask is on" --> A["Sheet asks: Add to KAI-123<br/>or keep a new task?"]
  B -- no --> N["New task, linked to its<br/>module or follow-up task"]
  A --> J2
  A --> N
  J2 & N & A --> G[("Placement ledger:<br/>candidates, votes, decision,<br/>user's choice, later corrections")]
  G --> K["Nightly: precision and recall<br/>per level; suggested bar"]
```

What each part does, and why:

1. **Deterministic rules stay first.** A session, `--task` or ticket key still wins without a model call, as in M8 section 3.6.
2. **BM25 shortlist.** Twenty candidates kept every right task in the replay. A call costs about 1,600 input tokens plus 80 per listed task, so the shortlist caps a call near 3,200 tokens however large the backlog grows; a 92-task list costs about 9,000. It also gives the New Task sheet instant "similar tasks" suggestions while the user types, before any model call.
3. **One placement prompt, three samples.** The prompt is variant C from section 4.5. It replaces today's naming-only call, so title, summary, priority and plan fields come from the same answer: one prompt instead of two. Three parallel samples on haiku add tokens, not wait: about 9,500 input tokens per launch with the shortlist.
4. **Kairos measures the confidence.** The decision uses the vote count per task and relation, the mean confidence of agreeing samples, BM25 rank and module agreement. No single self-reported number decides. A level is a rule over these measurements (section 8), so changing levels never changes the prompt.
5. **Decide before the agent starts.** Matching runs before provisioning, so a join never has to move a worktree. If the user submits before the answer arrives, the sheet shows "Matching… " for the 3 to 5 seconds a call takes.
6. **Ask only in the gray zone.** Under Balanced, asking when the votes split on `same`, or when all three votes say `feature`, asked on 13 of 101 replay launches. The suggestion was right on 9 of those 13.
7. **The ledger is the measuring hook.** Kairos has no such record today; FQ's ledger lacked the runner-up task, which section 2.3 needed. Each decision stores its candidates, votes and outcome. The user's answer to an ask, a "this belongs to KAI-…" correction on a task, and a task cancelled as a duplicate within a day each become a label. A nightly pass reports precision and recall per level from those labels and suggests the bar. The replay in section 4 becomes a regression benchmark, run whenever the prompt or the placement model changes.
8. **Development-plan modules, when enabled.** The prompt also names the module, and module agreement counts as corroboration. A new task gets its module link at creation. The queue can group tasks by module even when they do not join. This needs the Kairos project's module list filled first (M1 to M20; today it has 4).
9. **The joining agent's brief changes too.** A joined agent's first prompt gets a one-line header naming the task and its sibling agents' scopes. The KAI-104 scope labels already exist, so the agent knows it is working beside others from the start.

This is a departure from plan.md's 2026-11-26 placement decision and from M8 section 3.6, which both end at "otherwise create a new task". Building it needs the maintainer's approval (decision 1), and the master plan's M8 section changes in the same commit.

## 8. Settings and levels

One prompt, four levels. Each level is a rule over what Kairos measured (section 7, step 4); the numbers are the replay's (section 4.5).

| Level | Joins an open task when | Task-level precision / recall | Feature-level precision / recall (Kairos) | Ask zone (with Ask on) |
| --- | --- | --- | --- | --- |
| Off | never; today's behavior | – / 0% | – / 0% | none |
| Strict | `same` in at least 2 of 3 samples, confidence ≥ 0.85. About FQ's current default. | 94% / 31% | 100% / 8% | any `same` vote at 0.6 or more, or `feature` in 3 of 3: 25 of 101 asked, 20 suggestions right |
| Balanced | `same` in at least 2 of 3, confidence ≥ 0.6 | 89% / 51% | 100% / 16% | `same` in 1 of 3, or `feature` in 3 of 3: 13 of 101 asked, 9 right |
| **Group by feature** (recommended default) | `same` or `feature` in at least 2 of 3, confidence ≥ 0.6; with the plan on, a `feature` join also needs the module to agree | 61% / 67% | 84% / 64% | either relation in 1 of 3: 10 of 101 asked, 3 right |

Under Group by feature, a join made on `feature` alone shows the target before the agent starts ("Adding to KAI-123 · same feature · Keep separate"), so a wrong grouping costs one click instead of a moved worktree. A joined task can grow into a feature-sized task with several agents, each scoped by KAI-104's narrowed titles and descriptions.

```mermaid
xychart-beta
  title "Join recall by level (bars: exact task; line: same feature, Kairos)"
  x-axis ["Off", "Strict", "Balanced", "Group by feature"]
  y-axis "percent" 0 --> 100
  bar [0, 31, 51, 67]
  line [0, 8, 16, 64]
```

Settings › Harness Configs › Task placement agent would read:

```text
Task placement agent                                        [on]
  Provider  Claude ▾     Model  Default · Haiku ▾     Effort  Default · low ▾

  Match prompts to existing tasks
    ( Off | Strict | Balanced | Group by feature )
    Group by feature: work on the same feature joins that feature's task;
    each agent keeps its own scope.

  Ask before joining when unsure                            [on]
  Use development plan modules                              [on]
    For projects with a development process: tasks in the same module group together.

  ▸ Advanced   Samples per launch  ( 1 | 3 | 5 )
```

Proposed keys in `<support>/settings.json`, following `services/kairosd/src/core-agents/settings.ts`:

| Key | Values | Default |
| --- | --- | --- |
| `placement.match` | `off`, `strict`, `balanced`, `feature` | `feature` (decision 2) |
| `placement.ask` | true or false | true |
| `placement.samples` | 1, 3 or 5 | 3 |
| `placement.modules` | true or false; applies only where the development process is on | true |

New Task's Advanced features gets a one-launch override, as proactive extraction already has: "Match an existing task: Default / Off". A user who knows the work is new can skip both the wait and the question.

## 9. Decisions needed

1. **Add meaning-based matching to placement?** This changes plan.md's 2026-11-26 decision and M8 section 3.6, which end at "otherwise create a new task". Recommended: yes, as section 7 describes; the master plan's M8 section changes in the same commit.
2. **Default level.** Recommended: Group by feature, because the request asks for a bias toward grouping. Balanced is the cautious choice: it joins half of the true continuations and almost never joins the wrong task.
3. **What grouping means.** (a) Same-feature work *joins* the feature's task, so tasks grow to feature size with several scoped agents. (b) Same-feature work gets a *new task filed under the feature or module heading*. (b) needs option D's grouped queue first. Recommended: (a) now, with the before-launch "Keep separate" notice; add (b) when modules are filled in.
4. **Ask when unsure on by default?** It would ask on about one launch in eight (Balanced) to one in ten (Group by feature). Recommended: on.
5. **Fill the Kairos project's module list** (M1 to M20 from the master plan) so module grouping and module agreement have data. Today `development.json` has 4 modules, and 6 of its 150 task links carry one.
6. **Use the same measured confidence for data extraction?** The extraction agent's `task` and `new_task` routing still uses a self-reported 0.85 (`DEFAULT_CONFIDENCE_THRESHOLD`). Recommended: later, after the placement ledger has a few weeks of labels.

## 10. Reproducing this analysis

The scripts, labeled cases and raw answers are in the KAI-152 task folder, `tasks/KAI-152/evidence/matching-replay/` under Kairos's support directory. They stay out of this repository because the cases contain real prompts, following Focus Queue's own eval rule. Every read of `kairos.db` and the FQ files is read-only.

| Step | File | What it does |
| --- | --- | --- |
| Kairos cases | `build.py` | Each agent with a first prompt becomes a case. The first agent of a task is a "new" case with that task hidden. A later agent is a "join" case. Candidates are the project's tasks open at launch time. |
| FQ cases | `build_fq.py` | FQ's `focus_queue_placement_eval.py build` logic plus launch times and time-correct candidates. Seeded sample (seed 152) of 44 join and 16 new cases. |
| Keyword baseline | `lexical.py` | BM25 over candidate title (counted twice) and summary; recall at k. |
| Replay | `run.py` | Variant A is FQ's prompt, 5 samples. Variant B is the rubric prompt, 3 samples. Variant C is the combined prompt with shuffled candidates, 3 samples (`VARIANTS=C`). All run on `claude -p --model haiku --effort low` with no tools, no settings and no saved session, as kairosd's core agents do. |
| Scoring | `analyze.py` | Accuracy, join precision and recall per rule; self-report calibration; AUROC per signal; context-dependent cases listed in `context_ids.txt`. |

Re-running costs 1,276 haiku calls (928 for A and B, 348 for C; about 4,200 input tokens each) and took about 17 minutes at five calls in parallel.

## 11. Decision and measurement, 2026-12-16

The maintainer chose one pick at 0.6, with a slider, and provider fallback. Sections 7 to 9 are the earlier recommendation; this section replaces it.

**Test.** 55 Kairos launches from after the strategies shipped, none used to write a prompt: 42 that needed a new task and 13 follow-ups. One person labeled them before any model ran, so the numbers are small and have one rater.

| Strategy | Calls per launch | New launches put in a wrong task | Follow-ups joined |
| --- | --- | --- | --- |
| One pick, 0.85 (Focus Queue's rule) | 1 | 0 of 42 | 4 of 13 |
| **One pick, 0.6** | 1 | 0 of 42, in four runs | 8 to 9 of 13 |
| Balanced | 3 | 0 of 42 | 7 of 13 |
| Group by feature | 3 | 6 of 42 | 13 of 13 |
| One pick, 0.6, on Codex gpt-6-luna | 1 | 11 of 42 | 11 of 13, 2 in the wrong task |

On the older 116-launch replay, one pick at 0.6 is right on 33 of 40 joins.

**What follows from it.**

- **One pick is the default.** It is as careful as Balanced at a third of the calls.
- **Between 0.3 and 0.6, ask.** 19 of 24 such picks named a useful task, so New Task shows the task and asks.
- **Codex only asks.** It is the fallback when Claude cannot answer, and its confidence does not separate right from wrong.
- **10 tasks in the list, not 20.** The right task was in the first 8 for all 14 held-out cases and in the first 10 for 46 of 49 older ones; the message is 40% shorter.
- **Matching and naming stay separate calls.** One shared call was as accurate, but the launch waited 5.1 s instead of 3.0 s (median) and 7.9 s instead of 4.4 s (95th percentile). Naming already runs after the launch.
- **Deferred work is checked for duplicates.** The extraction agent made KAI-206 to KAI-212, seven tasks for two pieces of work, within three seconds. It now makes these tasks one at a time and skips one whose text matches an open task (80% shared words, the same numbered names).

Copilot is third in the fallback order, but its part is tested only with a scripted model: its monthly quota was used up on 2026-12-16. Scripts and raw answers: task folder `evidence/matching-eval-2026-12-16/`.
