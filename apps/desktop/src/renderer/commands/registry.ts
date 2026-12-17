// KAI-091 lane 10: the Kairos command registry (M14 focus rules, decision B). Every app
// command is one entry: an id, a title, an optional reserved shortcut, an enabled
// predicate over the current focus context, and run. The palette lists entries; the
// keyboard router runs the one whose shortcut matches, and only when it is enabled, so a
// disabled shortcut falls through to whatever has focus (a terminal, an editor).
import { RESERVED_SHORTCUTS, matches, sameShortcut, type KeyInput, type Platform, type Shortcut } from "./keyboard.js";

export type CommandSpec<C> = {
  id: string;
  title: string;
  /** A palette group label, such as "View" or "Task". */
  group?: string;
  /** Extra words the palette matches, such as "layout" for a mode switch. */
  keywords?: string;
  /** Must be RESERVED_SHORTCUTS[id] when present; see keyboard.ts. */
  shortcut?: Shortcut;
  enabled?: (ctx: C) => boolean;
  run: (ctx: C) => void;
};

export class CommandRegistry<C> {
  private readonly commands = new Map<string, CommandSpec<C>>();

  /** Adds a command; returns its unregister. Throws on a duplicate id or an unreserved shortcut. */
  register(spec: CommandSpec<C>): () => void {
    if (this.commands.has(spec.id)) throw new Error(`command ${spec.id} is already registered`);
    if (spec.shortcut !== undefined) {
      const reserved = RESERVED_SHORTCUTS[spec.id];
      if (reserved === undefined || !sameShortcut(reserved, spec.shortcut)) {
        throw new Error(`command ${spec.id} binds a shortcut outside the reserved set (commands/README.md)`);
      }
    }
    this.commands.set(spec.id, spec);
    return () => { if (this.commands.get(spec.id) === spec) this.commands.delete(spec.id); };
  }

  get(id: string): CommandSpec<C> | undefined { return this.commands.get(id); }

  /** Every command, in registration order. */
  list(): CommandSpec<C>[] { return [...this.commands.values()]; }

  isEnabled(id: string, ctx: C): boolean {
    const spec = this.commands.get(id);
    return spec !== undefined && (spec.enabled?.(ctx) ?? true);
  }

  /** Runs an enabled command; false when it is unknown or disabled. */
  run(id: string, ctx: C): boolean {
    const spec = this.commands.get(id);
    if (spec === undefined || !(spec.enabled?.(ctx) ?? true)) return false;
    spec.run(ctx);
    return true;
  }

  /**
   * The keyboard contract: the enabled command whose reserved shortcut this keydown is,
   * or null, in which case the key belongs to the focused element and nothing may stop it.
   */
  forKey(input: KeyInput, ctx: C, platform: Platform): CommandSpec<C> | null {
    const spec = this.matchKey(input, platform);
    return spec !== null && (spec.enabled?.(ctx) ?? true) ? spec : null;
  }

  /** The command whose reserved shortcut this keydown is, enabled or not; cheap, reads no context. */
  matchKey(input: KeyInput, platform: Platform): CommandSpec<C> | null {
    for (const spec of this.commands.values()) {
      if (spec.shortcut !== undefined && matches(input, spec.shortcut, platform)) return spec;
    }
    return null;
  }
}
