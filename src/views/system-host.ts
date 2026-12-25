import type FastSync from "../main";
import { SystemApplier, ReloadQueue } from "../lib/system_sync/applier";
import { getConfigSyncCustomDirs, parseRules } from "../lib/utils/helpers";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import type { AppWithInternal } from "../lib/utils/types";
import { Platform, Notice } from "obsidian";
import type { ApplyChoice } from "../lib/system_sync/applier";
import type { OperationHost } from "../lib/system_sync/operations";
import { t } from "./system-sync/components";
interface InternalApp extends AppWithInternal {
    customCss?: { theme: string; readSnippets(): Promise<void>; setTheme(name: string): Promise<void> | void };
    commands?: { executeCommandById(id: string): void };
}

export function operationHost(plugin: FastSync, dialogs: Pick<OperationHost, "confirm" | "dependencies"> & {
    prompt(plugins: string[], reload: boolean): Promise<ApplyChoice>;
}): OperationHost {
    const app = plugin.app as InternalApp;
    return ({
        clientName: () => { const name = plugin.localStorageManager.getMetadata("clientName"); return typeof name === "string" ? name : ""; }, configDir: () => app.vault.configDir, otherDirs: () => getConfigSyncCustomDirs(plugin), readOnly: () => plugin.settings.readonlySyncEnabled, mobile: () => Platform.isMobile,
        enabledPlugins: () => { if (!app.plugins) throw new Error(t("reload_needed")); return app.plugins.enabledPlugins; },
        async disablePlugin(id) { if (!app.plugins) throw new Error(t("reload_needed")); await app.plugins.disablePlugin(id); },
        async addOtherDir(path) { const rules = parseRules(plugin.settings.configSyncOtherDirs); if (!rules.some(rule => rule.pattern === path)) { rules.push({ pattern: path, caseSensitive: true }); plugin.settings.configSyncOtherDirs = JSON.stringify(rules); await plugin.saveSettings(); } },
        manualGuard: profile => plugin.systemCoordinator?.manualGuard(profile),
        confirm: dialogs.confirm, dependencies: dialogs.dependencies,
        async apply(units) {
            const applier = new SystemApplier({
                currentTheme: () => app.customCss?.theme ?? "", enabledPlugins: () => app.plugins?.enabledPlugins ?? new Set(),
                readSnippets: async () => { if (!app.customCss) throw new Error("Unavailable"); await app.customCss.readSnippets(); },
                setTheme: async name => { if (!app.customCss) throw new Error("Unavailable"); await app.customCss.setTheme(name); },
                disablePlugin: async id => { if (!app.plugins) throw new Error("Unavailable"); await app.plugins.disablePlugin(id); },
                enablePlugin: async id => { if (!app.plugins) throw new Error("Unavailable"); await app.plugins.loadManifests(); await app.plugins.enablePlugin(id); },
                reloadApp: () => { if (!app.commands) throw new Error(t("reload_needed")); app.commands.executeCommandById("app:reload"); },
            }, (ids, reload) => dialogs.prompt(ids, reload));
            await applier.apply(units);
        },
        log(action, unit, cause) { SyncLogManager.getInstance().addLog(action === "upload" ? "send" : "receive", `System ${action}`, cause ? (cause instanceof Error ? cause.message : JSON.stringify(cause)) : t("success"), cause ? "error" : "success", unit); },
    });
}

export class BackgroundHost {
    private notice?: Notice;
    private readonly app: InternalApp;
    readonly host: OperationHost;
    private readonly reload = new ReloadQueue((keys, added) => {
        if (!keys.length) { this.notice?.hide(); this.notice = undefined; return; }
        if (!this.notice?.containerEl?.isConnected && !added) return;
        const fragment = createFragment();
        fragment.createDiv({ text: t("reload_needed") + " " + keys.join(", ") });
        if (keys.some(key => key.startsWith("plugins/"))) {
            fragment.createEl("button", { text: t("reload_plugins") }).onclick = event => {
                event.stopPropagation();
                void this.reloadPlugins(keys).catch(() => new Notice(t("reload_needed")));
            };
        }
        fragment.createEl("button", { text: t("reload_app") }).onclick = () => this.app.commands?.executeCommandById("app:reload");
        if (this.notice?.containerEl?.isConnected) this.notice.setMessage(fragment);
        else this.notice = new Notice(fragment, 0);
    });
    constructor(plugin: FastSync) {
        this.app = plugin.app;
        const manual = operationHost(plugin, {
            confirm: async () => "cancel", dependencies: async () => "cancel",
            prompt: async () => ({ plugins: [], reloadApp: false }),
        });
        this.host = { ...manual, apply: async units => {
            for (const unit of units) {
                const host = operationHost(plugin, {
                    confirm: async () => "cancel", dependencies: async () => "cancel",
                    prompt: async (ids, reload) => {
                        if (reload || ids.length) this.reload.add(unit.unit_key, this.app.plugins?.plugins[ids[0]]);
                        return { plugins: [], reloadApp: false };
                    },
                });
                await host.apply([unit]);
            }
        } };
    }
    reconcile(): void {
        const plugins = this.app.plugins;
        if (plugins) this.reload.reconcile(plugins.enabledPlugins, plugins.plugins);
    }
    private async reloadPlugins(keys: string[]): Promise<void> {
        const plugins = this.app.plugins;
        if (!plugins) return;
        for (const key of keys) if (key.startsWith("plugins/")) {
            const id = key.slice(8).split("#")[0];
            if (plugins.enabledPlugins.has(id)) {
                await plugins.disablePlugin(id);
                await plugins.loadManifests();
                await plugins.enablePlugin(id);
            }
        }
        this.reconcile();
    }
    dispose(): void { this.reload.clear(); }
}
