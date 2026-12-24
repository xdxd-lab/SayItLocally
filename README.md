<p align="center">
  <img src="docs/images/banner.svg" width="100%" alt="SayItLocally：對話泡泡放出多道紫、藍、青、金的半透明光流，彼此交織、交會處閃現金色光輝，隨時間流向右方，在半透明的紙上匯成文字；存下的紀錄上仍不時閃著光點。這是開發者自己的紀錄，驗證過去、指引未來，全程留在自己的電腦裡、不外流。">
</p>

# SayItLocally

**在 Mac 上按一下快速鍵，說話，文字就出現在游標位置。辨識全程在本機執行，語音與文字不上傳。**

透過說話記錄自己重要的文字，驗證過去，指引未來。

[![授權：AGPL-3.0](https://img.shields.io/badge/授權-AGPL--3.0-blue.svg)](LICENSE)
![平台：macOS 14 以上，Apple 晶片](https://img.shields.io/badge/平台-macOS_14+_·_Apple_晶片-lightgrey.svg)
![狀態：未經實機驗證](https://img.shields.io/badge/狀態-未經實機驗證-orange.svg)

> **English:** A personal, local-only fork of [crosswk/SayIt](https://github.com/crosswk/SayIt) for macOS on Apple silicon. Speech recognition runs entirely on your Mac. Cloud recognition, server mode, announcements and in-app updates are disabled. There are no prebuilt binaries, and the app has not yet been verified on a real device.

> [!IMPORTANT]
> **目前沒有可下載的安裝檔。** 0.1.0 尚未建置，修改也還沒有在實機上執行、斷網測試或抓封包驗證。Rust 與前端測試全數通過。自動測試不能取代實機驗證。

## 功能

- **在任何 App 裡口述**：預設按一下右 ⌘ 開始，再按一下結束並插入文字；也可以按住右 ⌥ 說話。快速鍵可以更改。
- **八種本機模型**：依速度、準確度與語言選擇，可用時以 Metal 加速。
- **台灣正體輸出**：中文辨識結果自動轉成台灣正體與慣用詞。辨識語言指定日文，或句子含假名時不轉換。
- **不貼錯地方**：貼上前若偵測到前景 App、視窗或輸入欄位已經改變，就不貼上，改為顯示文字讓你自行拷貝。部分 App 不提供視窗或欄位資訊，這時只能核對 App。
- **自己決定要不要留紀錄**：歷史與錄音預設不保存。想回顧、搜尋或匯出時，到「設定」開啟「歷史記錄」；要重播或重新辨識，另外開啟「音訊保留」，錄音預設保留 7 天後自動刪除，也可以在設定一次刪光。資料只存在這台電腦。
- **選用的即時字幕**：預設關閉，在「外觀」開啟後，邊說邊在懸浮視窗顯示辨識中的文字。只用本機模型，會比較耗電。貼上的一律是錄音結束後的最終結果。
- **選用的 AI 整理**：預設關閉，只接受本機的 [Ollama](https://ollama.com)。
- **正體中文與英文介面**。

## 隱私

| 項目 | 做法 |
|---|---|
| 語音辨識 | 只在本機執行。雲端 API 與伺服器模式已停用 |
| AI 整理 | 預設關閉。只能連到本機位址的 Ollama，請避免選用 Ollama 的雲端模型 |
| 歷史與錄音 | 預設不保存。開啟錄音保存後，首頁與歷史頁會持續提示 |
| 即時字幕 | 預設關閉。開啟後說話內容會即時顯示在螢幕上，旁邊的人也看得到。中途的文字與音訊只留在記憶體，不寫檔、不進日誌 |
| 公告、更新檢查、意見回饋、診斷上傳 | 已停用 |
| 對外連線 | App 只在你下載模型時連到 Hugging Face 與它的下載主機，下載後核對大小與 SHA-256。「關於」頁的 GitHub 連結會用瀏覽器開啟 |

以上是程式碼的設計，尚未以封包擷取驗證。每一項風險的處理方式與進度見 [安全與隱私強化紀錄](security/README.md)。

## 模型

第一次使用要先準備一個模型：在「語音引擎」頁下載，或依 [LuLu 指引](security/lulu-guide.md) 手動放入。之後辨識不需要網路。

| 模型 | 下載大小 | 語言 | 適合 |
|---|---|---|---|
| SenseVoice Small（預設） | 253 MB | 中、英、日、韓、粵 | 速度快，日常首選 |
| Parakeet Unified EN | 477 MB | 英文 | 只說英文 |
| Nemotron 3.5 ASR | 496 MB | 32 種語言地區 | 多語言混用 |
| Qwen3-ASR 0.6B | 850 MB | 約 30 種語言 | 較輕量的多語言選擇 |
| Fun-ASR Nano | 891 MB | 中、英、日 | 中文口述 |
| Qwen3-ASR 1.7B | 1.32 GB | 約 30 種語言 | 重視準確度 |
| Qwen3-ASR 1.7B 高精度 | 1.52 GB | 約 30 種語言 | 準確度優先，較慢 |
| Breeze ASR 25 | 1.67 GB | 中文（台灣）、英文 | 台灣華語與中英夾雜，較慢 |

速度與準確度的描述沿用模型目錄，尚未在實機上比較。

## 從原始碼建置

**需要**

- Apple 晶片的 Mac，macOS 14 以上
- Xcode Command Line Tools、CMake
- arm64 版 Node.js
- 以 rustup 安裝的 Rust 1.100.0（版本固定於 [`rust-toolchain.toml`](client/src-tauri/rust-toolchain.toml)）

**建置**

離線腳本只使用本機已有的 npm 與 Cargo 快取，缺少套件時會停下，不會自行下載。它只能降低連網的機會，不保證零外連，執行前請先讀 [離線建置說明](security/build-offline.md)。

```sh
cd client
scripts/macos/build-offline.sh --install
```

`--install` 會先用本機 npm 快取執行 `npm ci`。腳本預設只產生 `SayItLocally.app`，使用 ad hoc 簽章，沒有經過 Apple 公證。

**第一次開啟**

1. 依 [LuLu 指引](security/lulu-guide.md) 準備好對外連線的封鎖規則。
2. 允許「麥克風」權限，用來錄音。
3. 在「系統設定 → 隱私權與安全性 → 輔助使用」開啟 SayItLocally，快速鍵與插入文字都需要它。
4. 依同一份指引手動放入模型，就能開始口述。若要改在 App 內下載，先依指引的備案暫時放行，完成後恢復封鎖。

## 專案結構

```text
client/       Tauri 2 + React 桌面程式
  src/        介面與錄音流程
  src-tauri/  Rust：本機辨識、貼上、儲存、快速鍵
security/     外流風險登錄、掃描紀錄與建置安全
handoff/      目前狀態與未完成事項
tools/        簡體字掃描與中文轉換測試
```

開發與驗證方式見 [貢獻指南](CONTRIBUTING.md)，版本變更見 [更新記錄](CHANGELOG.md)。

## 與上游的關係

SayItLocally 修改自 [crosswk/SayIt](https://github.com/crosswk/SayIt)，基準為 commit [`4fdeae9`](https://github.com/crosswk/SayIt/commit/4fdeae9)（2026-11-09，0.2.5）。感謝原作者 crosswk 與所有貢獻者。

- 本 fork 自 2026-11-19 起修改，與上游不同的程式碼以 `[自訂]` 註解標示，完整變更見 Git 歷史。
- 上游的修正只挑本機模式用得到的，逐項手動移植。
- 上游的安裝檔與網頁版不含本 fork 的修改，隱私行為也不同。
- 倉庫裡的 `v0.2.5` 等標籤是上游版本，`v0.1.0` 也是上游的，不是本 fork 的 0.1.0。`v0.2.6-local.1` 是本 fork 的早期原始碼快照。
- 與 SayIt 本身有關的問題，請到 [上游倉庫](https://github.com/crosswk/SayIt/issues) 回報。

## 授權

[GNU Affero General Public License v3.0](LICENSE)。散布修改版，或以網路服務的形式提供時，須依同一授權提供對應的原始碼。第三方元件見 [第三方元件聲明](THIRD_PARTY_NOTICES.md)。
