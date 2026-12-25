import type { SystemCategory } from "./scanner";
export interface ApplyUnit { category: SystemCategory; unit_key: string }
export interface ApplyHost {
    currentTheme(): string;
    enabledPlugins(): Set<string>;
    readSnippets(): Promise<void> | void;
    setTheme(name: string): Promise<void> | void;
    disablePlugin(id: string): Promise<void> | void;
    enablePlugin(id: string): Promise<void> | void;
    reloadApp(): void;
}
export interface ApplyChoice { reloadApp: boolean; plugins: string[] }
export class SystemApplier {
    constructor(private readonly host: ApplyHost, private readonly prompt: (plugins: string[], appReload: boolean) => Promise<ApplyChoice>) {}
    async apply(units: ApplyUnit[]): Promise<void> {
        let reload = units.some(unit => unit.category === "system" || unit.category === "core");
        const plugins = new Set<string>();
        try {
            if (units.some(unit => unit.category === "snippets")) await this.host.readSnippets();
            if (units.some(unit => unit.category === "themes" && unit.unit_key === `themes/${this.host.currentTheme()}`)) await this.host.setTheme(this.host.currentTheme());
            const enabled = this.host.enabledPlugins();
            for (const unit of units) if (unit.category === "plugins") {
                const id = unit.unit_key.slice(8).split("#")[0];
                if (id && enabled.has(id)) plugins.add(id);
            }
        } catch { reload = true; }
        if (!reload && !plugins.size) return;
        const choice = await this.prompt([...plugins], reload);
        if (choice.reloadApp) { this.host.reloadApp(); return; }
        try {
            for (const id of choice.plugins) if (plugins.has(id)) { await this.host.disablePlugin(id); await this.host.enablePlugin(id); }
        } catch {
            const fallback = await this.prompt([], true);
            if (fallback.reloadApp) this.host.reloadApp();
        }
    }
}

export class ReloadQueue {
    private readonly items = new Map<string, unknown>();
    constructor(private readonly render: (keys: string[], added: boolean) => void) {}
    add(key: string, instance?: unknown): void {
        if (this.items.has(key)) return;
        this.items.set(key, instance);
        this.render([...this.items.keys()], true);
    }
    reconcile(enabled: Set<string>, instances: Record<string, unknown>): void {
        const before = this.items.size;
        for (const [key, previous] of this.items) {
            if (!key.startsWith("plugins/")) continue;
            const id = key.slice(8).split("#")[0];
            if (!enabled.has(id) || !instances[id] || instances[id] !== previous) this.items.delete(key);
        }
        if (before !== this.items.size) this.render([...this.items.keys()], false);
    }
    clear(): void { this.items.clear(); this.render([], false); }
}
