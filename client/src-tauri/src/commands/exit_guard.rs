//! [自訂] SC-102：結束 App 時不丟還沒存入的歷史修改。
//!
//! 系統要求結束時不會等前端存檔，所以前端每次變動就把還沒存的整份交到這裡。每次結束都試著寫一次：
//! 存好就結束；存不進去就取消並提醒，同一份修改只提醒一次，再結束就放行。取消時資料庫一定和原本相同，
//! 見 `plan`。只放記憶體：不寫檔、不進日誌，存放文字的型別也不實作 Debug。

use crate::storage::{Storage, HISTORY_CLOSED_ERROR};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

/// 結束時在主執行緒每一段最多等這麼久，還沒開始提交就作廢。
const WRITE_LIMIT: Duration = Duration::from_millis(2000);
/// 已經開始提交的收不回來，再等這麼久的結果。
const COMMIT_LIMIT: Duration = Duration::from_millis(500);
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
    /// 交來的之中提醒過的，以及提醒的是哪一份。同一份再結束一次就會捨棄。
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
    cancels: u32,
    cancelled_at: Option<Instant>,
    /// 確定要結束，不再接受歷史修改：晚到的寫入會蓋掉剛存好的。
    leaving: bool,
}

/// 結束時怎麼存，分成（一起存, 逐筆存）。擁有者表示這是暫時的決定（SC-102），日後要換只改這裡。
///
/// 還沒提醒過的一起存，有一筆存不進去就一筆都不存，並取消結束：放棄修改時不必把原文存回。都存好就確定
/// 會結束，提醒過的才逐筆盡量存。攔不到的結束（`last`）已經沒有下一次，全部逐筆存。
fn plan(edits: Vec<HeldEdit>, warned: &[Version], last: bool) -> Plan {
    edits.into_iter().partition(|edit| !last && !warned.contains(&edit.version()))
}
type Plan = (Vec<HeldEdit>, Vec<HeldEdit>);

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
            let kept = held.edits.iter().filter(|edit| edit.patch.is_some()).cloned().collect();
            return Ok(Synced { held: Some(kept), latest, ..Default::default() });
        }
        edits.retain(|edit| held.saved.get(&edit.id).map_or(true, |at| edit.edited_at > *at));
        let mut bytes = 0;
        for (index, edit) in edits.iter_mut().enumerate() {
            let size = edit.patch.as_ref().map_or(0, |patch| patch["llmText"].as_str().map_or(0, str::len));
            if index >= MAX_EDITS || bytes + size > MAX_BYTES {
                edit.patch = None;
            } else {
                bytes += size; // 只算留下的，否則一筆太大，後面的都存不了
            }
        }
        held.warned.retain(|(id, _)| edits.iter().any(|edit| edit.id == *id));
        held.edits = edits;
        Ok(Synced { held: None, warned: held.warned.clone(), latest, cancels: held.cancels })
    }

    /// 這一筆已經存到 `at`：同時或更早的文字都不再需要。
    fn saved(&self, id: &str, at: i64) {
        let mut held = self.held();
        held.edits.retain(|edit| edit.id != id || edit.edited_at > at);
        held.warned.retain(|(other, warned)| other != id || *warned > at); // 否則之後新打的字會被當成沒存入
        let last = held.saved.entry(id.to_owned()).or_insert(at);
        *last = at.max(*last);
    }

    /// 前端的修改已經寫進資料庫。重新辨識的結果沒有編輯時間，有文字時取代留著的修改。
    pub fn written(&self, id: &str, patch: &Value) {
        let replaced = patch.get("llmText").is_some() && patch["isEmpty"] != true;
        let held = || self.held().edits.iter().find(|edit| replaced && edit.id == id).map(|edit| edit.edited_at);
        if let Some(at) = patch.get("manualEditedAt").and_then(Value::as_i64).or_else(held) {
            self.saved(id, at);
        }
    }

    /// 正要結束，或結束時的寫入還卡著：跟著等會停住畫面，也就無法再結束一次。
    pub fn refuses(&self) -> bool {
        Arc::strong_count(&self.writing) > 1 || self.held().leaving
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
    fn ask(&self, quiet: Duration, write: impl FnOnce(Plan) -> bool) -> bool {
        let mut held = self.held();
        let reminded = held.edits.iter().any(|edit| held.warned.iter().any(|(id, _)| *id == edit.id));
        if !reminded || held.cancelled_at.map_or(true, |at| at.elapsed() >= quiet) {
            drop(held);
            if self.check(false, write) {
                return true;
            }
            held = self.held();
            held.cancelled_at = Some(Instant::now());
        }
        held.cancels += 1;
        false
    }

    /// 試著存入，回傳可不可以結束。沒存入的都提醒過才放行。`write` 回傳 true 表示正在提交，等不到結果：
    /// 當成已經存好，不能取消結束，否則之後才存好的會是使用者已經放棄的字。
    fn check(&self, last: bool, write: impl FnOnce(Plan) -> bool) -> bool {
        let held = self.held();
        if held.edits.is_empty() {
            return true;
        }
        let edits = plan(held.edits.clone(), &held.warned, last);
        drop(held);
        let committing = write(edits);
        let mut held = self.held();
        let left: Vec<_> = held.edits.iter().map(HeldEdit::version).collect();
        if !committing && left.iter().any(|version| !held.warned.contains(version)) {
            held.warned = left;
            return false;
        }
        if !left.is_empty() {
            log::warn!("[exit] history edits not confirmed as saved: {}", left.len());
        }
        held.edits.clear(); // 結束前的最後一道不必再等一次
        held.leaving = true;
        true
    }
}

