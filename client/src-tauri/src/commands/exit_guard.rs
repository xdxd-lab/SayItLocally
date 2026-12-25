//! [自訂] SC-102：結束 App 時不丟還沒存入的歷史修改。
//!
//! 系統要求結束時不會等前端存檔，所以前端每次變動就把還沒存的整份交到這裡。每次結束都試著寫一次：
//! 存好就結束；存不進去就取消並提醒，同一份修改只提醒一次，再結束就放行。逾時而結果未知的算沒存入，
//! 之後才寫成功的由寫入執行緒補記。只放記憶體：不寫檔、不進日誌，存放文字的型別也不實作 Debug。

use crate::storage::{Storage, HISTORY_CLOSED_ERROR};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// 結束時在主執行緒最多等這麼久。
const WRITE_LIMIT: Duration = Duration::from_millis(2500);
/// 取消後這段時間內再來的結束也只取消。檢查時又按的 ⌘Q 會排隊，那時使用者還沒看到提醒。
const QUIET: Duration = Duration::from_secs(2);
/// 超過上限的只留編號與時間：寫不了，但仍會提醒。
const MAX_EDITS: usize = 200;
const MAX_BYTES: usize = 8 * 1024 * 1024;

pub static GUARD: Lazy<Arc<ExitGuard>> = Lazy::new(Arc::default);

/// 編號與編輯時間。前端保證時間只增不減也不重複，所以能分出新舊。
type Version = (String, i64);

/// 一筆還沒存的修改。`patch` 和前端自己存檔時送出的相同。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeldEdit {
    id: String,
    edited_at: i64,
    patch: Option<Value>,
}

impl HeldEdit {
    fn version(&self) -> Version {
        (self.id.clone(), self.edited_at)
    }
}

/// 同步的回覆，前端據此對齊。
#[derive(Default, Serialize)]
pub struct Synced {
    /// 頁面重新載入後第一次同步：這次交來的沒有採用，先接手原本留著的。
    held: Option<Vec<HeldEdit>>,
    /// 交來的各筆與 `own` 目前存到哪個時間。`own` 是結束時自己存好、還沒回報過的。
    saved: Vec<Version>,
    own: Vec<String>,
    /// 其中提醒過的，以及提醒的是哪一份。同一份再結束一次就會捨棄。
    warned: Vec<Version>,
    /// 用過的最晚編輯時間。
    latest: i64,
    cancels: u32,
}

#[derive(Default)]
struct Held {
    /// 交來這一份的是哪一次載入的頁面。
    page: String,
    edits: Vec<HeldEdit>,
    warned: Vec<Version>,
    saved: HashMap<String, i64>,
    /// 結束時自己存好、還沒回報的。前端可能已經復原，不再交來。
    unreported: HashSet<String>,
    cancels: u32,
    cancelled_at: Option<Instant>,
}

#[derive(Default)]
pub struct ExitGuard {
    held: Mutex<Held>,
    /// 還沒結束的寫入執行緒，包括逾時的。
    writing: Arc<()>,
}

impl ExitGuard {
    fn held(&self) -> MutexGuard<'_, Held> {
        self.held.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 前端目前還沒存的全部內容，取代上一份。
    fn sync(&self, page: String, mut edits: Vec<HeldEdit>, closed: impl Fn() -> bool) -> Result<Synced, String> {
        let mut held = self.held();
        if closed() {
            return Err(HISTORY_CLOSED_ERROR.into());
        }
        let times = held.edits.iter().map(|edit| edit.edited_at);
        let latest = times.chain(held.saved.values().copied()).max().unwrap_or(0);
        if held.page != page {
            held.page = page;
            held.unreported.clear(); // 新的頁面會重讀資料庫
            let kept = held.edits.iter().filter(|edit| edit.patch.is_some()).cloned().collect();
            return Ok(Synced { held: Some(kept), latest, ..Default::default() });
        }
        let own = std::mem::take(&mut held.unreported);
        let ids = edits.iter().map(|edit| &edit.id).chain(&own);
        let saved: HashMap<_, _> = ids.filter_map(|id| held.saved.get_key_value(id)).map(|(id, at)| (id.clone(), *at)).collect();
        edits.retain(|edit| saved.get(&edit.id).map_or(true, |at| edit.edited_at > *at));
        let mut bytes = 0;
        for (index, edit) in edits.iter_mut().enumerate() {
            bytes += edit.patch.as_ref().map_or(0, |patch| patch["llmText"].as_str().map_or(0, str::len));
            if index >= MAX_EDITS || bytes > MAX_BYTES {
                edit.patch = None;
            }
        }
        held.warned.retain(|(id, _)| edits.iter().any(|edit| edit.id == *id));
        held.edits = edits;
        Ok(Synced { held: None, saved: saved.into_iter().collect(), own: own.into_iter().collect(), warned: held.warned.clone(), latest, cancels: held.cancels })
    }

