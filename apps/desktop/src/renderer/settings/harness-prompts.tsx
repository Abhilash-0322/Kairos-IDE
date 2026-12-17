// Read-only build-owned prompts. Runtime and Settings share Kairos's domain exports, so this
// reader needs no project selection, daemon request, writable document, or legacy FQ files.
import { useState } from "react";
import { BUILT_IN_PROMPTS, builtInPlanningGuideline, builtInPromptDocument, type BuiltInPrompt } from "@kairos/domain/builtin-prompts";
import { MarkdownView } from "../viewers/MarkdownView.js";
import { SettingCaption, SettingRow, SettingsSection } from "./primitives.js";

export const BUILT_IN_PROMPTS_DETAIL = "Build-owned Kairos instructions for task placement, extraction, development, contracts, canvas feedback, and planning. Open a prompt to read its instructions and when it runs. Runtime fields use placeholders. Focus Queue workflows without a Kairos equivalent are marked below.";

export function BuiltInPromptReader(props: { prompt: BuiltInPrompt }) {
  const { prompt } = props;
  const guideline = builtInPlanningGuideline(prompt.id);
  return (
    <div className="settings-prompt-reader" role="region" aria-label={prompt.title}>
      <MarkdownView source={builtInPromptDocument(prompt)} documentPath={prompt.fileName} />
      {guideline !== null ? (
        <details className="settings-prompt-guideline">
          <summary>Full planning guideline</summary>
          <MarkdownView source={guideline} documentPath={prompt.fileName} />
        </details>
      ) : null}
    </div>
  );
}

export function BuiltInPromptsSection() {
  const [opened, setOpened] = useState<string | null>(null);
  return (
    <SettingsSection title="Built-in agent prompts" detail={BUILT_IN_PROMPTS_DETAIL}>
      {BUILT_IN_PROMPTS.map((prompt) => (
        <div key={prompt.id}>
          <SettingRow label={prompt.title} detail={<>{prompt.delivery}{!prompt.available ? <strong> Not available in Kairos.</strong> : null}</>}>
            <button type="button" aria-label={`${opened === prompt.id ? "Close" : "Open"} ${prompt.title.toLowerCase()}`}
              aria-expanded={opened === prompt.id} aria-controls={`builtin-${prompt.id}`}
              onClick={() => setOpened(opened === prompt.id ? null : prompt.id)}>{opened === prompt.id ? "Close" : "Open"}</button>
          </SettingRow>
          <div id={`builtin-${prompt.id}`}>
            {opened === prompt.id ? <BuiltInPromptReader prompt={prompt} /> : null}
          </div>
        </div>
      ))}
      <SettingCaption>Project contracts above belong to the selected Kairos project. Built-in prompts come from this Kairos build and are read-only.</SettingCaption>
    </SettingsSection>
  );
}
