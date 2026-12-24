import { TFile, TAbstractFile, normalizePath } from "obsidian";

import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashContentAsync, dump, dumpError, isPathExcluded, getSafeCtime, vaultDelete, checkAndNotifyCaseConflict, getPluginDir } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";


function advanceNoteCursor(plugin: FastSync, time?: number, batch = false) {
  if (!batch && plugin.syncState.noteCursorBlocked) return;
  if (time === undefined || !Number.isFinite(time) || time < 0) return;
  if (batch || time > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastNoteSyncTime", time);
  }
}

type NoteRound = FastSync["syncState"]["noteRound"];

export function ownsNoteRound(plugin: FastSync, round: NoteRound) {
  return round === plugin.syncState.noteRound && (!round ||
    (round.context === plugin.syncState.activeSyncContext && round.vault === plugin.settings.vault && round.socket === plugin.websocket.client.ws));
}

export function handleRepeatedNoteEnd(plugin: FastSync, data: SyncEndData, expected: number) {
  if (data.lastTime !== 0 || data.needUploadCount || data.needModifyCount ||
      data.needSyncMtimeCount || data.needDeleteCount) return;
  if (!plugin.progressTracker.expireIncompleteNotePages(expected)) return;
  plugin.syncState.noteRound = undefined;
  plugin.syncPageStateMap.delete("note");
  for (const path of plugin.syncState.pendingNotePushPageIndex.keys()) {
    plugin.concurrencyLimiter.releaseSlot(path);
  }
  plugin.syncState.rejectedNotes.clear();
  plugin.syncState.pendingNotePushPageIndex.clear();
  plugin.noteSyncTasks.failed++;
  advanceNoteCursor(plugin, 0, true);
}

export function commitNoteBatch(plugin: FastSync) {
  const round = plugin.syncState.noteRound;
  if (!round || !ownsNoteRound(plugin, round) || round.expected === undefined ||
      !plugin.progressTracker.noteBatchComplete(round.expected)) return;
  plugin.progressTracker.stopNoteRetries();
  plugin.syncState.noteRound = undefined;
  if (round.failed || round.lastTime === undefined || !Number.isFinite(round.lastTime) || round.lastTime < 0) return;
  for (const [path, item] of round.listed) {
    if (!plugin.app.vault.getFileByPath(path)) continue;
    plugin.fileHashManager.setFileHash(path, item.hash);
    plugin.syncState.sentNotes.confirm(plugin, path, item.through);
    if (plugin.pendingNoteModifies.get(path) === item.hash) plugin.pendingNoteModifies.delete(path);
  }
  plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
  plugin.fileHashManager.flush();
  advanceNoteCursor(plugin, round.lastTime, true);
  plugin.syncState.noteCursorBlocked = false;
}

// Claim before awaiting vault I/O. Legacy servers serialize pages without detail indexes.
function claimNote(plugin: FastSync, action: string, data: { path: string; pageIndex?: number }) {
  const round = plugin.syncState.noteRound;
  if (!ownsNoteRound(plugin, round)) return;
  const pageIndex = round && plugin.progressTracker.noteDetailPage(data.pageIndex, !plugin.syncState.negotiated);
  if (data.pageIndex !== undefined && (!round || pageIndex === undefined)) return;
  if (round && pageIndex !== undefined) {
    const key = action + ":" + data.path;
    if (round.claimed.has(key)) return;
    round.claimed.add(key);
    if (action !== "SyncMtime") round.listed.delete(data.path);
  }
  return { round, pageIndex };
}

function finishNote(plugin: FastSync, work: { round: NoteRound; pageIndex?: number }, failed = false) {
  const { round, pageIndex } = work;
  if (!ownsNoteRound(plugin, round)) return;
  if (failed) {
    plugin.noteSyncTasks.failed++;
    if (round) round.failed = true;
  }
  if (pageIndex === undefined && (round || plugin.syncState.noteCursorBlocked || plugin.noteSyncEnd)) return;
  plugin.recordSyncCompleted("note", pageIndex);
  commitNoteBatch(plugin);
}