    /// 這一筆已經存到 `at`：同時或更早的文字都不再需要。`own` 是結束時自己存的，要一起記下才不會漏報。
    fn saved(&self, id: &str, at: i64, own: bool) {
        let mut held = self.held();
        held.unreported.extend(own.then(|| id.to_owned()));
        held.edits.retain(|edit| edit.id != id || edit.edited_at > at);
        held.warned.retain(|(other, warned)| other != id || *warned > at); // 否則之後新打的字會被當成沒存入
        let last = held.saved.entry(id.to_owned()).or_insert(at);
        *last = at.max(*last);
    }

    /// 前端的修改已經寫進資料庫。重新辨識的結果沒有編輯時間，有文字時取代留著的修改。
    pub fn written(&self, id: &str, patch: &Value) {
        if patch.get("llmText").is_none() {
            return;
        }
        self.held().unreported.remove(id); // 資料庫裡已經是前端自己寫的
        let edited_at = patch.get("manualEditedAt").and_then(Value::as_i64);
        let replaced = || {
            let held = self.held();
            let edit = held.edits.iter().find(|edit| edit.id == id && patch["isEmpty"] != true)?;
            Some(edit.edited_at)
        };
        if let Some(at) = edited_at.or_else(replaced) {
            self.saved(id, at, false);
        }
    }

    /// 比已經存好的更舊，不能蓋回去。或是結束時的寫入還卡著：跟著等會停住畫面，也就無法再結束一次。
    pub fn refuses(&self, id: &str, patch: &Value) -> bool {
        let older = |at| self.held().saved.get(id).is_some_and(|saved| at < *saved);
        Arc::strong_count(&self.writing) > 1 || patch.get("manualEditedAt").and_then(Value::as_i64).is_some_and(older)
    }

    /// 記錄已刪除。
    pub fn forget(&self, id: &str) {
        self.held().edits.retain(|edit| edit.id != id);
    }

    /// 歷史已清除，或即將被還原的備份取代。
    pub fn forget_all(&self) {
        self.held().edits.clear();
    }

    /// 使用者要求結束。剛取消而提醒過的還在時只取消，不寫入也不捨棄；從取消時起算，一直按著不會延長。
    fn ask(&self, quiet: Duration, write: impl FnOnce(Vec<HeldEdit>)) -> bool {
        let mut held = self.held();
        let reminded = held.edits.iter().any(|edit| held.warned.iter().any(|(id, _)| *id == edit.id));
        if !reminded || held.cancelled_at.map_or(true, |at| at.elapsed() >= quiet) {
            drop(held);
            if self.check(write) {
                return true;
            }
            held = self.held();
            held.cancelled_at = Some(Instant::now());
        }
        held.cancels += 1;
        false
    }

    /// 試著存入全部，回傳可不可以結束。沒存入的都提醒過才放行。
    fn check(&self, write: impl FnOnce(Vec<HeldEdit>)) -> bool {
        let edits = self.held().edits.clone();
        if edits.is_empty() {
            return true;
        }
        write(edits);
        let mut held = self.held();
        let left: Vec<_> = held.edits.iter().map(HeldEdit::version).collect();
        if left.iter().any(|version| !held.warned.contains(version)) {
            held.warned = left;
            return false;
        }
        if !left.is_empty() {
            log::warn!("[exit] unsaved history edits discarded: {}", left.len());
        }
        held.edits.clear(); // 結束前的最後一道不必再等一次
        true
    }
}

/// 在另一條執行緒逐筆寫入，最多等 `limit`。逾時就作廢還沒開始寫的；正在提交的收不回來，有結果時照樣
/// 記下。只要有寫進去的，放開資料庫後就呼叫 `landed`。
fn write_within(
    guard: &Arc<ExitGuard>,
    limit: Duration,
    edits: Vec<HeldEdit>,
    save: impl Fn(&str, &Value, &dyn Fn() -> bool) -> bool + Send + 'static,
    landed: impl FnOnce() + Send + 'static,
) {
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let cancelled = Arc::new(AtomicBool::new(false));
    let (owner, writing, stop) = (guard.clone(), guard.writing.clone(), cancelled.clone());
    let spawned = std::thread::Builder::new().spawn(move || {
        let done = (writing, done); // 出錯時也會放開
        let live = || !stop.load(Ordering::SeqCst);
        let mut any = false;
        for edit in edits {
            if edit.patch.as_ref().is_some_and(|patch| live() && save(&edit.id, patch, &live)) {
                owner.saved(&edit.id, edit.edited_at, true);
                any = true;
            }
        }
        drop(done);
        if any {
            landed();
        }
    });
    if spawned.is_ok() {
        let _ = finished.recv_timeout(limit);
    }
    cancelled.store(true, Ordering::SeqCst);
}

