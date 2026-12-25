import { setIcon } from "obsidian";
import * as React from "react";
import { $ } from "../../i18n/lang";
import type { ComparisonRow } from "../../lib/system_sync/comparison";
import type { SystemCategory } from "../../lib/system_sync/scanner";
import type { FocusRegistry } from "./hooks";
import { blockedReason, formatSize, formatTime, type CategoryGroup, type Item } from "./model";

export const t = (key: string, params?: Record<string, unknown>): string => $(`system_sync.${key}` as Parameters<typeof $>[0], params);

const categoryIcons: Record<SystemCategory, string> = { plugins: "puzzle", themes: "palette", snippets: "file-code", system: "settings", core: "cpu", other: "folder" };
const stateIcons: Record<ComparisonRow["state"], string> = { equal: "check", different: "equal-not", "local-only": "laptop", "remote-only": "cloud", "history-only": "history" };

export function Icon({ name }: { name: string }): React.ReactElement {
    const ref = React.useRef<HTMLSpanElement>(null);
    React.useEffect(() => { if (!ref.current) return; ref.current.empty(); setIcon(ref.current, name); }, [name]);
    return <span ref={ref} className="fns-system-icon" aria-hidden="true" />;
}

export function reasonText(rows: ComparisonRow[], unitMaxSize: number): string {
    const reason = blockedReason(rows);
    if (!reason) return "";
    if (reason === "desktop-only") return t("reason_desktop");
    if (reason === "too-large") return t("reason_too_large", { limit: formatSize(unitMaxSize) });
    return t(reason);
}

export function Status({ state }: { state: ComparisonRow["state"] }): React.ReactElement {
    return <span className={`fns-system-status is-${state}`}><Icon name={stateIcons[state]} />{t(state)}</span>;
}

export function Time({ side, value }: { side: "local" | "remote"; value: number | string }): React.ReactElement {
    return <span className={`fns-system-time is-${side}`}>
        <span role="img" aria-label={t(side)} title={t(side)}><Icon name={side === "local" ? "laptop" : "cloud"} /></span>
        {formatTime(value)}
    </span>;
}


export function Switch({ focus, id, label, checked, disabled, onToggle }: { focus: FocusRegistry; id: string; label: string; checked: boolean; disabled: boolean; onToggle: () => void }): React.ReactElement {
    return <button type="button" role="switch" data-focus={id} ref={focus.ref(id)} className="fns-system-switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={onToggle}>
        <span className="fns-system-switch-track" aria-hidden="true"><span /></span>
    </button>;
}

export interface Choice<T extends string> { value: T; label: string; disabled?: boolean; hint?: React.ReactNode }
export function Segmented<T extends string>({ label, value, choices, onChange, focus, focusPrefix }: { label: string; value: T; choices: Choice<T>[]; onChange: (value: T) => void; focus?: FocusRegistry; focusPrefix?: string }): React.ReactElement {
    return <div className="fns-system-segmented" role="group" aria-label={label}>
        {choices.map(choice => <button type="button" key={choice.value} aria-pressed={value === choice.value} disabled={choice.disabled}
            data-focus={focusPrefix && `${focusPrefix}:${choice.value}`} ref={focusPrefix ? focus?.ref(`${focusPrefix}:${choice.value}`) : undefined}
            onClick={() => onChange(choice.value)}><span>{choice.label}</span>{choice.hint}</button>)}
    </div>;
}

export function ItemRow({ autoReason, autoStatus, item, name, checked, selected, unitMaxSize, focus, onToggle, onOpen }: { autoReason: string; autoStatus: string; item: Item; name: string; checked: boolean; selected: boolean; unitMaxSize: number; focus: FocusRegistry; onToggle: () => void; onOpen: () => void }): React.ReactElement {
    const reason = reasonText(item.rows, unitMaxSize);
    return <li className={`fns-system-item${selected ? " is-selected" : ""}`}>
        <Switch focus={focus} id={`auto:${item.key}`} label={[t("auto_sync_label", { name }), autoReason, autoStatus].filter(Boolean).join(" · ")} checked={checked} disabled={!checked && !!autoReason} onToggle={onToggle} />
        <button type="button" className="fns-system-item-main" data-focus={`row:${item.key}`} ref={focus.ref(`row:${item.key}`)} aria-current={selected ? "true" : undefined} onClick={onOpen}>
            <span className="fns-system-item-text">
                <span className="fns-system-item-head"><span className="fns-system-name">{name}</span><Status state={item.state} /></span>
                <span className="fns-system-times">
                    {item.local && <Time side="local" value={item.local.time} />}
                    {item.remote && <Time side="remote" value={item.remote.time} />}
                </span>
                {(autoReason || autoStatus) && <small role="status">{[autoStatus, autoReason].filter(Boolean).join(" · ")}</small>}
                {reason && <span className="fns-system-reason">{reason}</span>}
            </span>
            <Icon name="chevron-right" />
        </button>
    </li>;
}

export function CategoryList({ overview, focus, onOpen }: { overview: CategoryGroup[]; focus: FocusRegistry; onOpen: (category: SystemCategory) => void }): React.ReactElement {
    return <ul className="fns-system-card fns-system-categories">
        {overview.map(({ category, all, differences }) => <li key={category}>
            <button type="button" data-focus={`category:${category}`} ref={focus.ref(`category:${category}`)} onClick={() => onOpen(category)}>
                <Icon name={categoryIcons[category]} />
                <span className="fns-system-grow"><span className={differences.length ? "fns-system-strong" : ""}>{t(category)}</span><small>{t("item_count", { n: all.length })}</small></span>
                <span className={differences.length ? "fns-system-count" : "fns-system-muted"}>{differences.length ? t("difference_count", { n: differences.length }) : t("equal")}</span>
                <Icon name="chevron-right" />
            </button>
        </li>)}
    </ul>;
}

export function CategoryNav({ overview, current, deletedCount, onOpen, onDeleted }: { overview: CategoryGroup[]; current: SystemCategory | "deleted" | null; deletedCount: number; onOpen: (category: SystemCategory) => void; onDeleted: () => void }): React.ReactElement {
    return <nav className="fns-system-nav" aria-label={t("categories")}>
        {overview.map(({ category, differences }) => <button type="button" key={category} aria-pressed={current === category} onClick={() => onOpen(category)}>
            <Icon name={categoryIcons[category]} />
            <span className="fns-system-grow">{t(category)}</span>
            {differences.length ? <span className="fns-system-count" aria-label={t("difference_count", { n: differences.length })}>{differences.length}</span> : <span className="fns-system-muted" role="img" aria-label={t("equal")}><Icon name="check" /></span>}
        </button>)}
        <button type="button" className="fns-system-nav-deleted" aria-pressed={current === "deleted"} onClick={onDeleted}>
            <Icon name="archive-restore" />
            <span className="fns-system-grow">{t("deleted_title")}</span>
            <span className="fns-system-muted">{deletedCount}</span>
        </button>
    </nav>;
}

export function Message({ title, hint, detail, children, titleRef }: { title: string; hint?: string; detail?: string; children?: React.ReactNode; titleRef?: React.Ref<HTMLHeadingElement> }): React.ReactElement {
    return <div className="fns-system-message">
        <h3 ref={titleRef} tabIndex={-1}>{title}</h3>
        {hint && <p>{hint}</p>}
        {detail && <p className="fns-system-muted" role="alert">{detail}</p>}
        {children}
    </div>;
}