async function clearConflict(plugin: FastSync, path: string) {
  if (!plugin.syncState.conflictedPaths.has(path)) return;
  const adapter = plugin.app.vault.adapter;
  const safe = path.replace(/\.md$/, "").replace(/[/\\]/g, "_");
  const prefix = `${getPluginDir(plugin)}/conflict-notes/${safe}_${hashContent(path)}`;
  for (const name of [prefix + ".base.md", prefix + ".remote.md"]) {
    if (await adapter.exists(name)) await adapter.remove(name);
  }
  plugin.syncState.conflictedPaths.delete(path);
  plugin.syncState.newConflictedPathsThisRound.delete(path);
  plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
  plugin.statusBarManager.updateConflictBadge();
}

// Read both pieces of server state after the slot is granted.
async function sendNote(plugin: FastSync, file: TFile, content: string, contentHash: string,
  options: { context?: string; resolvedBase?: string; after?: () => void } = {}) {
  const path = file.path;
  const baseHash = options.resolvedBase ?? plugin.fileHashManager.getPathHash(path);
  const sent = plugin.syncState.sentNotes;
  const data = {
    vault: plugin.settings.vault, path, pathHash: hashContent(path),
    ctime: getSafeCtime(file.stat), mtime: file.stat.mtime, content, contentHash,
    ...(baseHash ? { baseHash } : { baseHashMissing: true }),
    sentHashes: sent.hashes(path), sentHashesSupported: true,
    ...(options.resolvedBase !== undefined ? { isConflictResolved: true } : {}),
  };
  if (contentHash !== baseHash) {
    plugin.pendingNoteDeleteAcks.delete(path);
    plugin.pendingNoteModifies.set(path, contentHash);
    plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
  }
  await plugin.websocket.SendMessage("NoteModify", data, undefined, () => {
    sent.add(plugin, path, contentHash);
    options.after?.();
  }, options.context);
}

export async function resolveNote(plugin: FastSync, file: TFile, content: string, serverHash: string) {
  const hash = await hashContentAsync(content);
  plugin.syncState.resolvedNotes.set(file.path, hash);
  try {
    await plugin.app.vault.modify(file, content);
    await plugin.concurrencyLimiter.waitForSlot(file.path);
    await sendNote(plugin, file, content, hash, { resolvedBase: serverHash });
  } catch (error) {
    plugin.syncState.resolvedNotes.delete(file.path);
    throw error;
  }
}

/**
 * 笔记修改事件处理
 */
