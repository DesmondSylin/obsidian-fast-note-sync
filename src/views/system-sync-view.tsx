import { AutoStore, type AutoUnit } from "../lib/system_sync/auto-state";
import { operationHost } from "./system-host";
import { reloadGroups } from "../lib/system_sync/applier";
import { App, ItemView, Notice, Platform, WorkspaceLeaf } from "obsidian";
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { SystemHashCache } from "../lib/system_sync/hasher";
import { SystemScanner, type SystemCategory } from "../lib/system_sync/scanner";
import { compareUnits, markDesktopOnly, type ComparisonRow, type RemoteUnit } from "../lib/system_sync/comparison";
import { SystemOperations, type OperationPlan } from "../lib/system_sync/operations";
import { getConfigSyncCustomDirs } from "../lib/utils/helpers";
import type FastSync from "../main";
import type { AppWithInternal } from "../lib/utils/types";
import { CategoryList, CategoryNav, Icon, ItemRow, Message, Segmented, t } from "./system-sync/components";
import { ask, askName, type DialogBody, type DialogChoice } from "./system-sync/dialog";
import { DeletedPage, History, type BackupTime, type HistoryState, type HistoryTab, type HistoryVersion } from "./system-sync/history";
import { useFocusRegistry, useWide } from "./system-sync/hooks";
import { ItemPanel } from "./system-sync/item-panel";
import { batch, formatSize, formatTime, groupRows, itemKey, itemName, part, restrictions, type Direction, type Item, type Scope } from "./system-sync/model";
import { ProfileManager, ProfileSwitcher, type Profile } from "./system-sync/profiles";

export const SYSTEM_SYNC_VIEW = "fns-system-sync";
interface InternalApp extends AppWithInternal {
    customCss?: { theme: string; readSnippets(): Promise<void>; setTheme(name: string): Promise<void> | void };
    commands?: { executeCommandById(id: string): void };
}
type Connection = "offline" | "unsupported" | "ready";
/** "idle" means not read yet, so an empty initial value never looks like an empty result. */
type LoadStatus = "idle" | "ready" | "error";
type Screen = { name: "home" } | { name: "category"; category: SystemCategory } | { name: "deleted" } | { name: "manage" };
type Filter = "differences" | "all";
const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

