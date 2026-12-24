import { batchCandidates, pluginParentState, type ComparisonRow } from "../../lib/system_sync/comparison";
import type { SystemCategory } from "../../lib/system_sync/scanner";

export const categories: SystemCategory[] = ["plugins", "themes", "snippets", "system", "core", "other"];
export type Direction = "upload" | "download";
export const itemKey = (row: ComparisonRow): string => row.category === "plugins" ? row.unit_key.split("#")[0] : row.unit_key;
export const itemName = (row: ComparisonRow): string => itemKey(row).slice(itemKey(row).indexOf("/") + 1);
export const part = (row: ComparisonRow): string => row.unit_key.endsWith("#program") ? "program" : "data";

export function summarize(rows: ComparisonRow[]) {
    const local = rows.flatMap(r => r.local ? [r.local] : []);
    const remote = rows.flatMap(r => r.remote?.event === "upload" && r.remote.current_version_id ? [r.remote] : []);
    return {
        rows, state: rowsState(rows),
        local: local.length ? { time: Math.max(...local.map(l => l.mtime)), size: local.reduce((n, l) => n + l.size, 0) } : null,
        remote: remote.length ? { time: Math.max(...remote.map(r => Date.parse(r.updated_at))), size: remote.reduce((n, r) => n + r.size, 0) } : null,
    };
}
export function groupRows(rows: ComparisonRow[]) {
    const groups = new Map<string, ComparisonRow[]>();
    const deleted: ComparisonRow[] = [], backups: ComparisonRow[] = [];
    for (const row of rows) {
        if (row.state === "history-only") {
            (row.remote?.event === "delete" ? deleted : backups).push(row);
            continue;
        }
        const key = itemKey(row);
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
    }
    const items = Array.from(groups, ([key, units]) => ({
        key, name: itemName(units[0]), category: units[0].category, ...summarize(units),
    }));
    const overview = categories.map(category => {
        const all = items.filter(item => item.category === category);
        return { category, all, differences: all.filter(item => item.state !== "equal") };
    });
    return { overview, deleted, backups };
}
export type CategoryGroup = ReturnType<typeof groupRows>["overview"][number];
export type Item = CategoryGroup["all"][number];
export function batch(items: Item[], direction: Direction) {
    const rows = batchCandidates(items.flatMap(item => item.rows), direction);
    return { rows, count: new Set(rows.map(itemKey)).size };
}

export type Scope = "all" | "program" | "data";
export const scopes: Scope[] = ["all", "program", "data"];
export const scopeRows = (rows: ComparisonRow[], scope: Scope): ComparisonRow[] => scope === "all" ? rows : rows.filter(row => part(row) === scope);
export const rowsState = (rows: ComparisonRow[]): ComparisonRow["state"] => rows[0].category === "plugins" ? pluginParentState(rows) : rows[0].state;

export type BlockedReason = "overlapping-directories" | "config-directory-conflict" | "desktop-only" | "too-large";
export function blockedReason(rows: ComparisonRow[]): BlockedReason | null {
    const write = rows.find(row => row.writeBlocked)?.writeBlocked;
    if (write) return write;
    if (rows.some(row => row.desktopOnly)) return "desktop-only";
    return rows.some(row => row.tooLarge) ? "too-large" : null;
}
/** Which actions the current selection cannot run; history stays readable in every case. */
export function restrictions(rows: ComparisonRow[]) {
    const none = !rows.length;
    const blocked = rows.some(row => !!row.writeBlocked);
    const desktop = rows.some(row => !!row.desktopOnly);
    const settled = none || ["equal", "history-only"].includes(rowsState(rows));
    return {
        upload: none || blocked || settled || rows.some(row => row.tooLarge),
        download: none || blocked || settled || desktop,
        restore: blocked || desktop,
    };
}
export function formatTime(value: number | string, now = new Date()): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const two = (n: number): string => String(n).padStart(2, "0");
    const year = date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()}/`;
    return `${year}${two(date.getMonth() + 1)}/${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
export function formatSize(bytes: number): string {
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${Math.round(value * 10) / 10} ${units[unit]}`;
}
