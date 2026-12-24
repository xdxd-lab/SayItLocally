// [自訂] SC-93：錄音保存的實際狀態、已存錄音的份數與空間，以及一次刪除所有錄音。

use crate::storage::{recovery, Storage};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::RwLockWriteGuard;
use tauri::{AppHandle, Manager};

// 代碼與 services/recordings.ts 一致。這三種情況都沒有刪除任何檔案。
const BUSY: &str = "RECORDINGS_BUSY";
const CHANGED: &str = "RECORDINGS_CHANGED";
const PROTECTED: &str = "RECORDINGS_PROTECTED";

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingRetention {
    history_enabled: bool,
    recordings_enabled: bool,
    /// 7／30／90 天，-1 為永久。None 表示讀不到或不是有效的選項，這時背景清理不會刪除錄音。
    days: Option<i64>,
    /// 資料庫復原後，背景清理暫停。
    cleanup_paused: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecording {
    name: String,
    size_bytes: u64,
    favorite: bool,
    /// 有歷史記錄指到它。
    linked: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecordings {
    recordings: Vec<StoredRecording>,
    protected: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingDeletion {
    deleted: usize,
    failed: usize,
    /// 因為有收藏而留下的份數。
    kept: usize,
    /// false：錄音已刪，但歷史列上的連結沒有清掉。
    history_updated: bool,
}

/// 換過新庫或用記憶體庫時，收藏資料不在手上，分不出哪些錄音有收藏。
fn protected(storage: &Storage, data_dir: &Path) -> bool {
    storage.is_volatile() || recovery::recording_cleanup_protected(data_dir)
}

/// 判斷條件與實際存檔（audio.rs 的 write_pcm_wav）及背景清理（main.rs）相同。
fn retention(storage: &Storage, data_dir: &Path) -> Result<RecordingRetention, String> {
    Ok(RecordingRetention {
        history_enabled: storage.setting_is_on("historyEnabled")?,
        recordings_enabled: storage.setting_is_on("audioRetentionEnabled")?,
        days: storage.retention_days("audioRetentionDays", 7).ok().filter(|days| matches!(days, 7 | 30 | 90 | -1)),
        cleanup_paused: protected(storage, data_dir),
    })
}

/// 檔名比對用。macOS 與 Windows 的檔案系統預設不分大小寫。
fn name_key(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).to_ascii_lowercase()
}

fn file_key(path: &Path) -> String {
    name_key(&path.to_string_lossy())
}

struct LinkedNames {
    all: HashSet<String>,
    favorite: HashSet<String>,
}

/// 錄音以記錄 id 命名，所以路徑沒補上的記錄也認得出自己的錄音。
fn linked_names(storage: &Storage) -> Result<LinkedNames, String> {
    let mut names = LinkedNames { all: HashSet::new(), favorite: HashSet::new() };
    for link in storage.recording_links()? {
        let own = [Some(format!("{}.wav", link.id)), link.path].into_iter().flatten().map(|name| name_key(&name));
        for name in own {
            if link.favorite {
                names.favorite.insert(name.clone());
            }
            names.all.insert(name);
        }
    }
    Ok(names)
}

fn stored_recordings(storage: &Storage, data_dir: &Path) -> Result<StoredRecordings, String> {
    let names = linked_names(storage)?;
    let mut recordings = Vec::new();
    for path in super::audio::recording_paths(&data_dir.join("audio")).map_err(|error| error.to_string())? {
        let size_bytes = match std::fs::symlink_metadata(&path) {
            Ok(info) => info.len(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.to_string()),
        };
        let key = file_key(&path);
        recordings.push(StoredRecording {
            favorite: names.favorite.contains(&key),
            linked: names.all.contains(&key),
            name: path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
            size_bytes,
        });
    }
    Ok(StoredRecordings { recordings, protected: protected(storage, data_dir) })
}

/// `confirmed` 是使用者在確認框看到會被刪除的檔名，只拿來比對，不當成路徑。
/// 只要多出一份沒確認過的（新錄音、還原進來的，或確認後取消收藏的），就一份都不刪。
fn delete_recordings(
    storage: &Storage,
    data_dir: &Path,
    files: &RwLockWriteGuard<'_, ()>,
    confirmed: &[String],
    include_favorites: bool,
    remove: impl Fn(&Path) -> Result<(), String>,
) -> Result<RecordingDeletion, String> {
    if protected(storage, data_dir) {
        return Err(PROTECTED.into());
    }
    let dir = data_dir.join("audio");
    let recordings = super::audio::recording_paths(&dir).map_err(|error| error.to_string())?;
    let favorite = if include_favorites { HashSet::new() } else { linked_names(storage)?.favorite };
    let (kept, targets): (Vec<PathBuf>, Vec<PathBuf>) =
        recordings.into_iter().partition(|path| favorite.contains(&file_key(path)));
    let confirmed: HashSet<String> = confirmed.iter().map(|name| name_key(name)).collect();
    if targets.iter().any(|path| !confirmed.contains(&file_key(path))) {
        return Err(CHANGED.into());
    }

    // 中斷的還原留下的暫存檔也是錄音內容。
    super::audio::cleanup_restore_staging(&dir, files);
    let failed = targets.iter().filter(|path| remove(path).is_err()).count();
    let history_updated = storage.unlink_missing_recordings(|path| {
        crate::path_guard::existing_file_in_dir(Path::new(path), &dir).is_some()
    }).is_ok();
    Ok(RecordingDeletion { deleted: targets.len() - failed, failed, kept: kept.len(), history_updated })
}

#[tauri::command]
pub async fn recording_retention(app: AppHandle) -> Result<RecordingRetention, String> {
    tokio::task::spawn_blocking(move || retention(&app.state::<Storage>(), &super::app_data_dir()))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn recordings_stored(app: AppHandle) -> Result<StoredRecordings, String> {
    tokio::task::spawn_blocking(move || {
        let _files = super::audio::lock_recordings();
        stored_recordings(&app.state::<Storage>(), &super::app_data_dir())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn recordings_delete(
    confirmed: Vec<String>,
    include_favorites: bool,
    app: AppHandle,
) -> Result<RecordingDeletion, String> {
    tokio::task::spawn_blocking(move || {
        // 正在存檔、讀取、備份或還原時不等，直接告訴使用者。
        let files = super::audio::lock_recordings_for_deletion().map_err(|_| BUSY.to_string())?;
        let _retention = super::storage::lock_history_retention();
        delete_recordings(
            &app.state::<Storage>(), &super::app_data_dir(), &files, &confirmed, include_favorites,
            super::audio::remove_recording,
        )
    }).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;
    use std::fs;
    use std::sync::RwLock;

    struct Fixture {
        dir: PathBuf,
        storage: Storage,
        lock: RwLock<()>,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("sayit-recordings-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(dir.join("audio")).unwrap();
            let storage = Storage::new(dir.join("sayit.db")).unwrap();
            Self { dir, storage, lock: RwLock::new(()) }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.dir.join("audio").join(name)
        }

        fn wav(&self, name: &str) -> String {
            fs::write(self.path(name), b"recording").unwrap();
            self.path(name).to_string_lossy().into_owned()
        }

        fn record(&self, id: &str, favorite: bool) {
            let path = self.wav(&format!("{id}.wav"));
            self.storage.history_add(&json!({
                "id": id, "favorite": favorite, "asrText": "文字", "charCount": 2, "durationSec": 1, "audioFilePath": path
            })).unwrap();
        }

        fn row(&self, id: &str) -> serde_json::Value {
            self.storage.history_list(None, false, None, None).into_iter().find(|row| row["id"] == id).unwrap()
        }

        fn delete(&self, confirmed: &[&str], include_favorites: bool) -> Result<RecordingDeletion, String> {
            self.delete_with(confirmed, include_favorites, super::super::audio::remove_recording)
        }

        fn delete_with(
            &self, confirmed: &[&str], include_favorites: bool, remove: impl Fn(&Path) -> Result<(), String>,
        ) -> Result<RecordingDeletion, String> {
            let confirmed: Vec<String> = confirmed.iter().map(|name| name.to_string()).collect();
            let files = self.lock.try_write().unwrap();
            delete_recordings(&self.storage, &self.dir, &files, &confirmed, include_favorites, remove)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn status_defaults_to_not_saving_and_seven_days() {
        let f = Fixture::new();
        assert_eq!(retention(&f.storage, &f.dir).unwrap(), RecordingRetention {
            history_enabled: false, recordings_enabled: false, days: Some(7), cleanup_paused: false,
        });
        f.storage.set("historyEnabled", &json!(true)).unwrap();
        f.storage.set("audioRetentionEnabled", &json!(true)).unwrap();
        f.storage.set("audioRetentionDays", &json!(-1)).unwrap();
        assert_eq!(retention(&f.storage, &f.dir).unwrap(), RecordingRetention {
            history_enabled: true, recordings_enabled: true, days: Some(-1), cleanup_paused: false,
        });
    }

    #[test]
    fn status_never_promises_deletion_the_cleanup_will_not_do() {
        let f = Fixture::new();
        for invalid in [json!("7"), json!(15), json!(null)] {
            f.storage.set("audioRetentionDays", &invalid).unwrap();
            assert_eq!(retention(&f.storage, &f.dir).unwrap().days, None, "{invalid}");
        }
        fs::create_dir(f.dir.join(recovery::RECORDING_HOLD_FILE)).unwrap();
        assert!(retention(&f.storage, &f.dir).unwrap().cleanup_paused);
        f.storage.db.lock().unwrap().execute("DROP TABLE app_settings", []).unwrap();
        assert!(retention(&f.storage, &f.dir).is_err());
    }

    #[test]
    fn listing_marks_favorites_and_recordings_without_a_record() {
        let f = Fixture::new();
        f.record("plain", false);
        f.record("starred", true);
        f.wav("orphan.wav");
        fs::write(f.path("notes.txt"), b"other").unwrap();
        let mut stored = stored_recordings(&f.storage, &f.dir).unwrap();
        stored.recordings.sort_by(|a, b| a.name.cmp(&b.name));
        let entry = |name: &str, favorite, linked| StoredRecording { name: name.into(), size_bytes: 9, favorite, linked };
        assert_eq!(stored.recordings, [
            entry("orphan.wav", false, false), entry("plain.wav", false, true), entry("starred.wav", true, true),
        ]);
        assert!(!stored.protected);
    }

    #[test]
    fn deletes_orphans_and_keeps_favorites_text_and_stats() {
        let f = Fixture::new();
        f.record("plain", false);
        f.record("starred", true);
        f.wav("orphan.wav");
        let staged = super::super::audio::restore_staging_path(&f.dir.join("audio"));
        fs::write(&staged, b"interrupted restore").unwrap();
        let stats = f.storage.get("stats", None);
        assert_eq!(f.delete(&["plain.wav", "orphan.wav"], false).unwrap(), RecordingDeletion {
            deleted: 2, failed: 0, kept: 1, history_updated: true,
        });
        assert!(!f.path("plain.wav").exists() && !f.path("orphan.wav").exists() && !staged.exists());
        assert!(f.path("starred.wav").exists());
        assert!(f.row("plain").get("audioFilePath").is_none());
        assert_eq!(f.row("plain")["asrText"], "文字");
        assert!(f.row("starred")["audioFilePath"].is_string());
        assert_eq!(f.storage.get("stats", None), stats);
        let column: Option<String> = f.storage.db.lock().unwrap()
            .query_row("SELECT audio_file_path FROM history_records WHERE id = 'plain'", [], |row| row.get(0)).unwrap();
        assert_eq!(column, None);
    }

    #[test]
    fn favorites_are_deleted_only_when_asked_and_stay_favorites() {
        let f = Fixture::new();
        f.record("starred", true);
        assert_eq!(f.delete(&[], false).unwrap().kept, 1);
        assert_eq!(f.delete(&["starred.wav"], true).unwrap(), RecordingDeletion {
            deleted: 1, failed: 0, kept: 0, history_updated: true,
        });
        assert_eq!(f.row("starred")["favorite"], true);
        assert!(f.row("starred").get("audioFilePath").is_none());
    }

    // 還原歷史時沒有寫 audio_file_path 欄位，只有 raw_json 記得路徑，而且檔名不一定等於記錄 id。
    #[test]
    fn favorites_restored_from_a_backup_are_recognized() {
        let f = Fixture::new();
        let path = f.wav("Older-Name.wav");
        f.storage.set("history", &json!([{ "id": "restored", "favorite": true, "audioFilePath": path }])).unwrap();
        let column: Option<String> = f.storage.db.lock().unwrap()
            .query_row("SELECT audio_file_path FROM history_records", [], |row| row.get(0)).unwrap();
        assert_eq!(column, None);
        assert!(stored_recordings(&f.storage, &f.dir).unwrap().recordings[0].favorite);
        assert_eq!(f.delete(&["Older-Name.wav"], false).unwrap().kept, 1);
        assert!(f.path("Older-Name.wav").exists());
    }

    #[test]
    fn nothing_is_deleted_when_favorites_cannot_be_read() {
        let f = Fixture::new();
        f.record("plain", false);
        f.storage.db.lock().unwrap().execute_batch(
            "INSERT INTO history_records (id, list_order, favorite, raw_json) VALUES ('broken', 1, 1, 'not json')",
        ).unwrap();
        assert!(f.delete(&["plain.wav"], false).is_err());
        f.storage.db.lock().unwrap().execute("DROP TABLE history_records", []).unwrap();
        assert!(f.delete(&["plain.wav"], false).is_err());
        assert!(f.path("plain.wav").exists());
    }

    #[test]
    fn anything_not_confirmed_stops_the_whole_deletion() {
        let f = Fixture::new();
        f.record("seen", false);
        f.record("starred", true);
        f.wav("later.wav");
        assert_eq!(f.delete(&["seen.wav"], false).unwrap_err(), CHANGED);
        // 份數沒變但換了一份，仍然不刪
        fs::remove_file(f.path("seen.wav")).unwrap();
        assert_eq!(f.delete(&["seen.wav"], false).unwrap_err(), CHANGED);
        assert!(f.path("later.wav").exists());
        // 確認後取消收藏，原本說會留下的錄音不能刪
        f.storage.history_set_favorite("starred", false).unwrap();
        assert_eq!(f.delete(&["later.wav"], false).unwrap_err(), CHANGED);
        assert!(f.path("starred.wav").exists() && f.path("later.wav").exists());
    }

    #[test]
    fn a_confirmed_recording_that_became_a_favorite_or_vanished_is_not_an_error() {
        let f = Fixture::new();
        f.record("a", false);
        f.record("b", false);
        f.storage.history_set_favorite("a", true).unwrap();
        assert_eq!(f.delete(&["a.wav", "b.wav", "expired.wav"], false).unwrap(), RecordingDeletion {
            deleted: 1, failed: 0, kept: 1, history_updated: true,
        });
        assert!(f.path("a.wav").exists());
    }

    #[test]
    fn failed_files_are_counted_and_stay_playable() {
        let f = Fixture::new();
        for id in ["a", "b", "c"] { f.record(id, false); }
        let tried = RefCell::new(0);
        let result = f.delete_with(&["a.wav", "b.wav", "c.wav"], false, |path| {
            *tried.borrow_mut() += 1;
            if path.ends_with("b.wav") { return Err("Recording is playing".into()) }
            super::super::audio::remove_recording(path)
        }).unwrap();
        assert_eq!(result, RecordingDeletion { deleted: 2, failed: 1, kept: 0, history_updated: true });
        assert_eq!(*tried.borrow(), 3);
        assert!(f.path("b.wav").exists() && f.row("b")["audioFilePath"].is_string());
        assert!(f.row("a").get("audioFilePath").is_none() && f.row("c").get("audioFilePath").is_none());
    }

    #[test]
    fn database_failure_after_deletion_is_reported() {
        let f = Fixture::new();
        f.record("a", false);
        f.storage.db.lock().unwrap().execute_batch(
            "CREATE TRIGGER fail_unlink BEFORE UPDATE ON history_records
             BEGIN SELECT RAISE(ABORT, 'simulated SQL error'); END;",
        ).unwrap();
        assert_eq!(f.delete(&["a.wav"], false).unwrap(), RecordingDeletion {
            deleted: 1, failed: 0, kept: 0, history_updated: false,
        });
        assert!(!f.path("a.wav").exists());
    }

    // L-72：換成新庫後，舊錄音看起來都沒有收藏，不能當成一般錄音刪掉。
    #[test]
    fn recordings_kept_after_database_recovery_are_not_deleted() {
        let f = Fixture::new();
        f.wav("before-recovery.wav");
        fs::write(f.dir.join(recovery::RECORDING_HOLD_FILE), b"1\n").unwrap();
        assert!(stored_recordings(&f.storage, &f.dir).unwrap().protected);
        for include_favorites in [false, true] {
            assert_eq!(f.delete(&["before-recovery.wav"], include_favorites).unwrap_err(), PROTECTED);
        }
        assert!(f.path("before-recovery.wav").exists());
    }

    #[test]
    fn a_temporary_in_memory_database_cannot_delete_recordings() {
        let mut f = Fixture::new();
        f.wav("earlier.wav");
        f.storage = Storage::new(PathBuf::from(":memory:")).unwrap();
        assert!(retention(&f.storage, &f.dir).unwrap().cleanup_paused);
        assert_eq!(f.delete(&["earlier.wav"], true).unwrap_err(), PROTECTED);
        assert!(f.path("earlier.wav").exists());
    }

    // 備份、播放讀檔、存檔都持有讀鎖。
    #[test]
    fn deletion_does_not_start_while_recordings_are_in_use() {
        let reading = super::super::audio::lock_recordings();
        assert!(super::super::audio::lock_recordings_for_deletion().is_err());
        drop(reading);
    }
}
