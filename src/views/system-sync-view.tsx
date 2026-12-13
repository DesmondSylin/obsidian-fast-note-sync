import { App, ItemView, Modal, Notice, Platform, WorkspaceLeaf } from "obsidian";
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { SystemHashCache } from "../lib/system_sync/hasher";
import { SystemScanner, type SystemCategory } from "../lib/system_sync/scanner";
import { compareUnits, pluginParentState, markDesktopOnly, type ComparisonRow, type RemoteUnit } from "../lib/system_sync/comparison";
import { SystemOperations, type OperationHost, type SystemVersion } from "../lib/system_sync/operations";
import { SystemApplier } from "../lib/system_sync/applier";
import { getConfigSyncCustomDirs, parseRules } from "../lib/utils/helpers";
import { SyncLogManager } from "../lib/sync/sync_log_manager";
import type { AppWithInternal } from "../lib/utils/types";

export const SYSTEM_SYNC_VIEW = "fns-system-sync";
const t = (key: string): string => $(`system_sync.${key}` as Parameters<typeof $>[0]);
interface Profile { id: number; name: string }
interface HistoryVersion extends SystemVersion { created_at: string; client_name: string; replaced_version_id?: number; file_count: number; replacedPruned?: boolean }
interface InternalApp extends AppWithInternal {
    customCss?: { theme: string; readSnippets(): Promise<void>; setTheme(name: string): Promise<void> | void };
    commands?: { executeCommandById(id: string): void };
}
function ask(app: App, title: string, detail: string[], choices: string[], input?: string): Promise<{ index: number; value: string }> {
    return new Promise(resolve => {
        class Dialog extends Modal {
            answered = false;
            onOpen(): void {
                this.titleEl.setText(title);
                for (const text of detail) this.contentEl.createEl("p", { text });
                const field = input === undefined ? null : this.contentEl.createEl("input", { type: "text", value: input });
                if (field) { field.setAttribute("aria-label", title); field.focus(); }
                const actions = this.contentEl.createDiv({ cls: "fns-system-actions" });
                choices.forEach((label, index) => actions.createEl("button", { text: label }).addEventListener("click", () => { this.answered = true; resolve({ index, value: field?.value.trim() ?? "" }); this.close(); }));
            }
            onClose(): void { if (!this.answered) resolve({ index: -1, value: "" }); this.contentEl.empty(); }
        }
        new Dialog(app).open();
    });
}
export async function openSystemSync(plugin: FastSync): Promise<void> {
    if (!plugin.websocket.systemSync.supported) return;
    const existing = plugin.app.workspace.getLeavesOfType(SYSTEM_SYNC_VIEW)[0];
    const leaf = existing ?? plugin.app.workspace.getLeaf("tab");
    if (!existing) await leaf.setViewState({ type: SYSTEM_SYNC_VIEW, active: true });
    await plugin.app.workspace.revealLeaf(leaf);
}
export class SystemSyncView extends ItemView {
    private root: Root | null = null;
    constructor(leaf: WorkspaceLeaf, private readonly plugin: FastSync) { super(leaf); }
    getViewType(): string { return SYSTEM_SYNC_VIEW; }
    getDisplayText(): string { return t("title"); }
    getIcon(): string { return "folder-sync"; }
    async onOpen(): Promise<void> { this.root = createRoot(this.contentEl); this.root.render(<SystemSyncPanel plugin={this.plugin} />); }
    async onClose(): Promise<void> { this.root?.unmount(); }
}
export function SystemSyncPanel({ plugin }: { plugin: FastSync }): React.ReactElement {
    const client = plugin.websocket.systemSync;
    const supported = React.useSyncExternalStore(client.subscribe, client.getSupported);
    const app = plugin.app as InternalApp;
    const [profiles, setProfiles] = React.useState<Profile[]>([]);
    const storageKey = `fns-system-profile:${plugin.settings.api}:${plugin.settings.vault}`;
    const [profile, setProfile] = React.useState<number>(() => Number(app.loadLocalStorage(storageKey)) || 0);
    const [rows, setRows] = React.useState<ComparisonRow[]>([]);
    const [category, setCategory] = React.useState<SystemCategory>("plugins");
    const [search, setSearch] = React.useState("");
    const [deleted, setDeleted] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [expanded, setExpanded] = React.useState(new Set<string>());
    const [history, setHistory] = React.useState<{ profileId: number; row: ComparisonRow; versions: HistoryVersion[]; more: boolean } | null>(null);
    const scope = React.useRef({ profile, supported, storageKey });
    if (scope.current.profile !== profile || scope.current.supported !== supported || scope.current.storageKey !== storageKey) scope.current = { profile, supported, storageKey };
    const cache = React.useMemo(() => new SystemHashCache(), []);
    const scanner = React.useMemo(() => new SystemScanner(app.vault.adapter, cache), [app, cache]);
    const host = React.useMemo<OperationHost>(() => ({
        clientName: () => { const name = plugin.localStorageManager.getMetadata("clientName"); return typeof name === "string" ? name : ""; }, configDir: () => app.vault.configDir, otherDirs: () => getConfigSyncCustomDirs(plugin), readOnly: () => plugin.settings.readonlySyncEnabled, mobile: () => Platform.isMobile,
        enabledPlugins: () => { if (!app.plugins) throw new Error(t("reload_needed")); return app.plugins.enabledPlugins; },
        async disablePlugin(id) { if (!app.plugins) throw new Error(t("reload_needed")); await app.plugins.disablePlugin(id); },
        async addOtherDir(path) { const rules = parseRules(plugin.settings.configSyncOtherDirs); if (!rules.some(rule => rule.pattern === path)) { rules.push({ pattern: path, caseSensitive: true }); plugin.settings.configSyncOtherDirs = JSON.stringify(rules); await plugin.saveSettings(); } },
        async confirm(plan) {
            const canBackup = plan.backup.length > 0 && !plan.readOnly;
            const labels = canBackup ? [t("backup_continue"), t("without_backup"), t("cancel")] : [t(plan.backup.length ? "without_backup" : "continue"), t("cancel")];
            const answer = await ask(app, t("confirm"), [plan.units.join(", "), ...(plan.deleting.length ? [t("delete_warning") + ": " + plan.deleting.join(", ")] : []), ...(plan.backup.length ? [t("backup_warning") + ": " + plan.backup.join(", ")] : [])], labels);
            return answer.index < 0 || answer.index === labels.length - 1 ? "cancel" : canBackup && answer.index === 0 ? "backup" : "continue";
        },
        async dependencies(missing) {
            const answer = await ask(app, t("dependencies"), missing.map(item => `${item.unit_key}${item.available ? "" : ` — ${t("unavailable")}`}`), [t("include_dependencies"), t("download_anyway"), t("cancel")]);
            return answer.index === 0 ? "include" : answer.index === 1 ? "continue" : "cancel";
        },
        async apply(units) {
            const applier = new SystemApplier({
                currentTheme: () => app.customCss?.theme ?? "", enabledPlugins: () => app.plugins?.enabledPlugins ?? new Set(),
                readSnippets: async () => { if (!app.customCss) throw new Error("Unavailable"); await app.customCss.readSnippets(); },
                setTheme: async name => { if (!app.customCss) throw new Error("Unavailable"); await app.customCss.setTheme(name); },
                disablePlugin: async id => { if (!app.plugins) throw new Error("Unavailable"); await app.plugins.disablePlugin(id); },
                enablePlugin: async id => { if (!app.plugins) throw new Error("Unavailable"); await app.plugins.loadManifests(); await app.plugins.enablePlugin(id); },
                reloadApp: () => { if (!app.commands) throw new Error(t("reload_needed")); app.commands.executeCommandById("app:reload"); },
            }, async (plugins, reload) => {
                const answer = await ask(app, t("apply"), [...plugins, ...(reload ? [t("reload_needed")] : [])], [...(plugins.length ? [t("reload_plugins")] : []), t("reload_app"), t("later")]);
                return { plugins: plugins.length && answer.index === 0 ? plugins : [], reloadApp: answer.index === (plugins.length ? 1 : 0) };
            });
            await applier.apply(units);
        },
        log(action, unit, cause) { SyncLogManager.getInstance().addLog(action === "upload" ? "send" : "receive", `System ${action}`, cause ? (cause instanceof Error ? cause.message : JSON.stringify(cause)) : t("success"), cause ? "error" : "success", unit); },
    }), [app, plugin]);
    const operations = React.useMemo(() => new SystemOperations(client, app.vault.adapter, host), [client, app, host]);
    const refresh = React.useCallback(async (selected = profile, recalculate = false) => {
        const currentScope = scope.current;
        if (recalculate) cache.clear();
        const response = await client.request("SysProfileList");
        if (scope.current !== currentScope) return;
        const items = (response.profiles ?? []) as unknown as Profile[]; setProfiles(items);
        if (!items.some(item => item.id === selected)) { setProfile(0); app.saveLocalStorage(storageKey, null); setRows([]); setHistory(null); if (selected) setError(t("select_profile")); return; }
        const remote = await client.request("SysUnitList", { profile_id: selected, include_deleted: true });
        const compared = compareUnits(await scanner.scan(app.vault.configDir, getConfigSyncCustomDirs(plugin)), (remote.units ?? []) as unknown as RemoteUnit[], app.vault.configDir, client.unitMaxSize, true);
        // Inspect remote manifests without writing; data and program children share the restriction.
        const desktopKeys: string[] = [];
        if (Platform.isMobile) for (const row of compared.filter(r => r.category === "plugins" && r.unit_key.endsWith("#program"))) {
            let bytes: Uint8Array | undefined;
            if (row.remote?.event === "upload" && row.remote.current_version_id) {
                const manifest = await client.request("SysUnitManifest", { version_id: row.remote.current_version_id });
                const file = (manifest.files as { rel_path: string; blob_hash: string; size: number }[]).find(f => f.rel_path === "manifest.json");
                if (file) bytes = await client.downloadBlob(row.remote.current_version_id, file.blob_hash, file.size);
            } else if (row.local) {
                const path = `${app.vault.configDir}/${row.unit_key.split("#")[0]}/manifest.json`;
                if (await app.vault.adapter.exists(path)) bytes = new Uint8Array(await app.vault.adapter.readBinary(path));
            }
            if (bytes && (JSON.parse(new TextDecoder().decode(bytes)) as { isDesktopOnly?: boolean }).isDesktopOnly) desktopKeys.push(row.unit_key);
        }
        markDesktopOnly(compared, desktopKeys, Platform.isMobile);
        if (scope.current !== currentScope) return;
        setRows(compared);
        setHistory(old => old ? { ...old, row: compared.find(row => row.unit_key === old.row.unit_key) ?? { ...old.row, local: undefined } } : null);
    }, [profile, cache, client, app, plugin, scanner, storageKey]);
    const run = async (work: () => Promise<void>): Promise<void> => { setBusy(true); setError(""); try { await work(); } catch (cause) { setError(String(cause)); new Notice(String(cause)); } finally { setBusy(false); } };
    React.useEffect(() => {
        setHistory(null);
        if (supported) void run(() => refresh());
        else { setRows([]); setProfiles([]); setError(""); }
    }, [profile, supported, storageKey]);
    const chooseProfile = (id: number): void => { setProfile(id); app.saveLocalStorage(storageKey, id); setHistory(null); };
    const manageProfile = async (action: "create" | "rename" | "delete"): Promise<void> => {
        const current = profiles.find(p => p.id === profile);
        const answer = await ask(app, t(action + "_profile"), action === "delete" ? [current?.name ?? "", t("delete_profile_warning")] : [], [t("confirm"), t("cancel")], action === "delete" ? undefined : action === "rename" ? current?.name ?? "" : "");
        if (answer.index !== 0 || (action !== "delete" && !answer.value)) return;
        let response: Record<string, unknown>;
        try {
            response = await client.request(action === "create" ? "SysProfileCreate" : action === "rename" ? "SysProfileRename" : "SysProfileDelete", { profile_id: profile, name: answer.value });
        } catch (cause) {
            if (cause instanceof Error && cause.message === "system_profile_name_exists") throw new Error(t("profile_name_exists"));
            throw cause;
        }
        if (action === "create") { const created = response.profile as Profile; chooseProfile(created.id); await refresh(created.id); }
        else await refresh();
    };
    const visible = rows.filter(row => row.category === category && row.unit_key.toLowerCase().includes(search.toLowerCase()) && (deleted || row.state !== "history-only"));
    const perform = async (selected: ComparisonRow[], direction: "upload" | "download", batch = false, versionId?: number): Promise<void> => {
        await operations.execute(profile, selected, direction, { batch, versionId, allRows: rows }); await refresh(profile, true);
    };
    const loadHistory = async (row: ComparisonRow, append = false): Promise<void> => {
        const currentScope = scope.current;
        const response = await client.request("SysHistoryList", { profile_id: profile, unit_key: row.unit_key, before_id: append ? history?.versions.at(-1)?.id : 0, limit: 50 });
        const versions = (response.versions ?? []) as unknown as HistoryVersion[];
        for (const version of versions) if (version.event === "delete" && version.replaced_version_id) {
            try { await client.request("SysUnitManifest", { version_id: version.replaced_version_id }); version.replacedPruned = false; }
            catch (cause) { if (cause instanceof Error && cause.message.includes("record not found")) version.replacedPruned = true; else throw cause; }
        }
        if (scope.current !== currentScope) return;
        setHistory({ profileId: profile, row, versions: [...(append ? history?.versions ?? [] : []), ...versions], more: versions.length === 50 });
    };
    const renderRow = (group: ComparisonRow[], parent = false): React.ReactElement => {
        const row = group[0], key = parent ? row.unit_key.split("#")[0] : row.unit_key;
        const state = parent ? pluginParentState(group) : row.state;
        const reason = group.find(r => r.writeBlocked)?.writeBlocked;
        const desktop = group.some(r => r.desktopOnly);
        const localTime = Math.max(...group.map(r => r.local?.mtime ?? 0));
        const remoteTime = Math.max(...group.map(r => r.remote?.event === "upload" ? Date.parse(r.remote.updated_at) || 0 : 0));
        return <div className="fns-system-row" key={key} role="row">
            <div role="cell">{parent && <button aria-label={t("expand")} aria-expanded={expanded.has(key)} onClick={() => setExpanded(old => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next; })}>{expanded.has(key) ? "−" : "+"}</button>} {key}<small>{t(reason ?? (desktop ? "desktop_only" : group.some(r => r.tooLarge) ? "too_large" : state))}</small></div>
            <time role="cell">{localTime ? new Date(localTime).toLocaleString() : ""}</time>
            <div role="cell" className="fns-system-actions"><button disabled={busy || !profile || host.readOnly() || !!reason || group.some(r => r.tooLarge) || state === "equal" || state === "history-only"} onClick={() => void run(() => perform(group, "upload"))}>{t(state === "remote-only" ? "delete_remote" : "upload")}</button><button disabled={busy || !profile || !!reason || desktop || state === "equal" || state === "history-only"} onClick={() => void run(() => perform(group, "download"))}>{t(state === "local-only" ? "delete_local" : "download")}</button></div>
            <time role="cell">{remoteTime ? new Date(remoteTime).toLocaleString() : ""}</time>
            <div role="cell">{!parent && <button disabled={busy || !row.remote} onClick={() => void run(() => loadHistory(row))}>{t("history")}</button>}</div>
        </div>;
    };
    const rendered: React.ReactElement[] = [];
    const seen = new Set<string>();
    for (const row of visible) {
        if (category !== "plugins") { rendered.push(renderRow([row])); continue; }
        const key = row.unit_key.split("#")[0]; if (seen.has(key)) continue; seen.add(key);
        const children = visible.filter(r => r.unit_key.split("#")[0] === key); rendered.push(renderRow(children, true));
        if (expanded.has(key)) for (const child of children) rendered.push(renderRow([child]));
    }
    if (!supported) return <p>{t("unsupported")}</p>;
    return <section className="fns-system-sync" aria-busy={busy}>
        <h2>{t("title")}</h2>
        <div className="fns-system-actions"><select aria-label={t("profile")} disabled={busy} value={profile} onChange={event => chooseProfile(Number(event.target.value))}><option value={0}>{t("select_profile")}</option>{profiles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>{(["create", "rename", "delete"] as const).map(action => <button key={action} disabled={busy || host.readOnly() || (action !== "create" && !profile)} onClick={() => void run(() => manageProfile(action))}>{t(action + "_profile")}</button>)}</div>
        {error && <p role="alert">{error}</p>}
        {!profiles.length && <p>{t("empty_profiles")}</p>}
        {profile > 0 && <><div className="fns-system-actions">{(["plugins", "themes", "snippets", "system", "core", "other"] as SystemCategory[]).map(item => <button aria-pressed={category === item} key={item} onClick={() => setCategory(item)}>{t(item)}</button>)}</div>
            <div className="fns-system-actions"><input aria-label={t("search")} placeholder={t("search")} value={search} onChange={event => setSearch(event.target.value)} /><label><input type="checkbox" checked={deleted} onChange={event => setDeleted(event.target.checked)} />{t("show_deleted")}</label><button disabled={busy} onClick={() => void run(() => refresh(profile, true))}>{t("recalculate")}</button><button disabled={busy || host.readOnly()} onClick={() => void run(() => perform(visible, "upload", true))}>{t("upload_all")}</button><button disabled={busy} onClick={() => void run(() => perform(visible, "download", true))}>{t("download_all")}</button></div>
            <div role="table" aria-label={t("title")}><div className="fns-system-row fns-system-heading" role="row">{["name", "local_time", "actions", "remote_time", "history"].map(key => <strong role="columnheader" key={key}>{t(key)}</strong>)}</div>{rendered.length ? rendered : <p>{t("empty_units")}</p>}</div></>}
        {profile > 0 && history?.profileId === profile && <section className="fns-system-history" aria-label={t("history")}><h3>{history.row.unit_key} — {t("history")}</h3><button onClick={() => setHistory(null)}>{t("close")}</button>{history.versions.map(version => <div key={version.id}><p>{new Date(version.created_at).toLocaleString()} · {version.client_name} · {t(version.event)} · #{version.id}</p>{version.event === "delete" && <p>{t("replaced_version")}: {version.replaced_version_id ?? "—"} {version.replacedPruned ? t("pruned") : version.replaced_version_id && <button disabled={busy || !!history.row.writeBlocked || history.row.desktopOnly} onClick={() => void run(() => perform([history.row], "download", false, version.replaced_version_id))}>{t("restore")}</button>}</p>}<button disabled={busy || !!history.row.writeBlocked || history.row.desktopOnly} onClick={() => void run(() => perform([history.row], "download", false, version.id))}>{t("restore")}</button></div>)}{history.more && <button disabled={busy} onClick={() => void run(() => loadHistory(history.row, true))}>{t("more")}</button>}</section>}
    </section>;
}
