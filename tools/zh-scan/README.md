# 儲存庫簡體掃描

`cloud-smoke` 在建置前執行掃描及負向測試。任何未列入白名單的命中、失效的白名單項目、掃描錯誤，以及未列入清單或已變更的圖片都會使步驟失敗。

從儲存庫根目錄執行下列指令。需要 Python 3.9 以上，以及 `client/src-tauri/rust-toolchain.toml` 指定的 Rust 和既有 Cargo 快取。

```sh
cargo +1.100.0 build --offline --locked --release --no-default-features \
  --manifest-path tools/zh-crosstest/Cargo.toml --bin zh-scan-convert
converter=tools/zh-crosstest/target/release/zh-scan-convert
python3 tools/zh-scan/test_scan.py "$converter"
python3 tools/zh-scan/scan.py --converter "$converter"
```

掃描讀取 Git 索引列出的工作目錄檔案。新增檔案要先加入索引才會被掃描。遇到無法解碼的文字檔會報錯。音檔、壓縮檔和二進位圖片的內部內容不在文字掃描範圍。SVG 除了文字掃描，也列在圖片清單。

每個含漢字的 UTF-8 行以 cp950、既有 ferrous-opencc 的 `s2twp` 與固定詞樣式檢查。重轉差異須同時伴隨 `s2t` 字形差異，藉此減少正體詞彙改寫造成的誤報。固定樣式補捉轉換器可能原樣回傳的字詞，覆蓋範圍限於清單中的用法。只被 `s2twp` 改寫的差異仍由 cp950 及固定樣式判定。掃描會解析 HTML 與 SVG 的漢字數字參照。程式語言的 Unicode 跳脫以原始碼中的字面形式處理，執行時產生的文字仍需另外驗證。掃描只列出候選，檔案原文不會被改寫。

先確認命中的上下文。`scan.py` 的上下文白名單記錄精確的替換對與使用理由，僅用於 `s2twp` 判準。其他可接受的命中在 `allowlist.json` 記錄相對路徑、判準、原行的 SHA-256 和個別理由，預設只接受一次。原行變更後重新審核該筆例外。

`images.tsv` 是人工檢視清單，包含路徑、SHA-256 與檢視備註。逐張檢查截圖中的介面文字及圖示、向量圖已轉為路徑的字樣。新增或更換圖片時，核對可見文字後更新雜湊並記錄結果。初始清單的備註為待人工覆核。掃描只核對清單與檔案，圖片文字的審核結論由人工記錄。
