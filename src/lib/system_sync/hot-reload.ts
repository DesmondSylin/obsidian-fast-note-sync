import type { SystemCategory } from "./scanner";

/** What a download altered; without `changed` and `removed` nothing is known about the files. */
export interface ApplyUnit {
    category: SystemCategory;
    unit_key: string;
    changed?: string[];
    removed?: string[];
    /** Altered appearance settings that Obsidian only reads at startup. */
    startupOnly?: boolean;
}
interface Watcher { onConfigFileChange?: unknown; onExternalSettingsChange?: unknown }
/** Undocumented Obsidian members, only tested for presence and never called. */
export interface HotReloadApp {
    vault?: { reloadConfig?: unknown };
    customCss?: { reloadTheme?: unknown };
    hotkeyManager?: Watcher;
    metadataTypeManager?: Watcher;
    internalPlugins?: { getPluginById(id: string): unknown };
    plugins?: { plugins: Record<string, unknown> };
}

const callable = (...members: unknown[]): boolean => members.every(member => typeof member === "function");

/** Whether the running Obsidian picks the change up by itself. Anything uncertain answers false. */
export function hotReloads(app: HotReloadApp, unit: ApplyUnit): boolean {
    const { category, unit_key, changed, removed } = unit;
    if (!changed || !removed || removed.length) return false;
    if (category === "plugins") {
        if (!unit_key.endsWith("#data") || changed.some(file => file !== "data.json")) return false;
        const plugin = app.plugins?.plugins[unit_key.slice(8, -5)] as Watcher | undefined;
        return callable(plugin?.onConfigFileChange, plugin?.onExternalSettingsChange);
    }
    if (category !== "system" && category !== "core") return false;
    switch (unit_key) {
        case "root/app.json": return callable(app.vault?.reloadConfig);
        case "root/appearance.json": return !unit.startupOnly && callable(app.vault?.reloadConfig, app.customCss?.reloadTheme);
        case "root/hotkeys.json": return callable(app.hotkeyManager?.onConfigFileChange);
        case "root/types.json": return callable(app.metadataTypeManager?.onConfigFileChange);
        case "root/core-plugins.json":
        case "root/community-plugins.json": return false;
    }
    const core = app.internalPlugins?.getPluginById(unit_key.slice(5).replace(/\.json$/, "")) as
        (Watcher & { enabled?: boolean; instance?: Watcher }) | null | undefined;
    if (!core) return false;
    // A disabled core plugin reads its file when it is enabled.
    return core.enabled === false || callable(core.onConfigFileChange, core.instance?.onExternalSettingsChange);
}

/** The appearance settings that Obsidian applies only at startup, in a comparable form. */
function startupAppearance(bytes?: Uint8Array): string {
    const value = (bytes ? JSON.parse(new TextDecoder().decode(bytes)) : {}) as { enabledCssSnippets?: string[]; translucency?: boolean };
    return JSON.stringify([[...value.enabledCssSnippets ?? []].sort(), !!value.translucency]);
}
export function changesStartupAppearance(before: Uint8Array | undefined, after: Uint8Array): boolean {
    try { return startupAppearance(before) !== startupAppearance(after); }
    catch { return true; }
}
