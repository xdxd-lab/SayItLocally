# SayItLocally 代理指南

[crosswk/SayIt](https://github.com/crosswk/SayIt) 的個人 fork，只在本機辨識，macOS 自用。擁有者的完整決定見 [handoff/README.md](handoff/README.md) 第 2 節，隱私風險與進度見 [security/](security/README.md)。建置與開發說明見 [README](README.md) 與 [CONTRIBUTING](CONTRIBUTING.md)，與本檔衝突時以本檔為準。

## 須先取得擁有者同意

- 建置、開啟或執行 App。包括 `tauri dev`、`npm run dev` 與 `client/scripts/macos/build-offline.sh`。
- 下載或新增依賴、模型與工具。
- 推送、合併、發布、刪除檔案或分支、變更 repo 設定。PR 只開到本 fork，不開到上游。

本機一律不執行 `npm install` 與 `npm ci`，前端套件由雲端安裝。需要本機驗證時，在 repo 外從 npm 快取解出套件，逐一核對鎖檔雜湊。

不強推，不改寫歷史，不移動既有標籤。`backup/pre-rewrite-2026-11-20` 只在本機保留，不得推送、合併或取用。

## 隱私

- 語音、文字與使用資訊都不離開本機。改動涉及連線、儲存、匯出或日誌時，先查 `security/leak-register.md` 的既有決定。
- 維持停用雲端辨識、公告、更新檢查與遙測。AI 整理、歷史與錄音保存預設關閉。嚴禁 DeepSeek，日後的 AI 整理只考慮本機 Ollama。
- CSP 只限制 WebView。Rust 端連線在 `client/src-tauri/src/` 另行把關：`main.rs` 決定註冊哪些指令，`providers/registry.rs` 用 `net_policy.rs` 的判定只放行本機 Ollama，`models/downloader.rs` 限定模型下載與轉址的主機。不重新註冊已停用的雲端、串流、WebDAV 與更新指令。
- 公開檔案、commit 與 PR 不寫本機路徑、信箱、帳號、主機名、內部代稱或 Claude session 連結。commit 用 noreply 信箱。
- 測試只用 repo 內附的音檔。

## 文字

- 介面、註解、文件、圖片與辨識輸出都不得有簡體中文，一律用台灣正體，「臺」寫成「台」。比對用的簡體字串以 Unicode 跳脫保存。
- 介面文字同時更新 `client/src/i18n/locales/` 的 `en.json` 與 `zh-TW.json`。
- 自動轉換會改錯正體詞，例如把「通過」改成「透過」。批次轉換後逐行複查。

## 架構

- `client/src/`：React 介面。錄音流程在 `services/recorder/`，呼叫 Rust 的橋接在 `services/bridge.ts`。
- `client/src-tauri/src/`：Rust 端。`models/` 管理模型下載與本機辨識，`inject/` 負責貼上文字，`storage/` 是資料庫，`commands/` 是前端可呼叫的指令，`zh_output.rs` 將輸出轉成正體。
- `tools/zh-scan/`：簡體掃描與圖片清單。`tools/zh-crosstest/`：轉換套件比較與掃描用的轉換器。

## 修改與移植

- 與上游不同的程式碼以 `[自訂]` 註解標示，改動盡量小，方便日後比對。
- 上游修正逐項手動移植，不整批合併或 cherry-pick。上游 commit 常混有簡體、雲端與 DeepSeek 程式。
- 移植貼上功能時，保留 macOS 貼上前的焦點核對。移植辨識輸出時，確認沒有與 `s2twp` 轉換重複。
- 安全相關改動同步更新 `security/`。紀錄只追加，編號接續最後一筆 SC 與 L，更正另寫補記。

## 驗證

在 repo 根目錄執行。

```sh
(cd client/src-tauri && cargo test --offline --locked -- --skip keyboard::macos::tests::last_input_age_is_reported)
(cd client && ./node_modules/.bin/tsc --noEmit && npm run i18n:check && npm run lint -- --max-warnings 0 && ./node_modules/.bin/vitest run)
```

- 略過的 Rust 測試在本機會停住。
- 前端結果要算數，`node_modules` 的版本須與 `package-lock.json` 相符，先核對再跑。repo 內的 `client/node_modules` 可能是舊版，相符的環境依前述方式在 repo 外準備。
- 不用 `npx --no-install`。缺少套件時，它可能改用別處的 TypeScript 並回報成功。
- Vitest 必須全數通過，lint 不得有錯誤或警告。不要用略過測試或放寬斷言的方式通過。`handoff/vitest-known-failures-17.txt` 只是舊紀錄。
- 簡體掃描的指令與白名單規則見 [tools/zh-scan/README.md](tools/zh-scan/README.md)。新檔先加入 Git 索引才會被掃描，圖片變更須人工檢視並更新 `images.tsv`。
- 雲端驗證手動觸發 `cloud-smoke.yml`，使用預設的 `runner=macos-15-intel`。任何一個步驟失敗都會讓工作變紅。`Run all Rust tests` 與 `Frontend checks` 排在最後，前面的辨識失敗時仍會執行。
- 雲端結果不能代替 Apple Silicon 上的 `.app`、Metal 與實際連線驗證。未實機驗證的項目照實註明。
