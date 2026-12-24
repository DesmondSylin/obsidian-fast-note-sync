const pattern = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-dv-([1-9][0-9]*)$/;

export function customTag(version: unknown): string {
    return typeof version === "string" && pattern.test(version) ? version.replace(/^v/, "") : "";
}

export function compareCustom(a: string, b: string): number | null {
    const x = pattern.exec(a);
    const y = pattern.exec(b);
    if (!x || !y) return null;
    for (let i = 1; i <= 4; i++) {
        if (x[i].length !== y[i].length) return Math.sign(x[i].length - y[i].length);
        if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
    }
    return 0;
}

export const releaseRepo = "DesmondSylin/obsidian-fast-note-sync";

export function customHistory(current: string, latest: string, input: unknown) {
    const entries = new Map<string, {version: string; changelogContent: string}>();
    if (Array.isArray(input)) {
        for (const item of input as ({ version?: unknown; changelogContent?: unknown } | null | undefined)[]) {
            const version = customTag(item?.version);
            if (compareCustom(version, current) === 1 && compareCustom(latest, version) === 1 && !entries.has(version)) {
                entries.set(version, { version, changelogContent: typeof item?.changelogContent === "string" ? item.changelogContent : "" });
            }
        }
    }
    return [...entries.values()].sort((a, b) => compareCustom(b.version, a.version) ?? 0);
}