/// 寫入的進度。寫入端提交前、主執行緒逾時時各搶一次，先到的算數。
const WRITING: u8 = 0;
const COMMITTING: u8 = 1;
const STOPPED: u8 = 2;

/// 照 `plan` 分好的寫入，回傳 true 表示提交還沒有結果。`save` 把交給它的放在同一個交易，提交前要先問能不能提交。
/// 一起存的沒存好就不碰其他的。逐筆存的時間另外算：前面用掉的時間不能讓提醒過的沒重試就捨棄。
fn write_within(
    guard: &Arc<ExitGuard>,
    limit: Duration,
    (together, each): Plan,
    save: impl Fn(&[(&str, &Value)], &dyn Fn() -> bool) -> bool + Send + Sync + 'static,
) -> bool {
    let (save, first) = (Arc::new(save), together.iter().map(HeldEdit::version).collect::<Vec<_>>());
    let committing = !together.is_empty() && write_batches(guard, limit, vec![together], save.clone());
    // 看留著的內容，不看有沒有逾時：可能剛好在逾時的那一刻存好
    if !committing && guard.held().edits.iter().any(|edit| first.contains(&edit.version())) {
        return false;
    }
    !each.is_empty() && write_batches(guard, limit, each.into_iter().map(|edit| vec![edit]).collect(), save) || committing
}

/// 在另一條執行緒寫入，每批一個交易。`limit` 內沒開始提交就作廢，之後一定不會再寫進去；已經在提交的再等一下。
fn write_batches(
    guard: &Arc<ExitGuard>,
    limit: Duration,
    batches: Vec<Vec<HeldEdit>>,
    save: Arc<impl Fn(&[(&str, &Value)], &dyn Fn() -> bool) -> bool + Send + Sync + 'static>,
) -> bool {
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let state = Arc::new(AtomicU8::new(WRITING));
    let (owner, writing, stage) = (guard.clone(), guard.writing.clone(), state.clone());
    let _ = std::thread::Builder::new().spawn(move || {
        let _done = (writing, done); // 出錯時也會放開
        let turn = |from, to| stage.compare_exchange(from, to, Ordering::SeqCst, Ordering::SeqCst).is_ok();
        let store = |edits: &[HeldEdit]| {
            // 超過上限而沒有內容的存不了
            let all: Option<Vec<_>> = edits.iter().map(|edit| Some((edit.id.as_str(), edit.patch.as_ref()?))).collect();
            let stored = all.is_some_and(|all| stage.load(Ordering::SeqCst) != STOPPED && save(&all, &|| turn(WRITING, COMMITTING)));
            if stored {
                edits.iter().for_each(|edit| owner.saved(&edit.id, edit.edited_at));
            }
            turn(COMMITTING, WRITING); // 要在記下結果之後
        };
        batches.iter().for_each(|edits| store(edits));
    });
    let late = |limit| finished.recv_timeout(limit) == Err(RecvTimeoutError::Timeout);
    late(limit) && state.swap(STOPPED, Ordering::SeqCst) == COMMITTING && late(COMMIT_LIMIT)
}

