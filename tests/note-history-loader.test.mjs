import assert from "node:assert/strict";
import { build } from "esbuild";

const built = await build({
    entryPoints: [new URL("../src/lib/note_history/history_loader.ts", import.meta.url).pathname],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser"
});
const { HistoryLoader, HISTORY_PAGE_SIZE, localDateToBefore } = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString("base64")}`
);

class Unsupported extends Error { }
const isUnsupported = error => error instanceof Unsupported;

/** 版本 total 到 1，由新到旧，id = 1000 + version */
const versions = total => Array.from({ length: total }, (_, index) => ({ id: 1000 + total - index, version: total - index }));

/** 以内存数据模拟 cursor 接口（cursor 为 `<version>_<id>`，与服务端相同）；记录每次请求 */
function createCursorServer(all, { onRequest } = {}) {
    const calls = [];
    const fetchCursor = async options => {
        calls.push(options);
        if (onRequest) await onRequest(options, calls.length);
        let rows = all;
        if (options.cursor) {
            const [version, id] = options.cursor.split("_").map(Number);
            rows = rows.filter(row => row.version < version || (row.version === version && row.id < id));
        }
        if (options.before) rows = rows.filter(row => row.createdAt < options.before);
        const batch = rows.slice(0, options.limit);
        const hasMore = rows.length > options.limit;
        const last = batch[batch.length - 1];
        return { list: batch, hasMore, nextCursor: hasMore ? `${last.version}_${last.id}` : "" };
    };
    return { fetchCursor, calls };
}

function createLegacyServer(all, { onRequest } = {}) {
    const calls = [];
    const fetchLegacy = async (page, pageSize) => {
        calls.push({ page, pageSize });
        if (onRequest) await onRequest(page, calls.length);
        return { list: all.slice((page - 1) * pageSize, page * pageSize), totalRows: all.length };
    };
    return { fetchLegacy, calls };
}

const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
};

const unusedLegacy = async () => { throw new Error("legacy must not be used"); };

// ---- 45 个版本：20 / 20 / 5，到底后不再请求 ----
{
    const server = createCursorServer(versions(45));
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });

    await loader.reset();
    assert.equal(loader.getState().items.length, 20);
    assert.equal(loader.getState().items[0].version, 45);
    assert.equal(loader.getState().items[19].version, 26);
    assert.equal(loader.getState().hasMore, true);
    assert.equal(loader.getState().mode, "cursor");
    assert.equal(server.calls[0].limit, HISTORY_PAGE_SIZE);
    assert.equal(server.calls[0].cursor, undefined, "the first batch carries no cursor");

    await loader.loadMore();
    assert.equal(loader.getState().items.length, 40);
    assert.equal(loader.getState().items[20].version, 25);
    assert.equal(loader.getState().hasMore, true);

    await loader.loadMore();
    assert.equal(loader.getState().items.length, 45);
    assert.equal(loader.getState().items[44].version, 1);
    assert.equal(loader.getState().hasMore, false);
    assert.equal(server.calls.length, 3);

    await loader.loadMore();
    await loader.loadMore();
    assert.equal(server.calls.length, 3, "no request once the end is reached");
    assert.equal(new Set(loader.getState().items.map(item => item.id)).size, 45);
}

// ---- 空列表：到底、没有错误 ----
{
    const server = createCursorServer([]);
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });
    await loader.reset();
    const state = loader.getState();
    assert.deepEqual([state.items.length, state.hasMore, state.loading, state.error], [0, false, false, null]);
}

// ---- 载入中重复呼叫 loadMore，只发一次请求 ----
{
    const gate = deferred();
    const server = createCursorServer(versions(45), { onRequest: (_options, count) => (count === 2 ? gate.promise : undefined) });
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });
    await loader.reset();

    const inFlight = [loader.loadMore(), loader.loadMore(), loader.loadMore()];
    assert.equal(loader.getState().loading, true);
    await loader.loadMore();
    assert.equal(server.calls.length, 2, "only one request for the second batch");

    gate.resolve();
    await Promise.all(inFlight);
    assert.equal(loader.getState().loading, false);
    assert.equal(loader.getState().items.length, 40);
    assert.equal(new Set(loader.getState().items.map(item => item.id)).size, 40, "no duplicates");
}

// ---- 改日期后，旧条件的回应被丢弃 ----
{
    const slow = deferred();
    const all = versions(45).map(row => ({ ...row, createdAt: row.version * 10 }));
    const server = createCursorServer(all, { onRequest: (options, count) => (count === 1 ? slow.promise : undefined) });
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });

    const first = loader.reset(1000); // 日期条件 A，回应被卡住
    const second = loader.reset(200); // 改成日期条件 B：createdAt < 200，即 version 1..19
    await second;
    assert.deepEqual(loader.getState().items.map(item => item.version), Array.from({ length: 19 }, (_, i) => 19 - i));
    assert.equal(loader.getState().before, 200);

    slow.resolve(); // 条件 A 的回应现在才到
    await first;
    assert.deepEqual(loader.getState().items.map(item => item.version), Array.from({ length: 19 }, (_, i) => 19 - i), "stale response discarded");
    assert.equal(loader.getState().before, 200);
    assert.equal(loader.getState().loading, false);
    assert.equal(loader.getState().hasMore, false);
    assert.equal(server.calls[0].before, 1000);
    assert.equal(server.calls[1].before, 200);
}

// ---- 过时的请求失败，不会污染新条件的状态 ----
{
    const slow = deferred();
    const server = createCursorServer(versions(5), { onRequest: (_options, count) => (count === 1 ? slow.promise : undefined) });
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });
    const first = loader.reset();
    await loader.reset();
    slow.reject(new Error("late failure"));
    await first;
    assert.equal(loader.getState().error, null);
    assert.equal(loader.getState().items.length, 5);
}

// ---- 日期条件随 cursor 一起送出，清除后回到最新 ----
{
    const all = versions(60).map(row => ({ ...row, createdAt: row.version }));
    const server = createCursorServer(all);
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });

    await loader.reset(41); // version 1..40
    await loader.loadMore();
    assert.equal(loader.getState().items.length, 40);
    assert.ok(server.calls.every(call => call.before === 41), "every batch keeps the date bound");
    assert.ok(server.calls[1].cursor, "later batches carry a cursor");

    await loader.reset(null);
    assert.equal(loader.getState().before, null);
    assert.equal(loader.getState().items.length, 20);
    assert.equal(loader.getState().items[0].version, 60, "cleared date goes back to the newest versions");
    assert.equal(server.calls.at(-1).before, undefined);
    assert.equal(server.calls.at(-1).cursor, undefined);
}

// ---- 304：退回旧版页码，以 page * 20 >= totalRows 判断到底，并隐藏日期搜寻 ----
{
    const cursor = async () => { throw new Unsupported(); };
    const legacy = createLegacyServer(versions(45));
    const loader = new HistoryLoader({ fetchCursor: cursor, fetchLegacy: legacy.fetchLegacy, isUnsupported });

    await loader.reset();
    let state = loader.getState();
    assert.equal(state.mode, "legacy");
    assert.equal(state.supportsDateFilter, false);
    assert.equal(state.items.length, 20);
    assert.equal(state.hasMore, true);
    assert.deepEqual(legacy.calls, [{ page: 1, pageSize: 20 }]);

    await loader.loadMore();
    assert.equal(loader.getState().items.length, 40);
    assert.equal(loader.getState().hasMore, true, "page 2: 2 * 20 < 45");

    await loader.loadMore();
    state = loader.getState();
    assert.equal(state.items.length, 45);
    assert.equal(state.hasMore, false, "page 3: 3 * 20 >= 45");
    assert.deepEqual(legacy.calls.map(call => call.page), [1, 2, 3]);

    await loader.loadMore();
    assert.equal(legacy.calls.length, 3, "no request after the end");
}

// ---- 总数刚好是整页：page * 20 >= totalRows 时到底 ----
{
    const cursor = async () => { throw new Unsupported(); };
    const legacy = createLegacyServer(versions(40));
    const loader = new HistoryLoader({ fetchCursor: cursor, fetchLegacy: legacy.fetchLegacy, isUnsupported });
    await loader.reset();
    await loader.loadMore();
    assert.equal(loader.getState().items.length, 40);
    assert.equal(loader.getState().hasMore, false);
    await loader.loadMore();
    assert.equal(legacy.calls.length, 2);
}

// ---- 回退是固定的：之后不再尝试 cursor，也忽略日期条件 ----
{
    let cursorCalls = 0;
    const cursor = async () => { cursorCalls++; throw new Unsupported(); };
    const legacy = createLegacyServer(versions(45));
    const loader = new HistoryLoader({ fetchCursor: cursor, fetchLegacy: legacy.fetchLegacy, isUnsupported });

    await loader.reset();
    assert.equal(cursorCalls, 1);
    await loader.reset(Date.now());
    await loader.loadMore();
    assert.equal(cursorCalls, 1, "cursor API is not retried within the loader's lifetime");
    assert.equal(loader.getState().before, null, "date filter is ignored in legacy mode");
    assert.equal(loader.getState().items.length, 40);
}

// ---- 回退时产生新版本造成位移：以 id 去重 ----
{
    const all = versions(45);
    const cursor = async () => { throw new Unsupported(); };
    const legacy = createLegacyServer(all, {
        onRequest: page => {
            if (page === 2) all.unshift({ id: 2000, version: 46 }); // 第 1 页之后又产生新版本，第 2 页整体后移 1 笔
        }
    });
    const loader = new HistoryLoader({ fetchCursor: cursor, fetchLegacy: legacy.fetchLegacy, isUnsupported });

    await loader.reset();
    await loader.loadMore();
    const ids = loader.getState().items.map(item => item.id);
    assert.equal(new Set(ids).size, ids.length, "no duplicated version");
    assert.equal(loader.getState().items.length, 39, "page 2 repeated 1 shifted row (version 26), which was dropped");
    assert.equal(loader.getState().hasMore, true, "total grew to 46, so page 2 is not the end");

    await loader.loadMore();
    assert.equal(new Set(loader.getState().items.map(item => item.id)).size, loader.getState().items.length);
    assert.deepEqual(loader.getState().items.map(item => item.version), Array.from({ length: 45 }, (_, i) => 45 - i), "versions 45..1, each once, in order");
    assert.equal(loader.getState().hasMore, false);
}

// ---- 失败：保留已载入的列表，可重试，重试后接续原本位置 ----
{
    let fail = false;
    const server = createCursorServer(versions(45), { onRequest: () => { if (fail) throw new Error("network down"); } });
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });
    await loader.reset();

    fail = true;
    await loader.loadMore();
    let state = loader.getState();
    assert.equal(state.items.length, 20, "loaded items are kept");
    assert.equal(state.error?.message, "network down");
    assert.equal(state.loading, false);
    assert.equal(state.hasMore, true);

    fail = false;
    await loader.loadMore(); // retry
    state = loader.getState();
    assert.equal(state.error, null);
    assert.equal(state.items.length, 40);
    assert.equal(state.items[20].version, 25, "continues from the previous position");
}

// ---- 首次载入失败：显示错误，重试成功 ----
{
    let fail = true;
    const server = createCursorServer(versions(5), { onRequest: () => { if (fail) throw new Error("boom"); } });
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });
    await loader.reset();
    assert.equal(loader.getState().items.length, 0);
    assert.equal(loader.getState().error?.message, "boom");
    assert.equal(loader.getState().hasMore, true, "still retryable");

    fail = false;
    await loader.loadMore();
    assert.equal(loader.getState().error, null);
    assert.equal(loader.getState().items.length, 5);
}

// ---- 非 304 的错误不触发回退；非 Error 的丢出值也会转成 Error ----
{
    let legacyCalls = 0;
    const loader = new HistoryLoader({
        fetchCursor: async () => { throw "plain string"; },
        fetchLegacy: async () => { legacyCalls++; return { list: [], totalRows: 0 }; },
        isUnsupported
    });
    await loader.reset();
    assert.equal(loader.getState().mode, "cursor");
    assert.equal(loader.getState().supportsDateFilter, true);
    assert.equal(legacyCalls, 0);
    assert.ok(loader.getState().error instanceof Error);
}

// ---- hasMore 为 true 却没有 cursor：视为到底，不重复请求同一批 ----
{
    let calls = 0;
    const loader = new HistoryLoader({
        fetchCursor: async () => { calls++; return { list: [{ id: 1 }], hasMore: true, nextCursor: "" }; },
        fetchLegacy: unusedLegacy,
        isUnsupported
    });
    await loader.reset();
    await loader.loadMore();
    assert.equal(calls, 1);
    assert.equal(loader.getState().hasMore, false);
}

// ---- 订阅：状态改变时通知，取消订阅后不再通知；快照在改变时换物件 ----
{
    const server = createCursorServer(versions(5));
    const loader = new HistoryLoader({ fetchCursor: server.fetchCursor, fetchLegacy: unusedLegacy, isUnsupported });
    let notified = 0;
    const unsubscribe = loader.subscribe(() => { notified++; });
    const before = loader.getState();
    await loader.reset();
    assert.ok(notified >= 2, "notified when loading starts and when the batch arrives");
    assert.notEqual(loader.getState(), before);
    assert.equal(loader.getState(), loader.getState(), "stable snapshot between changes");
    unsubscribe();
    const seen = notified;
    await loader.reset();
    assert.equal(notified, seen);
}

// ---- localDateToBefore：隔天当地 00:00 ----
{
    const parts = ms => {
        const date = new Date(ms);
        return [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds()];
    };
    assert.deepEqual(parts(localDateToBefore("2026-11-01")), [2026, 11, 2, 0, 0, 0, 0]);
    assert.equal(localDateToBefore("2026-11-01"), new Date(2026, 10, 2).getTime());
    assert.deepEqual(parts(localDateToBefore("2026-11-30")), [2026, 12, 1, 0, 0, 0, 0], "month end");
    assert.deepEqual(parts(localDateToBefore("2026-12-31")), [2027, 1, 1, 0, 0, 0, 0], "year end");
    assert.deepEqual(parts(localDateToBefore("2028-02-28")), [2028, 2, 29, 0, 0, 0, 0], "leap year");
    assert.deepEqual(parts(localDateToBefore("2028-02-29")), [2028, 3, 1, 0, 0, 0, 0], "leap day");
    assert.deepEqual(parts(localDateToBefore("2027-02-28")), [2027, 3, 1, 0, 0, 0, 0], "non leap year");

    for (const invalid of ["", "2026-11", "2026/11/01", "2026-13-01", "2026-02-30", "2026-11-00", "abc"]) {
        assert.equal(localDateToBefore(invalid), null, `"${invalid}" is invalid`);
    }
}

console.log("Note history loader paging, concurrency, stale-response, legacy fallback, retry and date tests passed");
