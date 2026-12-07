use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) const VERSION_KEY: &str = "historyTextVersion";
pub(super) const VERSION: u64 = 1;
const NOTE: &str = "historyTextConversion";
const FIELDS: [&str; 2] = ["asrText", "llmText"];
const REASON: &str = "舊歷史匯入轉為台灣正體";

fn valid_note(note: &Value) -> bool {
    let Some(fields) = note.get("fields").and_then(Value::as_array) else { return false };
    note.as_object().is_some_and(|object| object.len() == 3)
        && note.get("reason").and_then(Value::as_str) == Some(REASON)
        && note.get("convertedAt").and_then(Value::as_str)
            .and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok())
            .is_some_and(|time| time.offset().local_minus_utc() == 0)
        && match fields.as_slice() {
            [field] => field.as_str().is_some_and(|field| FIELDS.contains(&field)),
            [first, second] => first.as_str() == Some(FIELDS[0]) && second.as_str() == Some(FIELDS[1]),
            _ => false,
        }
}

/// 在 SQLite 寫入前處理備份的副本，回傳新加註的資料列位置。
pub(super) fn prepare(
    records: &mut [Value],
    version: Option<&Value>,
    converted_at: &str,
    convert: impl Fn(&str) -> Result<String, &'static str>,
) -> Result<Vec<usize>, &'static str> {
    let legacy = match version {
        None => true,
        Some(version) if version.as_u64() == Some(VERSION) => false,
        Some(_) => return Err("BACKUP_HISTORY_CONVERSION_METADATA"),
    };
    let mut changed = Vec::new();
    for (index, record) in records.iter_mut().enumerate() {
        let Some(record) = record.as_object_mut() else { continue };
        if let Some(note) = record.get(NOTE) {
            if !valid_note(note) {
                return Err("BACKUP_HISTORY_CONVERSION_METADATA");
            }
            continue;
        }
        if !legacy {
            continue;
        }
        let mut fields = Vec::new();
        for field in FIELDS {
            let Some(text) = record.get(field).and_then(Value::as_str) else { continue };
            let converted = convert(text)?;
            if converted != text {
                record.insert(field.to_owned(), Value::String(converted));
                fields.push(field);
            }
        }
        if !fields.is_empty() {
            record.insert(NOTE.to_owned(), json!({ "convertedAt": converted_at, "reason": REASON, "fields": fields }));
            changed.push(index);
        }
    }
    Ok(changed)
}

/// 重匯原始舊備份時，沿用本機同一筆、同一時間及相同正文的首次紀錄。
pub(super) fn keep_first_notes(records: &mut [Value], changed: &[usize], previous: &[Value]) {
    let by_id: HashMap<_, _> = previous.iter().filter_map(|record| {
        let note = record.get(NOTE).filter(|note| valid_note(note))?;
        Some((record.get("id")?.as_str()?, (record, note)))
    }).collect();
    for &index in changed {
        let record = &mut records[index];
        let Some((original, note)) = record.get("id").and_then(Value::as_str).and_then(|id| by_id.get(id)) else { continue };
        if record.get("timestamp") == original.get("timestamp")
            && FIELDS.iter().all(|field| record.get(field) == original.get(field))
            && record[NOTE]["fields"] == note["fields"]
        {
            record[NOTE] = (*note).clone();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "2026-12-01T03:04:05.123Z";
    const SECOND: &str = "2026-12-02T03:04:05.123Z";

    #[test]
    fn legacy_conversion_updates_only_changed_text_and_can_reuse_its_original_note() {
        let simplified = "\u{8f6f}\u{4ef6}";
        let legacy = json!({ "id": "same", "timestamp": 7, "asrText": simplified, "llmText": "English",
            "appName": simplified, "audioFilePath": "recording.wav" });
        let convert = |text: &str| crate::zh_output::try_to_taiwan(text, "auto");
        let mut first = [legacy.clone()];
        assert_eq!(prepare(&mut first, None, FIRST, convert).unwrap(), [0]);
        assert_eq!(first[0]["asrText"], "軟體");
        assert_eq!(first[0]["llmText"], "English");
        assert_eq!(first[0]["audioFilePath"], legacy["audioFilePath"]);
        assert_eq!(first[0]["appName"], simplified);
        assert_eq!(first[0][NOTE], json!({ "convertedAt": FIRST, "reason": REASON, "fields": ["asrText"] }));

        let mut repeated = [legacy];
        let changed = prepare(&mut repeated, None, SECOND, convert).unwrap();
        assert_eq!(repeated[0][NOTE]["convertedAt"], SECOND);
        keep_first_notes(&mut repeated, &changed, &first);
        assert_eq!(repeated, first);
        assert!(prepare(&mut repeated, None, SECOND, |_| panic!("already annotated")).unwrap().is_empty());
        assert_eq!(repeated, first);

        repeated[0][NOTE]["convertedAt"] = json!(SECOND);
        repeated[0]["timestamp"] = json!(8);
        keep_first_notes(&mut repeated, &changed, &first);
        assert_eq!(repeated[0][NOTE]["convertedAt"], SECOND);
    }

    #[test]
    fn current_exports_skip_conversion_and_invalid_metadata_or_converter_errors_fail() {
        let mut modern = [json!({ "id": "modern", "llmText": "里長" })];
        assert!(prepare(&mut modern, Some(&json!(VERSION)), FIRST, |_| panic!("current export")).unwrap().is_empty());
        assert!(modern[0].get(NOTE).is_none());
        assert_eq!(prepare(&mut modern, Some(&json!(2)), FIRST, |_| unreachable!()), Err("BACKUP_HISTORY_CONVERSION_METADATA"));

        let mut legacy = [json!({ "asrText": "\u{8f6f}\u{4ef6}" })];
        assert_eq!(prepare(&mut legacy, None, FIRST, |_| Err("BACKUP_HISTORY_CONVERSION")), Err("BACKUP_HISTORY_CONVERSION"));
        assert!(legacy[0].get(NOTE).is_none());

        modern[0][NOTE] = json!({ "convertedAt": FIRST, "reason": REASON, "fields": ["audioFilePath"] });
        assert_eq!(prepare(&mut modern, Some(&json!(VERSION)), FIRST, |_| unreachable!()), Err("BACKUP_HISTORY_CONVERSION_METADATA"));
    }
}
