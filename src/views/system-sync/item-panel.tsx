import * as React from "react";
import type { ComparisonRow } from "../../lib/system_sync/comparison";
import { Icon, Segmented, t } from "./components";
import type { FocusRegistry } from "./hooks";
import { blockedReason, formatSize, formatTime, restrictions, rowsState, scopeRows, scopes, summarize, type Item, type Scope } from "./model";

interface Props {
    item: Item; name: string; scope: Scope; busy: boolean; readOnly: boolean; unitMaxSize: number; hasHistory: boolean; focus: FocusRegistry;
    onScope: (scope: Scope) => void; onUpload: (rows: ComparisonRow[]) => void; onDownload: (rows: ComparisonRow[]) => void; onHistory: () => void; onClose?: () => void;
}
function Side({ side, value }: { side: "local" | "remote"; value: { time: number; size: number } | null }): React.ReactElement {
    return <div className="fns-system-side">
        <span><Icon name={side === "local" ? "laptop" : "cloud"} />{t(side)}</span>
        {value ? <><strong>{formatTime(value.time)}</strong><small>{formatSize(value.size)}</small></> : <span className="fns-system-muted">{t("missing_side")}</span>}
    </div>;
}
export function ItemPanel({ item, name, scope, busy, readOnly, unitMaxSize, hasHistory, focus, onScope, onUpload, onDownload, onHistory, onClose }: Props): React.ReactElement {
    // A sub-unit can vanish on refresh; fall back to the whole plugin.
    const current: Scope = scopeRows(item.rows, scope).length ? scope : "all";
    const rows = scopeRows(item.rows, current);
    const summary = summarize(rows);
    const state = rowsState(rows);
    const limit = restrictions(rows);
    const reason = blockedReason(rows);
    const deletesRemote = state === "remote-only", deletesLocal = state === "local-only";
    const action = (key: "upload" | "download", deletes: boolean, disabled: boolean, onClick: () => void): React.ReactElement => {
        const label = deletes ? (key === "upload" ? "delete_remote" : "delete_local") : key;
        return <button type="button" className={`fns-system-action${deletes ? " mod-warning" : ""}`} data-focus={key} ref={focus.ref(key)} disabled={busy || disabled} onClick={onClick}>
            <Icon name={deletes ? "trash-2" : key === "upload" ? "arrow-up" : "arrow-down"} />
            <span className="fns-system-grow"><span className="fns-system-strong">{t(label)}</span><small>{t(`${label}_hint`)}</small></span>
        </button>;
    };
    return <>
        <div className="fns-system-panel-head">
            <div className="fns-system-grow">
                <h2 tabIndex={-1} data-focus="panel-title" ref={focus.ref("panel-title")}>{name}</h2>
                <small>{t(item.category)}</small>
            </div>
            {onClose && <button type="button" className="fns-system-icon-button" data-focus="panel-close" aria-label={t("close")} onClick={onClose}><Icon name="x" /></button>}
        </div>
        <div className="fns-system-sides"><Side side="local" value={summary.local} /><Side side="remote" value={summary.remote} /></div>
        {item.category === "plugins" && <div>
            <h3>{t("scope_title")}</h3>
            <Segmented label={t("scope_title")} value={current} onChange={onScope} focus={focus} focusPrefix="scope" choices={scopes.map(value => {
                const subset = scopeRows(item.rows, value);
                return { value, label: t(`scope_${value}`), disabled: !subset.length, hint: <small className={subset.length ? `is-${rowsState(subset)}` : ""}>{t(subset.length ? rowsState(subset) : "missing_side")}</small> };
            })} />
        </div>}
        {reason && <p className="fns-system-reason">{reason === "too-large" ? t("too_large_note", { limit: formatSize(unitMaxSize) }) : reason === "desktop-only" ? t("reason_desktop") : t(reason)}</p>}
        <div className="fns-system-panel-actions">
            {action("upload", deletesRemote, readOnly || limit.upload, () => onUpload(rows))}
            {action("download", deletesLocal, limit.download, () => onDownload(rows))}
        </div>
        <button type="button" className="fns-system-link" data-focus="history" ref={focus.ref("history")} disabled={busy || !hasHistory} onClick={onHistory}>
            <Icon name="history" /><span className="fns-system-grow">{t("view_history")}</span><Icon name="chevron-right" />
        </button>
    </>;
}
