// KAI-352: turns the light of Pane highlight › Liquid Metal (liquid-metal.css), once around in five
// minutes. A CSS animation this slow still restyles on every frame, about 5% of the main thread
// while idle; this timer sets two angles on the highlighted elements five times a second. They
// are registered as not inherited, so nothing inside a pane is restyled.
import { glowPrefs } from "./glow-prefs.js";

const TICK_MS = 200;
const TURN_MS = 300_000;
const HOSTS = `.sv-tile.focused, .queue-rail .fq-card.selected, .tm-node.selected, .tm-card.selected, .m-grid-tile.current,
  .settings-page button.on:is(.glow-style-option, .bg-option, .style-option), .glow-preview-pane.focused`;

export function startMetalDrift(): () => void {
  if (typeof document === "undefined") return () => {};
  const media = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  let timer: ReturnType<typeof setInterval> | null = null;
  const tick = () => {
    const turn = ((performance.now() % TURN_MS) / TURN_MS) * 360;
    for (const el of document.querySelectorAll<HTMLElement>(HOSTS)) {
      el.style.setProperty("--fq-metal-a", `${turn.toFixed(2)}deg`);
      el.style.setProperty("--fq-metal-b", `${(-turn).toFixed(2)}deg`);
    }
  };
  const sync = () => {
    const p = glowPrefs.current, on = p.style === "liquid-metal" && p.intensity > 0 && !document.hidden && media?.matches !== true;
    if (on === (timer !== null)) return;
    if (timer !== null) { clearInterval(timer); timer = null; } else { tick(); timer = setInterval(tick, TICK_MS); }
  };
  const stop = glowPrefs.subscribe(sync);
  document.addEventListener("visibilitychange", sync);
  media?.addEventListener("change", sync);
  sync();
  return () => { stop(); document.removeEventListener("visibilitychange", sync); media?.removeEventListener("change", sync); if (timer !== null) clearInterval(timer); };
}