/** One dialog covers the overwrite/delete/restore confirmation and the backup choice. */
async function confirmPlan(app: App, plan: OperationPlan, hint?: string): Promise<"backup" | "continue" | "cancel"> {
    const restore = plan.restore;
    const canBackup = plan.backup.length > 0 && !plan.readOnly;
    const unsaved = plan.backup.length + plan.oversized.length > 0;
    const units = plan.units.join(", ");
    const body: DialogBody[] = [];
    if (restore) body.push({ text: t(plan.deleting.length ? "restore_delete" : "restore_replace", { units }) });
    else body.push({ list: plan.units });
    if (restore && hint && !plan.deleting.length) body.push({ text: hint });
    if (plan.deleting.length) body.push({ text: t("delete_warning"), list: plan.deleting });
    if (plan.backup.length) body.push({ text: t("backup_warning"), list: plan.backup });
    if (plan.oversized.length) body.push({ text: t("oversized_warning", { limit: formatSize(plan.unitMaxSize) }), list: plan.oversized });
    if (canBackup && plan.oversized.length) body.push({ text: t("oversized_partial") });
    const proceed = restore ? (unsaved ? "restore_without_backup" : "restore") : unsaved ? "without_backup" : "continue";
    const choices: DialogChoice[] = [
        ...(canBackup ? [{ label: t(restore ? "backup_restore" : "backup_continue"), style: "primary" as const }] : []),
        { label: t(proceed), style: canBackup ? undefined : plan.deleting.length || unsaved ? "danger" as const : "primary" as const },
        { label: t("cancel") },
    ];
    const title = restore ? t("confirm_restore", { time: restore.time ? formatTime(restore.time) : `#${restore.id}` }) : t("confirm");
    const answer = await ask(app, title, body, choices);
    if (answer < 0 || answer === choices.length - 1) return "cancel";
    return canBackup && answer === 0 ? "backup" : "continue";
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
    async onOpen(): Promise<void> { this.contentEl.addClass("fns-system-view"); this.root = createRoot(this.contentEl); this.root.render(<SystemSyncPanel plugin={this.plugin} />); }
    async onClose(): Promise<void> { this.root?.unmount(); }
}
export function SystemSyncPanel({ plugin }: { plugin: FastSync }): React.ReactElement {
    const client = plugin.websocket.systemSync;
    const app = plugin.app as InternalApp;
    // Authorization and capability negotiation can land in either order, so watch both.
    const subscribe = React.useCallback((notify: () => void) => {
        const unsubscribe = client.subscribe(notify);
        plugin.websocket.addStatusListener(notify);
        return () => { unsubscribe(); plugin.websocket.removeStatusListener(notify); };
    }, [client, plugin]);
    const connection = React.useSyncExternalStore(subscribe, (): Connection => !plugin.websocket.isAuth ? "offline" : client.supported ? "ready" : "unsupported");

    const auto = plugin.systemCoordinator;
    React.useSyncExternalStore(auto?.subscribe ?? (() => () => {}), auto?.snapshot ?? (() => 0));
    const store = auto?.store ?? new AutoStore(app, plugin.settings.api, client.accountId, plugin.settings.vault);
    const storageKey = store.scope;
    const [profiles, setProfiles] = React.useState<Profile[]>([]);
    const [profilesStatus, setProfilesStatus] = React.useState<LoadStatus>("idle");
    const [profile, setProfile] = React.useState<number>(() => store.selected);
    const [rows, setRows] = React.useState<ComparisonRow[]>([]);
    const [rowsStatus, setRowsStatus] = React.useState<LoadStatus>("idle");
    const [loadError, setLoadError] = React.useState("");
    const [screen, setScreen] = React.useState<Screen>({ name: "home" });
    const [filter, setFilter] = React.useState<Filter>("differences");
    const [search, setSearch] = React.useState("");
    const [searching, setSearching] = React.useState(false);
    const [selected, setSelected] = React.useState<string | null>(null);
    const [scopeChoice, setScopeChoice] = React.useState<Scope>("all");
    const [history, setHistory] = React.useState<HistoryState | null>(null);
    const [switcher, setSwitcher] = React.useState(false);
    const [running, setRunning] = React.useState(0);
    const [error, setError] = React.useState("");
    const [reasons, setReasons] = React.useState<Record<string, string>>({});
    const enabled = auto?.profile === profile && client.autoSupported ? auto.units : new Map<string, AutoUnit>();
    const autoKey = (item: Item): string => item.category === "plugins" ? item.key + "#data" : item.key;
    const historyHint = (key: string): string => {
        const state = auto?.profile === profile && client.autoSupported ? auto.units.get(key) : undefined;
        if (!state) return t("history_hint");
        return [t("auto_restore"), plugin.settings.readonlySyncEnabled ? t("readonly_notice") : "",
            plugin.settings.manualSyncEnabled || !["idle", "waiting"].includes(state.phase) ? t("auto_paused") : ""].filter(Boolean).join(" ");
    };
    const [backupTimes, setBackupTimes] = React.useState<Record<string, BackupTime>>({});
    const busy = running > 0;

    const rootRef = React.useRef<HTMLElement>(null);
    const wide = useWide(rootRef);
    const focus = useFocusRegistry(busy);
    const scope = React.useRef({ profile, connection, storageKey });
    if (scope.current.profile !== profile || scope.current.connection !== connection || scope.current.storageKey !== storageKey) scope.current = { profile, connection, storageKey };
    const historyRequest = React.useRef(0);
    const timeRequest = React.useRef(0);
    const historyReturn = React.useRef("history");
    const focusAfterLoad = React.useRef<string[] | null>(null);

    const cache = React.useMemo(() => new SystemHashCache(), []);
    const scanner = React.useMemo(() => new SystemScanner(app.vault.adapter, cache), [app, cache]);
    const host = React.useMemo(() => operationHost(plugin, {
        confirm: plan => confirmPlan(app, plan, plan.restore ? historyHint(plan.units[0]) : undefined),
        async dependencies(missing) {
            const answer = await ask(app, t("dependencies"), [{ list: missing.map(item => `${item.unit_key}${item.available ? "" : ` — ${t("unavailable")}`}`) }],
                [{ label: t("include_dependencies"), style: "primary" }, { label: t("download_anyway") }, { label: t("cancel") }]);
            return answer === 0 ? "include" : answer === 1 ? "continue" : "cancel";
        },
        prompt: async (plugins, reload) => {
                const choices = [...(plugins.length ? ["reload_plugins"] : []), ...(reload ? ["reload_app"] : []), "later"];
                const answer = choices[await ask(app, t("apply"), [{ list: plugins }, ...(reload ? [{ text: t("reload_needed") }] : [])],
                    choices.map(choice => ({ label: t(choice), style: choice === "reload_plugins" ? "primary" as const : undefined })))];
                return { plugins: answer === "reload_plugins" ? plugins : [], reloadApp: answer === "reload_app" };
        },
    }), [app, plugin, profile, auto?.profile, client.autoSupported]);
    host.completed = plugin.systemCoordinator?.completed;
    const operations = React.useMemo(() => new SystemOperations(client, app.vault.adapter, host), [client, app, host]);

    const clearContent = (): void => { historyRequest.current++; setRows([]); setRowsStatus("idle"); setSelected(null); setHistory(null); setLoadError(""); };
    const refresh = React.useCallback(async (selectedProfile: number, recalculate = false) => {
        const currentScope = scope.current;
        const stale = (): boolean => scope.current !== currentScope;
        const failed = (cause: unknown, setStatus: typeof setRowsStatus): never => {
            if (!stale()) { setStatus(status => status === "ready" ? status : "error"); setLoadError(errorText(cause)); }
            throw cause;
        };
        if (recalculate) cache.clear();
        auto?.reconcileReloads();
        setLoadError("");
        const response = await client.request("SysProfileList").catch((cause: unknown) => failed(cause, setProfilesStatus));
        if (stale()) return;
        const items = (response.profiles ?? []) as unknown as Profile[]; setProfiles(items); setProfilesStatus("ready");
        if (client.autoSupported && auto) {
            const validated = store.validate(items);
            if (validated !== selectedProfile) { setProfile(validated); clearContent(); return; }
        }
        if (!items.some(item => item.id === selectedProfile)) {
            setProfile(0); store.select(0); clearContent();
            if (selectedProfile) setError(t("select_profile"));
            return;
        }
        const compare = async (): Promise<ComparisonRow[]> => {
            const remote = await client.request("SysUnitList", { profile_id: selectedProfile, include_deleted: true });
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
            const blocked: Record<string, string> = {};
            for (const item of groupRows(compared).overview.flatMap(group => group.all)) {
                const key = autoKey(item);
                const row = item.rows.find(r => r.unit_key === key);
                if (!client.autoSupported) blocked[key] = "unsupported_title";
                else if (row?.writeBlocked) blocked[key] = "auto_path";
                else if (row?.tooLarge || (row?.remote?.size ?? 0) > client.unitMaxSize) blocked[key] = "auto_size";
                else if (item.category === "plugins") {
                    const program = item.rows.find(r => r.unit_key.endsWith("#program"))?.local;
                    if (!["main.js", "manifest.json"].every(name => program?.files.some(f => f.rel_path === name))) blocked[key] = "auto_install";
                    else try {
                        const raw = await app.vault.adapter.readBinary(app.vault.configDir + "/" + item.key + "/manifest.json");
                        const manifest = JSON.parse(new TextDecoder().decode(raw)) as { id: string; isDesktopOnly?: boolean };
                        if (manifest.id !== item.name) blocked[key] = "auto_install";
                        else if (Platform.isMobile && manifest.isDesktopOnly) blocked[key] = "reason_desktop";
                    } catch { blocked[key] = "auto_install"; }
                }
            }
            if (!stale()) setReasons(blocked);
            return compared;
        };
        const compared = await compare().catch((cause: unknown) => failed(cause, setRowsStatus));
        if (stale()) return;
        setRows(compared); setRowsStatus("ready");
    }, [cache, client, app, plugin, scanner, storageKey]);
    const run = async (work: () => Promise<void>): Promise<void> => {
        const started = scope.current;
        setRunning(n => n + 1); setError("");
        try { await work(); }
        catch (cause) { if (scope.current === started) setError(errorText(cause)); new Notice(errorText(cause)); }
        finally { setRunning(n => n - 1); }
    };
    React.useEffect(() => {
        clearContent();
        if (connection === "ready") void run(() => refresh(profile)).finally(() => {
            if (focusAfterLoad.current) { focus.request(...focusAfterLoad.current); focusAfterLoad.current = null; }
        });
        else { setProfiles([]); setProfilesStatus("idle"); setSwitcher(false); setError(""); }
    }, [profile, connection, storageKey]);

    React.useEffect(() => {
        if (auto && connection === "ready" && client.autoSupported && auto.profile !== profile && auto.profile === store.selected) setProfile(auto.profile);
    }, [auto?.profile, storageKey, connection]);
    React.useEffect(() => {
        if (auto?.completedRevision && profile && profile === auto.profile) void refresh(profile, true).catch(() => {});
    }, [auto?.completedRevision]);
    const groups = React.useMemo(() => groupRows(rows), [rows]);
    const readOnly = host.readOnly();
    const category: SystemCategory | null = screen.name === "category" ? screen.category : screen.name === "home" && wide ? "plugins" : null;
    const group = category ? groups.overview.find(entry => entry.category === category)! : null;
    const listed = group ? (filter === "differences" ? group.differences : group.all) : [];
    const visible = listed.filter(item => item.name.toLowerCase().includes(search.toLowerCase()));
    const selectedItem = groups.overview.flatMap(entry => entry.all).find(item => item.key === selected) ?? null;
    const historyRow = history ? rows.find(row => row.unit_key === history.unitKey) : undefined;
    React.useEffect(() => {
        if (rowsStatus !== "ready") return;
        if (selected && !selectedItem) setSelected(null);
        if (history && !historyRow) setHistory(null);
    }, [rows]);

    const loadBackupTime = async (unitKey: string): Promise<void> => {
        const started = scope.current, generation = timeRequest.current;
        const record = (entry: BackupTime): void => { if (scope.current === started && timeRequest.current === generation) setBackupTimes(old => ({ ...old, [unitKey]: entry })); };
        record({ status: "loading" });
        try {
            const response = await client.request("SysHistoryList", { profile_id: profile, unit_key: unitKey, before_id: 0, limit: 1 });
            const time = (response.versions as HistoryVersion[] | undefined)?.[0]?.created_at;
            record(time ? { status: "ready", time } : { status: "error" });
        } catch { record({ status: "error" }); }
    };
    // Unit timestamps do not change on backup, so backup-only units ask for their newest version.
    React.useEffect(() => {
        if (screen.name !== "deleted" || connection !== "ready") return;
        timeRequest.current++;
        setBackupTimes({});
        for (const row of groups.backups) void loadBackupTime(row.unit_key);
    }, [screen.name, groups]);

    const loadHistory = async (unitKey: string, previous: HistoryState | null): Promise<void> => {
        const request = ++historyRequest.current, started = scope.current;
        const stale = (): boolean => historyRequest.current !== request || scope.current !== started;
        const older = previous?.versions ?? [], hadMore = previous?.more ?? false;
        setHistory({ unitKey, versions: older, more: hadMore, status: "loading" });
        try {
            const response = await client.request("SysHistoryList", { profile_id: profile, unit_key: unitKey, before_id: older.at(-1)?.id ?? 0, limit: 50 });
            const versions = (response.versions ?? []) as unknown as HistoryVersion[];
            for (const version of versions) if (version.event === "delete" && version.replaced_version_id) {
                try {
                    const manifest = await client.request("SysUnitManifest", { version_id: version.replaced_version_id });
                    version.replacedTime = (manifest.version as { created_at?: string } | undefined)?.created_at;
                    version.replacedPruned = false;
                } catch (cause) { if (cause instanceof Error && cause.message.includes("record not found")) version.replacedPruned = true; else throw cause; }
            }
            if (!stale()) setHistory({ unitKey, versions: [...older, ...versions], more: versions.length === 50, status: "ready" });
        } catch (cause) {
            if (stale()) return;
            setHistory({ unitKey, versions: older, more: hadMore, status: "error" });
            throw cause;
        }
    };
    const openHistory = (unitKey: string, returnTo: string): void => {
        historyReturn.current = returnTo;
        void run(() => loadHistory(unitKey, null));
        focus.request("history-title");
    };
    const closeHistory = (): void => { historyRequest.current++; setHistory(null); };

    const perform = (trigger: string, chosen: ComparisonRow[], direction: Direction, options: { batch?: boolean; versionId?: number; versionTime?: string } = {}): void => {
        void run(async () => {
            const started = scope.current;
            try {
                await operations.execute(profile, chosen, direction, { ...options, allRows: rows });
            } catch (error) {
                if (!(error instanceof Error) || error.message !== "unstable") throw error;
                if (scope.current === started) await refresh(profile, true);
                throw new Error(t("download_changed"));
            }
            if (scope.current === started) await refresh(profile, true);
        })
            .finally(() => focus.request(trigger, "panel-title", "history-title", "title"));
    };
    const recalculate = (): void => { void run(() => refresh(profile, true)).finally(() => focus.request("recalculate", "title")); };

    const chooseProfile = (id: number): void => {
        setSwitcher(false);
        if (id === profile) { focus.request("switcher", "title"); return; }
        // The switcher stays disabled while the next profile loads; restore focus after that.
        focusAfterLoad.current = ["switcher", "title"];
        const select = (): void => { setProfile(id); setSearch(""); clearContent(); };
        if (auto && client.autoSupported) void run(async () => { await auto.select(id); select(); });
        else { store.select(id); select(); }
    };
    const saveName = async (action: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | string> => {
        try { return await client.request(action, payload); }
        catch (cause) {
            if (cause instanceof Error && cause.message === "system_profile_name_exists") return t("profile_name_exists");
            throw cause;
        }
    };
    const createProfile = (trigger: string): void => {
        setSwitcher(false);
        void run(() => askName(app, {
            title: t("create_profile"), hint: t("create_profile_hint"), label: t("profile_name"), initial: "", submitLabel: t("create"), cancelLabel: t("cancel"),
            async submit(name) {
                const response = await saveName("SysProfileCreate", { name });
                if (typeof response === "string") return response;
                const created = response.profile as Profile;
                setProfiles(old => [...old, created]);
                chooseProfile(created.id);
                return null;
            },
        })).finally(() => focus.request(trigger, "title"));
    };
    const renameProfile = (target: Profile): void => {
        void run(() => askName(app, {
            title: t("rename_profile"), label: t("profile_name"), initial: target.name, submitLabel: t("rename"), cancelLabel: t("cancel"),
            async submit(name) {
                const response = await saveName("SysProfileRename", { profile_id: target.id, name });
                if (typeof response === "string") return response;
                await refresh(profile);
                return null;
            },
        })).finally(() => focus.request(`rename:${target.id}`, "title"));
    };
    const deleteProfile = (target: Profile): void => {
        void run(async () => {
            const answer = await ask(app, t("delete_profile_title", { name: target.name }), [{ text: t("delete_profile_warning") }],
                [{ label: t("delete_profile"), style: "danger" }, { label: t("cancel") }]);
            if (answer !== 0) return;
            await client.request("SysProfileDelete", { profile_id: target.id });
            await refresh(profile);
        }).finally(() => focus.request(`delete:${target.id}`, "title"));
    };

    const show = (next: Screen, focusKey = "title"): void => {
        setScreen(next); setFilter("differences"); setSearch(""); setSearching(false); setSelected(null); closeHistory(); setSwitcher(false);
        // The wide navigation stays on screen, so keyboard focus stays where it is.
        if (!wide) focus.request(focusKey, "title");
    };
    const openCategory = (next: SystemCategory): void => show({ name: "category", category: next });
    const goHome = (from: string): void => show({ name: "home" }, from);
    // Remembering the category keeps the list behind the panel when the pane narrows.
    const openItem = (key: string): void => { setScreen({ name: "category", category: category! }); setSelected(key); setScopeChoice("all"); closeHistory(); focus.request("panel-title"); };
    const toggleSearch = (): void => {
        setSearch("");
        if (searching && category) { setSearching(false); return; }
        if (!category) openCategory("plugins");
        setSearching(true); focus.request("search");
    };
    const closePanel = (): void => {
        const key = selected;
        setSelected(null);
        focus.request(`row:${key}`, "title");
    };
    const toggleAutoSync = (item: Item): void => {
        const key = autoKey(item);
        if (!auto) return;
        if (enabled.has(key)) { auto.off(key); return; }
        if (busy || reasons[key]) return;
        void run(() => auto.enable(key, async () => {
            const choices: Direction[] = readOnly ? ["download"] : ["upload", "download"];
            const answer = await ask(app, t("auto_first"), [{ text: key }], [
                ...choices.map(value => ({ label: t("auto_" + value) })), { label: t("cancel") },
            ]);
            return choices[answer];
        })).finally(() => focus.request("auto:" + item.key, "title"));
    };
    const reloads = auto?.reloads ?? [];
    const pendingReload = reloadGroups(reloads);
    const status = (item: Item): string => {
        const unit = enabled.get(autoKey(item));
        return [item.rows.some(row => reloads.includes(row.unit_key)) ? t("reload_pending") : "", item.category === "plugins" ? t("auto_data") : "", unit ?
            t("auto_" + (plugin.settings.manualSyncEnabled ? "paused" : ["upload", "download"].includes(unit.phase) ? "transfer" : unit.reason ?? unit.phase)) : ""].filter(Boolean).join(" · ");
    };
    const escape = (handler: () => void) => (event: React.KeyboardEvent): void => {
        if (event.key !== "Escape") return;
        event.preventDefault(); event.stopPropagation(); handler();
    };

    const current = profiles.find(item => item.id === profile);
    const loaded = connection === "ready" && profilesStatus === "ready";
    const content = loaded && profiles.length > 0 && profile > 0 && rowsStatus === "ready";
    const managing = loaded && profiles.length > 0 && screen.name === "manage";
    const retryLoad = (): void => { void run(() => refresh(profile, true)).finally(() => focus.request("retry", "title")); };

    const switcherButton = loaded && profiles.length > 0 && <button type="button" className="fns-system-switcher" data-focus="switcher" ref={focus.ref("switcher")} disabled={busy}
        aria-label={current ? t("switch_profile_label", { name: current.name }) : t("switch_profile")} aria-haspopup="dialog" onClick={() => { setSwitcher(true); focus.request(`choose:${profile}`, "switcher-title"); }}>
        <span className="fns-system-muted">{t("profile")}</span><span className="fns-system-grow">{current?.name ?? t("select_profile")}</span><Icon name="chevron-down" />
    </button>;

    const statusMessage = (): React.ReactElement | null => {
        if (connection === "offline") return <Message title={t("offline_title")} hint={t("offline_hint")} />;
        if (connection === "unsupported") return <Message title={t("unsupported_title")} hint={t("unsupported")} />;
        if (profilesStatus === "idle") return <p role="status">{t("loading")}</p>;
        if (profilesStatus === "error") return <Message title={t("load_failed_title")} hint={t("load_failed_hint")} detail={loadError}>
            <button type="button" data-focus="retry" disabled={busy} onClick={retryLoad}>{t("retry")}</button>
        </Message>;
        if (!profiles.length) return <Message title={t("empty_profiles_title")} hint={t("empty_profiles")}>
            <button type="button" className="mod-cta" data-focus="create" ref={focus.ref("create")} disabled={busy || readOnly} onClick={() => createProfile("create")}>{t("create_profile")}</button>
        </Message>;
        if (screen.name === "manage") return null;
        if (!profile) return <Message title={t("no_selection_title")} hint={t("no_selection_hint")} />;
        if (rowsStatus === "idle") return <p role="status">{t("comparing")}</p>;
        if (rowsStatus === "error") return <Message title={t("load_failed_title")} hint={t("load_failed_hint")} detail={loadError}>
            <button type="button" data-focus="retry" disabled={busy} onClick={retryLoad}>{t("recompare")}</button>
        </Message>;
        return null;
    };

    const batchButtons = group && <>
        {(["download", "upload"] as const).map(direction => {
            const { count } = batch(visible, direction);
            const key = `batch:${direction}`;
            return <button type="button" key={direction} data-focus={key} ref={focus.ref(key)} disabled={busy || !count || (direction === "upload" && readOnly)}
                onClick={() => perform(key, visible.flatMap(item => item.rows), direction, { batch: true })}>
                <Icon name={direction === "upload" ? "arrow-up" : "arrow-down"} /><span>{t(`${direction}_count`, { n: count })}</span>
            </button>;
        })}
    </>;
    const categoryView = group && <>
        {(!wide || searching || !!search) && <div className="fns-system-search">
            <Icon name="search" />
            <input type="search" data-focus="search" ref={focus.ref("search")} aria-label={t("search")} placeholder={t("search")} value={search} onChange={event => setSearch(event.target.value)} />
        </div>}
        <Segmented<Filter> label={t("view_label")} value={filter} onChange={setFilter} focus={focus} focusPrefix="filter" choices={[
            { value: "differences", label: t("view_differences", { n: group.differences.length }) },
            { value: "all", label: t("view_all", { n: group.all.length }) },
        ]} />
        {visible.length > 0 ? <div>
            <p className="fns-system-muted fns-system-caption">{t("auto_sync")}</p>
            <ul className="fns-system-list">{visible.map(item => <ItemRow key={item.key} item={item} name={item.name} unitMaxSize={client.unitMaxSize} focus={focus}
                checked={enabled.has(autoKey(item))} autoStatus={status(item)} autoReason={reasons[autoKey(item)] ? t(reasons[autoKey(item)]) : ""} selected={wide && item.key === selected}
                onToggle={() => toggleAutoSync(item)} onOpen={() => openItem(item.key)} />)}</ul>
        </div> : search ? <Message title={t("search_empty", { query: search })}>
            <button type="button" data-focus="clear-search" onClick={() => { setSearch(""); focus.request("search", "title"); }}>{t("clear_search")}</button>
        </Message> : !group.all.length ? <Message title={t("category_empty")} /> : <Message title={t("category_equal_title", { category: t(group.category) })} hint={t("category_equal_hint")}>
            <button type="button" data-focus="show-all" onClick={() => { setFilter("all"); focus.request("filter:all"); }}>{t("view_all_action", { n: group.all.length })}</button>
        </Message>}
    </>;
    const deletedView = <DeletedPage deleted={groups.deleted} backups={groups.backups} times={backupTimes} focus={focus}
        onOpen={row => openHistory(row.unit_key, `deleted:${row.unit_key}`)} onRetry={unitKey => void loadBackupTime(unitKey)} />;
    const manageView = <ProfileManager profiles={profiles} current={profile} readOnly={readOnly} busy={busy} focus={focus}
        onCreate={() => createProfile("create")} onRename={renameProfile} onDelete={deleteProfile} />;

    const historyView = history && historyRow && <History hint={historyHint(historyRow.unit_key)} key={history.unitKey} name={itemName(historyRow)} state={history} focus={focus} busy={busy}
        tabs={historyRow.category === "plugins" ? (["data", "program"] as const).map((value): HistoryTab => {
            const unitKey = `${itemKey(historyRow)}#${value}`;
            return { value, unitKey, disabled: !rows.some(row => row.unit_key === unitKey && row.remote?.id) };
        }) : null}
        currentId={historyRow.remote?.current_version_id ?? null} restoreDisabled={restrictions([historyRow]).restore}
        backLabel={selectedItem ? t("back_to", { name: selectedItem.name }) : t("back")}
        onBack={() => { closeHistory(); focus.request(historyReturn.current, "panel-title", "title"); }}
        onTab={unitKey => void run(() => loadHistory(unitKey, null))}
        onRetry={() => void run(() => loadHistory(history.unitKey, history.versions.length ? history : null))}
        onMore={() => void run(() => loadHistory(history.unitKey, history))}
        onRestore={(versionId, versionTime, trigger) => perform(trigger, [historyRow], "download", { versionId, versionTime })} />;

    const panel = selectedItem && <ItemPanel item={selectedItem} name={selectedItem.name} scope={scopeChoice} onScope={setScopeChoice} busy={busy} readOnly={readOnly} unitMaxSize={client.unitMaxSize} focus={focus}
        hasHistory={rows.some(row => itemKey(row) === selectedItem.key && !!row.remote?.id)}
        onUpload={chosen => perform("upload", chosen, "upload")} onDownload={chosen => perform("download", chosen, "download")}
        onHistory={() => {
            const units = rows.filter(row => itemKey(row) === selectedItem.key && !!row.remote?.id);
            const target = units.find(row => part(row) === (scopeChoice === "program" ? "program" : "data")) ?? units[0];
            if (target) openHistory(target.unit_key, "history");
        }}
        onClose={wide ? undefined : closePanel} />;

    const [later, setLater] = React.useState("");
    const decisions = [...enabled].filter(([, u]) => ["switch", "conflict", "first", "backup", "incomplete", "blocked", "missing", "failed"].includes(u.phase));
    const decisionKey = JSON.stringify([profile, decisions.map(([key, u]) => [key, u.phase, u.seen])]);
    const banners = connection === "ready" && <>
        {decisions.length > 0 && <button type="button" data-focus="auto-later" onClick={() => setLater(later === decisionKey ? "" : decisionKey)}>
            {later === decisionKey ? t("auto_review") : t("later")} ({decisions.length})
        </button>}
        {auto && later !== decisionKey && decisions.length > 0 && <div className="fns-system-decisions">
        {decisions.some(([, u]) => u.phase === "switch") && <p>{t("auto_switch")}</p>}
        {decisions.map(([key, unit]) => {
            const pair = unit.seen;
            const backup = unit.phase === "backup";
            const choose = (direction: Direction, save?: boolean): void => {
                if (pair) void run(() => auto.resolve(key, pair, direction, save));
            };
            return <div key={key} className="fns-system-banner">
                <strong>{key} · {t("auto_" + (unit.reason ?? unit.phase))}</strong>
                {pair && ["switch", "conflict", "first"].includes(unit.phase) && <>
                    {pair.local && <button disabled={busy || readOnly} data-focus={"keep:" + key} onClick={() => choose("upload")}>{t("auto_upload")}</button>}
                    {pair.remote && <button disabled={busy} data-focus={"take:" + key} onClick={() => choose("download")}>{t("auto_download")}</button>}
                </>}
                {backup && <>
                    {!readOnly && <button disabled={busy} data-focus={"backup:" + key} onClick={() => choose("download", true)}>{t("backup_continue")}</button>}
                    <button disabled={busy} data-focus={"skip:" + key} onClick={() => choose("download", false)}>{t("without_backup")}</button>
                </>}
                <button data-focus={"off:" + key} onClick={() => auto.off(key)}>{t("auto_off")}</button>
            </div>;
        })}
        </div>}
        {auto && reloads.length > 0 && <div className="fns-system-decisions"><div className="fns-system-banner">
            <strong>{t("reload_pending")}</strong>
            {pendingReload.plugins.length > 0 && <>
                <span>{t("reload_plugins_needed")} {pendingReload.plugins.join(", ")}</span>
                <button type="button" data-focus="reload-plugins" ref={focus.ref("reload-plugins")} disabled={busy} onClick={() => void run(() => auto.reloadPlugins()).finally(() => focus.request("reload-plugins", "title"))}>{t("reload_plugins")}</button>
            </>}
            {pendingReload.app.length > 0 && <>
                <span>{t("reload_needed")} {pendingReload.app.join(", ")}</span>
                <button type="button" data-focus="reload-app" ref={focus.ref("reload-app")} disabled={busy} onClick={() => auto.reloadApp()}>{t("reload_app")}</button>
            </>}
        </div></div>}
        {readOnly && <p className="fns-system-banner">{t("readonly_notice")}</p>}
        {busy && rowsStatus === "ready" && <p className="fns-system-banner" role="status">{t("processing")}</p>}
        {error && <p className="fns-system-banner is-error" role="alert">{error}</p>}
    </>;
    const heading = (text: string): React.ReactElement => <h2 className="fns-system-grow" tabIndex={-1} data-focus="title" ref={focus.ref("title")}>{text}</h2>;
    const overlay = switcher || (!wide && !!panel && !history && screen.name !== "deleted");
    // React 18 does not type `inert`; it keeps the covered page out of the tab order.
    const covered = { inert: overlay ? "" : undefined } as React.HTMLAttributes<HTMLDivElement>;

    const wideLayout = (): React.ReactElement => <>
        <header className="fns-system-header">
            <h2 tabIndex={-1} data-focus="title" ref={focus.ref("title")}>{t("title")}</h2>
            {switcherButton}
            <span className="fns-system-grow" />
            {content && <>
                <button type="button" className="fns-system-icon-button" data-focus="search-toggle" ref={focus.ref("search-toggle")} aria-label={t("search")} aria-pressed={searching} onClick={toggleSearch}><Icon name="search" /></button>
                <button type="button" className="fns-system-icon-button" data-focus="recalculate" ref={focus.ref("recalculate")} aria-label={t("recalculate")} disabled={busy} onClick={recalculate}><Icon name="refresh-cw" /></button>
            </>}
        </header>
        {banners}
        {!content && !managing ? <div className="fns-system-body">{statusMessage()}</div> : <div className="fns-system-columns">
            {content ? <CategoryNav overview={groups.overview} current={screen.name === "deleted" ? "deleted" : category} deletedCount={groups.deleted.length + groups.backups.length}
                onOpen={openCategory} onDeleted={() => show({ name: "deleted" })} /> : <div />}
            <div className="fns-system-main">
                {screen.name === "manage" ? <><h3>{t("manage_profiles")}</h3>{manageView}</> : screen.name === "deleted" ? <><h3>{t("deleted_title")}</h3>{deletedView}</> : group && <>
                    <div className="fns-system-main-head"><h3 className="fns-system-grow">{t(group.category)}</h3>{batchButtons}</div>
                    {categoryView}
                </>}
            </div>
            {content && screen.name !== "manage" ? <aside className="fns-system-aside" aria-label={history && historyRow ? t("history_title", { name: itemName(historyRow) }) : selectedItem ? t("details_label", { name: selectedItem.name }) : t("actions_label")}
                onKeyDown={escape(() => focus.request(selected ? `row:${selected}` : historyReturn.current, "title"))}>
                {historyView || panel || <p className="fns-system-muted">{t("select_item")}</p>}
            </aside> : <div />}
        </div>}
    </>;
    const narrowLayout = (): React.ReactElement => {
        if (historyView) return <div className="fns-system-body">{banners}{historyView}</div>;
        const sub = screen.name === "manage" && managing ? { title: t("manage_profiles"), from: "entry:manage" }
            : content && screen.name === "deleted" ? { title: t("deleted_title"), from: "entry:deleted" }
                : content && group ? { title: t(group.category), from: `category:${group.category}` } : null;
        const total = groups.overview.reduce((n, entry) => n + entry.all.length, 0);
        const same = groups.overview.every(entry => !entry.differences.length);
        return <>
            <header className="fns-system-header">
                {sub && <button type="button" className="fns-system-icon-button" data-focus="back" ref={focus.ref("back")} aria-label={t("back")} onClick={() => goHome(sub.from)}><Icon name="chevron-left" /></button>}
                {heading(sub?.title ?? t("title"))}
            </header>
            <div className="fns-system-body">
                {banners}
                {managing ? manageView : !content ? <>{switcherButton}{statusMessage()}</> : screen.name === "deleted" ? deletedView : group ? categoryView : <>
                    {switcherButton}
                    {same && <p className="fns-system-all-equal">{t("all_equal", { n: total })}</p>}
                    <CategoryList overview={groups.overview} focus={focus} onOpen={openCategory} />
                    <ul className="fns-system-card">
                        <li><button type="button" data-focus="entry:deleted" ref={focus.ref("entry:deleted")} onClick={() => show({ name: "deleted" })}><Icon name="archive-restore" /><span className="fns-system-grow">{t("deleted_title")}</span><span className="fns-system-muted">{t("entry_count", { n: groups.deleted.length + groups.backups.length })}</span><Icon name="chevron-right" /></button></li>
                        <li><button type="button" data-focus="entry:manage" ref={focus.ref("entry:manage")} onClick={() => show({ name: "manage" })}><Icon name="settings-2" /><span className="fns-system-grow">{t("manage_profiles")}</span><span className="fns-system-muted">{t("profile_count", { n: profiles.length })}</span><Icon name="chevron-right" /></button></li>
                        <li><button type="button" data-focus="recalculate" ref={focus.ref("recalculate")} disabled={busy} onClick={recalculate}><Icon name="refresh-cw" /><span className="fns-system-grow">{t("recalculate")}</span></button></li>
                    </ul>
                </>}
            </div>
            {content && group && <footer className="fns-system-footer">{batchButtons}</footer>}
        </>;
    };

    return <section ref={rootRef} className={`fns-system-sync${wide ? " is-wide" : ""}`} aria-busy={busy}>
        <div className="fns-system-page" {...covered}>{wide ? wideLayout() : narrowLayout()}</div>
        {!wide && panel && !history && screen.name !== "deleted" && <div className="fns-system-backdrop" onClick={event => { if (event.target === event.currentTarget) closePanel(); }}>
            <div className="fns-system-sheet" role="dialog" aria-modal="true" aria-label={t("details_label", { name: selectedItem.name })} onKeyDown={escape(closePanel)}>{panel}</div>
        </div>}
        {switcher && <ProfileSwitcher profiles={profiles} current={profile} readOnly={readOnly} busy={busy} focus={focus}
            onChoose={chooseProfile}
            onCreate={() => createProfile("switcher")}
            onManage={() => { show({ name: "manage" }); }}
            onClose={() => { setSwitcher(false); focus.request("switcher", "title"); }} />}
    </section>;
}