export const noteModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (!file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return

  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path)

    try {
      const resolved = plugin.syncState.resolvedNotes.get(file.path);
      const cached = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
      if (!resolved && cached && cached === plugin.fileHashManager.getPathHash(file.path)
          && plugin.lastSyncMtime.get(file.path) === file.stat.mtime && !plugin.syncState.sentNotes.last(file.path)) return;
      const content = await plugin.app.vault.read(file);
      const hash = await hashContentAsync(content);
      if (resolved) {
        plugin.syncState.resolvedNotes.delete(file.path);
        if (resolved === hash) return;
      }
      await plugin.concurrencyLimiter.waitForSlot(file.path);
      await sendNote(plugin, file, content, hash);
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * 笔记删除事件处理
 */
export const noteDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (!file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return

  // --- 新增：删除拦截 ---
  if (plugin.lastSyncPathDeleted.has(file.path)) {
    dump(`Note delete intercepted: ${file.path}`)
    return
  }

  await plugin.lockManager.withLock(file.path, async () => {
    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    // Clean up any pending note modify record to avoid memory leak
    plugin.syncState.sentNotes.remove(plugin, file.path);
    plugin.pendingNoteModifies.delete(file.path)
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
    plugin.addIgnoredFile(file.path)
    try {
      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
      }
      await plugin.concurrencyLimiter.waitForSlot(file.path)
      void plugin.websocket.SendMessage("NoteDelete", data, undefined, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on NoteDeleteAck
        plugin.pendingNoteDeleteAcks.add(file.path)
      })

      dump(`Note delete send`, file.path)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 按路径字符串发送笔记删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 * Send note delete message by path string (for scenarios where TFile object is unavailable, e.g., old path after rename)
 */
export const noteDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!filePath.endsWith(".md")) return
  if (isPathExcluded(filePath, plugin)) return
  if (plugin.lastSyncPathDeleted.has(filePath)) return

  await plugin.lockManager.withLock(filePath, async () => {
    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    // Clean up any pending note modify record to avoid memory leak
    plugin.syncState.sentNotes.remove(plugin, filePath);
    plugin.pendingNoteModifies.delete(filePath)
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
    plugin.addIgnoredFile(filePath)
    try {
      await plugin.concurrencyLimiter.waitForSlot(filePath)
      void plugin.websocket.SendMessage("NoteDelete", {
        vault: plugin.settings.vault,
        path: filePath,
        pathHash: hashContent(filePath),
      }, undefined, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on NoteDeleteAck
        plugin.pendingNoteDeleteAcks.add(filePath)
      })
      dump(`Note delete by path send`, filePath)
    } finally {
      plugin.removeIgnoredFile(filePath)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 笔记重命名事件处理
 */
export const noteRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (!file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  const newExcluded = isPathExcluded(file.path, plugin)
  const oldExcluded = isPathExcluded(oldfile, plugin)

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    // Moving from normal folder to excluded folder: delete old path on server
    // 从正常文件夹移至排除文件夹：删除服务端旧路径
    void noteDeleteByPath(oldfile, plugin)
    return
  }
  if (!newExcluded && oldExcluded) {
    // Moving from excluded folder to normal folder: create new note on server
    // 从排除文件夹移至正常文件夹：在服务端创建新笔记
    void noteModify(file, plugin, true)
    return
  }
  if (newExcluded && oldExcluded) {
    // Both paths excluded: do nothing
    // 两个路径均被排除：不处理
    return
  }

  // --- 新增：重命名拦截 ---
  if (plugin.lastSyncPathRenamed.has(file.path)) {
    dump(`Note rename intercepted: ${file.path}`)
    return
  }

  // 重命名涉及两个路径，我们锁定新路径，旧路径由调用方或原子性保证
  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path)
    try {
      let contentHash = plugin.fileHashManager.getPathHash(oldfile)
      if (contentHash == null) {
        const content: string = await plugin.app.vault.read(file)
        contentHash = await hashContentAsync(content)
      }

      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
        oldPath: oldfile,
        oldPathHash: hashContent(oldfile),
      }

      // 将重命名信息存入 Map（key 为 newPath），等待服务端 NoteRenameAck 按 path 精确匹配后再更新 hashManager
      // Store rename info in Map (keyed by newPath), update hashManager only after server NoteRenameAck matches by path
      plugin.syncState.sentNotes.remove(plugin, oldfile, file.path);
      plugin.pendingNoteRenames.set(file.path, { oldPath: oldfile, newPath: file.path, contentHash })
      await plugin.concurrencyLimiter.waitForSlot(file.path, true)
      void plugin.websocket.SendMessage("NoteRename", data)
      dump(`Note rename send`, data.path, data.pathHash)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * 接收服务端笔记修改通知
 */
export const receiveNoteSyncModify = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const work = claimNote(plugin, "SyncModify", data);
  if (!work) return;
  const rejected = plugin.syncState.rejectedNotes.get(data.path);
  if (rejected && rejected.context !== ((data as { context?: string }).context ?? "")) return;
  let failed = false;
  if (isPathExcluded(data.path, plugin)) {
    finishDelivery(plugin, work, data.path, false)
    return
  }
  const through = plugin.syncState.sentNotes.last(data.path);
  dump(`Receive note modify:`, data.path, data.contentHash, data.mtime, data.pathHash)

  const normalizedPath = normalizePath(data.path)

  try {
    const result = await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!ownsNoteRound(plugin, work.round)) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath)
      plugin.addIgnoredFile(normalizedPath)
      try {
        if (file) {
          // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
          // Fail-safe: before overwriting, check for unsynced local edits so a server push
          // doesn't blindly clobber changes the user just made
          const base = plugin.fileHashManager.getPathHash(normalizedPath);
          const pending = plugin.pendingNoteModifies.has(data.path);
          const local = await hashContentAsync(await plugin.app.vault.read(file));
          if (!ownsNoteRound(plugin, work.round)) return;
          const diverged = rejected
            ? local !== rejected.hash
            : plugin.syncState.conflictedPaths.has(normalizedPath) ||
              (local !== data.contentHash && local !== base && (pending || base !== null || plugin.lastSyncMtime.has(data.path)));
          if (diverged) {
            dump(`[FastSync] Skip overwrite, local unsynced edit detected: ${normalizedPath}`)

            // 如果存在未同步的本地修改或已在冲突列表中，将服务端最新推送的内容写入/更新到远端备份文件 xxx.remote.md
            // If local unsynced edit exists or path is in conflict state, write/update the server's latest content into xxx.remote.md
            try {
              const adapter = plugin.app.vault.adapter;
              const conflictDir = `${getPluginDir(plugin)}/conflict-notes`;
              const safeName = normalizedPath.replace(/\.md$/, "").replace(/[/\\]/g, "_");
              const pathHash = hashContent(normalizedPath);
              const baseBackupPath = `${conflictDir}/${safeName}_${pathHash}.base.md`;
              const remoteBackupPath = `${conflictDir}/${safeName}_${pathHash}.remote.md`;

              if (!(await adapter.exists(conflictDir))) {
                await adapter.mkdir(conflictDir);
              }

              // 写入服务端最新推送的内容至 remote 备份文件
              await adapter.write(remoteBackupPath, data.content || "");

              // 若 base 备份不存在，使用当前本地内容建立初始 base 备份
              if (!(await adapter.exists(baseBackupPath))) {
                const localContent = await plugin.app.vault.read(file);
                await adapter.write(baseBackupPath, localContent);
              }

              dump(`[FastSync] Updated remote backup file for conflict: ${remoteBackupPath}`);
            } catch (err) {
              dumpError(`[FastSync] Failed to update remote backup file: ${normalizedPath}`, err);
            }

            // 保持在冲突列表中并刷新状态栏
            if (!ownsNoteRound(plugin, work.round)) return;
            failed = true;
            plugin.syncState.conflictedPaths.add(normalizedPath);
            plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
            plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
            plugin.statusBarManager.updateConflictBadge();

            SyncLogManager.getInstance().addLog('receive', 'NoteModifyConflict', `本地存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'cancelled', data.path)
            return
          }

          await plugin.app.vault.modify(file, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        } else {
          const folder = normalizedPath.split("/").slice(0, -1).join("/")
          if (folder != "") {
            const dirExists = plugin.app.vault.getFolderByPath(folder)
            if (dirExists == null) {
              try {
                await plugin.app.vault.createFolder(folder)
              } catch (e) {
                // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
                // In concurrent race only one call succeeds; ignore "already exists" error
                if (!plugin.app.vault.getFolderByPath(folder)) throw e
              }
            }
          }
          await plugin.app.vault.create(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        }
        if (!ownsNoteRound(plugin, work.round)) return;
        advanceNoteCursor(plugin, data.lastTime)

        // 服务端推送笔记更新,更新哈希表(使用内容哈希)
        // 注意：由于是服务端推送，我们信任服务端返回的 mtime，并尝试获取本地文件大小
        plugin.syncState.sentNotes.confirm(plugin, data.path, through);
        if (rejected) await clearConflict(plugin, data.path);
        if (!ownsNoteRound(plugin, work.round)) return;
        const updatedFile = plugin.app.vault.getFileByPath(normalizedPath);
        plugin.fileHashManager.setFileHash(data.path, data.contentHash, data.mtime, updatedFile?.stat.size || 0)
        // 记录同步后的 mtime 用于拦截
        plugin.lastSyncMtime.set(data.path, data.mtime)
        // 服务端版本已覆盖本地，清理 pending 避免增量过滤器旁路导致该笔记无限重传
        // Server version overrides local; clear pending to avoid incremental filter bypass loop
        plugin.pendingNoteModifies.delete(data.path)
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
        // 服务端推送新内容说明该路径已被创建/更新，清理可能残留 de deleteAck pending
        // Server push means path was created/updated; clear any stale deleteAck pending
        plugin.pendingNoteDeleteAcks.delete(data.path)
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath)
        }, 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });
    if (result === null) failed = true;
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncModify: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'NoteModify')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteModify', e instanceof Error ? e.message : String(e), 'error', data.path);
    }
    failed = true;
  } finally {
    finishDelivery(plugin, work, data.path, failed)
  }
}

/**
 * 接收服务端请求上传笔记
 */
export const receiveNoteUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const work = claimNote(plugin, "Upload", data);
  if (!work) return;
  if (plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted note upload request for ${data.path}`)
    finishNote(plugin, work)
    return
  }
  if (isPathExcluded(data.path, plugin)) {
    finishNote(plugin, work)
    return
  }
  dump(`Receive note need push:`, data.path)
  if (!data.path.endsWith(".md")) {
    finishNote(plugin, work)
    return
  }
  const file = plugin.app.vault.getFileByPath(normalizePath(data.path))
  if (!file) {
    finishNote(plugin, work, true)
    return
  }

  plugin.addIgnoredFile(file.path)

  try {
    const content = await plugin.app.vault.read(file);
    const hash = await hashContentAsync(content);
    if (!ownsNoteRound(plugin, work.round)) return;
    await plugin.concurrencyLimiter.waitForSlot(file.path);
    if (!ownsNoteRound(plugin, work.round)) return;
    if (work.pageIndex !== undefined) plugin.syncState.pendingNotePushPageIndex.set(file.path, work.pageIndex);
    await sendNote(plugin, file, content, hash, {
      context: (data as ReceivePathMessage & { context?: string }).context,
      after: () => plugin.removeIgnoredFile(file.path),
    });
  } catch (error) {
    if (!ownsNoteRound(plugin, work.round)) return;
    plugin.removeIgnoredFile(file.path);
    plugin.syncState.pendingNotePushPageIndex.delete(file.path);
    plugin.concurrencyLimiter.releaseSlot(file.path);
    dumpError("Failed to upload note", error);
    finishNote(plugin, work, true);
  }
}

/**
 * 接收服务端笔记元数据(mtime)更新通知
 */
export const receiveNoteSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const work = claimNote(plugin, "SyncMtime", data);
  if (!work) return;
  let failed = false;
  if (isPathExcluded(data.path, plugin)) {
    finishNote(plugin, work)
    return
  }
  dump(`Receive note sync mtime:`, data.path, data.mtime)

  const normalizedPath = normalizePath(data.path)

  try {
    const result = await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!ownsNoteRound(plugin, work.round)) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath)
      if (file) {
        const content: string = await plugin.app.vault.read(file)
        plugin.addIgnoredFile(normalizedPath)
        try {
          await plugin.app.vault.modify(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
          // 记录 mtime
          if (!ownsNoteRound(plugin, work.round)) return;
          plugin.lastSyncMtime.set(data.path, data.mtime)
          // 服务端走 UpdateMtime 说明内容 hash 与客户端发送的一致，提交 pending hash 到 hashManager
          // Server UpdateMtime means content hash matches what client sent; commit pending hash to hashManager
          const pendingHash = plugin.pendingNoteModifies.get(data.path)
          if (!work.round && pendingHash !== undefined) {
            plugin.syncState.sentNotes.confirm(plugin, data.path, pendingHash);
            plugin.fileHashManager.setFileHash(data.path, pendingHash, data.mtime, file.stat.size)
            plugin.pendingNoteModifies.delete(data.path)
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
          }
          // 更新同步时间
          advanceNoteCursor(plugin, data.lastTime)
        } finally {
          plugin.removeIgnoredFile(normalizedPath)
        }
      }
    }, { maxRetries: 5, retryInterval: 100 });
    if (result === null) failed = true;
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'NoteMtime')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteMtime', e instanceof Error ? e.message : String(e), 'error', data.path);
    }
    failed = true;
  } finally {
    finishNote(plugin, work, failed)
  }
}

