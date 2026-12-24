import { customTag, compareCustom, customHistory, releaseRepo } from "../plugin_version";
import { installPlugin } from "../plugin_install";
import { isVersionNew, showSyncNotice } from "./helpers";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


/**
 * 版本提示与自动升级管理器
 */
export class VersionManager {
    constructor(private plugin: FastSync) {
        // 在实例化时立即对版本进行校验与清洗，确保插件升级重载后红点能第一时间消除
        this.clearPluginUpdate();
        this.validateAndRefreshTags();
    }

    private endpoint?: string;
    private listeners = new Set<() => void>();

    public subscribe(listener: () => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    public clearPluginUpdate() {
        this.endpoint = undefined;
        this.saveCandidate({});
    }

    private saveCandidate(data: Record<string, unknown>) {
        const store = this.plugin.localStorageManager;
        const current = this.plugin.manifest.version;
        const latest = customTag(data.pluginVersionNewName as string);
        const newer = data.pluginVersionIsNew === true && compareCustom(latest, current) === 1;
        store.setMetadata("pluginVersionIsNew", newer);
        store.setMetadata("pluginVersionNewName", newer ? latest : "");
        store.setMetadata("pluginVersionNewLink", newer ? `https://github.com/${releaseRepo}/releases/tag/${latest}` : "");
        store.setMetadata("pluginVersionNewChangelogContent", newer && typeof data.pluginVersionNewChangelogContent === "string" ? data.pluginVersionNewChangelogContent : "");
        store.setMetadata("pluginVersionChangelogContent", "");
        store.setMetadata("pluginVersionHistory", JSON.stringify(newer ? customHistory(current, latest, data.pluginVersionHistory) : []));
        this.plugin.menuManager?.refreshUpgradeBadge();
        this.listeners.forEach(listener => listener());
    }

    public isPluginNew(): boolean {
        const latest = this.plugin.localStorageManager.getMetadata("pluginVersionNewName") as string;
        return this.endpoint !== undefined && this.endpoint === this.plugin.runWsApi &&
            this.plugin.websocket.isConnected() && compareCustom(latest, this.plugin.manifest.version) === 1;
    }

    /**
     * 判断服务端是否有新版本 (直接与当前记录的服务端运行版本做实时比对)
     */
    public isServerNew(): boolean {
        const current = this.plugin.localStorageManager.getMetadata("serverVersion") as string;
        const latest = this.plugin.localStorageManager.getMetadata("serverVersionNewName") as string;
        return !!(current && latest && isVersionNew(current, latest));
    }

    /**
     * 判断插件或服务端是否有任意一个新版本 (用于控制全局红点/气泡)
     */
    public hasNewVersion(): boolean {
        return this.isPluginNew() || this.isServerNew();
    }

    /**
     * 校验当前版本与最新版本并自动修正（清除）不必要的新版本标记
     */
    public validateAndRefreshTags(): void {
        const plugin = this.plugin;
        const serverCurrent = plugin.localStorageManager.getMetadata("serverVersion") as string;
        const serverLatest = plugin.localStorageManager.getMetadata("serverVersionNewName") as string;
        if (serverCurrent && serverLatest && !isVersionNew(serverCurrent, serverLatest)) {
            plugin.localStorageManager.setMetadata("serverVersionIsNew", false);
        }
    }

    /**
     * 获取当前及最新版本的所有元数据信息
     */
    public getVersionData() {
        const plugin = this.plugin;
        // 获取中间版本历史记录 (Get intermediate version histories)
        const parseHistory = (key: 'pluginVersionHistory' | 'serverVersionHistory') => {
            const raw = plugin.localStorageManager.getMetadata(key) as string;
            if (!raw) return [];
            try {
                return JSON.parse(raw) as unknown[];
            } catch {
                return [];
            }
        };
        const active = this.isPluginNew();
        return {
            plugin: {
                current: plugin.manifest.version,
                latest: active ? plugin.localStorageManager.getMetadata("pluginVersionNewName") as string : "",
                isNew: active,
                newChangelog: active ? plugin.localStorageManager.getMetadata("pluginVersionNewChangelogContent") as string : "",
                currentChangelog: plugin.localStorageManager.getMetadata("pluginVersionChangelogContent") as string,
                link: active ? plugin.localStorageManager.getMetadata("pluginVersionNewLink") as string : "",
                history: active ? parseHistory("pluginVersionHistory") as { version: string; changelogContent: string }[] : [],
            },
            server: {
                current: plugin.localStorageManager.getMetadata("serverVersion") as string,
                latest: plugin.localStorageManager.getMetadata("serverVersionNewName") as string,
                isNew: this.isServerNew(),
                newChangelog: plugin.localStorageManager.getMetadata("serverVersionNewChangelogContent") as string,
                currentChangelog: plugin.localStorageManager.getMetadata("serverVersionChangelogContent") as string,
                baseChangelog: plugin.localStorageManager.getMetadata("serverChangelog") as string,
                link: plugin.localStorageManager.getMetadata("serverVersionNewLink") as string,
                history: parseHistory("serverVersionHistory") as { version: string; changelogContent: string }[],
            }
        };
    }

    /**
     * 更新并保存从 WebSocket ClientInfo 消息中接收到的版本信息
     * @param data 服务端下发的推送对象
     */
    public updateFromClientInfo(data: Record<string, unknown>) {
        if (!data) return;
        const plugin = this.plugin;

        if (typeof data.syncUpChunkNum === 'number') {
            plugin.syncState.syncUpChunkNum = data.syncUpChunkNum;
        }
        if (typeof data.syncDownChunkNum === 'number') {
            plugin.syncState.syncDownChunkNum = data.syncDownChunkNum;
        }
        // 兜底路径（设计稿 §5.1/S1）：ClientInfo 响应同样携带窗口参数，供旧握手流程或后台改配置后
        // 广播时幂等覆盖；pv2 连接下 auth 协商块已经写过一次，这里再次覆盖为同一值，无副作用。
        // Fallback path: ClientInfo response also carries window params for idempotent overwrite by
        // the legacy handshake flow or an admin-side config broadcast; on pv2 connections this simply
        // re-applies the same value already written from the auth negotiation block.
        if (typeof data.pipelineWindowUp === 'number') {
            plugin.syncState.pipelineWindowUp = data.pipelineWindowUp;
        }
        if (typeof data.pipelineWindowDown === 'number') {
            plugin.syncState.pipelineWindowDown = data.pipelineWindowDown;
        }

        // 针对服务端版本 (For server version)
        const serverCurrent = (plugin.localStorageManager.getMetadata("serverVersion") as string) || "";
        const serverLatest = (data.versionNewName || data.version) as string;
        const serverIsNew = (data.versionIsNew ?? plugin.localStorageManager.getMetadata("serverVersionIsNew")) && isVersionNew(serverCurrent, serverLatest);
        plugin.localStorageManager.setMetadata("serverVersionIsNew", serverIsNew);
        plugin.localStorageManager.setMetadata("serverVersionNewName", data.versionNewName ?? plugin.localStorageManager.getMetadata("serverVersionNewName"));
        plugin.localStorageManager.setMetadata("serverVersionNewLink", data.versionNewLink ?? plugin.localStorageManager.getMetadata("serverVersionNewLink"));
        plugin.localStorageManager.setMetadata("serverVersionNewChangelogContent", data.versionNewChangelogContent ?? plugin.localStorageManager.getMetadata("serverVersionNewChangelogContent"));
        plugin.localStorageManager.setMetadata("serverVersionChangelogContent", data.versionChangelogContent ?? plugin.localStorageManager.getMetadata("serverVersionChangelogContent"));
        // 保存服务端中间版本历史 (Save server intermediate version history)
        if (data.versionHistory !== undefined) {
            plugin.localStorageManager.setMetadata("serverVersionHistory", JSON.stringify(data.versionHistory || []));
        }

        this.endpoint = plugin.runWsApi;
        this.saveCandidate(data);
    }

    /**
     * 执行插件升级核心逻辑 (下载、解压、文件写入、无缝热重载)
     */
    public async upgradePlugin(onProgress: (status: string) => void, signal?: AbortSignal, specified?: string) {
        const target = specified ?? this.getVersionData().plugin.latest;
        return installPlugin(this.plugin, target, onProgress, signal,
            () => specified !== undefined || this.getVersionData().plugin.latest === target);
    }

    /**
     * 执行服务端升级核心逻辑 (请求升级、断连 WS、轮询 health 以重连)
     */
    public async upgradeServer(onProgress: (status: string) => void, signal?: AbortSignal): Promise<void> {
        const plugin = this.plugin;
        onProgress($("ui.version.upgrading"));

        // 1. 断开 WebSocket
        plugin.websocket.unRegister();

        // 2. 发起升级请求
        const success = await plugin.api.adminUpgrade("latest");
        if (signal?.aborted) {
            void plugin.websocket.register(); // 尝试恢复连接
            throw new Error("Upgrade aborted.");
        }

        if (!success) {
            void plugin.websocket.register(); // 尝试恢复连接
            throw new Error($("ui.version.upgrade_fail"));
        }

        onProgress($("ui.version.waiting_server"));

        // 3. 递归轮询健康检查接口直到服务重启上线
        return new Promise<void>((resolve, reject) => {
            let pollTimeoutId: number | null = null;
            let pollStopped = false;

            const stopPolling = () => {
                pollStopped = true;
                if (pollTimeoutId !== null) {
                    window.clearTimeout(pollTimeoutId);
                    pollTimeoutId = null;
                }
            };

            // 超时保护 (2分钟)
            const timeoutId = window.setTimeout(() => {
                if (pollStopped) return;
                stopPolling();
                void plugin.websocket.register();
                reject(new Error("Upgrade timeout or failed to detect server restart."));
            }, 120000);

            // 在 AbortSignal 触发时取消
            if (signal) {
                signal.addEventListener("abort", () => {
                    if (pollStopped) return;
                    stopPolling();
                    window.clearTimeout(timeoutId);
                    void plugin.websocket.register();
                    reject(new Error("Upgrade aborted."));
                });
            }

            const scheduleNextPoll = () => {
                if (pollStopped || signal?.aborted) return;
                pollTimeoutId = window.setTimeout(() => {
                    void (async () => {
                        if (pollStopped || signal?.aborted) return;
                        try {
                            const isAlive = await plugin.api.checkHealth(signal);
                            if (signal?.aborted) return;
                            if (isAlive) {
                                stopPolling();
                                window.clearTimeout(timeoutId);
                                // 4. 重连并完成
                                void plugin.websocket.register();
                                showSyncNotice($("ui.version.upgrade_success"));
                                resolve();
                            } else {
                                scheduleNextPoll();
                            }
                        } catch {
                            scheduleNextPoll();
                        }
                    })();
                }, 3000);
            };

            scheduleNextPoll();
        });
    }
}