fn writer(app: &AppHandle) -> impl FnOnce(Vec<HeldEdit>) {
    let (db, app) = (app.clone(), app.clone());
    move |edits| {
        let save = move |id: &str, patch: &Value, live: &dyn Fn() -> bool| {
            db.state::<Storage>().history_save_if(id, patch, live).unwrap_or(false)
        };
        write_within(&GUARD, WRITE_LIMIT, edits, save, move || {
            let _ = app.emit_to("main", "history-exit-checked", ());
            let _ = app.emit("history-updated", ()); // 列表以資料庫為準，包括使用者已經按了捨棄的
        });
    }
}

/// 內部出錯時一律讓 App 結束，不能因為這裡的錯誤關不掉。
fn or_leave(check: impl FnOnce() -> bool) -> bool {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(check)).unwrap_or(true)
}

/// 現在可不可以結束。不可以時打開主視窗，由頁面上方的提醒說明。在主執行緒呼叫，不直接碰資料庫。
pub fn may_exit(app: &AppHandle) -> bool {
    or_leave(|| {
        let may = GUARD.ask(QUIET, writer(app));
        if !may {
            super::tray::show_main(app);
            let _ = app.emit_to("main", "history-exit-checked", ());
        }
        may
    })
}

/// 結束或重開前的最後一道，攔不到的結束方式直接走到這裡。
pub fn write_before_exit(app: &AppHandle) {
    if !or_leave(|| GUARD.check(writer(app))) {
        log::warn!("[exit] some history edits could not be saved");
    }
}