/**
 * 接收服务端笔记删除通知
 */
export const receiveNoteSyncDelete = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const work = claimNote(plugin, "SyncDelete", data);
  if (!work) return;
  const rejected = plugin.syncState.rejectedNotes.get(data.path);
  if (rejected && rejected.context !== ((data as { context?: string }).context ?? "")) return;
  let failed = false;
  if (isPathExcluded(data.path, plugin)) {
    finishDelivery(plugin, work, data.path, false)
    return
  }
  dump(`Receive note delete:`, data.path, data.mtime, data.pathHash)
  const normalizedPath = normalizePath(data.path)

  try {
    const result = await plugin.lockManager.withLock(normalizedPath, async () => {
      if (!ownsNoteRound(plugin, work.round)) return;
      const file = plugin.app.vault.getFileByPath(normalizedPath)
      if (file instanceof TFile) {
        plugin.addIgnoredFile(normalizedPath)
        // 记录待删除路径，用于拦截本地删除事件
        plugin.lastSyncPathDeleted.add(normalizedPath)
        try {
          if (rejected && await hashContentAsync(await plugin.app.vault.read(file)) !== rejected.hash) {
            failed = true;
            plugin.syncState.conflictedPaths.add(normalizedPath);
            plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
            plugin.statusBarManager.updateConflictBadge();
            return;
          }
          await vaultDelete(plugin.app.vault, file)
          if (!ownsNoteRound(plugin, work.round)) return;
          // 服务端推送删除,从哈希表中移除
          if (rejected) await clearConflict(plugin, normalizedPath);
          plugin.syncState.sentNotes.remove(plugin, normalizedPath);
          plugin.fileHashManager.removeFileHash(normalizedPath)
          plugin.lastSyncMtime.delete(normalizedPath)
          // 清理 pending，避免已删除路径的 pending 条目泄漏
          // Clean up pending to prevent memory leak for deleted path
          plugin.pendingNoteModifies.delete(normalizedPath)
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
          // 更新同步时间
          advanceNoteCursor(plugin, data.lastTime)
        } finally {
          // 延时 500ms 清理拦截集合，确保本地事件已被处理
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath)
            plugin.lastSyncPathDeleted.delete(normalizedPath)
          }, 500);
        }
      }
    }, { maxRetries: 5, retryInterval: 100 });
    if (result === null) failed = true;
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncDelete: ${normalizedPath}`, e);
    SyncLogManager.getInstance().addLog('receive', 'NoteDelete', e instanceof Error ? e.message : String(e), 'error', data.path);
    failed = true;
  } finally {
    finishDelivery(plugin, work, data.path, failed)
  }
}

/**
 * 接收笔记同步结束通知
 */
export const receiveNoteSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  dump(`Receive note end:`, data)

  const syncData = data as SyncEndData
  // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
  plugin.noteSyncTasks.needUpload = syncData.needUploadCount || 0
  plugin.noteSyncTasks.needModify = syncData.needModifyCount || 0
  plugin.noteSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
  plugin.noteSyncTasks.needDelete = syncData.needDeleteCount || 0

  const round = plugin.syncState.noteRound;
  if (round) {
    round.lastTime = syncData.lastTime;
    round.expected = (syncData.needUploadCount ?? 0) + (syncData.needModifyCount ?? 0)
      + (syncData.needSyncMtimeCount ?? 0) + (syncData.needDeleteCount ?? 0);
  } else if (!plugin.syncState.noteCursorBlocked) {
    advanceNoteCursor(plugin, syncData.lastTime, true);
  }
  plugin.syncTypeCompleteCount++
  commitNoteBatch(plugin);
}

/**
 * 接收服务端笔记重命名通知
 */
export const receiveNoteSyncRename = async function (data: { path: string, oldPath: string, contentHash: string, mtime?: number, ctime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const work = claimNote(plugin, "SyncRename", data);
  if (!work) return;
  let failed = false;
  if (isPathExcluded(data.path, plugin) || isPathExcluded(data.oldPath, plugin)) {
    finishNote(plugin, work)
    return
  }

  dump(`Receive note rename:`, data.oldPath, "->", data.path)

  const normalizedOldPath = normalizePath(data.oldPath)
  const normalizedNewPath = normalizePath(data.path)

  try {
    // 对于重命名，我们需要确新路径不被占用。旧路径通常正在被移动，所以锁定新路径。
    await plugin.lockManager.withLock(normalizedNewPath, async () => {
      if (!ownsNoteRound(plugin, work.round)) return;
      const file = plugin.app.vault.getFileByPath(normalizedOldPath)
      if (file instanceof TFile) {
        plugin.addIgnoredFile(normalizedNewPath)
        plugin.addIgnoredFile(normalizedOldPath)

        // 记录重命名后的新路径，用于拦截本地事件
        plugin.lastSyncPathRenamed.add(normalizedNewPath)

        try {
          // 如果目标路径已存在文件，先尝试删除
          const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          if (targetFile) {
            await vaultDelete(plugin.app.vault, targetFile)
          }

          await plugin.app.vault.rename(file, normalizedNewPath)

          // 更新元数据
          if (data.mtime) {
            const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
            if (renamedFile instanceof TFile) {
              const content = await plugin.app.vault.read(renamedFile)
              const options: { ctime?: number; mtime?: number } = {};
              if (data.ctime && data.ctime > 0) options.ctime = data.ctime;
              if (data.mtime && data.mtime > 0) options.mtime = data.mtime;
              await plugin.app.vault.modify(renamedFile, content, options);
            }
          }

          // 更新哈希表：移除旧路径，添加新路径
          if (!ownsNoteRound(plugin, work.round)) return;
          plugin.syncState.sentNotes.remove(plugin, data.oldPath, data.path);
          plugin.fileHashManager.removeFileHash(data.oldPath)
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          plugin.fileHashManager.setFileHash(data.path, data.contentHash, data.mtime || (renamedFile instanceof TFile ? renamedFile.stat.mtime : 0), renamedFile instanceof TFile ? renamedFile.stat.size : 0)

          // 更新同步时间
          advanceNoteCursor(plugin, data.lastTime)
        } finally {
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedNewPath)
            plugin.removeIgnoredFile(normalizedOldPath)
            plugin.lastSyncPathRenamed.delete(normalizedNewPath)
          }, 500);
        }
      } else {
        // 找不到旧文件...
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
        if (targetFile instanceof TFile) {
          const content = await plugin.app.vault.read(targetFile)
          const localContentHash = await hashContentAsync(content)
          if (localContentHash === data.contentHash) {
            dump(`Target file already exists and matches hash, skipping rename: ${data.path}`)
            plugin.fileHashManager.setFileHash(data.path, data.contentHash)
            return
          }
        }

        dump(`Local file not found for rename, requesting RePush: ${data.oldPath} -> ${data.path}`)
        const rePushData = {
          vault: plugin.settings.vault,
          path: data.path,
          pathHash: data.pathHash,
        }
        failed = true;
        void plugin.websocket.SendMessage("NoteRePush", rePushData)
        if (targetFile instanceof TFile) {
          plugin.fileHashManager.setFileHash(data.path, data.contentHash, targetFile.stat.mtime, targetFile.stat.size)
        } else {
          plugin.fileHashManager.setFileHash(data.path, data.contentHash)
        }
      }
    }, { maxRetries: 10, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'NoteRename')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteRename', e instanceof Error ? e.message : String(e), 'error', data.path);
    }
    failed = true;
  } finally {
    finishNote(plugin, work, failed)
  }
}

// 收到 NoteModifyAck，将 pending hash 转移到正式 hashManager 并更新 lastNoteSyncTime
// Receive NoteModifyAck, move pending hash to formal hashManager and update lastNoteSyncTime
export const receiveNoteModifyAck = async function (data: { lastTime?: number; path?: string; contentHash?: string; rejected?: boolean; context?: string }, plugin: FastSync) {
  const path = data.path;
  if (!path) return;
  plugin.concurrencyLimiter.releaseSlot(path);
  const pending = plugin.pendingNoteModifies.get(path);
  const hash = data.contentHash || pending;
  if (hash && pending === hash) {
    plugin.pendingNoteModifies.delete(path);
    plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
  }
  if (data.rejected && hash) {
    plugin.syncState.rejectedNotes.set(path, { hash, context: data.context ?? "" });
    SyncLogManager.getInstance().addLog("receive", "NoteModifyAck", "Rejected stale note", "cancelled", path);
    return;
  }
  if (hash) {
    plugin.syncState.sentNotes.confirm(plugin, path, hash);
    plugin.syncState.noteRound?.listed.delete(path);
    plugin.fileHashManager.setFileHash(path, hash);
    if (plugin.syncState.conflictedPaths.has(path)) {
      const round = plugin.syncState.noteRound;
      try {
        const result = await plugin.lockManager.withLock(path, async () => {
          const file = plugin.app.vault.getFileByPath(path);
          if (file && await hashContentAsync(await plugin.app.vault.read(file)) === hash && ownsNoteRound(plugin, round)) {
            await clearConflict(plugin, path);
          }
        });
        if (result === null) throw Error("Conflict cleanup lock unavailable");
      } catch (e) {
        dumpError("Conflict cleanup failed", e);
        if (ownsNoteRound(plugin, round)) finishNotePush(plugin, path, true);
        return;
      }
      if (!ownsNoteRound(plugin, round)) return;
    }
  }
  advanceNoteCursor(plugin, data.lastTime);
  finishNotePush(plugin, path, false);
}

function finishDelivery(plugin: FastSync, work: { round: NoteRound; pageIndex?: number }, path: string, failed: boolean) {
  if (!ownsNoteRound(plugin, work.round)) return;
  if (plugin.syncState.rejectedNotes.delete(path)) finishNotePush(plugin, path, failed);
  else finishNote(plugin, work, failed);
}

export function finishNotePush(plugin: FastSync, path: string, failed: boolean) {
  const pageIndex = plugin.syncState.pendingNotePushPageIndex.get(path);
  if (pageIndex === undefined) return;
  plugin.syncState.pendingNotePushPageIndex.delete(path);
  finishNote(plugin, { round: plugin.syncState.noteRound, pageIndex }, failed);
}

// 收到 NoteRenameAck，按 data.path 精确匹配待确认条目并更新 hashManager；老服务端不下发 path 时回退 FIFO
// Receive NoteRenameAck, match pending entry precisely by data.path and update hashManager; falls back to FIFO when legacy server omits path
export const receiveNoteRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  let pending: { oldPath: string; newPath: string; contentHash: string } | undefined
  if (data.path) {
    pending = plugin.pendingNoteRenames.get(data.path)
    if (pending) plugin.pendingNoteRenames.delete(data.path)
  } else {
    // 老服务端未下发 path，回退 FIFO（Map 插入顺序取首个）
    // Legacy server omits path, fall back to FIFO (first inserted entry in Map order)
    const firstKey = Array.from(plugin.pendingNoteRenames.keys())[0];
    if (firstKey !== undefined) {
      pending = plugin.pendingNoteRenames.get(firstKey)
      plugin.pendingNoteRenames.delete(firstKey)
    }
  }
  if (pending) {
    plugin.fileHashManager.removeFileHash(pending.oldPath)
    // 重命名 Ack 时，内容哈希未变，尝试获取新路径的文件信息
    const file = plugin.app.vault.getFileByPath(normalizePath(pending.newPath))
    plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, file?.stat.mtime || 0, file?.stat.size || 0)
  }
  advanceNoteCursor(plugin, data.lastTime)
  plugin.concurrencyLimiter.releaseFifoSlot()
}

// 收到 NoteDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
// Receive NoteDeleteAck; only remove from hashManager if path is still pending
export const receiveNoteDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  if (data.path && plugin.pendingNoteDeleteAcks.has(data.path)) {
    plugin.fileHashManager.removeFileHash(data.path)
    plugin.pendingNoteDeleteAcks.delete(data.path)
  }
  // 释放并发槽位：与 FileDeleteAck/ConfigDeleteAck 保持一致，仅检查 data.path 是否存在
  // Release concurrency slot: consistent with FileDeleteAck/ConfigDeleteAck, only check data.path
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
  advanceNoteCursor(plugin, data.lastTime)
}