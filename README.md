# DesmondSylin 客製版

客製版只使用 [DesmondSylin 的 GitHub Releases](https://github.com/DesmondSylin/obsidian-fast-note-sync/releases)。下方上游文件的下載連結、社群商店與 CNB 安裝方式都可能換成官方程式。兩版共用 `fast-note-sync` ID，請略過 Obsidian 社群外掛的單項更新與「全部更新」。2026-12-24 在 Windows 的隔離 profile，以 Obsidian 1.15.1 和客製 2.4.0-dv-2 連真實網路，點選「社群外掛程式 → 檢查更新」後依序看到「正在檢查更新…」與「尚無更新的外掛程式。」。當次沒有可按的更新按鈕，未執行覆蓋。日後官方版號較高時仍可能出現更新，請勿透過社群商店重新安裝此 ID。

## 首次從 2.4.0-dv-1 升級

1. 等待同步結束，記下帳號、裝置、同步狀態與啟用狀態。停用外掛並關閉 Obsidian，把原本的 `<configDir>/plugins/fast-note-sync/` 完整備份到 vault 外。預設 configDir 是 `.obsidian`。
2. 待正式 [2.4.0-dv-2 Release](https://github.com/DesmondSylin/obsidian-fast-note-sync/releases/tag/2.4.0-dv-2) 公開後，下載同一版的 `main.js`、`manifest.json`、`styles.css`。確認 ID、版號與 Obsidian ≥ 1.8.7。只在原目錄替換這三檔，保留 data.json、鏡像、裝置與同步資料。舊版內建按鈕可能連到官方來源，首次請手動安裝。
3. 重開並重新啟用，核對「關於」顯示 2.4.0-dv-2、帳號和設定仍在。以一筆測試修改核對增量同步，無需重設進度。若失敗，關閉程式後還原外部備份的三檔及先前的啟用狀態。

後續請在「插件版本」視窗按「檢查更新」查詢 GitHub，再按「立即升級外掛」。視窗可從同步選單開啟，選單未顯示版本資訊時，改由設定的「除錯」頁籤按「插件版本」。也可在除錯工具指定較新完整 Tag（如 `2.4.0-dv-3`）。確認後只從客製 GitHub 正式版安裝。支援文件的來源設定不影響更新。

若自動復原失敗或中途斷電，先停用並關閉程式，保留現場副本。檢查提示位置 `<configDir>/plugins/fast-note-sync/update-backup/<原版本>/` 的三個程式檔與 state.json。若備份不完整，改用已驗證的外部備份。將原三檔複製回外掛目錄，依 state.json 的 enabled 恢復啟用狀態。重開確認版本、資料與同步正常後才移除該版備份目錄。未處理的備份會阻止重試。

## 維護者發布

使用 Node 24.21.0、pnpm 11.1.2。在整合上游後以 `pnpm ver 2.4.0-dv-3` 指定下一版（換成該次版號）。同基底的修訂號遞增即可、允許跳號，新基底從 1 開始。首次新格式為 2.4.0-dv-2，保留舊 dv-1 Tag。提交 manifest.json、package.json、versions.json 與對應程式碼。

在乾淨 checkout 執行 `node scripts/custom-release.mjs build 2.4.0-dv-2 dist-release`（換成該次版號，輸出目錄須不存在）。腳本會核對版本、以 frozen lockfile 安裝、回歸測試、建置並產生三檔及 `fast-note-sync-v2.4.0-dv-2.zip`。以 `node tests/custom-release.test.mjs` 離線模擬發布。

取得發布授權後，推送受測提交，使用 `git tag 2.4.0-dv-2 <受測提交SHA>` 與 `git push origin refs/tags/2.4.0-dv-2`。客製 workflow 從 Tag 提交重建，核對草稿四項資產後才公開。核對 Actions、Tag 目標、正式版狀態及下載檔案雜湊。已有草稿時先人工清查，已公開版本請遞增版號，不移動 Tag 或覆寫資產。

---

## 上游文件

[简体中文](https://github.com/haierkeys/obsidian-fast-note-sync/blob/master/docs/README.zh-CN.md) / [English](https://github.com/haierkeys/obsidian-fast-note-sync/blob/master/README.md) / [日本語](https://github.com/haierkeys/obsidian-fast-note-sync/blob/master/docs/README.ja.md) / [한국어](https://github.com/haierkeys/obsidian-fast-note-sync/blob/master/docs/README.ko.md) / [繁體中文](https://github.com/haierkeys/obsidian-fast-note-sync/blob/master/docs/README.zh-TW.md)

If you have any questions, please create a new [issue](https://github.com/haierkeys/obsidian-fast-note-sync/issues/new), or join the Telegram group for help: [https://t.me/obsidian_users](https://t.me/obsidian_users)

For users in Mainland China, it is recommended to use the Tencent `cnb.cool` mirror: [https://cnb.cool/haierkeys/obsidian-fast-note-sync](https://cnb.cool/haierkeys/obsidian-fast-note-sync)



<h1 align="center">Fast Note Sync For Obsidian</h1>

<p align="center">
    <a href="https://github.com/haierkeys/obsidian-fast-note-sync/releases"><img src="https://img.shields.io/github/release/haierkeys/obsidian-fast-note-sync?style=flat-square" alt="release"></a>
    <a href="https://github.com/haierkeys/obsidian-fast-note-sync/releases"><img src="https://img.shields.io/github/v/tag/haierkeys/obsidian-fast-note-sync?label=release-alpha&style=flat-square" alt="alpha-release"></a>
    <a href="https://github.com/haierkeys/obsidian-fast-note-sync/blob/master/LICENSE"><img src="https://img.shields.io/github/license/haierkeys/obsidian-fast-note-sync?style=flat-square" alt="license"></a>
    <img src="https://img.shields.io/badge/Language-TypeScript-00ADD8?style=flat-square" alt="TypeScript">
</p>



<p align="center">
  <strong>Fast multi-device sync, automatic backup, trackable version history, and shareable collaboration note sync plugin for Obsidian</strong>
  <br>
  <em>Sync your notes in real-time across multiple devices (PC, mobile, web) anytime, anywhere. One-click generation of sharing links to share with friends, easily trace modification history or restore trash bin contents; also supports backup, mirroring, and Git synchronization. With the REST/MCP services of Fast Note Sync Service, you can quickly build your own personal knowledge base.</em>
</p>

<p align="center">
  Requires a standalone server: <a href="https://github.com/haierkeys/fast-note-sync-service">Fast Note Sync Service</a>
</p>

<div align="center">
    <img src="/docs/images/demo.gif" alt="fast-note-sync-service-preview" width="800" />
</div>


## ✨ Features

- 🚀 **Minimalist Configuration**:
    - No tedious setup required, just paste the remote service configuration to start using it out of the box.
    - Can also use one-click import on the desktop app to automatically complete authorization.
- 📗 **Real-time Note Sync**:
    - Automatically monitors and syncs the creation, update, and deletion of all notes inside the Vault (repository).
- 🖼️ **Full Attachment Support**:
    - Syncs images, videos, audio, and all other non-configuration files in real-time.
    > ⚠️ **Note**: Requires v1.0+, Server v0.9+. Please manage attachment file sizes; large files may cause synchronization delays.
- ⚙️ **Configuration Sync**:
    - Provides configuration sync, supporting config synchronization across multiple devices. Say goodbye to the pain of manually copying configuration files to multiple devices.
    > ⚠️ **Note**: Requires v1.4+, Server v1.0+. Currently in the testing phase, please use with caution.
- 🛂 **Sync Exclusions & Whitelist**:
    - Provides sync exclusion and whitelist functions, allowing you to customize your own sync strategies.
- 🔄 **Multi-device Sync**:
    - Supports Mac, Windows, Android, iOS, and other platforms.
- 📝 **Note History**:
    - Provides note history functionality, letting you view detailed historical modification records of your notes.
    - You can restore notes to historical versions.
- 🛡️ **Offline Note Editing Auto-Merge**:
    - Automatically merges note modifications made on offline devices when reconnecting to the server, avoiding data loss caused by keeping only the latest update.
- 🚫 **Offline Deletion Sync & Completion**:
    - Deletions of notes, attachments, and configurations during offline periods will be automatically synced to the server or completed from the server upon the next connection.
- 🔍 **Version Detection**:
    - Provides version detection functionality, allowing you to quickly get the latest version info of the plugin and the server for easy upgrading.
- ☁️ **Cloud Preview of Attachments**:
    - Provides online attachment preview, meaning attachments do not need to be synced to the local device, thereby saving local storage space.
    > Combined with the plugin's exclusion settings, you can directly use a third-party repository (like WebDav) for certain types of attachments without uploading via the server.
- 🗒️ **Sync Logs**:
    - Provides sync log functionality, making it easy to view detailed information for each synchronization.
- **Cloud Backup**: Provides cloud backup functionality to protect your note data from being lost.

## 🗺️ Roadmap

We are continuously improving, and the following are future development plans:
- [ ] **End-to-End Encryption**: Provide end-to-end encryption to ensure your note data is safe wherever it is stored.
- [ ] **AI Notes**: Explore innovative ways to use AI with notes, awaiting your valuable suggestions.

> **If you have improvement suggestions or new ideas, feel free to share them with us by submitting an issue — we will carefully evaluate and adopt suitable suggestions.**

## 💖 Sponsorship & Support

- If you find this plugin very useful and would like it to continue development, please support us in the following ways. Thank you for supporting open-source software:

  | Ko-fi *Non-China Region*                                                                         |    | WeChat Pay *China Region*                      |
  |--------------------------------------------------------------------------------------------------|----|------------------------------------------------|
  | [<img src="/docs/images/kofi.png" alt="BuyMeACoffee" height="150">](https://ko-fi.com/haierkeys) | or | <img src="/docs/images/wxds.png" height="150"> |

- Supported List:
  - <a href="https://github.com/haierkeys/fast-note-sync-service/blob/master/docs/Support.en.md">Support.en.md</a>
  - <a href="https://cnb.cool/haierkeys/fast-note-sync-service/-/blob/master/docs/Support.en.md">Support.en.md (cnb.cool Mirror)</a>


## 🚀 Quick Start

**Step 1: Get the Plugin**

* **Store Search:** Open Obsidian **Settings** > **Community Plugins** > **Browse**, search for `Fast Note Sync` to install. *(Note: If not listed in the store, please choose manual installation)*
* **Manual Download:** Download `main.js`, `styles.css`, `manifest.json` from the [GitHub Releases Page](https://github.com/haierkeys/obsidian-fast-note-sync/releases) and place them in the `.obsidian/plugins/fast-note-sync` folder.

**Step 2: Authorize Sync**

1. Access the Web interface of your deployed **[Fast Note Sync Service](https://github.com/haierkeys/fast-note-sync-service)**.
2. Select **"Note Vaults"** from the left navigation bar.
3. Click **"One-click Authorization for Obsidian"**. The system will automatically wake up Obsidian and complete the transfer of authorization information. Of course, you can also manually copy the authorization information into the plugin.

## 📦 Server Deployment

For backend service settings, please refer to:
- <a href="https://github.com/haierkeys/fast-note-sync-service">Fast Note Sync Service</a>
- <a href="https://cnb.cool/haierkeys/fast-note-sync-service">Fast Note Sync Service (cnb.cool Mirror)</a>