/// 同步指令，和 `history_update` 都在主執行緒依序執行，不碰資料庫。
#[tauri::command]
pub fn sync_history_edits(window: WebviewWindow, page: String, edits: Vec<HeldEdit>, storage: State<Storage>) -> Result<Synced, String> {
    if window.label() != "main" {
        return Err("Only the main window can hold history edits".into());
    }
    GUARD.sync(page, edits, || storage.history_is_closed())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::HISTORY_TEXT_KEPT_ERROR;
    use serde_json::json;
    use std::sync::mpsc::{channel, Receiver, Sender};

    const SOON: Duration = Duration::from_millis(100);
    const PAGE: &str = "page";

    fn patch(text: &str, at: i64) -> Value {
        json!({ "llmText": text, "charCount": text.chars().count(), "isEmpty": text.is_empty(), "manualEditedAt": at })
    }

    fn edit(id: &str, text: &str, at: i64) -> HeldEdit {
        serde_json::from_value(json!({ "id": id, "editedAt": at, "patch": patch(text, at) })).unwrap()
    }

    /// 重新辨識真正送出的內容，由前端測試確認和 `reprocessedHistoryPatch` 相同。
    fn recognized(kind: &str) -> Value {
        let all: Value = serde_json::from_str(include_str!("../../../src/lib/__tests__/reprocessedPatches.json")).unwrap();
        assert!(all[kind].as_object().unwrap().contains_key("manualEditedAt"));
        all[kind].clone()
    }

    /// 頁面已經接手過，之後的同步才會採用。
    fn guard() -> Arc<ExitGuard> {
        let guard = Arc::<ExitGuard>::default();
        assert!(sync(&guard, vec![]).held.is_some());
        guard
    }

    fn sync(guard: &ExitGuard, edits: Vec<HeldEdit>) -> Synced {
        guard.sync(PAGE.into(), edits, || false).unwrap()
    }

    fn storage(ids: &[&str]) -> Arc<Storage> {
        let storage = Storage::new(std::path::PathBuf::from(":memory:")).unwrap();
        fill(&storage, ids);
        Arc::new(storage)
    }

    fn fill(storage: &Storage, ids: &[&str]) {
        for id in ids {
            storage.history_add(&json!({ "id": id, "llmText": "原文", "charCount": 2, "durationSec": 1 })).unwrap();
        }
    }

    fn text(storage: &Storage, id: &str) -> Option<String> {
        let list = storage.history_list(None, false, None, None);
        list.into_iter().find(|record| record["id"] == id).map(|record| record["llmText"].as_str().unwrap().to_owned())
    }

    fn version(id: &str, at: i64) -> Version {
        (id.into(), at)
    }

    /// 與正式的寫入相同，只縮短時限。
    fn saves(guard: &Arc<ExitGuard>, db: &Arc<Storage>, limit: Duration) -> impl FnOnce(Vec<HeldEdit>) {
        let (guard, db) = (guard.clone(), db.clone());
        move |edits| write_within(&guard, limit, edits, move |id, patch, live| db.history_save_if(id, patch, live).unwrap_or(false), || {})
    }

    fn fails(_: Vec<HeldEdit>) {}

    fn never(_: Vec<HeldEdit>) {
        panic!("must not write")
    }

    fn until(ready: impl Fn() -> bool) {
        let started = Instant::now();
        while !ready() {
            assert!(started.elapsed() < Duration::from_secs(10), "timed out");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn idle(guard: &ExitGuard) -> bool {
        Arc::strong_count(&guard.writing) == 1
    }

    /// 停在提交途中的寫入，資料庫真的被鎖著。送出 () 才繼續；有結果時回報那時是否已經放開。
    fn slow_commit(guard: &Arc<ExitGuard>, db: &Arc<Storage>) -> (impl FnOnce(Vec<HeldEdit>), Sender<()>, Receiver<bool>) {
        let (resume, wait) = channel::<()>();
        let (tell, landed) = channel::<bool>();
        let (guard, db, wait) = (guard.clone(), db.clone(), Mutex::new(wait));
        let write = move |edits| {
            let save = move |id: &str, patch: &Value, live: &dyn Fn() -> bool| {
                db.history_save_if(id, patch, || {
                    let may = live();
                    wait.lock().unwrap().recv().unwrap();
                    may
                }).unwrap_or(false)
            };
            let owner = guard.clone();
            write_within(&guard, SOON, edits, save, move || tell.send(idle(&owner)).unwrap());
        };
        (write, resume, landed)
    }

    #[test]
    fn leaves_at_once_when_nothing_is_unsaved() {
        let guard = guard();
        assert!(guard.check(never));
        sync(&guard, vec![edit("a", "新", 5)]);
        sync(&guard, vec![]);
        assert!(guard.check(never));
    }

    #[test]
    fn saves_everything_once_with_statistics_and_leaves() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        sync(&guard, vec![edit("a", "新的文字", 5), edit("b", "", 6)]);
        assert!(guard.check(saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!((text(&db, "a").unwrap(), text(&db, "b").unwrap()), ("新的文字".into(), "".into()));
        assert_eq!(db.get("stats", None)["totalChars"], 4);
        assert!(guard.check(never), "the last chance before exit must not wait again");
    }

    #[test]
    fn the_same_unsaved_edit_only_holds_back_the_exit_once() {
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.check(fails));
        assert_eq!(sync(&guard, vec![edit("a", "新", 5)]).warned, [version("a", 5)]);
        let tried = std::cell::Cell::new(0);
        assert!(guard.check(|edits| tried.set(edits.len())));
        assert_eq!(tried.get(), 1, "every exit tries again, including earlier failures");
        assert!(guard.check(never), "discarded edits must not be written by the last chance");
    }

    #[test]
    fn the_second_exit_leaves_even_when_the_page_never_answers() {
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5), edit("b", "新", 6)]);
        assert!(!guard.check(fails));
        assert!(guard.check(fails));
    }

    #[test]
    fn a_new_failure_after_the_reminder_is_reminded_again() {
        // 同一筆又改了，但前端還沒跟上：回覆要讓它知道提醒過哪一份
        let guard = guard();
        sync(&guard, vec![edit("a", "一", 5)]);
        assert!(!guard.check(fails));
        assert_eq!(sync(&guard, vec![edit("a", "二", 6)]).warned, [version("a", 5)]);
        assert!(!guard.check(fails));
        // 別筆也一樣，已經提醒過的不影響
        sync(&guard, vec![edit("a", "二", 6), edit("b", "三", 7)]);
        assert!(!guard.check(fails));
        assert!(guard.check(fails));
    }

    #[test]
    fn a_reminder_ends_when_the_edit_is_saved_or_discarded() {
        for end in ["saved", "discarded"] {
            let guard = guard();
            sync(&guard, vec![edit("a", "一", 5)]);
            assert!(!guard.check(fails));
            if end == "saved" {
                // 重試還沒回來就又打了字，中間沒有送過空的清單
                sync(&guard, vec![edit("a", "二", 6)]);
                guard.written("a", &patch("一", 5));
            } else {
                sync(&guard, vec![]);
            }
            assert_eq!(sync(&guard, vec![edit("a", "三", 7)]).warned, [], "{end}");
        }
    }

    #[test]
    fn edits_are_saved_one_by_one_and_only_the_rest_is_unsaved() {
        let (guard, db) = (guard(), storage(&["a", "b", "c"]));
        db.db.lock().unwrap().execute_batch("CREATE TRIGGER t BEFORE UPDATE ON history_records WHEN old.id = 'b' BEGIN SELECT RAISE(ABORT, 'x'); END").unwrap();
        let all = || vec![edit("a", "甲", 5), edit("b", "乙", 6), edit("c", "丙", 7)];
        sync(&guard, all());
        assert!(!guard.check(saves(&guard, &db, WRITE_LIMIT)));
        let reply = sync(&guard, all());
        let mut saved = reply.saved;
        saved.sort();
        assert_eq!((saved, reply.warned), (vec![version("a", 5), version("c", 7)], vec![version("b", 6)]));
        assert_eq!(["a", "b", "c"].map(|id| text(&db, id).unwrap()), ["甲", "原文", "丙"]);
    }

    #[test]
    fn an_older_text_never_replaces_a_newer_saved_one() {
        let (guard, db) = (guard(), storage(&["a"]));
        sync(&guard, vec![edit("a", "新", 6), edit("gone", "x", 1)]);
        guard.held().edits[1].patch = None; // 另一筆存不進去，結束因此取消
        assert!(!guard.check(saves(&guard, &db, WRITE_LIMIT)));
        assert!(guard.refuses("a", &patch("舊", 5)));
        assert!(!guard.refuses("a", &patch("新", 6)) && !guard.refuses("a", &patch("更新", 7)));
        assert!(!guard.refuses("b", &patch("別筆", 1)) && !guard.refuses("a", &json!({ "audioFilePath": "x" })));
        // 晚到的舊同步也不收，並告訴前端存到哪裡
        assert_eq!(sync(&guard, vec![edit("a", "舊", 5)]).saved, [version("a", 6)]);
        assert!(guard.check(never));
        // 前端自己存好的也一樣；存好期間又改過的留著
        sync(&guard, vec![edit("a", "再改", 8)]);
        guard.written("a", &patch("中間", 7));
        assert_eq!(guard.held().edits.len(), 1);
        guard.written("a", &patch("再改", 8));
        assert!(guard.held().edits.is_empty());
        sync(&guard, vec![edit("a", "還沒同步到最新", 9)]);
        guard.written("a", &patch("最新", 10));
        assert!(guard.held().edits.is_empty(), "older than what was just saved");
        guard.written("a", &patch("舊", 3));
        assert_eq!(guard.held().saved["a"], 10);
    }

    #[test]
    fn only_a_reprocessed_result_with_text_replaces_the_edit() {
        let guard = guard();
        sync(&guard, vec![edit("a", "修改", 5)]);
        guard.written("a", &json!({ "audioFilePath": "x" }));
        guard.written("a", &recognized("empty"));
        assert_eq!(guard.held().edits.len(), 1, "the page keeps its edit too");
        guard.written("a", &recognized("text"));
        assert!(guard.held().edits.is_empty());
        assert_eq!(sync(&guard, vec![edit("a", "修改", 5)]).saved, [version("a", 5)]);
        assert!(guard.check(never));
    }

    #[test]
    fn an_empty_reprocessed_result_never_wipes_an_edit_saved_at_exit() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        let empty = recognized("empty");
        sync(&guard, vec![edit("a", "修改", 5)]);
        assert!(guard.check(saves(&guard, &db, WRITE_LIMIT)));
        // 代碼要和「暫停修改」分開，否則前端會一直重試
        assert!(db.history_update("a", &empty).unwrap_err().to_string().contains(HISTORY_TEXT_KEPT_ERROR));
        assert_eq!(text(&db, "a").unwrap(), "修改");
        // 沒改過的、清成空白的，以及使用者自己清空，都照常寫入
        db.history_update("b", &empty).unwrap();
        db.history_update("a", &patch("", 6)).unwrap();
        db.history_update("a", &empty).unwrap();
        // 有文字的結果取代修改；之後不再是手動修改的，空的結果照原本的規則由前端判斷
        db.history_update("a", &patch("再改", 7)).unwrap();
        db.history_update("a", &recognized("text")).unwrap();
        assert_eq!(text(&db, "a").unwrap(), "辨識結果");
        db.history_update("a", &empty).unwrap();
    }

    #[test]
    fn an_exit_queued_while_the_first_one_was_checking_only_cancels() {
        let guard = guard();
        assert!(guard.ask(QUIET, never), "nothing unsaved leaves at once");
        sync(&guard, vec![edit("a", "新", 5)]);
        // 時間從檢查結束時起算，檢查本身花的時間不算在內
        assert!(!guard.ask(SOON, |_| std::thread::sleep(SOON * 2)));
        assert!(!guard.ask(SOON, never), "neither written nor discarded");
        assert_eq!(guard.held().edits.len(), 1);
        // 一直按著也不會延長
        let started = Instant::now();
        while !guard.ask(SOON, fails) {
            assert!(started.elapsed() < SOON * 10, "holding the key must not keep the app open");
            std::thread::sleep(SOON / 10);
        }
        assert!(guard.ask(QUIET, never));
    }

    #[test]
    fn the_page_learns_about_every_cancelled_exit() {
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.ask(QUIET, fails));
        assert_eq!(sync(&guard, vec![edit("a", "新", 5)]).cancels, 1);
        assert!(!guard.ask(QUIET, never));
        let reply = sync(&guard, vec![edit("a", "新", 5)]);
        assert_eq!((reply.cancels, reply.warned), (2, vec![version("a", 5)]));
    }

    #[test]
    fn right_after_a_cancelled_exit_only_a_visible_reminder_holds_the_app() {
        // 提醒後立刻存好或捨棄：沒有未存的，直接結束
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.ask(QUIET, fails));
        guard.written("a", &patch("新", 5));
        assert!(guard.ask(QUIET, never));
        // 提醒過的刪掉了，剩下的是還沒提醒過的：照常寫入，寫不進去要提醒
        sync(&guard, vec![edit("b", "新", 6)]);
        assert!(!guard.ask(QUIET, fails));
        sync(&guard, vec![edit("b", "新", 6), edit("c", "新", 7)]);
        guard.forget("b");
        let tried = std::cell::Cell::new(false);
        assert!(!guard.ask(QUIET, |_| tried.set(true)));
        assert!(tried.get());
        assert_eq!(sync(&guard, vec![edit("c", "新", 7)]).warned, [version("c", 7)]);
        // 同一筆又改了幾個字：畫面上仍有提醒，先只取消；之後再提醒新的那一份
        sync(&guard, vec![edit("c", "再改", 8)]);
        assert!(!guard.ask(QUIET, never));
        assert!(!guard.ask(Duration::ZERO, fails));
        assert!(guard.ask(Duration::ZERO, fails));
    }

    #[test]
    fn the_last_chance_still_writes_right_after_a_cancelled_exit() {
        let (guard, db) = (guard(), storage(&["a"]));
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.ask(QUIET, fails));
        assert!(guard.check(saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(text(&db, "a").unwrap(), "新");
    }

    #[test]
    fn a_text_saved_at_exit_is_reported_even_after_the_page_reverted_it() {
        let (guard, db) = (guard(), storage(&["a"]));
        let blocked = || HeldEdit { patch: None, ..edit("b", "存不進去", 6) };
        sync(&guard, vec![edit("a", "新", 5), blocked()]);
        assert!(!guard.ask(QUIET, saves(&guard, &db, WRITE_LIMIT)));
        // 前端已經復原成原文，不再交來
        let reply = sync(&guard, vec![blocked()]);
        assert_eq!((reply.saved, reply.own), (vec![version("a", 5)], vec!["a".to_owned()]));
        let reply = sync(&guard, vec![blocked()]);
        assert_eq!((reply.saved, reply.own), (vec![], vec![]), "reported once");
        // 之後再交來，仍會說存到哪裡，但不是剛存的
        let reply = sync(&guard, vec![edit("a", "又打", 6), blocked()]);
        assert_eq!((reply.saved, reply.own), (vec![version("a", 5)], vec![]));
        // 復原的文字比較新，存得進去
        assert!(!guard.refuses("a", &patch("原文", 7)));
        // 前端自己存好的不必回報；重新載入的頁面會重讀資料庫
        guard.written("a", &patch("原文", 7));
        assert_eq!(sync(&guard, vec![]).saved, []);
        sync(&guard, vec![edit("a", "新", 8), blocked()]);
        guard.ask(Duration::ZERO, saves(&guard, &db, WRITE_LIMIT));
        guard.sync("reloaded".into(), vec![], || false).unwrap();
        assert_eq!(guard.sync("reloaded".into(), vec![], || false).unwrap().saved, []);
    }

    #[test]
    fn a_text_saved_at_exit_is_not_reported_once_the_page_wrote_its_own() {
        for (written, told) in [(patch("再改", 7), false), (recognized("text"), false), (json!({ "audioFilePath": "x" }), true)] {
            let (guard, db) = (guard(), storage(&["a"]));
            let blocked = HeldEdit { patch: None, ..edit("b", "存不進去", 6) };
            sync(&guard, vec![edit("a", "新", 5), blocked]);
            assert!(!guard.ask(QUIET, saves(&guard, &db, WRITE_LIMIT)));
            guard.written("a", &written);
            assert_eq!(!sync(&guard, vec![edit("a", "又打", 8)]).own.is_empty(), told, "{written}");
        }
    }

    #[test]
    fn going_back_to_the_original_text_is_ordered_but_not_marked_as_edited() {
        let (guard, db) = (guard(), storage(&["a"]));
        db.history_update("a", &patch("半途", 5)).unwrap();
        let mut original = edit("a", "原文", 6);
        original.patch.as_mut().unwrap()["keepUnedited"] = true.into();
        guard.saved("a", 7, false);
        assert!(guard.refuses("a", original.patch.as_ref().unwrap()), "still older than what was saved");
        original.edited_at = 8;
        original.patch.as_mut().unwrap()["manualEditedAt"] = 8.into();
        sync(&guard, vec![original]);
        assert!(guard.check(saves(&guard, &db, WRITE_LIMIT)));
        let record = db.history_list(None, false, None, None).remove(0);
        assert_eq!((&record["llmText"], &record["manualEditedAt"]), (&json!("原文"), &Value::Null));
        assert!(record.get("keepUnedited").is_none(), "only an instruction, never stored");
        assert!(guard.refuses("a", &patch("舊", 7)));
    }

    #[test]
    fn deleted_records_neither_come_back_nor_hold_back_the_exit() {
        let (guard, db) = (guard(), storage(&["b"]));
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]);
        guard.forget("a");
        assert_eq!(guard.held().edits.len(), 1);
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]); // 刪除前送出的同步晚到
        assert!(guard.check(saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!((text(&db, "a"), text(&db, "b").unwrap()), (None, "乙".into()));

        sync(&guard, vec![edit("b", "丙", 7)]);
        guard.forget_all();
        assert!(guard.check(never));
    }

    #[test]
    fn a_reloaded_page_takes_over_before_its_own_list_counts() {
        let guard = guard();
        guard.written("b", &patch("存好的", 9));
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.check(fails));
        let first = guard.sync("reloaded".into(), vec![], || false).unwrap();
        let held = first.held.unwrap();
        assert_eq!((held[0].version(), &held[0].patch), (version("a", 5), &Some(patch("新", 5))));
        assert_eq!(first.latest, 9, "later edits must sort after everything already saved");
        // 接手後送回來，仍是提醒過的同一份
        let second = guard.sync("reloaded".into(), held, || false).unwrap();
        assert!(second.held.is_none());
        assert_eq!(second.warned, [version("a", 5)]);
        assert!(guard.check(fails));

        guard.sync("reloaded".into(), vec![edit("a", "更新", 12)], || false).unwrap();
        assert_eq!(guard.sync("again".into(), vec![], || false).unwrap().latest, 12);
    }

    #[test]
    fn edits_over_the_limit_are_reminded_instead_of_dropped() {
        let many: Vec<_> = (0..MAX_EDITS + 1).map(|index| edit(&index.to_string(), "字", 5)).collect();
        let big = "x".repeat(MAX_BYTES);
        for (edits, kept) in [(many, MAX_EDITS), (vec![edit("a", &big, 5), edit("b", "字", 6)], 1)] {
            let guard = guard();
            sync(&guard, edits);
            assert_eq!(guard.held().edits.iter().filter(|edit| edit.patch.is_some()).count(), kept);
            let saves_all = |edits: Vec<HeldEdit>| write_within(&guard, WRITE_LIMIT, edits, |_, _, _| true, || {});
            assert!(!guard.check(saves_all));
            assert_eq!(guard.held().warned.len(), 1);
            assert!(guard.check(saves_all));
        }
    }

    #[test]
    fn nothing_is_accepted_while_the_history_is_closed() {
        let guard = guard();
        assert_eq!(guard.sync(PAGE.into(), vec![edit("a", "新", 5)], || true).err().unwrap(), HISTORY_CLOSED_ERROR);
        assert!(guard.check(never));
    }

    #[test]
    fn the_exit_is_bounded_while_the_database_is_stuck() {
        let (guard, db) = (guard(), storage(&["a"]));
        sync(&guard, vec![edit("a", "新", 5)]);
        let stuck = db.db.lock().unwrap();
        let started = Instant::now();
        assert!(!guard.check(saves(&guard, &db, SOON)));
        // 還卡著時，前端的存檔要立刻回絕，否則主執行緒跟著停住；連錄音路徑也一樣（前端會重試）
        assert!(guard.refuses("a", &patch("新", 5)) && guard.refuses("b", &json!({ "audioFilePath": "x" })));
        assert_eq!(sync(&guard, vec![edit("a", "新", 5)]).warned, [version("a", 5)]);
        assert!(guard.check(saves(&guard, &db, SOON)));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(stuck);
        until(|| idle(&guard));
        assert_eq!(text(&db, "a").unwrap(), "原文", "a cancelled write must not land later");
        assert!(!guard.refuses("a", &patch("新", 5)));
    }

    #[test]
    fn a_cancelled_write_waiting_for_another_connection_never_lands() {
        let dir = std::env::temp_dir().join(format!("sayitlocally-exit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("history.db");
        let db = Arc::new(Storage::new(path.clone()).unwrap());
        fill(&db, &["a"]);
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5)]);
        let other = rusqlite::Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        assert!(!guard.check(saves(&guard, &db, SOON)));
        assert!(!idle(&guard), "still waiting for the write lock");
        other.execute_batch("ROLLBACK").unwrap();
        until(|| idle(&guard));
        assert_eq!(text(&db, "a").unwrap(), "原文");
        drop((db, other));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_commit_that_finishes_after_the_timeout_counts_as_saved() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        let all = || vec![edit("a", "新", 5), edit("b", "新", 6)];
        sync(&guard, all());
        let (write, resume, landed) = slow_commit(&guard, &db);
        assert!(!guard.check(write));
        assert!(landed.try_recv().is_err());
        resume.send(()).unwrap();
        assert!(landed.recv_timeout(Duration::from_secs(5)).unwrap(), "the page is told after the database is free");
        assert_eq!((text(&db, "a").unwrap(), text(&db, "b").unwrap()), ("新".into(), "原文".into()));
        let reply = sync(&guard, all());
        assert_eq!((reply.saved, reply.warned), (vec![version("a", 5)], vec![version("b", 6)]));
    }

    #[test]
    fn a_late_commit_keeps_the_newer_edit() {
        let (guard, db) = (guard(), storage(&["a"]));
        sync(&guard, vec![edit("a", "一", 5)]);
        let (write, resume, landed) = slow_commit(&guard, &db);
        assert!(!guard.check(write));
        sync(&guard, vec![edit("a", "二", 6)]);
        resume.send(()).unwrap();
        landed.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(guard.check(saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(text(&db, "a").unwrap(), "二");
    }

    #[test]
    fn a_restore_stops_a_write_that_is_waiting_for_the_database() {
        let (guard, db) = (guard(), storage(&["a"]));
        sync(&guard, vec![edit("a", "舊", 5)]);
        let restoring = db.db.lock().unwrap();
        let gate = db.close_history();
        let release = std::thread::spawn({
            let guard = guard.clone();
            move || until(|| !idle(&guard))
        });
        std::thread::scope(|scope| {
            let exit = scope.spawn(|| guard.check(saves(&guard, &db, WRITE_LIMIT)));
            release.join().unwrap();
            drop(restoring);
            assert!(!exit.join().unwrap());
        });
        assert_eq!(text(&db, "a").unwrap(), "原文");
        // 重疊的還原要全部放開才算
        let second = db.close_history();
        drop(gate);
        assert!(db.history_is_closed() && db.history_update("a", &patch("舊", 5)).is_err());
        drop(second);
        assert!(db.history_update("a", &patch("新", 6)).is_ok());
    }

    #[test]
    fn internal_errors_let_the_app_leave() {
        assert!(or_leave(|| panic!("simulated")));
        assert!(!or_leave(|| false));
        // 寫入執行緒出錯：當成沒存入，不必等到逾時，也不會一直以為還在寫
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5)]);
        let started = Instant::now();
        let broken = |edits| write_within(&guard, WRITE_LIMIT, edits, |_, _, _| panic!("simulated"), || {});
        assert!(!guard.check(broken));
        assert!(started.elapsed() < WRITE_LIMIT);
        assert!(guard.check(broken));
        until(|| idle(&guard));
    }

    /// 接線要有執行中的 App 才測得到，這裡只確認沒有被拿掉。
    #[test]
    fn every_way_out_goes_through_the_guard() {
        fn body<'a>(source: &'a str, start: &str) -> &'a str {
            let rest = &source[source.find(start).unwrap_or_else(|| panic!("{start} not found"))..];
            &rest[..rest.find("\n}\n").unwrap()]
        }
        let main = include_str!("../main.rs");
        let requested = &main[main.find("RunEvent::ExitRequested {").unwrap()..];
        assert!(requested[..400].contains("exit_guard::may_exit(app_handle)") && requested[..400].contains("api.prevent_exit()"));
        let exit = &main[main.find("RunEvent::Exit = event").unwrap()..];
        assert!(exit[..exit.find("flush_debug_log(").unwrap()].contains("exit_guard::write_before_exit(app_handle)"));

        let guard = include_str!("exit_guard.rs").split("#[cfg(test)]").next().unwrap();
        let may_exit = body(guard, "pub fn may_exit(");
        assert!(may_exit.contains("GUARD.ask(QUIET, writer(app))"));
        assert!(body(guard, "pub fn write_before_exit(").contains("GUARD.check(writer(app))"), "the last chance has no second try");
        assert!(may_exit.contains("show_main(app)") && may_exit.contains("history-exit-checked"));
        assert!(!may_exit.contains("history-updated"), "reading the list would wait for a stuck database");
        let writer = body(guard, "fn writer(");
        assert!(writer.contains("history-exit-checked") && writer.contains("history-updated"));
        assert!(!guard.contains("derive(Debug"));

        let tray = include_str!("tray.rs").split("#[cfg(test)]").next().unwrap();
        assert!(!tray.contains("PredefinedMenuItem::quit"), "the system item skips ExitRequested");
        assert!(tray.contains("APP_MENU_QUIT => return app.exit(0)"));

        let backup = include_str!("backup.rs");
        let restart = body(backup, "pub fn restart_app(");
        assert!(restart[..restart.find("app.restart()").unwrap()].contains("write_before_exit(&app)"));
        let import = body(backup, "pub async fn import_full(");
        let order = ["close_history()", "GUARD.forget_all()", "apply_full_backup(", "std::mem::forget(gate)"].map(|step| import.find(step).unwrap());
        assert!(order.windows(2).all(|pair| pair[0] < pair[1]));
        // 只匯入設定時歷史沒有被取代，不能擋錄音連回記錄
        assert!(!body(backup, "pub async fn import_config(").contains("close_history"));
        let storage = include_str!("storage.rs");
        assert!(body(storage, "pub fn history_update(").contains("GUARD.refuses(&id, &patch)"));
        assert!(body(storage, "pub fn history_update(").contains("GUARD.written(&id, &patch)"));
        assert!(body(storage, "pub fn history_delete(").contains("GUARD.forget(&id)"));
        assert!(body(storage, "pub async fn history_clear_retained(").contains("GUARD.forget_all()"));
    }
}