fn writer(app: &AppHandle) -> impl FnOnce(Plan) -> bool {
    let db = app.clone();
    move |plan| {
        write_within(&GUARD, WRITE_LIMIT, plan, move |edits, may_commit| {
            db.state::<Storage>().history_save_all(edits, may_commit).unwrap_or(false)
        })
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
    if !or_leave(|| GUARD.check(true, writer(app))) {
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
    fn saves(guard: &Arc<ExitGuard>, db: &Arc<Storage>, limit: Duration) -> impl FnOnce(Plan) -> bool {
        let (guard, db) = (guard.clone(), db.clone());
        move |plan| write_within(&guard, limit, plan, move |edits, may_commit| db.history_save_all(edits, may_commit).unwrap_or(false))
    }

    fn fails(_: Plan) -> bool {
        false
    }

    /// 寫入 `id` 時出錯。`how` 是 ABORT（只有這一句失敗）或 ROLLBACK（像磁碟寫滿，整個交易已經復原）。
    fn break_record(db: &Storage, id: &str, how: &str) {
        db.db.lock().unwrap().execute_batch(&format!(
            "CREATE TRIGGER t BEFORE UPDATE ON history_records WHEN old.id = '{id}' BEGIN SELECT RAISE({how}, 'x'); END"
        )).unwrap();
    }

    /// 全部記錄與統計。
    fn everything(db: &Storage) -> String {
        format!("{:?} {}", db.history_list(None, false, None, None), db.get("stats", None))
    }

    fn never(_: Plan) -> bool {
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

    /// 停在提交前的寫入，資料庫真的被鎖著。`allowed` 收到能不能提交，送出 () 才繼續。
    fn slow_commit(guard: &Arc<ExitGuard>, db: &Arc<Storage>, commit: bool) -> (impl FnOnce(Plan) -> bool, Sender<()>, Receiver<bool>) {
        let (resume, wait) = channel::<()>();
        let (tell, allowed) = channel::<bool>();
        let (guard, db, wait) = (guard.clone(), db.clone(), Mutex::new(wait));
        let write = move |plan| {
            write_within(&guard, SOON, plan, move |edits, may_commit| {
                db.history_save_all(edits, || {
                    let may = may_commit();
                    tell.send(may).unwrap();
                    wait.lock().unwrap().recv().unwrap();
                    may && commit
                }).unwrap_or(false)
            })
        };
        (write, resume, allowed)
    }

    #[test]
    fn leaves_at_once_when_nothing_is_unsaved() {
        let guard = guard();
        assert!(guard.check(false, never));
        sync(&guard, vec![edit("a", "新", 5)]);
        sync(&guard, vec![]);
        assert!(guard.check(false, never));
    }

    #[test]
    fn saves_everything_once_with_statistics_and_leaves() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        sync(&guard, vec![edit("a", "新的文字", 5), edit("b", "", 6)]);
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!((text(&db, "a").unwrap(), text(&db, "b").unwrap()), ("新的文字".into(), "".into()));
        assert_eq!(db.get("stats", None)["totalChars"], 4);
        assert!(guard.check(false, never), "the last chance before exit must not wait again");
    }

    #[test]
    fn the_same_unsaved_edit_only_holds_back_the_exit_once() {
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.check(false, fails));
        assert_eq!(sync(&guard, vec![edit("a", "新", 5)]).warned, [version("a", 5)]);
        let tried = std::cell::Cell::new((0, 0));
        assert!(guard.check(false, |(together, each)| {
            tried.set((together.len(), each.len()));
            false
        }));
        assert_eq!(tried.get(), (0, 1), "every exit tries again, including earlier failures");
        assert!(guard.check(false, never), "discarded edits must not be written by the last chance");
    }

    #[test]
    fn the_second_exit_leaves_even_when_the_page_never_answers() {
        let guard = guard();
        sync(&guard, vec![edit("a", "新", 5), edit("b", "新", 6)]);
        assert!(!guard.check(false, fails));
        assert!(guard.check(false, fails));
    }

    #[test]
    fn a_new_failure_after_the_reminder_is_reminded_again() {
        // 同一筆又改了，但前端還沒跟上：回覆要讓它知道提醒過哪一份
        let guard = guard();
        sync(&guard, vec![edit("a", "一", 5)]);
        assert!(!guard.check(false, fails));
        assert_eq!(sync(&guard, vec![edit("a", "二", 6)]).warned, [version("a", 5)]);
        assert!(!guard.check(false, fails));
        // 別筆也一樣，已經提醒過的不影響
        sync(&guard, vec![edit("a", "二", 6), edit("b", "三", 7)]);
        assert!(!guard.check(false, fails));
        assert!(guard.check(false, fails));
    }

    #[test]
    fn a_reminder_ends_when_the_edit_is_saved_or_discarded() {
        for end in ["saved", "discarded"] {
            let guard = guard();
            sync(&guard, vec![edit("a", "一", 5)]);
            assert!(!guard.check(false, fails));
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
    fn a_cancelled_exit_leaves_the_database_exactly_as_it_was() {
        for how in ["ABORT", "ROLLBACK"] {
            for broken in ["a", "b", "c"] {
                let (guard, db) = (guard(), storage(&["a", "b", "c"]));
                break_record(&db, broken, how);
                let before = everything(&db);
                let all = || vec![edit("a", "甲乙丙", 5), edit("b", "乙", 6), edit("c", "丙", 7)];
                sync(&guard, all());
                assert!(!guard.ask(Duration::ZERO, saves(&guard, &db, WRITE_LIMIT)));
                assert_eq!(everything(&db), before, "{how} {broken}");
                assert_eq!(sync(&guard, all()).warned.len(), 3, "all of them are listed");
                assert!(!guard.refuses(), "the app stays open, so edits go on");
                // 再結束一次：逐筆盡量存，只丟掉存不進去的
                assert!(guard.ask(Duration::ZERO, saves(&guard, &db, WRITE_LIMIT)));
                let expected = [("a", "甲乙丙"), ("b", "乙"), ("c", "丙")].map(|(id, new)| if id == broken { "原文" } else { new });
                assert_eq!(["a", "b", "c"].map(|id| text(&db, id).unwrap()), expected, "{how} {broken}");
            }
        }
    }

    /// `a` 存得進去、`b` 存不進去，結束因此取消；接著使用者放棄 `a`。
    fn given_up_after_a_cancelled_exit() -> (Arc<ExitGuard>, Arc<Storage>) {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        break_record(&db, "b", "ABORT");
        sync(&guard, vec![edit("a", "半途", 5), edit("b", "乙", 6)]);
        assert!(!guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        sync(&guard, vec![edit("b", "乙", 6)]);
        (guard, db)
    }

    #[test]
    fn a_page_reloaded_after_giving_up_has_nothing_to_restore() {
        let (guard, db) = given_up_after_a_cancelled_exit();
        let held = guard.sync("reloaded".into(), vec![], || false).unwrap().held.unwrap();
        assert_eq!(held.iter().map(HeldEdit::version).collect::<Vec<_>>(), [version("b", 6)]);
        let record = db.history_list(Some("原文"), false, None, None).into_iter().find(|record| record["id"] == "a").unwrap();
        assert!(record.get("manualEditedAt").is_none(), "never marked as edited");
    }

    #[test]
    fn leaving_after_giving_up_keeps_the_original_text() {
        let (guard, db) = given_up_after_a_cancelled_exit();
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(text(&db, "a").unwrap(), "原文");
    }

    /// 列表依搜尋重讀後，正在編輯的那一列還在，不會卸載而自動存檔。
    #[test]
    fn a_cancelled_exit_does_not_drop_the_edited_record_from_a_search() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        break_record(&db, "b", "ABORT");
        sync(&guard, vec![edit("a", "半途", 5), edit("b", "乙", 6)]);
        assert!(!guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(db.history_list(Some("原文"), false, None, None).len(), 2);
    }

    /// 更新統計不回報錯誤；整個交易這時已經復原，再寫下去會各自存入。
    #[test]
    fn nothing_is_written_after_the_transaction_is_gone() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        db.db.lock().unwrap().execute_batch("CREATE TRIGGER t BEFORE UPDATE ON app_settings BEGIN SELECT RAISE(ROLLBACK, 'x'); END").unwrap();
        let before = everything(&db);
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]);
        assert!(!guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(everything(&db), before);
    }

    #[test]
    fn only_a_new_failure_cancels_again() {
        let (guard, db) = (guard(), storage(&["a", "b", "c"]));
        break_record(&db, "a", "ABORT");
        sync(&guard, vec![edit("a", "甲", 5)]);
        assert!(!guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        // 提醒之後又改了兩筆：存得進去就照常結束，提醒過的才捨棄
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6), edit("c", "丙", 7)]);
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(["a", "b", "c"].map(|id| text(&db, id).unwrap()), ["原文", "乙", "丙"]);

        // 新的存不進去：取消，連提醒過而這次存得進去的也不存
        let (guard, db) = (self::guard(), storage(&["a", "b"]));
        sync(&guard, vec![edit("a", "甲", 5)]);
        assert!(!guard.check(false, fails));
        break_record(&db, "b", "ABORT");
        let before = everything(&db);
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]);
        assert!(!guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(everything(&db), before);
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(["a", "b"].map(|id| text(&db, id).unwrap()), ["甲", "原文"]);
    }

    /// 提醒過的是舊的那一份：又改過就可能再取消，仍要整批存。
    #[test]
    fn edits_changed_after_the_reminder_are_saved_together_again() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        break_record(&db, "b", "ABORT");
        let before = everything(&db);
        for at in [5, 7] {
            sync(&guard, vec![edit("a", "甲", at), edit("b", "乙", at + 1)]);
            assert!(!guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
            assert_eq!(everything(&db), before);
        }
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(text(&db, "a").unwrap(), "甲");
    }

    #[test]
    fn the_last_chance_saves_whatever_it_can() {
        let (guard, db) = (guard(), storage(&["a", "b", "c"]));
        break_record(&db, "b", "ABORT");
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6), edit("c", "丙", 7)]);
        guard.check(true, saves(&guard, &db, WRITE_LIMIT));
        assert_eq!(["a", "b", "c"].map(|id| text(&db, id).unwrap()), ["甲", "原文", "丙"]);
    }

    #[test]
    fn no_history_is_changed_once_the_app_is_leaving() {
        let (guard, db) = (guard(), storage(&["a"]));
        assert!(guard.check(false, never) && !guard.refuses(), "nothing was saved, nothing to protect");
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.check(false, fails) && !guard.refuses());
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert!(guard.refuses(), "a late result must not replace what was just saved");
    }

    #[test]
    fn an_older_text_never_replaces_a_newer_saved_one() {
        let guard = guard();
        sync(&guard, vec![edit("a", "再改", 8)]);
        guard.written("a", &patch("中間", 7));
        assert_eq!(guard.held().edits.len(), 1);
        guard.written("a", &patch("再改", 8));
        assert!(guard.held().edits.is_empty());
        // 晚到的舊同步不收，也不會讓整批失敗
        sync(&guard, vec![edit("a", "再改", 8), edit("b", "乙", 9)]);
        assert_eq!(guard.held().edits.iter().map(HeldEdit::version).collect::<Vec<_>>(), [version("b", 9)]);
        sync(&guard, vec![edit("a", "還沒同步到最新", 9)]);
        assert_eq!(guard.held().edits.len(), 1, "newer than what was saved");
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
        sync(&guard, vec![edit("a", "修改", 5)]);
        assert!(guard.check(false, never), "a late sync does not bring it back");
        sync(&guard, vec![edit("b", "別筆", 6), edit("c", "修改", 7)]);
        guard.written("c", &recognized("text"));
        assert_eq!(guard.held().edits.iter().map(HeldEdit::version).collect::<Vec<_>>(), [version("b", 6)]);
    }

    #[test]
    fn an_exit_queued_while_the_first_one_was_checking_only_cancels() {
        let guard = guard();
        assert!(guard.ask(QUIET, never), "nothing unsaved leaves at once");
        sync(&guard, vec![edit("a", "新", 5)]);
        // 時間從檢查結束時起算，檢查本身花的時間不算在內
        assert!(!guard.ask(SOON, |_| {
            std::thread::sleep(SOON * 2);
            false
        }));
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
        assert!(!guard.ask(QUIET, |_| tried.replace(true)));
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
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!(text(&db, "a").unwrap(), "新");
    }

    #[test]
    fn deleted_records_neither_come_back_nor_hold_back_the_exit() {
        let (guard, db) = (guard(), storage(&["b"]));
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]);
        guard.forget("a");
        assert_eq!(guard.held().edits.len(), 1);
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]); // 刪除前送出的同步晚到
        assert!(guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
        assert_eq!((text(&db, "a"), text(&db, "b").unwrap()), (None, "乙".into()));

        sync(&guard, vec![edit("b", "丙", 7)]);
        guard.forget_all();
        assert!(guard.check(false, never));
    }

    #[test]
    fn a_reloaded_page_takes_over_before_its_own_list_counts() {
        let guard = guard();
        guard.written("b", &patch("存好的", 9));
        sync(&guard, vec![edit("a", "新", 5)]);
        assert!(!guard.check(false, fails));
        let first = guard.sync("reloaded".into(), vec![], || false).unwrap();
        let held = first.held.unwrap();
        assert_eq!((held[0].version(), &held[0].patch), (version("a", 5), &Some(patch("新", 5))));
        assert_eq!(first.latest, 9, "later edits must sort after everything already saved");
        // 接手後送回來，仍是提醒過的同一份
        let second = guard.sync("reloaded".into(), held, || false).unwrap();
        assert!(second.held.is_none());
        assert_eq!(second.warned, [version("a", 5)]);
        assert!(guard.check(false, fails));

        guard.sync("reloaded".into(), vec![edit("a", "更新", 12)], || false).unwrap();
        let again = guard.sync("again".into(), vec![], || false).unwrap();
        assert_eq!((again.latest, &again.held.unwrap()[0].patch), (12, &Some(patch("更新", 12))));
    }

    #[test]
    fn edits_over_the_limit_are_reminded_instead_of_dropped() {
        let many: Vec<_> = (0..MAX_EDITS + 1).map(|index| edit(&index.to_string(), "字", 5)).collect();
        let (big, over) = ("x".repeat(MAX_BYTES), "x".repeat(MAX_BYTES + 1));
        for (edits, kept) in [(many, MAX_EDITS), (vec![edit("a", &big, 5), edit("b", "字", 6)], 1), (vec![edit("a", &over, 5), edit("b", "字", 6), edit("c", "字", 7)], 2)] {
            let guard = guard();
            sync(&guard, edits);
            assert_eq!(guard.held().edits.iter().filter(|edit| edit.patch.is_some()).count(), kept);
            let saved = Arc::new(Mutex::new(0));
            let saves_all = |plan| {
                let saved = saved.clone();
                write_within(&guard, WRITE_LIMIT, plan, move |edits, _| {
                    *saved.lock().unwrap() += edits.len();
                    true
                })
            };
            let total = guard.held().edits.len();
            assert!(!guard.check(false, saves_all));
            assert_eq!((guard.held().warned.len(), *saved.lock().unwrap()), (total, 0), "one that cannot be written holds back the rest");
            assert!(guard.check(false, saves_all));
            assert_eq!(*saved.lock().unwrap(), kept);
        }
        let guard = guard();
        sync(&guard, vec![edit("a", &big, 5)]);
        assert!(guard.held().edits[0].patch.is_some(), "exactly at the limit still fits");
    }

    #[test]
    fn nothing_is_accepted_while_the_history_is_closed() {
        let guard = guard();
        assert_eq!(guard.sync(PAGE.into(), vec![edit("a", "新", 5)], || true).err().unwrap(), HISTORY_CLOSED_ERROR);
        assert!(guard.check(false, never));
    }

    #[test]
    fn the_exit_is_bounded_while_the_database_is_stuck() {
        let (guard, db) = (guard(), storage(&["a"]));
        sync(&guard, vec![edit("a", "新", 5)]);
        let stuck = db.db.lock().unwrap();
        let started = Instant::now();
        assert!(!guard.check(false, saves(&guard, &db, SOON)));
        // 還卡著時，前端的存檔要立刻回絕，否則主執行緒跟著停住；連錄音路徑也一樣（前端會重試）
        assert!(guard.refuses());
        assert_eq!(sync(&guard, vec![edit("a", "新", 5)]).warned, [version("a", 5)]);
        assert!(!idle(&guard));
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(stuck);
        until(|| idle(&guard));
        assert_eq!(text(&db, "a").unwrap(), "原文", "a cancelled write must not land later");
        assert!(!guard.refuses());
        // 一直卡著也關得掉
        let _stuck = db.db.lock().unwrap();
        assert!(guard.check(false, saves(&guard, &db, SOON)));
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
        assert!(!guard.check(false, saves(&guard, &db, SOON)));
        assert!(!idle(&guard), "still waiting for the write lock");
        other.execute_batch("ROLLBACK").unwrap();
        until(|| idle(&guard));
        assert_eq!(text(&db, "a").unwrap(), "原文");
        drop((db, other));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_commit_that_has_started_is_waited_for() {
        for commit in [true, false] {
            let (guard, db) = (guard(), storage(&["a", "b"]));
            let before = everything(&db);
            sync(&guard, vec![edit("a", "新", 5), edit("b", "新", 6)]);
            let (write, resume, allowed) = slow_commit(&guard, &db, commit);
            // 逾時之後才讓提交有結果
            let result = std::thread::spawn(move || {
                assert!(allowed.recv().unwrap());
                std::thread::sleep(SOON * 2);
                resume.send(()).unwrap();
            });
            assert_eq!(guard.check(false, write), commit, "the result decides, not the clock");
            result.join().unwrap();
            until(|| idle(&guard));
            if commit {
                assert_eq!((text(&db, "a").unwrap(), text(&db, "b").unwrap()), ("新".into(), "新".into()));
            } else {
                assert_eq!(everything(&db), before);
            }
        }
    }

    /// 提醒過 `a` 之後又改了 `b`。`b` 在時限過後才提交完，`a` 仍要有自己的時間。
    #[test]
    fn reminded_edits_are_retried_even_when_the_new_ones_took_all_the_time() {
        for commit in [true, false] {
            let (guard, db) = (guard(), storage(&["a", "b"]));
            sync(&guard, vec![edit("a", "甲", 5)]);
            assert!(!guard.check(false, fails));
            let before = everything(&db);
            sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]);
            let (write, resume, allowed) = slow_commit(&guard, &db, commit);
            let result = std::thread::spawn(move || {
                // 每次提交都拖到時限之後。沒存好就不該有第二次
                let mut commits = 0;
                while let Ok(may) = allowed.recv() {
                    assert!(may);
                    commits += 1;
                    std::thread::sleep(SOON * 2);
                    resume.send(()).unwrap();
                }
                commits
            });
            assert_eq!(guard.check(false, write), commit);
            assert_eq!(result.join().unwrap(), if commit { 2 } else { 1 });
            until(|| idle(&guard));
            if commit {
                assert_eq!(["a", "b"].map(|id| text(&db, id).unwrap()), ["甲", "乙"]);
            } else {
                assert_eq!(everything(&db), before, "a cancelled exit changes nothing");
            }
        }
    }

    /// 新的那批提交一直沒有結果：已經確定會結束，提醒過的照樣試，總共等待仍有上限。
    #[test]
    fn both_stages_together_are_bounded() {
        let (guard, db) = (guard(), storage(&["a", "b"]));
        sync(&guard, vec![edit("a", "甲", 5)]);
        assert!(!guard.check(false, fails));
        sync(&guard, vec![edit("a", "甲", 5), edit("b", "乙", 6)]);
        let (write, resume, allowed) = slow_commit(&guard, &db, true);
        let started = Instant::now();
        assert!(guard.check(false, write), "it may still be saved, so the exit goes on");
        assert!(started.elapsed() >= COMMIT_LIMIT + SOON * 2, "the reminded edit has its own time");
        assert!(started.elapsed() < (COMMIT_LIMIT + SOON) * 2 + Duration::from_secs(1));
        assert!(allowed.recv().unwrap() && guard.refuses());
        resume.send(()).unwrap();
        assert!(!allowed.recv().unwrap(), "the second stage has given up");
        resume.send(()).unwrap();
        until(|| idle(&guard));
        assert_eq!(["a", "b"].map(|id| text(&db, id).unwrap()), ["原文", "乙"], "too late, never lands");
        assert!((WRITE_LIMIT + COMMIT_LIMIT) * 2 <= Duration::from_secs(5), "told to the owner");
    }

    #[test]
    fn a_commit_without_a_result_counts_as_saved() {
        for last in [false, true] {
            let (guard, db) = (guard(), storage(&["a"]));
            sync(&guard, vec![edit("a", "新", 5)]);
            let (write, resume, allowed) = slow_commit(&guard, &db, true);
            let started = Instant::now();
            // 不能取消：之後才存好的話，使用者可能已經按了捨棄
            assert!(guard.check(last, write));
            assert!(started.elapsed() >= COMMIT_LIMIT && started.elapsed() < Duration::from_secs(3));
            assert!(allowed.recv().unwrap() && guard.refuses());
            assert!(guard.check(true, never), "the last step does not wait again");
            resume.send(()).unwrap();
            until(|| idle(&guard));
            assert_eq!(text(&db, "a").unwrap(), "新");
        }
        assert!(WRITE_LIMIT + COMMIT_LIMIT <= Duration::from_millis(2500), "promised to the owner");
    }

    #[test]
    fn a_commit_that_has_not_started_in_time_never_starts() {
        let (guard, db) = (guard(), storage(&["a"]));
        let before = everything(&db);
        sync(&guard, vec![edit("a", "新", 5)]);
        let (resume, wait) = channel::<()>();
        let (tell, allowed) = channel::<bool>();
        let (owner, slow) = (db.clone(), Mutex::new(wait));
        assert!(!guard.check(false, |plan| write_within(&guard, SOON, plan, move |edits, may_commit| {
            owner.history_save_all(edits, || {
                slow.lock().unwrap().recv().unwrap(); // 全部寫好了，還沒問能不能提交
                let may = may_commit();
                tell.send(may).unwrap();
                may
            }).unwrap()
        })));
        resume.send(()).unwrap();
        assert!(!allowed.recv().unwrap());
        until(|| idle(&guard));
        assert_eq!(everything(&db), before);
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
            let exit = scope.spawn(|| guard.check(false, saves(&guard, &db, WRITE_LIMIT)));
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
        let broken = |edits| write_within(&guard, WRITE_LIMIT, edits, |_, _| panic!("simulated"));
        assert!(!guard.check(false, broken));
        assert!(started.elapsed() < WRITE_LIMIT);
        assert!(guard.check(false, broken));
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
        assert!(body(guard, "pub fn write_before_exit(").contains("GUARD.check(true, writer(app))"), "the last chance has no second try");
        assert!(may_exit.contains("show_main(app)") && may_exit.contains("history-exit-checked"));
        // 取消結束時資料庫沒有變；要列表重讀的話，搜尋結果裡正在編輯的那一列可能消失
        assert!(!guard.contains("history-updated"));
        assert!(body(guard, "fn writer(").contains("history_save_all(edits, may_commit)"));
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
        assert!(body(storage, "pub fn history_update(").contains("GUARD.refuses()"));
        assert!(body(storage, "pub fn history_update(").contains("GUARD.written(&id, &patch)"));
        assert!(body(storage, "pub fn history_delete(").contains("GUARD.forget(&id)"));
        assert!(body(storage, "pub async fn history_clear_retained(").contains("GUARD.forget_all()"));
    }
}
