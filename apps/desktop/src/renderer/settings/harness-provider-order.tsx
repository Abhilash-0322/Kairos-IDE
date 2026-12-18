// KAI-152 (the maintainer, 2026-12-16); KAI-301 (2026-12-17): Settings › Harness Configs › Provider order (`models.provider_order`).
// The backup provider chain, best first: when the active provider cannot answer (for example because
// its usage limit is reached), kairosd switches to the next ticked provider (services/kairosd/src/core-agents/fallback.ts
// and services/kairosd/src/qchat/service.ts). Unticked providers are never asked as a fallback; they stay
// listed after the ticked ones.
import { QCHAT_PROVIDER_LABELS, QCHAT_PROVIDERS, type QChatProvider } from "@kairos/domain/qchat";
import type { CoreSettings } from "../api/core-agents.js";
import type { SettingsContext } from "./model.js";
import { SettingsSection } from "./primitives.js";

export const PROVIDER_ORDER_DETAIL = "When a provider cannot answer, for example because its plan is used up, Kairos asks the next one ticked here. Task matching starts at the top core provider. QChat, the Orchestrator watcher, and the other core agents start with the provider chosen in their own section, then follow this list.";

const DEFAULT_ORDER: readonly QChatProvider[] = ["claude", "codex", "copilot"];
/** The model note shown beside each provider in Settings › Provider order. */
const SMALL_MODEL: Readonly<Record<QChatProvider, string>> = {
  claude: "Haiku",
  codex: "GPT-6 Luna",
  copilot: "Claude Haiku 5.5",
  antigravity: "Gemini 4 Neon · QChat",
  kimi: "K3.1 Pro · QChat",
};

export function providerOrder(settings: Partial<CoreSettings> | null | undefined): QChatProvider[] {
  const value = settings?.["models.provider_order"];
  return Array.isArray(value) && value.length > 0 ? value : [...DEFAULT_ORDER];
}

/** The order with `provider` moved one place up or down. */
export function movedProvider(order: readonly QChatProvider[], provider: QChatProvider, by: -1 | 1): QChatProvider[] {
  const from = order.indexOf(provider);
  const to = from + by;
  if (from < 0 || to < 0 || to >= order.length) return [...order];
  const next = [...order];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

export function ProviderOrderSection(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const order = providerOrder(ctx.settings);
  const save = (next: QChatProvider[]) => ctx.change({ "models.provider_order": next });
  return (
    <SettingsSection title="Provider order" detail={PROVIDER_ORDER_DETAIL}>
      <ol className="settings-provider-order" aria-label="Provider order">
        {[...order, ...QCHAT_PROVIDERS.filter((p) => !order.includes(p))].map((provider) => {
          const at = order.indexOf(provider);
          const on = at >= 0;
          const label = QCHAT_PROVIDER_LABELS[provider];
          return (
            <li key={provider} className={on ? "" : "off"}>
              <label>
                <input type="checkbox" aria-label={`Use ${label}`} checked={on} disabled={ctx.disabled || (on && order.length === 1)}
                  onChange={(e) => save(e.target.checked ? [...order, provider] : order.filter((p) => p !== provider))} />
                <span>{on ? `${String(at + 1)}. ` : ""}{label}</span>
                <small>{SMALL_MODEL[provider]}</small>
              </label>
              <button type="button" aria-label={`Move ${label} up`} title="Move up" disabled={ctx.disabled || at < 1} onClick={() => save(movedProvider(order, provider, -1))}>↑</button>
              <button type="button" aria-label={`Move ${label} down`} title="Move down" disabled={ctx.disabled || !on || at === order.length - 1} onClick={() => save(movedProvider(order, provider, 1))}>↓</button>
            </li>
          );
        })}
      </ol>
    </SettingsSection>
  );
}
