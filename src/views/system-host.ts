import type FastSync from "../main";
import { SystemApplier, ReloadQueue, reloadGroups } from "../lib/system_sync/applier";
import { hotReloads, type HotReloadApp } from "../lib/system_sync/hot-reload";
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
                hotReloads: unit => hotReloads(app as HotReloadApp, unit),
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

const RELOAD_NOTICE_MS = 10000;

export class BackgroundHost {
    private notice?: Notice;
    private readonly app: InternalApp;
    readonly host: OperationHost;
    // The queue outlives the notice: the sync page lists whatever is still pending.
    private readonly reload = new ReloadQueue((keys, added) => {
        this.changed();
        const visible = !!this.notice?.containerEl?.isConnected;
        if (!added && keys.length && visible) { this.notice?.setMessage(this.reloadMessage(keys)); return; }
        if (!added && keys.length) return;
        this.notice?.hide();
        // A new notice restarts the countdown, so an added unit gets its full time on screen.
        this.notice = keys.length ? new Notice(this.reloadMessage(keys), RELOAD_NOTICE_MS) : undefined;
    });
    constructor(plugin: FastSync, private readonly changed: () => void) {
        this.app = plugin.app;
        const manual = operationHost(plugin, {
            confirm: async () => "cancel", dependencies: async () => "cancel",
            prompt: async () => ({ plugins: [], reloadApp: false }),
        });
        this.host = { ...manual, apply: async units => {
            // A plugin reloaded since the last check would otherwise hide its next pending change.
            this.reconcile();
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
    get pending(): string[] { return this.reload.keys; }
    reloadApp(): void { this.app.commands?.executeCommandById("app:reload"); }
    async reloadPlugins(): Promise<void> {
        const plugins = this.app.plugins;
        if (!plugins) return;
        try {
            for (const id of reloadGroups(this.pending).plugins) if (plugins.enabledPlugins.has(id)) {
                await plugins.disablePlugin(id);
                await plugins.loadManifests();
                await plugins.enablePlugin(id);
            }
        } finally { this.reconcile(); }
    }
    private reloadMessage(keys: string[]): DocumentFragment {
        const fragment = createFragment(), groups = reloadGroups(keys);
        if (groups.plugins.length) {
            fragment.createDiv({ text: t("reload_plugins_needed") + " " + groups.plugins.join(", ") });
            fragment.createEl("button", { text: t("reload_plugins") }).onclick = event => {
                event.stopPropagation();
                void this.reloadPlugins().catch(() => new Notice(t("reload_needed")));
            };
        }
        if (groups.app.length) {
            fragment.createDiv({ text: t("reload_needed") + " " + groups.app.join(", ") });
            fragment.createEl("button", { text: t("reload_app") }).onclick = () => this.reloadApp();
        }
        return fragment;
    }
    dispose(): void { this.reload.clear(); }
}
