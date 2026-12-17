// KAI-152 (the maintainer, 2026-12-16): Settings › Harness Configs › Provider order (`models.provider_order`).
// The providers Kairos's own small model calls may use, best first: when one cannot answer, kairosd
// asks the next (services/kairosd/src/core-agents/fallback.ts). Unticked providers are never asked as a
// fallback; they stay listed after the ticked ones.
import type { CoreProvider, CoreSettings } from "../api/core-agents.js";
import { CORE_PROVIDER_LABEL } from "./harness-core-agents.js";
import type { SettingsContext } from "./model.js";
import { SettingsSection } from "./primitives.js";

export const PROVIDER_ORDER_DETAIL = "When a provider cannot answer, for example because its plan is used up, Kairos asks the next one ticked here. Task matching starts at the top. The other core agents start with the provider chosen in their own section, then follow this list.";

const ALL: readonly CoreProvider[] = ["claude", "codex", "copilot"];
/** kairosd's FALLBACK_MODELS, by the names Settings shows. */
const SMALL_MODEL: Readonly<Record<CoreProvider, string>> = { claude: "Haiku", codex: "GPT-6 Luna", copilot: "Claude Haiku 5.5" };

export function providerOrder(settings: Partial<CoreSettings> | null | undefined): CoreProvider[] {
  const value = settings?.["models.provider_order"];
  return Array.isArray(value) && value.length > 0 ? value : [...ALL];
}

/** The order with `provider` moved one place up or down. */
export function movedProvider(order: readonly CoreProvider[], provider: CoreProvider, by: -1 | 1): CoreProvider[] {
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
  const save = (next: CoreProvider[]) => ctx.change({ "models.provider_order": next });
  return (
    <SettingsSection title="Provider order" detail={PROVIDER_ORDER_DETAIL}>
      <ol className="settings-provider-order" aria-label="Provider order">
        {[...order, ...ALL.filter((p) => !order.includes(p))].map((provider) => {
          const at = order.indexOf(provider);
          const on = at >= 0;
          const label = CORE_PROVIDER_LABEL[provider];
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
