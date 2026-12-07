/**
 * 笔记历史列表的分页状态管理。
 *
 * 纯逻辑模块：不依赖 React 与 Obsidian，数据来源由外部注入，因此可以直接在 Node 中测试。
 * 负责：cursor 分页、日期条件、同一时间只有一个请求、条件变更时丢弃过时回应、
 * 连到旧版服务端时退回页码分页，以及以版本 id 去重。
 */

/** 每批请求的笔数 */
export const HISTORY_PAGE_SIZE = 20;

export type HistoryLoaderMode = "cursor" | "legacy";

/** cursor 接口的一批结果 */
export interface HistoryCursorPage<T> {
    list: T[];
    hasMore: boolean;
    nextCursor: string;
}

/** 旧版页码接口的一页结果 */
export interface HistoryLegacyPage<T> {
    list: T[];
    totalRows: number;
}

export interface HistoryLoaderDeps<T extends { id: number }> {
    /** cursor 接口；`before` 为毫秒 epoch 上界（不含），未设置时不限 */
    fetchCursor(options: { cursor?: string; before?: number; limit: number }): Promise<HistoryCursorPage<T>>;
    /** 旧版页码接口，页码从 1 开始 */
    fetchLegacy(page: number, pageSize: number): Promise<HistoryLegacyPage<T>>;
    /** 判断错误是否代表「服务端没有 cursor 接口」；只有这类错误才会触发退回旧版 */
    isUnsupported(error: unknown): boolean;
}

export interface HistoryLoaderState<T> {
    items: readonly T[];
    mode: HistoryLoaderMode;
    /** 是否还有更旧的版本；reset 后在收到第一批前为 true */
    hasMore: boolean;
    loading: boolean;
    /** 最近一次载入的错误；成功或开始新的载入时清除 */
    error: Error | null;
    /** 目前的日期条件（毫秒 epoch 上界）；没有条件时为 null */
    before: number | null;
    /** 目前的服务端是否支持日期条件；退回旧版后为 false */
    supportsDateFilter: boolean;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/**
 * 把使用者选的日期（`YYYY-MM-DD`，装置当地时区）转成 cursor 接口的 `before`：隔天当地 00:00 的毫秒时间。
 * 以隔天零点作为不含上界，可以把选定当天的所有版本都包含进来，且避开 created_at 只到秒的精度问题。
 * 月底、年底、闰日与夏令时间交给 `Date` 处理。格式或日期不合法时回传 null。
 */
export function localDateToBefore(date: string): number | null {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    // 例如 2026-02-30 会被 Date 滚动成 3 月，视为不合法
    const selected = new Date(year, month - 1, day);
    if (selected.getFullYear() !== year || selected.getMonth() !== month - 1 || selected.getDate() !== day) {
        return null;
    }
    return new Date(year, month - 1, day + 1).getTime();
}

export class HistoryLoader<T extends { id: number }> {
    private state: HistoryLoaderState<T> = {
        items: [],
        mode: "cursor",
        hasMore: true,
        loading: false,
        error: null,
        before: null,
        supportsDateFilter: true
    };
    private readonly listeners = new Set<() => void>();
    /** 每次 reset 加 1；进行中的请求回来时若世代已变，结果会被丢弃 */
    private generation = 0;
    private cursor = "";
    private page = 1;

    constructor(private readonly deps: HistoryLoaderDeps<T>) { }

    /** 目前状态的不可变快照；状态改变时会换成新的物件 */
    getState(): HistoryLoaderState<T> {
        return this.state;
    }

    /** 订阅状态变化，回传取消订阅的函式 */
    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /**
     * 清空列表并从最新的一批重新载入；`before` 为日期条件（见 `localDateToBefore`）。
     * 旧的进行中请求会被丢弃。旧版服务端不支持日期条件，退回旧版后会忽略 `before`。
     */
    reset(before?: number | null): Promise<void> {
        this.generation++;
        this.cursor = "";
        this.page = 1;
        const effectiveBefore = this.state.supportsDateFilter && before && before > 0 ? before : null;
        this.setState({ items: [], hasMore: true, loading: true, error: null, before: effectiveBefore });
        return this.run();
    }

    /**
     * 载入下一批并接在列表后面。已在载入中或已到底时不做事；失败后再次呼叫即为重试。
     */
    loadMore(): Promise<void> {
        if (this.state.loading || !this.state.hasMore) return Promise.resolve();
        this.setState({ loading: true, error: null });
        return this.run();
    }

    private setState(patch: Partial<HistoryLoaderState<T>>): void {
        this.state = { ...this.state, ...patch };
        for (const listener of [...this.listeners]) listener();
    }

    private async run(): Promise<void> {
        const generation = this.generation;
        try {
            const batch = await this.fetchBatch(generation);
            if (!batch || generation !== this.generation) return;

            const seen = new Set(this.state.items.map(item => item.id));
            const fresh: T[] = [];
            for (const item of batch.items) {
                if (seen.has(item.id)) continue;
                seen.add(item.id);
                fresh.push(item);
            }
            this.setState({ items: [...this.state.items, ...fresh], hasMore: batch.hasMore, loading: false, error: null });
        } catch (error) {
            if (generation !== this.generation) return;
            this.setState({ loading: false, error: toError(error) });
        }
    }

    /** 取得下一批；回传 null 表示这次请求已过时 */
    private async fetchBatch(generation: number): Promise<{ items: T[]; hasMore: boolean } | null> {
        if (this.state.mode === "cursor") {
            try {
                const result = await this.deps.fetchCursor({
                    cursor: this.cursor || undefined,
                    before: this.state.before ?? undefined,
                    limit: HISTORY_PAGE_SIZE
                });
                if (generation !== this.generation) return null;
                this.cursor = result.nextCursor;
                // 没有 cursor 就无法继续，视为到底，避免重复请求同一批
                return { items: result.list, hasMore: result.hasMore && result.nextCursor !== "" };
            } catch (error) {
                if (!this.deps.isUnsupported(error)) throw error;
                // 服务端能力与世代无关：即使这次请求已过时，也固定切到旧版模式
                this.cursor = "";
                this.page = 1;
                this.setState({ mode: "legacy", supportsDateFilter: false, before: null });
                if (generation !== this.generation) return null;
            }
        }

        const page = this.page;
        const result = await this.deps.fetchLegacy(page, HISTORY_PAGE_SIZE);
        if (generation !== this.generation) return null;
        this.page = page + 1;
        // 空页不会再有下一页，避免总数不一致时无限请求
        return { items: result.list, hasMore: result.list.length > 0 && page * HISTORY_PAGE_SIZE < result.totalRows };
    }
}
