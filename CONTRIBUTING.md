# 貢獻指南

SayItLocally 是個人自用的 fork，不接受外部 Pull Request，也沒有開放 Issues。歡迎依 [AGPL-3.0](LICENSE) 自行 fork 修改。

與 SayIt 本身有關的問題，請到 [上游倉庫](https://github.com/crosswk/SayIt/issues) 回報，並先確認在上游版本也會發生。

以下是維護本 fork 的做法。使用 AI 代理開發時，另須遵守 [代理指南](AGENTS.md)。

## 原則

- **隱私優先**：語音、文字與使用資訊都不離開本機。改動涉及連線、儲存、匯出或日誌時，先查 [外流風險登錄表](security/leak-register.md)。
- **差異要小**：與上游不同的程式碼以 `[自訂]` 註解標示，方便日後比對。
- **只用台灣正體**：介面、註解與文件都不得有簡體中文。介面文字要同時更新 `client/src/i18n/locales/` 的 `en.json` 與 `zh-TW.json`。
- **照實說明**：沒有實機驗證的項目要註明。

## 送出前的檢查

在 `client/` 執行，前端套件版本須與 `package-lock.json` 相符：

```sh
./node_modules/.bin/tsc --noEmit
npm run i18n:check
npm run lint
./node_modules/.bin/vitest run
```

在 `client/src-tauri/` 執行：

```sh
cargo test --offline --locked -- --skip keyboard::macos::tests::last_input_age_is_reported
```

- Vitest 有 17 項既有失敗，名稱必須與 [清單](handoff/vitest-known-failures-17.txt) 完全相同，因此指令結束碼為 1。
- 簡體字掃描見 [說明](tools/zh-scan/README.md)。
- 合併前手動執行 GitHub Actions 的 `cloud-smoke`。`Frontend checks` 與 `Run all Rust tests` 失敗時工作仍會顯示綠燈，要看日誌確認。

## Commit 與 Pull Request

- Commit 標題用英文祈使句，說明做了什麼，例如 `Skip restored punctuation where the retry dropped words`。
- 一個 commit 只做一件事。安全相關改動同步更新 `security/`。
- PR 說明寫清楚改了什麼、為什麼、怎麼驗證，以及哪些還沒驗證。
- 公開內容不寫本機路徑、信箱、帳號或主機名。
