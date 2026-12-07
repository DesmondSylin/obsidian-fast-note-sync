import { hashContent } from "../utils/helpers";
import type { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import type FastSync from "../../main";

const PDF_PATH = "_localStorage/pdfjs.history";
function allowed(path: string, plugin: FastSync): boolean { return plugin.settings.pdfSyncEnabled && path === PDF_PATH; }
function completed(plugin: FastSync, pageIndex?: number): void { plugin.recordSyncCompleted("setting", pageIndex); }

export async function configModify(path: string, plugin: FastSync, _eventEnter = false, content?: string): Promise<void> {
    if (!allowed(path, plugin) || plugin.settings.readonlySyncEnabled) return;
    const value = content ?? plugin.localStorageManager.getItemValue("pdfjs.history");
    if (value === null) return;
    const hash = hashContent(value), now = Date.now();
    plugin.pendingConfigModifies.set(path, hash);
    plugin.localStorageManager.savePending("pendingConfigModifies", plugin.pendingConfigModifies);
    await plugin.concurrencyLimiter.waitForSlot(path);
    await plugin.websocket.SendMessage("SettingModify", { vault: plugin.settings.vault, path, pathHash: hashContent(path), content: value, contentHash: hash, mtime: now, ctime: now });
}
export async function receiveConfigSyncModify(data: ReceiveMessage, plugin: FastSync): Promise<void> {
    try {
        if (!allowed(data.path, plugin)) return;
        const current = (await plugin.localStorageManager.getStorageConfigs()).find(value => value.path === data.path);
        if (current && data.mtime < current.mtime) return;
        await plugin.localStorageManager.handleReceivedUpdate(data.path, data.content);
        plugin.pdfHashManager.setFileHash(data.path, data.contentHash, data.mtime, data.content.length);
    } finally { completed(plugin, data.pageIndex); }
}
export async function receiveConfigUpload(data: ReceivePathMessage, plugin: FastSync): Promise<void> {
    if (!allowed(data.path, plugin) || plugin.settings.readonlySyncEnabled) { completed(plugin, data.pageIndex); return; }
    if (plugin.localStorageManager.getItemValue("pdfjs.history") === null) { completed(plugin, data.pageIndex); return; }
    if (data.pageIndex !== undefined) plugin.syncState.pendingConfigPushPageIndex.set(data.path, data.pageIndex);
    await configModify(data.path, plugin);
}
export function receiveConfigSyncMtime(data: ReceiveMtimeMessage, plugin: FastSync): Promise<void> {
    completed(plugin, data.pageIndex); return Promise.resolve();
}
export function receiveConfigSyncDelete(data: { path: string; pageIndex?: number }, plugin: FastSync): Promise<void> {
    if (allowed(data.path, plugin)) { plugin.app.saveLocalStorage("pdfjs.history", null); plugin.pdfHashManager.removeFileHash(data.path); }
    completed(plugin, data.pageIndex); return Promise.resolve();
}
export function receiveConfigSyncEnd(data: unknown, plugin: FastSync): Promise<void> {
    const end = data as SyncEndData;
    plugin.configSyncTasks.needUpload = end.needUploadCount || 0;
    plugin.configSyncTasks.needModify = end.needModifyCount || 0;
    plugin.configSyncTasks.needSyncMtime = end.needSyncMtimeCount || 0;
    plugin.configSyncTasks.needDelete = end.needDeleteCount || 0;
    plugin.localStorageManager.setMetadata("lastConfigSyncTime", end.lastTime);
    plugin.syncTypeCompleteCount++;
    return Promise.resolve();
}
export function receiveConfigSyncClear(_data: unknown, plugin: FastSync): Promise<void> {
    plugin.localStorageManager.setMetadata("lastConfigSyncTime", 0);
    plugin.isWaitClearSync = false;
    return Promise.resolve();
}
export function receiveConfigModifyAck(data: { path?: string; lastTime?: number }, plugin: FastSync): Promise<void> {
    if (data.path !== PDF_PATH) return Promise.resolve();
    const hash = plugin.pendingConfigModifies.get(data.path);
    if (hash !== undefined) {
        plugin.pdfHashManager.setFileHash(data.path, hash);
        plugin.pendingConfigModifies.delete(data.path);
        plugin.localStorageManager.savePending("pendingConfigModifies", plugin.pendingConfigModifies);
    }
    if (data.lastTime) plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime);
    plugin.concurrencyLimiter.releaseSlot(data.path);
    const page = plugin.syncState.pendingConfigPushPageIndex.get(data.path);
    plugin.syncState.pendingConfigPushPageIndex.delete(data.path);
    completed(plugin, page); return Promise.resolve();
}
export function receiveConfigDeleteAck(data: { path?: string; lastTime?: number }, plugin: FastSync): void {
    if (data.path !== PDF_PATH) return;
    plugin.pdfHashManager.removeFileHash(data.path);
    plugin.pendingConfigDeleteAcks.delete(data.path);
    plugin.concurrencyLimiter.releaseSlot(data.path);
}
