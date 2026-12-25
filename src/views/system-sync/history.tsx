import * as React from "react";
import type { ComparisonRow } from "../../lib/system_sync/comparison";
import type { SystemVersion } from "../../lib/system_sync/operations";
import { Icon, Segmented, t } from "./components";
import type { FocusRegistry } from "./hooks";
import { formatTime, itemName, part } from "./model";

export interface HistoryVersion extends SystemVersion { created_at: string; client_name: string; replaced_version_id?: number; file_count: number; replacedTime?: string; replacedPruned?: boolean }
export interface HistoryState { unitKey: string; versions: HistoryVersion[]; more: boolean; status: "loading" | "ready" | "error" }
export interface HistoryTab { value: "data" | "program"; unitKey: string; disabled: boolean }

interface Props {
    hint: string; name: string; state: HistoryState; tabs: HistoryTab[] | null; currentId: number | null; restoreDisabled: boolean; busy: boolean; focus: FocusRegistry; backLabel: string;
    onBack: () => void; onTab: (unitKey: string) => void; onRetry: () => void; onMore: () => void; onRestore: (versionId: number, time: string | undefined, trigger: string) => void;
}
export function History({ hint, name, state, tabs, currentId, restoreDisabled, busy, focus, backLabel, onBack, onTab, onRetry, onMore, onRestore }: Props): React.ReactElement {
    const [open, setOpen] = React.useState<number | null>(null);
    const disabled = busy || restoreDisabled;
    const active = tabs?.find(tab => tab.unitKey === state.unitKey)?.value;
    const entry = (version: HistoryVersion): React.ReactElement => {
        const removed = version.event === "delete";
        const pruned = version.replacedPruned || !version.replaced_version_id;
        const key = `version:${version.id}`;
        return <li key={version.id}>
            <button type="button" className="fns-system-version" data-focus={key} ref={focus.ref(key)} disabled={disabled} aria-expanded={removed ? open === version.id : undefined}
                onClick={() => removed ? setOpen(open === version.id ? null : version.id) : onRestore(version.id, version.created_at, key)}>
                <span className="fns-system-grow">
                    <span className="fns-system-version-head"><span className="fns-system-strong">{formatTime(version.created_at)}</span>{version.id === currentId && <span className="fns-system-badge">{t("current_version")}</span>}</span>
                    <small>{[t(version.event), version.client_name, version.file_count ? t("file_count", { n: version.file_count }) : ""].filter(Boolean).join(t("separator"))}</small>
                    {removed && <small>{pruned ? t("pruned") : version.replacedTime ? t("replaced_at", { time: formatTime(version.replacedTime) }) : ""}</small>}
                </span>
                <Icon name={removed ? "chevron-down" : "chevron-right"} />
            </button>
            {removed && open === version.id && <div className="fns-system-version-choices">
                <button type="button" data-focus="restore-previous" ref={focus.ref("restore-previous")} disabled={disabled || pruned} onClick={() => onRestore(version.replaced_version_id!, version.replacedTime, "restore-previous")}>{t("restore_previous")}{pruned ? ` (${t("pruned")})` : ""}</button>
                <button type="button" className="mod-warning" data-focus="delete-local" ref={focus.ref("delete-local")} disabled={disabled} onClick={() => onRestore(version.id, version.created_at, "delete-local")}>{t("delete_local")}</button>
            </div>}
        </li>;
    };
    return <>
        <div className="fns-system-panel-head">
            <button type="button" className="fns-system-icon-button" data-focus="history-back" ref={focus.ref("history-back")} aria-label={backLabel} onClick={onBack}><Icon name="chevron-left" /></button>
            <h2 className="fns-system-grow" tabIndex={-1} data-focus="history-title" ref={focus.ref("history-title")}>{t("history_title", { name })}</h2>
        </div>
        {tabs && active && <Segmented label={t("history")} value={active} focus={focus} focusPrefix="tab" onChange={value => onTab(tabs.find(tab => tab.value === value)!.unitKey)}
            choices={tabs.map(tab => ({ value: tab.value, label: t(tab.value), disabled: tab.disabled }))} />}
        <p className="fns-system-muted">{hint}</p>
        {state.status === "loading" && !state.versions.length && <p role="status">{t("loading")}</p>}
        {state.status === "error" && <p role="alert">{t("history_failed")} <button type="button" onClick={onRetry}>{t("retry")}</button></p>}
        {state.status === "ready" && !state.versions.length && <p>{t("history_empty")}</p>}
        {state.versions.length > 0 && <ul className="fns-system-card">{state.versions.map(entry)}</ul>}
        {state.more && <button type="button" data-focus="more" ref={focus.ref("more")} disabled={busy} onClick={onMore}>{t("more")}</button>}
    </>;
}

export interface BackupTime { status: "loading" | "ready" | "error"; time?: string }
export function DeletedPage({ deleted, backups, times, focus, onOpen, onRetry }: { deleted: ComparisonRow[]; backups: ComparisonRow[]; times: Record<string, BackupTime>; focus: FocusRegistry; onOpen: (row: ComparisonRow) => void; onRetry: (unitKey: string) => void }): React.ReactElement {
    const group = (title: string, rows: ComparisonRow[], when: (row: ComparisonRow) => React.ReactNode, failed: (row: ComparisonRow) => boolean): React.ReactElement | null => !rows.length ? null : <section>
        <h3>{t(title)}</h3>
        <ul className="fns-system-card">{rows.map(row => <li key={row.unit_key}>
            <button type="button" className="fns-system-version" data-focus={`deleted:${row.unit_key}`} ref={focus.ref(`deleted:${row.unit_key}`)} onClick={() => onOpen(row)}>
                <span className="fns-system-grow">
                    <span className="fns-system-strong">{itemName(row)}</span>
                    <small>{t(row.category)}{row.category === "plugins" ? t("separator") + t(part(row)) : ""}</small>
                    <small>{when(row)}</small>
                </span>
                <Icon name="chevron-right" />
            </button>
            {failed(row) && <button type="button" data-focus={`retry:${row.unit_key}`} onClick={() => onRetry(row.unit_key)}>{t("retry")}</button>}
        </li>)}</ul>
    </section>;
    if (!deleted.length && !backups.length) return <p>{t("deleted_empty")}</p>;
    return <>
        <p className="fns-system-muted">{t("deleted_hint")}</p>
        {group("deleted_group", deleted, row => row.remote?.updated_at ? t("deleted_at", { time: formatTime(row.remote.updated_at) }) : t("time_unavailable"), () => false)}
        {group("backup_group", backups, row => {
            const entry = times[row.unit_key];
            if (!entry || entry.status === "loading") return t("loading");
            return entry.status === "ready" ? t("backup_at", { time: formatTime(entry.time!) }) : t("time_unavailable");
        }, row => times[row.unit_key]?.status === "error")}
    </>;
}
