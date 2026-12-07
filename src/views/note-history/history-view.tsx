
import * as React from "react";

import { NoteHistoryItem, HttpApiService, NoteHistoryDetail as NoteHistoryDetailData, UnsupportedApiError } from "../../lib/api/http_api_service";
import { HistoryLoader, localDateToBefore } from "../../lib/note_history/history_loader";
import { HistoryDetail } from "./history-detail";
import { LucideIcon } from "./lucide-icon";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice, dumpError } from "../../lib/utils/helpers";
import { ConfirmModal } from "../confirm-modal";


interface HistoryViewProps {
    plugin: FastSync;
    filePath: string;
}

export const HistoryView: React.FC<HistoryViewProps> = ({ plugin, filePath }) => {
    const [selectedHistory, setSelectedHistory] = React.useState<NoteHistoryDetailData | null>(null);
    const [showOnlyDiff, setShowOnlyDiff] = React.useState(false);
    const [showOriginal, setShowOriginal] = React.useState(false);
    const [dateValue, setDateValue] = React.useState("");
    const [restoring, setRestoring] = React.useState(false);
    const service = React.useMemo(() => new HttpApiService(plugin), [plugin]);

    // 每个笔记路径一个 loader；分页、日期条件与旧服务端回退都由它管理
    const loader = React.useMemo(() => new HistoryLoader<NoteHistoryItem>({
        fetchCursor: (options) => service.getNoteHistoryCursor(filePath, options),
        fetchLegacy: (page, pageSize) => service.getNoteHistoryList(filePath, page, pageSize),
        isUnsupported: (e) => e instanceof UnsupportedApiError
    }), [service, filePath]);
    const subscribe = React.useCallback((listener: () => void) => loader.subscribe(listener), [loader]);
    const getSnapshot = React.useCallback(() => loader.getState(), [loader]);
    const state = React.useSyncExternalStore(subscribe, getSnapshot);

    const scrollRef = React.useRef<HTMLDivElement | null>(null);
    const sentinelRef = React.useRef<HTMLDivElement | null>(null);

    React.useEffect(() => {
        setDateValue("");
        void loader.reset();
    }, [loader]);

    React.useEffect(() => {
        if (state.error) dumpError("loadHistory error:", state.error);
    }, [state.error]);

    // 列表底部的 sentinel 进入可视范围时载入下一批。
    // 每次状态改变都重建 observer：载入完成后 sentinel 若仍在可视范围内（例如列表太短），observer 会立刻再触发一次。
    // 出错时不自动载入，避免无限重试；由使用者按重试。
    React.useEffect(() => {
        const sentinel = sentinelRef.current;
        const root = scrollRef.current;
        if (!sentinel || !root || state.loading || state.error || !state.hasMore) return;

        const observer = new IntersectionObserver((entries) => {
            if (entries.some(entry => entry.isIntersecting)) void loader.loadMore();
        }, { root, rootMargin: "0px 0px 120px 0px" });
        observer.observe(sentinel);
        return () => observer.disconnect();
    }, [loader, state.loading, state.error, state.hasMore, state.items.length]);

    const handleDateChange = (value: string) => {
        setDateValue(value);
        if (!value) {
            void loader.reset();
            return;
        }
        // 日期没输入完整时 input 的值为空字串，这里只会收到完整的日期
        const before = localDateToBefore(value);
        if (before === null) return;
        void loader.reset(before);
    };

    const handleClearDate = () => {
        setDateValue("");
        void loader.reset();
    };

    const handleView = async (id: number) => {
        try {
            const detail = await service.getNoteHistoryDetail(id);
            setSelectedHistory(detail);
        } catch (e) {
            dumpError(e);
        }
    };

    const handleRestore = async (id: number) => {
        new ConfirmModal(plugin.app, $("ui.history.restore"), $("ui.history.restore_confirm"), () => {
            void (async () => {
                try {
                    setRestoring(true);
                    const success = await service.restoreNoteVersion(id);
                    if (success) {
                        showSyncNotice($("ui.history.restore_success"));
                        // 还原会产生新版本：清除日期条件，回到最新列表
                        setDateValue("");
                        void loader.reset();
                    }
                } catch (e) {
                    dumpError("handleRestore error:", e);
                } finally {
                    setRestoring(false);
                }
            })();
        }).open();
    };

    const getClientIcon = (clientName: string) => {
        const name = (clientName || "Unknown").toLowerCase();
        if (name.includes("web")) return "globe";
        if (name.includes("mac")) return "laptop";
        if (name.includes("win") || name.includes("iwin")) return "monitor";
        if (name.includes("android")) return "bot";
        if (name.includes("ios") || name.includes("os")) return "smartphone";
        return "help-circle";
    };

    const isEmpty = !state.loading && !state.error && state.items.length === 0;
    const reachedEnd = !state.loading && !state.error && !state.hasMore && state.items.length > 0;

    return (
        <div className={`note-history-view ${selectedHistory ? "has-selection" : "no-selection"}`}>
            <div className="history-list-section">
                {state.supportsDateFilter && (
                    <div className="history-toolbar">
                        <label className="history-date-filter">
                            <span className="history-date-label">{$("ui.history.date")}</span>
                            <input
                                type="date"
                                className="history-date-input"
                                value={dateValue}
                                onChange={(e) => handleDateChange(e.target.value)}
                            />
                        </label>
                        {dateValue && (
                            <button className="history-date-clear" onClick={handleClearDate}>
                                <LucideIcon icon="x" size={14} />
                                {$("ui.history.date_clear")}
                            </button>
                        )}
                    </div>
                )}

                <div className="history-table-container" ref={scrollRef}>
                    <table className="history-table">
                        <thead>
                            <tr>
                                <th>{$("ui.history.version")}</th>
                                <th>{$("ui.history.client")}</th>
                                <th>{$("ui.history.time")}</th>
                                <th>{$("ui.history.action")}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {state.items.map(item => (
                                <tr key={item.id} className={selectedHistory?.id === item.id ? "is-selected" : ""}>
                                    <td>v{item.version}</td>
                                    <td>
                                        <div className="fns-tooltip-container" style={{ cursor: 'help' }}>
                                            <span className="fns-badge">{item.clientType || item.clientName || $("ui.common.na")}</span>
                                            <LucideIcon icon={getClientIcon(item.clientName)} size={14} />
                                            <div className="fns-tooltip">
                                                <div className="fns-tooltip-row">
                                                    <span className="fns-tooltip-label">{$("ui.system.wsClientName")}</span>
                                                    <span className="fns-tooltip-value" style={{ textTransform: 'capitalize' }}>{item.clientType || $("ui.common.na")}</span>
                                                </div>
                                                <div className="fns-tooltip-row">
                                                    <span className="fns-tooltip-label">{$("ui.history.version")}</span>
                                                    <span className="fns-tooltip-value" style={{ fontFamily: 'var(--font-monospace)' }}>{item.clientVersion ? `v${item.clientVersion}` : $("ui.common.na")}</span>
                                                </div>
                                                <div className="fns-tooltip-row">
                                                    <span className="fns-tooltip-label">{$("ui.common.name")}</span>
                                                    <span className="fns-tooltip-value">{item.clientName || $("ui.common.na")}</span>
                                                </div>
                                            </div>
                                        </div>
                                    </td>
                                    <td>{item.createdAt}</td>
                                    <td>
                                        <div className="history-actions">
                                            <button className="view-btn" onClick={() => { void handleView(item.id); }}>
                                                <LucideIcon icon="eye" size={14} />
                                                {$("ui.history.view")}
                                            </button>
                                            <button className="restore-btn" disabled={restoring} onClick={() => { void handleRestore(item.id); }}>
                                                <LucideIcon icon="rotate-ccw" size={14} />
                                                {$("ui.history.restore")}
                                            </button>
                                        </div>
                                    </td>
                                </tr>
                            ))}
                            {isEmpty && (
                                <tr>
                                    <td colSpan={4} className="state">
                                        {state.before !== null ? $("ui.history.no_history_for_date") : $("ui.history.no_history")}
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>

                    <div className="history-load-status">
                        {state.error ? (
                            <div className="history-load-error">
                                <span>{state.error.message || $("ui.history.load_failed")}</span>
                                <button className="history-retry-btn" onClick={() => { void loader.loadMore(); }}>
                                    <LucideIcon icon="rotate-ccw" size={14} />
                                    {$("ui.history.retry")}
                                </button>
                            </div>
                        ) : state.loading ? (
                            <span>{$("ui.history.loading")}</span>
                        ) : reachedEnd ? (
                            <span>{$("ui.history.end_of_list")}</span>
                        ) : null}
                    </div>
                    <div className="history-sentinel" ref={sentinelRef} />
                </div>
            </div>

            {selectedHistory && (
                <div className="history-detail-section">
                    <div className="detail-controls">
                        <div className="detail-title">
                            <LucideIcon icon="file-diff" size={16} className="title-icon" />
                            {$("ui.history.version")} v{selectedHistory.version} {$("ui.history.diff")}
                            <span className="type-badge badge-add">{$("ui.history.added")}</span>
                            <span className="type-badge badge-delete">{$("ui.history.deleted")}</span>
                        </div>
                        <div className="detail-toggles">
                            <label className="detail-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={showOnlyDiff}
                                    onChange={(e) => {
                                        setShowOnlyDiff(e.target.checked);
                                        if (e.target.checked) setShowOriginal(false);
                                    }}
                                />
                                {$("ui.history.diff_only")}
                            </label>
                            <label className="detail-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={showOriginal}
                                    onChange={(e) => {
                                        setShowOriginal(e.target.checked);
                                        if (e.target.checked) setShowOnlyDiff(false);
                                    }}
                                />
                                {$("ui.history.content_pre")}
                            </label>
                        </div>
                    </div>
                    <div className="history-detail-container">
                        <HistoryDetail
                            content={selectedHistory.content}
                            diffs={selectedHistory.diffs}
                            showOnlyDiff={showOnlyDiff}
                            showOriginal={showOriginal}
                            path={selectedHistory.path}
                        />
                    </div>
                </div>
            )}
        </div>
    );
};
