//! [自訂] 本機模型的即時字幕，參考上游 95b0681 改寫。只在本機運作，預設關閉。
//!
//! 目錄裡的模型都是整段辨識，沒有原生串流可用，所以錄音期間反覆辨識「還沒定稿的那一段」：
//!
//!   已定稿 | 未定稿（每隔一會兒重新辨識一次，結果只當預覽）
//!
//! - 未定稿的部分超過 `CHUNK_LEN` 而且前面有停頓時，停頓之前的塊定稿：辨識一次，之後不再重跑。
//!   重跑的長度因此有上限，說得再久也不會越來越慢。
//! - 機器跑不動整塊時只切「預覽」，之後每輪只重跑最後一句。切口可能落在句中，所以只上螢幕，
//!   不進最終結果。使用者停頓時再補一次整塊辨識，放開按鍵時可以直接取用。
//! - 靜音不會越積越長：確定沒有人聲的部分往後略過，語音偵測每輪要跑的長度也有上限。
//!
//! 與上游不同的地方：
//! - 片段一律保存原始辨識文字，字幕與最終結果都由 `local_asr::assemble_transcript` 轉成台灣正體。
//! - 只使用已經載入的模型，不載入也不換掉別人載入的模型（見 `gguf_asr::transcribe_cancellable`）。
//! - 收尾期間仍可取消。辨識出錯、過長或太久沒有聲音就結束並釋放音訊，由前端用完整錄音重新辨識。
//! - 音訊與文字只留在記憶體，不寫檔；日誌只記長度、次數與耗時。

use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Emitter;
use transcribe_cpp::CancelToken;

use super::gguf_asr::{self, EngineArgs, ABORTED};
use super::local_asr::{assemble_transcript, LocalAsrResult};
use super::local_vad;
use crate::providers::diag;

const SR: usize = 16_000;
/// 未定稿部分的最長長度，也是每次預覽最多重跑的長度。
const CHUNK_LEN: usize = 20 * SR;
/// 新增的音訊少於這麼多就不值得重跑。
const MIN_NEW_AUDIO: usize = SR / 4;
/// 兩輪之間的最短間隔。
const MIN_INTERVAL: Duration = Duration::from_millis(300);
/// 一次預覽辨識的時間預算。超過就表示整塊對這台機器太長，到停頓處切開預覽。
const PREVIEW_BUDGET: Duration = Duration::from_millis(500);
/// 未定稿部分短於這個長度時不切預覽，短口述的字幕才會與最終結果一致。
const PREVIEW_CUT_MIN: usize = 6 * SR;
/// 切開預覽時，切出去的那塊至少這麼長。
const PREVIEW_CUT_MIN_PREFIX: usize = 3 * SR;
/// 連續這麼久都沒有人聲，就把前面的靜音略過。
const SILENCE_SKIP: usize = 10 * SR;
/// 略過靜音時保留最後這麼長，剛要開始的一句話才不會被切掉。
const SILENCE_KEEP: usize = 2 * SR;
/// 語音偵測一窗的長度。起點以整窗為單位移動，窗口的對齊才不會改變。
const VAD_WINDOW: usize = 512;
/// 錄音上限是 300 秒，多留一些。超過就不是正常錄音，結束並釋放記憶體。
const MAX_SAMPLES: usize = 330 * SR;
/// 錄音中每秒都會有音訊進來，這麼久沒有就是前端已經不在（例如網頁重新載入）。
const IDLE_LIMIT: Duration = Duration::from_secs(30);
/// 辨識過的塊最多留幾個。一輪最多用到四五個。
const CACHE_CAP: usize = 16;

/// 字幕文字的事件，只送給主視窗。
const PARTIAL_EVENT: &str = "local-asr-partial";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PartialPayload {
    session_id: u64,
    text: String,
}

// ── 音訊輸入與叫停 ──

struct Input {
    samples: Vec<f32>,
    finishing: bool,
    canceled: bool,
    /// 工作執行緒已經結束，不再收音訊。
    closed: bool,
    last_audio: Instant,
}

struct Session {
    input: Mutex<Input>,
    wake: Condvar,
    /// 只叫停預覽。放開按鍵後，剩下的預覽不必再做，最終結果要用的辨識照常跑完。
    preview: CancelToken,
    /// 整個工作階段都不要了，包括收尾。
    abandon: CancelToken,
    idle_limit: Duration,
}

impl Session {
    fn new(idle_limit: Duration) -> Self {
        Session {
            input: Mutex::new(Input {
                samples: Vec::new(),
                finishing: false,
                canceled: false,
                closed: false,
                last_audio: Instant::now(),
            }),
            wake: Condvar::new(),
            preview: CancelToken::new(),
            abandon: CancelToken::new(),
            idle_limit,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Input> {
        self.input.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 加入一段 16 kHz Int16 LE PCM。已經結束、收尾中或過長時傳回 false，前端據此停止推送。
    fn feed(&self, pcm: &[u8]) -> bool {
        let mut input = self.lock();
        if input.finishing || input.canceled || input.closed {
            return false;
        }
        if input.samples.len() + pcm.len() / 2 > MAX_SAMPLES {
            drop(input);
            self.abandon();
            return false;
        }
        input
            .samples
            .extend(pcm.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0));
        input.last_audio = Instant::now();
        drop(input);
        self.wake.notify_all();
        true
    }

    /// 開始收尾。`expected` 是前端錄到的取樣數，對不上代表漏了音訊，這一份就不能用。
    fn request_finish(&self, expected: usize) -> Result<(), String> {
        let mut input = self.lock();
        if input.canceled || input.closed {
            // 原因由工作執行緒的結果帶回
            return Ok(());
        }
        let received = input.samples.len();
        if received != expected {
            drop(input);
            self.abandon();
            return Err(format!("Live captions received {received} of {expected} samples"));
        }
        input.finishing = true;
        drop(input);
        self.preview.cancel();
        self.wake.notify_all();
        Ok(())
    }

    /// 全部放棄：釋放音訊並打斷正在跑的辨識。不等執行緒結束，免得呼叫端跟著等。
    fn abandon(&self) {
        let mut input = self.lock();
        input.canceled = true;
        input.samples = Vec::new();
        drop(input);
        self.preview.cancel();
        self.abandon.cancel();
        self.wake.notify_all();
    }

    fn is_recording(&self) -> bool {
        !self.preview.is_cancelled() && !self.abandon.is_cancelled()
    }

    /// 等到新音訊夠多而且過了間隔，傳回未定稿那段的複本。`None` 表示該收尾了。
    fn next_region(
        &self,
        committed_at: usize,
        seen: &mut usize,
        not_before: Instant,
    ) -> Result<Option<Vec<f32>>, String> {
        let mut input = self.lock();
        loop {
            if input.canceled {
                return Err(ABORTED.into());
            }
            if input.finishing {
                return Ok(None);
            }
            let now = Instant::now();
            let len = input.samples.len();
            let enough = len >= *seen + MIN_NEW_AUDIO;
            if enough && now >= not_before {
                *seen = len;
                return Ok(Some(input.samples[committed_at.min(len)..].to_vec()));
            }
            let idle = now.saturating_duration_since(input.last_audio);
            if idle >= self.idle_limit {
                return Err("No audio arrived for too long".into());
            }
            let wait = if enough { not_before - now } else { self.idle_limit - idle };
            input = self
                .wake
                .wait_timeout(input, wait)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    fn final_region(&self, committed_at: usize) -> Result<Vec<f32>, String> {
        let input = self.lock();
        if input.canceled {
            return Err(ABORTED.into());
        }
        Ok(input.samples[committed_at.min(input.samples.len())..].to_vec())
    }
}

/// 工作執行緒不論怎麼結束（含 panic），都不再收音訊，並立刻釋放已收到的部分。
struct CloseOnExit<'a>(&'a Session);

impl Drop for CloseOnExit<'_> {
    fn drop(&mut self) {
        let mut input = self.0.lock();
        input.closed = true;
        input.samples = Vec::new();
    }
}

// ── 辨識 ──

/// 辨識一段音訊。抽成 trait，定稿與取用的邏輯才能不載入模型就測試。
/// 傳回的都是原始辨識文字，還沒有轉成台灣正體。
trait Decoder {
    fn decode(&mut self, samples: &[f32], cancel: &CancelToken) -> Result<String, String>;

    /// 補回要進最終結果的標點（可能再辨識一次）。
    fn punctuate(&mut self, _samples: &[f32], text: String, _cancel: &CancelToken) -> Result<String, String> {
        Ok(text)
    }
}

struct EngineDecoder(EngineArgs);

impl Decoder for EngineDecoder {
    fn decode(&mut self, samples: &[f32], cancel: &CancelToken) -> Result<String, String> {
        gguf_asr::transcribe_cancellable(&self.0, samples, SR, cancel)
    }

    fn punctuate(&mut self, samples: &[f32], text: String, cancel: &CancelToken) -> Result<String, String> {
        gguf_asr::punctuate_cancellable(&self.0, samples, SR, text, cancel)
    }
}

/// 未定稿那段的音訊。`samples` 從整段錄音的第 `base` 個取樣開始，區間都用整段錄音的位置。
struct Region<'a> {
    base: usize,
    samples: &'a [f32],
}

impl Region<'_> {
    fn end(&self) -> usize {
        self.base + self.samples.len()
    }

    fn slice(&self, range: &Range<usize>) -> &[f32] {
        &self.samples[range.start - self.base..range.end - self.base]
    }

    /// 依停頓切塊，傳回（塊，人聲段）。與整段辨識用同一套語音偵測：沒有人聲絕不送進模型。
    fn plan(&self) -> Result<(Vec<Range<usize>>, Vec<Range<usize>>), String> {
        let segments = local_vad::detect_speech_segments(self.samples, SR)?;
        let chunks = local_vad::plan_chunks(self.samples, &segments, CHUNK_LEN);
        let shift = |ranges: Vec<Range<usize>>| {
            ranges.into_iter().map(|r| r.start + self.base..r.end + self.base).collect()
        };
        Ok((shift(chunks), shift(segments)))
    }

    /// 略過尾端靜音之後的新起點。
    fn after_silence(&self) -> usize {
        self.base + self.samples.len().saturating_sub(SILENCE_KEEP) / VAD_WINDOW * VAD_WINDOW
    }
}

/// 定稿進度。最終結果只由 `committed` 與收尾時的辨識決定，`preview` 只用來顯示。
#[derive(Default)]
struct Progress {
    lang: String,
    /// 這之前的音訊已經定稿，或確定是靜音。
    committed_at: usize,
    committed: Vec<String>,
    /// 預覽屬於哪一個未定稿塊（塊的起點）。塊變了，預覽就作廢重來。
    preview_base: usize,
    /// `[preview_base, preview_at)` 的文字已經在 `preview` 裡，不再重跑。
    preview_at: usize,
    preview: Vec<String>,
    /// 辨識過的塊與結果。
    cache: Vec<(Range<usize>, String)>,
    /// 已經補過標點的塊。同一時間只有一個未定稿塊，記最近一個就夠。
    punctuated: Option<Range<usize>>,
    last_shown: String,
    /// 真正送進模型的次數，取用快取的不算。
    decodes: u32,
    over_budget: bool,
    preview_cuts: u32,
    /// 停頓時補了幾次整塊辨識。
    refreshes: u32,
    #[cfg(test)]
    budget_override: Option<Duration>,
}

impl Progress {
    fn new(lang: &str) -> Self {
        Progress { lang: lang.into(), ..Default::default() }
    }

    fn budget(&self) -> Duration {
        #[cfg(test)]
        if let Some(budget) = self.budget_override {
            return budget;
        }
        PREVIEW_BUDGET
    }

    fn decode<D: Decoder>(
        &mut self,
        decoder: &mut D,
        region: &Region,
        range: &Range<usize>,
        cancel: &CancelToken,
    ) -> Result<String, String> {
        if let Some((_, text)) = self.cache.iter().find(|(r, _)| r == range) {
            return Ok(text.clone());
        }
        let text = decoder.decode(region.slice(range), cancel)?;
        self.decodes += 1;
        let committed_at = self.committed_at;
        self.cache.retain(|(r, _)| r.end > committed_at);
        if self.cache.len() >= CACHE_CAP {
            self.cache.remove(0);
        }
        self.cache.push((range.clone(), text.clone()));
        Ok(text)
    }

    /// 要進最終結果的辨識：多補一次標點，結果寫回快取，同一塊不會補第二次。
    fn decode_final<D: Decoder>(
        &mut self,
        decoder: &mut D,
        region: &Region,
        range: &Range<usize>,
        cancel: &CancelToken,
    ) -> Result<String, String> {
        let text = self.decode(decoder, region, range, cancel)?;
        if self.punctuated.as_ref() == Some(range) {
            return Ok(text);
        }
        let text = decoder.punctuate(region.slice(range), text, cancel)?;
        if let Some(hit) = self.cache.iter_mut().find(|(r, _)| r == range) {
            hit.1 = text.clone();
        }
        self.punctuated = Some(range.clone());
        Ok(text)
    }

    fn restart_preview(&mut self, at: usize) {
        self.preview_base = at;
        self.preview_at = at;
        self.preview.clear();
    }

    /// 預覽的切口：`span` 裡最後一個停頓，傳回（切出去那塊的結尾，剩下那塊的開頭）。
    /// 停頓就是相鄰兩個人聲段之間的空檔。
    fn preview_cut(span: &Range<usize>, segments: &[Range<usize>]) -> Option<(usize, usize)> {
        let inside: Vec<&Range<usize>> = segments
            .iter()
            .filter(|s| s.end > span.start && s.end <= span.end)
            .collect();
        inside
            .windows(2)
            .rev()
            .map(|pair| (pair[0].end, pair[1].start))
            .find(|(end, next)| end < next && *end >= span.start + PREVIEW_CUT_MIN_PREFIX)
    }

    /// 錄音中的一輪：最後一塊以外都定稿，再更新最後一塊的預覽。
    /// 傳回要顯示的台灣正體文字；`None` 表示沒有新內容。
    fn tick<D: Decoder>(
        &mut self,
        decoder: &mut D,
        samples: &[f32],
        session: &Session,
    ) -> Result<Option<String>, String> {
        let region = Region { base: self.committed_at, samples };
        let (chunks, segments) = region.plan()?;
        let Some((open, done)) = chunks.split_last() else {
            if samples.len() >= SILENCE_SKIP {
                self.committed_at = region.after_silence();
            }
            return Ok(None);
        };
        for chunk in done {
            let text = self.decode_final(decoder, &region, chunk, &session.abandon)?;
            self.committed.push(text);
            // 只推進到塊尾，不推進到下一塊的開頭：起點少動，語音偵測的邊界才穩定
            self.committed_at = chunk.end;
        }
        if self.preview_base != open.start || !(open.start..=open.end).contains(&self.preview_at) {
            self.restart_preview(open.start);
        }

        if self.over_budget && open.end - self.preview_at >= PREVIEW_CUT_MIN {
            let span = self.preview_at..open.end;
            if let Some((end, next)) = Self::preview_cut(&span, &segments) {
                let text = self.decode(decoder, &region, &(span.start..end), &session.preview)?;
                self.preview.push(text);
                self.preview_at = next;
                self.preview_cuts += 1;
            }
        }

        let tail = self.preview_at..open.end;
        let split = self.preview_at > open.start;
        let decodes_before = self.decodes;
        let started = Instant::now();
        let tail_text = if tail.is_empty() {
            String::new()
        } else {
            // 沒切過而且話已經停下，這一塊正是最終結果要用的，放開按鍵後也讓它跑完。
            // 話還沒停的塊會再變長，放開按鍵後就用不到了，跑完只會讓使用者多等
            let reusable = !split && open.end < region.end();
            let cancel = if reusable { &session.abandon } else { &session.preview };
            self.decode(decoder, &region, &tail, cancel)?
        };
        let decoded = self.decodes != decodes_before;
        if decoded {
            self.over_budget = started.elapsed() >= self.budget();
        }

        let mut shown = self.committed.clone();
        if !decoded && open.end < region.end() {
            // 說話停下來了：補一次整塊辨識，字幕換成正確的版本，收尾時也能直接取用
            let whole = self.decode_final(decoder, &region, open, &session.abandon)?;
            shown.push(whole.clone());
            if split && self.preview_at != open.end {
                self.preview = vec![whole.clone()];
                self.preview_at = open.end;
                self.refreshes += 1;
            }
            // 停頓久到下一句話一定另起一塊時就定稿，不再每輪重跑這段靜音
            if region.end() - open.start > CHUNK_LEN
                && region.end() - open.end >= SILENCE_KEEP + VAD_WINDOW
            {
                self.committed.push(whole);
                self.committed_at = region.after_silence();
                self.restart_preview(self.committed_at);
            }
        } else {
            shown.extend(self.preview.iter().cloned());
            shown.push(tail_text);
        }

        let text = assemble_transcript(&shown, &self.lang);
        if text == self.last_shown {
            return Ok(None);
        }
        self.last_shown = text.clone();
        Ok(Some(text))
    }

    /// 最終結果：已定稿的文字加上剩下幾塊，經過同一個出口轉成台灣正體。
    fn finish<D: Decoder>(
        &mut self,
        decoder: &mut D,
        samples: &[f32],
        session: &Session,
    ) -> Result<String, String> {
        let region = Region { base: self.committed_at, samples };
        let mut parts = std::mem::take(&mut self.committed);
        for chunk in region.plan()?.0 {
            parts.push(self.decode_final(decoder, &region, &chunk, &session.abandon)?);
        }
        Ok(assemble_transcript(&parts, &self.lang))
    }
}

/// 工作執行緒的本體，傳回最終結果。辨識失敗就結束，不留下一個只會一直出錯的工作階段。
fn run_session(
    id: u64,
    session: &Session,
    lang: &str,
    mut decoder: impl Decoder,
    emit: impl Fn(String),
) -> Result<String, String> {
    let _close = CloseOnExit(session);
    let mut progress = Progress::new(lang);
    let mut seen = 0;
    let mut not_before = Instant::now();
    let (mut rounds, mut partials, mut slowest) = (0u32, 0u32, Duration::ZERO);

    while let Some(samples) = session.next_region(progress.committed_at, &mut seen, not_before)? {
        let started = Instant::now();
        let decodes_before = progress.decodes;
        match progress.tick(&mut decoder, &samples, session) {
            Ok(Some(text)) if session.is_recording() => {
                partials += 1;
                emit(text);
            }
            Ok(_) => {}
            // 被叫停：回到上面，依收尾或取消處理
            Err(e) if e == ABORTED => {}
            Err(e) => return Err(e),
        }
        let spent = started.elapsed();
        rounds += 1;
        slowest = slowest.max(spent);
        // 辨識之後休息半輪，留餘裕給其他程式；只跑了語音偵測就多休息，安靜時不必這麼勤
        let rest = if progress.decodes == decodes_before { spent * 3 } else { spent / 2 };
        not_before = Instant::now() + rest.max(MIN_INTERVAL);
    }

    let started = Instant::now();
    let samples = session.final_region(progress.committed_at)?;
    let text = progress.finish(&mut decoder, &samples, session)?;
    diag::log(
        "local/stream",
        "finish",
        &format!(
            "session={} rounds={} partials={} decodes={} slowest_ms={} preview_cuts={} refreshes={} final_ms={}",
            id,
            rounds,
            partials,
            progress.decodes,
            slowest.as_millis(),
            progress.preview_cuts,
            progress.refreshes,
            started.elapsed().as_millis()
        ),
    );
    Ok(text)
}

// ── 工作階段管理 ──

struct Active {
    id: u64,
    session: Arc<Session>,
    /// 收尾時取走。留著這一筆，收尾期間才能取消。
    worker: Option<JoinHandle<Result<String, String>>>,
}

/// 同一時間最多一個工作階段，開新的就放棄舊的。
struct Sessions {
    active: Mutex<Option<Active>>,
    next_id: AtomicU64,
}

static SESSIONS: Sessions = Sessions::new();

impl Sessions {
    const fn new() -> Self {
        Sessions { active: Mutex::new(None), next_id: AtomicU64::new(1) }
    }

    fn lock(&self) -> MutexGuard<'_, Option<Active>> {
        self.active.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn open(
        &self,
        lang: String,
        idle_limit: Duration,
        decoder: impl Decoder + Send + 'static,
        emit: impl Fn(u64, String) + Send + 'static,
    ) -> Result<u64, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let session = Arc::new(Session::new(idle_limit));
        let worker = {
            let session = Arc::clone(&session);
            std::thread::Builder::new()
                .name(format!("local-captions-{id}"))
                .spawn(move || {
                    let result = run_session(id, &session, &lang, decoder, |text| emit(id, text));
                    if let Err(e) = result.as_ref().map_err(String::as_str) {
                        if e != ABORTED {
                            diag::log("local/stream", "ended early", &format!("session={id} {e}"));
                        }
                    }
                    result
                })
                .map_err(|e| format!("Failed to start live captions: {e}"))?
        };
        let previous = self.lock().replace(Active { id, session, worker: Some(worker) });
        if let Some(previous) = previous {
            previous.session.abandon();
        }
        Ok(id)
    }

    fn session(&self, id: u64) -> Option<Arc<Session>> {
        self.lock().as_ref().filter(|a| a.id == id).map(|a| Arc::clone(&a.session))
    }

    fn feed(&self, id: u64, pcm: &[u8]) -> bool {
        self.session(id).is_some_and(|session| session.feed(pcm))
    }

    /// 收尾並等最終結果。會等辨識跑完，不能在非同步執行緒上直接呼叫。
    fn finish(&self, id: u64, expected: usize) -> Result<String, String> {
        let (session, worker) = {
            let mut active = self.lock();
            let active = active
                .as_mut()
                .filter(|a| a.id == id)
                .ok_or("Live captions are no longer active")?;
            let worker = active.worker.take().ok_or("Live captions are already finishing")?;
            (Arc::clone(&active.session), worker)
        };
        let result = session.request_finish(expected).and_then(|()| {
            worker.join().unwrap_or_else(|_| Err("The live caption worker panicked".into()))
        });
        self.remove(id);
        result
    }

    fn remove(&self, id: u64) -> Option<Active> {
        self.lock().take_if(|a| a.id == id)
    }

    /// 不要結果了，收尾中也可以叫停。工作階段已經不在時什麼都不做。
    fn cancel(&self, id: u64) {
        if let Some(active) = self.remove(id) {
            active.session.abandon();
        }
    }
}

// ── 前端可呼叫的指令 ──

#[tauri::command]
pub async fn local_stream_open(
    app: tauri::AppHandle,
    model_id: String,
    language: Option<String>,
    accelerator: Option<String>,
    gpu_device: Option<String>,
) -> Result<u64, String> {
    let engine = EngineArgs {
        model_id,
        language: language.unwrap_or_else(|| "auto".into()),
        accelerator: accelerator.unwrap_or_else(|| "auto".into()),
        gpu_device: gpu_device.unwrap_or_default(),
    };
    let lang = engine.language.clone();
    SESSIONS.open(lang, IDLE_LIMIT, EngineDecoder(engine), move |session_id, text| {
        let _ = app.emit_to("main", PARTIAL_EVENT, PartialPayload { session_id, text });
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeedMeta {
    session_id: u64,
}

/// 推送一段音訊（格式見 `ipc_body`）。工作階段已經不在時傳回 false。
#[tauri::command]
pub async fn local_stream_feed(request: tauri::ipc::Request<'_>) -> Result<bool, String> {
    let (meta, pcm): (FeedMeta, Vec<u8>) = crate::ipc_body::split_framed(&request)?;
    Ok(SESSIONS.feed(meta.session_id, &pcm))
}

/// 錄音結束，等最終結果。`samples` 是前端錄到的取樣數，用來確認音訊一點都沒少。
#[tauri::command]
pub async fn local_stream_finish(session_id: u64, samples: usize) -> Result<LocalAsrResult, String> {
    let started = Instant::now();
    let text = tokio::task::spawn_blocking(move || SESSIONS.finish(session_id, samples))
        .await
        .map_err(|e| format!("Live caption task failed: {e}"))??;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    diag::ok("local/stream", elapsed_ms, text.chars().count());
    Ok(LocalAsrResult { text, elapsed_ms })
}

#[tauri::command]
pub fn local_stream_cancel(session_id: u64) {
    SESSIONS.cancel(session_id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    /// 「軟體」的簡體寫法。真的模型會輸出簡體，每個出口都要轉成台灣正體。
    const SIMPLIFIED: &str = "\u{8f6f}\u{4ef6}";

    /// 不載入模型：傳回取樣數，並記下每次辨識的長度。
    #[derive(Default)]
    struct FakeDecoder {
        calls: Vec<usize>,
        punctuated: usize,
        mark: &'static str,
    }

    impl Decoder for FakeDecoder {
        fn decode(&mut self, samples: &[f32], cancel: &CancelToken) -> Result<String, String> {
            if cancel.is_cancelled() {
                return Err(ABORTED.into());
            }
            self.calls.push(samples.len());
            Ok(format!("[{}]", samples.len()))
        }

        fn punctuate(&mut self, _: &[f32], text: String, _: &CancelToken) -> Result<String, String> {
            self.punctuated += 1;
            Ok(text + self.mark)
        }
    }

    /// 用一個函式當辨識器，測執行緒之間的互動。
    struct FnDecoder<F>(F);

    impl<F: FnMut(&[f32], &CancelToken) -> Result<String, String>> Decoder for FnDecoder<F> {
        fn decode(&mut self, samples: &[f32], cancel: &CancelToken) -> Result<String, String> {
            (self.0)(samples, cancel)
        }
    }

    fn speech() -> Vec<f32> {
        include_bytes!("../../resources/test_zh.wav")[44..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
            .collect()
    }

    fn silence(sec: usize) -> Vec<f32> {
        vec![0.0; sec * SR]
    }

    /// 說一句、停一秒，重複到至少 `sec` 秒。
    fn speech_with_pauses(sec: usize) -> Vec<f32> {
        let mut out = Vec::new();
        while out.len() < sec * SR {
            out.extend(speech());
            out.extend(silence(1));
        }
        out
    }

    fn pcm(samples: &[f32]) -> Vec<u8> {
        samples.iter().flat_map(|s| ((s * 32767.0) as i16).to_le_bytes()).collect()
    }

    fn session() -> Session {
        Session::new(IDLE_LIMIT)
    }

    fn tick(p: &mut Progress, d: &mut impl Decoder, audio: &[f32]) -> Option<String> {
        p.tick(d, &audio[p.committed_at..], &session()).unwrap()
    }

    fn finish(p: &mut Progress, d: &mut impl Decoder, audio: &[f32]) -> String {
        p.finish(d, &audio[p.committed_at..], &session()).unwrap()
    }

    fn batch_chunks(audio: &[f32]) -> Vec<Range<usize>> {
        let segments = local_vad::detect_speech_segments(audio, SR).unwrap();
        local_vad::plan_chunks(audio, &segments, 30 * SR)
    }

    #[test]
    fn captions_and_final_text_are_both_converted_to_traditional_chinese() {
        let audio = speech_with_pauses(1);
        let mut decoder = FnDecoder(|_: &[f32], _: &CancelToken| Ok(SIMPLIFIED.to_string()));
        let mut progress = Progress::new("auto");
        assert_eq!(tick(&mut progress, &mut decoder, &audio).as_deref(), Some("軟體"));
        assert_eq!(finish(&mut progress, &mut decoder, &audio), "軟體");
        // 內部保留原文，轉換只在輸出時做一次
        assert!(progress.cache.iter().all(|(_, text)| text == SIMPLIFIED));

        // 已定稿的部分也要轉，而且每一塊各自判斷
        let mut progress = Progress::new("auto");
        progress.committed.push(SIMPLIFIED.into());
        assert_eq!(tick(&mut progress, &mut decoder, &audio).as_deref(), Some("軟體軟體"));
        assert_eq!(finish(&mut progress, &mut decoder, &audio), "軟體軟體");
        // 介面指定日文時不轉，與整段辨識一致
        let mut progress = Progress::new("ja");
        assert_eq!(tick(&mut progress, &mut decoder, &audio).as_deref(), Some(SIMPLIFIED));
    }

    #[test]
    fn short_dictation_matches_whole_recording_recognition() {
        let audio = speech_with_pauses(8);
        let batch = batch_chunks(&audio);
        assert_eq!(batch.len(), 1);
        let (mut d, mut p) = (FakeDecoder::default(), Progress::new("auto"));
        for sec in [2, 4, 6] {
            tick(&mut p, &mut d, &audio[..sec * SR]);
        }
        assert_eq!(finish(&mut p, &mut d, &audio), format!("[{}]", batch[0].len()));
    }

    #[test]
    fn punctuation_is_added_once_at_a_pause_and_reused_by_the_final_text() {
        let audio = speech_with_pauses(1);
        let mut d = FakeDecoder { mark: "。", ..Default::default() };
        let mut p = Progress::new("auto");
        assert!(!tick(&mut p, &mut d, &audio).unwrap().ends_with('。'), "說話中的預覽不補標點");
        assert!(tick(&mut p, &mut d, &audio).unwrap().ends_with('。'), "停頓時補上");
        assert_eq!(tick(&mut p, &mut d, &audio), None, "沒有新內容就不再推送");
        assert!(finish(&mut p, &mut d, &audio).ends_with('。'));
        assert_eq!((d.calls.len(), d.punctuated), (1, 1), "收尾應直接取用");

        // 說完立刻放開按鍵、沒趕上停頓：收尾時補
        let mut d = FakeDecoder { mark: "。", ..Default::default() };
        let mut p = Progress::new("auto");
        tick(&mut p, &mut d, &audio);
        assert!(finish(&mut p, &mut d, &audio).ends_with('。'));
        assert_eq!((d.calls.len(), d.punctuated), (1, 1));
    }

    /// 說得再久，每次重跑的長度與留在未定稿區的音訊都有上限，定稿的文字不會再變。
    #[test]
    fn long_dictation_commits_finished_chunks() {
        let audio = speech_with_pauses(60);
        let (mut d, mut p) = (FakeDecoder::default(), Progress::new("auto"));
        for end in (SR..audio.len()).step_by(SR) {
            let before = p.committed.clone();
            tick(&mut p, &mut d, &audio[..end]);
            assert!(p.committed.starts_with(&before), "定稿的部分不該改變");
            assert!(end - p.committed_at <= CHUNK_LEN + 5 * SR);
        }
        assert!(p.committed.len() >= 2);
        assert!(d.calls.iter().all(|len| *len <= CHUNK_LEN));
        let committed = assemble_transcript(&p.committed, "auto");
        let text = finish(&mut p, &mut d, &audio);
        assert!(text.starts_with(&committed) && text.len() > committed.len());
    }

    /// 跑不動的機器只切預覽：少重跑很多，最終結果與不切時逐字相同。
    #[test]
    fn slow_machine_cuts_the_preview_but_not_the_final_text() {
        let audio = speech_with_pauses(30);
        let (mut slow_d, mut fast_d) = (FakeDecoder::default(), FakeDecoder::default());
        let mut slow = Progress { budget_override: Some(Duration::ZERO), ..Progress::new("auto") };
        let mut fast = Progress { budget_override: Some(Duration::MAX), ..Progress::new("auto") };
        for end in (SR..audio.len()).step_by(SR / 2) {
            tick(&mut slow, &mut slow_d, &audio[..end]);
            tick(&mut fast, &mut fast_d, &audio[..end]);
        }
        assert!(slow.preview_cuts > 0 && slow.refreshes > 0);
        assert_eq!(fast.preview_cuts, 0);
        let total = |d: &FakeDecoder| d.calls.iter().sum::<usize>();
        assert!(total(&slow_d) * 10 < total(&fast_d) * 8, "切了預覽卻沒有少跑");
        // 說完停一下再放開按鍵：收尾直接取用停頓時的整塊辨識
        for _ in 0..2 {
            tick(&mut slow, &mut slow_d, &audio);
            tick(&mut fast, &mut fast_d, &audio);
        }
        let before = slow_d.calls.len();
        assert_eq!(
            finish(&mut slow, &mut slow_d, &audio),
            finish(&mut fast, &mut fast_d, &audio)
        );
        assert_eq!(slow_d.calls.len(), before);
    }

    #[test]
    fn silence_never_reaches_the_model_and_does_not_pile_up() {
        let audio = silence(60);
        let (mut d, mut p) = (FakeDecoder::default(), Progress::new("auto"));
        for end in (SR..=audio.len()).step_by(SR) {
            assert_eq!(tick(&mut p, &mut d, &audio[..end]), None);
            assert!(end - p.committed_at <= SILENCE_SKIP + SR, "靜音越積越長");
        }
        assert_eq!(finish(&mut p, &mut d, &audio), "");
        assert!(d.calls.is_empty());
    }

    /// 前後夾著長靜音時，略過靜音不能漏掉、截短或重複任何一句話。
    #[test]
    fn skipping_long_silence_keeps_every_sentence_whole() {
        let mut audio = silence(13);
        for _ in 0..2 {
            audio.extend(speech());
            audio.extend(silence(40));
        }
        audio.extend(speech());
        let batch = batch_chunks(&audio);
        assert_eq!(batch.len(), 3);

        // 錄音中每次多 0.3 秒，走過每一種「剛開始說話」的時間點
        let (mut d, mut p) = (FakeDecoder::default(), Progress::new("auto"));
        for end in (SR..audio.len()).step_by(SR * 3 / 10) {
            tick(&mut p, &mut d, &audio[..end]);
            // 最壞情況：說話前還沒略過的靜音，加上一整塊
            assert!(end - p.committed_at <= SILENCE_SKIP + CHUNK_LEN, "靜音越積越長");
        }
        assert_eq!(p.committed.len(), 2, "停頓夠久就應定稿");
        let text = finish(&mut p, &mut d, &audio);
        let lengths: Vec<usize> = text
            .split(['[', ']'])
            .filter_map(|part| part.trim().parse().ok())
            .collect();
        assert_eq!(lengths.len(), 3, "{text}");
        for (len, chunk) in lengths.iter().zip(&batch) {
            // 語音偵測從不同位置開始，邊界可能差一兩窗
            assert!(len.abs_diff(chunk.len()) <= 2 * VAD_WINDOW, "{len} 對 {}", chunk.len());
        }
    }

    // ── 工作階段 ──

    const LONG: Duration = Duration::from_secs(20);

    fn open_with(
        sessions: &Sessions,
        decode: impl FnMut(&[f32], &CancelToken) -> Result<String, String> + Send + 'static,
    ) -> (u64, mpsc::Receiver<(u64, String)>) {
        let (tx, rx) = mpsc::channel();
        let emit = move |id, text| {
            let _ = tx.send((id, text));
        };
        (sessions.open("auto".into(), IDLE_LIMIT, FnDecoder(decode), emit).unwrap(), rx)
    }

    fn wait_until(what: &str, done: impl Fn() -> bool) {
        let started = Instant::now();
        while !done() {
            assert!(started.elapsed() < LONG, "等不到：{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// 卡在辨識裡，直到被叫停；開始時通知測試。
    fn stuck_decoder(started: mpsc::Sender<()>) -> impl FnMut(&[f32], &CancelToken) -> Result<String, String> {
        move |_, cancel| {
            let _ = started.send(());
            while !cancel.is_cancelled() {
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(ABORTED.into())
        }
    }

    #[test]
    fn session_streams_captions_then_returns_the_final_text() {
        let sessions = Sessions::new();
        let (id, captions) = open_with(&sessions, |_, _| Ok(SIMPLIFIED.into()));
        let audio = speech_with_pauses(1);
        assert!(sessions.feed(id, &pcm(&audio)));
        assert_eq!(captions.recv_timeout(LONG).unwrap(), (id, "軟體".to_string()));
        assert_eq!(sessions.finish(id, audio.len()).unwrap(), "軟體");
        assert!(!sessions.feed(id, &pcm(&audio)), "收尾後不再收音訊");
        assert!(sessions.finish(id, audio.len()).is_err(), "同一個工作階段不能收尾兩次");
        assert!(sessions.lock().is_none());
    }

    #[test]
    fn finishing_with_missing_audio_is_an_error() {
        let sessions = Sessions::new();
        let (id, _captions) = open_with(&sessions, |_, _| Ok("x".into()));
        let audio = speech();
        assert!(sessions.feed(id, &pcm(&audio)));
        let session = sessions.session(id).unwrap();
        assert!(sessions.finish(id, audio.len() + 160).is_err());
        assert!(session.lock().samples.is_empty(), "不用的音訊要立刻釋放");
        assert!(sessions.lock().is_none());
    }

    /// 收尾中按 Esc：辨識還在跑也要能叫停，不能讓使用者等到辨識結束。
    #[test]
    fn canceling_while_finishing_interrupts_the_final_recognition() {
        let sessions = Arc::new(Sessions::new());
        let (tx, started) = mpsc::channel();
        let (id, _captions) = open_with(&sessions, stuck_decoder(tx));
        let audio = speech();
        assert!(sessions.feed(id, &pcm(&audio)));
        started.recv_timeout(LONG).unwrap();
        let finishing = {
            let sessions = Arc::clone(&sessions);
            std::thread::spawn(move || sessions.finish(id, audio.len()))
        };
        let session = sessions.session(id).unwrap();
        wait_until("開始收尾", || session.lock().finishing);
        assert!(!session.abandon.is_cancelled(), "收尾不能打斷最終結果要用的辨識");
        sessions.cancel(id);
        assert_eq!(finishing.join().unwrap().unwrap_err(), ABORTED);
        assert!(sessions.lock().is_none());
    }

    /// 收尾時只跳過預覽，不能影響最終結果。
    #[test]
    fn finishing_skips_previews_only() {
        let audio = speech_with_pauses(12);
        let mut p = Progress { budget_override: Some(Duration::ZERO), ..Progress::new("auto") };
        let mut d = FakeDecoder::default();
        tick(&mut p, &mut d, &audio[..9 * SR]);
        let session = session();
        session.preview.cancel();
        assert_eq!(p.tick(&mut d, &audio[p.committed_at..], &session).unwrap_err(), ABORTED);
        let batch = batch_chunks(&audio);
        let text = p.finish(&mut d, &audio[p.committed_at..], &session).unwrap();
        assert_eq!(text, format!("[{}]", batch[0].len()));
    }

    /// 話說到一半就放開：正在跑的預覽已經用不到，立刻打斷；話停下來之後的那次可以直接取用。
    #[test]
    fn finishing_waits_only_for_a_recognition_it_can_reuse() {
        let session = session();
        session.preview.cancel();

        let speaking = &speech()[..2 * SR];
        let (mut d, mut p) = (FakeDecoder::default(), Progress::new("auto"));
        assert_eq!(p.tick(&mut d, speaking, &session).unwrap_err(), ABORTED);
        assert!(d.calls.is_empty());

        let paused = speech_with_pauses(1);
        let text = p.tick(&mut d, &paused, &session).unwrap().unwrap();
        assert_eq!(p.finish(&mut d, &paused, &session).unwrap(), text);
        assert_eq!(d.calls.len(), 1, "最終結果直接取用，不再辨識一次");
    }

    /// 連續快速按鍵：新的錄音放棄上一個，舊的不再出字，也不會影響新的。
    #[test]
    fn a_new_session_replaces_the_previous_one() {
        let sessions = Sessions::new();
        let (tx, started) = mpsc::channel();
        let (old, old_captions) = open_with(&sessions, stuck_decoder(tx));
        let old_session = sessions.session(old).unwrap();
        assert!(sessions.feed(old, &pcm(&speech())));
        started.recv_timeout(LONG).unwrap();

        let (new, captions) = open_with(&sessions, |_, _| Ok("新的".into()));
        assert!(!sessions.feed(old, &[0; 32]));
        sessions.cancel(old);
        wait_until("舊的結束", || old_session.lock().closed);
        assert!(old_captions.try_recv().is_err());

        let audio = speech();
        assert!(sessions.feed(new, &pcm(&audio)), "取消舊的不能連新的一起取消");
        assert_eq!(captions.recv_timeout(LONG).unwrap().0, new);
        assert_eq!(sessions.finish(new, audio.len()).unwrap(), "新的");
    }

    /// 辨識出錯（例如模型被換掉）就結束，不重試、不留著音訊，收尾時帶回原因。
    #[test]
    fn a_failed_recognition_ends_the_session_and_frees_the_audio() {
        let sessions = Sessions::new();
        let (tx, calls) = mpsc::channel();
        let (id, captions) = open_with(&sessions, move |_, _| {
            let _ = tx.send(());
            Err(gguf_asr::ENGINE_CHANGED.into())
        });
        let audio = speech();
        assert!(sessions.feed(id, &pcm(&audio)));
        let session = sessions.session(id).unwrap();
        wait_until("工作執行緒結束", || session.lock().closed);
        assert!(session.lock().samples.is_empty());
        assert!(!sessions.feed(id, &[0; 32]), "前端要靠這個改用完整錄音");
        assert_eq!(sessions.finish(id, audio.len()).unwrap_err(), gguf_asr::ENGINE_CHANGED);
        assert_eq!(calls.try_iter().count(), 1);
        assert!(captions.try_recv().is_err());
    }

    #[test]
    fn a_panicking_worker_still_frees_the_audio() {
        let sessions = Sessions::new();
        let (id, _captions) = open_with(&sessions, |_, _| panic!("test panic"));
        let audio = speech();
        assert!(sessions.feed(id, &pcm(&audio)));
        let session = sessions.session(id).unwrap();
        wait_until("工作執行緒結束", || session.lock().closed);
        assert!(session.lock().samples.is_empty());
        assert!(sessions.finish(id, audio.len()).is_err());
    }

    #[test]
    fn a_session_without_audio_ends_by_itself() {
        let sessions = Sessions::new();
        let id = sessions
            .open("auto".into(), Duration::from_millis(80), FakeDecoder::default(), |_, _| {})
            .unwrap();
        let session = sessions.session(id).unwrap();
        wait_until("閒置結束", || session.lock().closed);
        assert!(!sessions.feed(id, &[0; 32]));
    }

    #[test]
    fn an_overlong_recording_ends_the_session_and_frees_the_audio() {
        let session = session();
        let minute = vec![0u8; 60 * SR * 2];
        for _ in 0..5 {
            assert!(session.feed(&minute), "300 秒以內都要收");
        }
        assert!(!session.feed(&minute));
        assert!(session.lock().samples.is_empty());
        assert!(session.abandon.is_cancelled());
        assert!(!session.feed(&[0; 32]));
    }

    /// 真實模型走一遍：照實際速度餵內附音檔，看字幕多久更新一次、放開按鍵後等多久，
    /// 並確認最終文字與整段辨識相同。只讀模型檔，只印數字。
    /// 音檔刻意不重複：同一塊裡連續重複的句子模型只會輸出一次，切成幾塊就得到幾句，不能比對。
    /// `SAYIT_TEST_MODELS_DIR=<目錄> SAYIT_TEST_MODEL=<id> cargo test captions_with_a_real_model -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn captions_with_a_real_model() {
        let env = |name: &str| std::env::var(name).unwrap_or_else(|_| panic!("請設定 {name}"));
        crate::models::downloader::set_custom_models_dir(Some(env("SAYIT_TEST_MODELS_DIR").into()));
        let engine = EngineArgs {
            model_id: env("SAYIT_TEST_MODEL"),
            language: "auto".into(),
            accelerator: "auto".into(),
            gpu_device: String::new(),
        };
        gguf_asr::preload(&engine.model_id, &engine.accelerator, &engine.gpu_device).unwrap();
        let whole = |audio: &[f32]| {
            let parts: Vec<String> = batch_chunks(audio)
                .into_iter()
                .map(|c| gguf_asr::transcribe(&engine.model_id, "auto", "auto", "", &audio[c], SR).unwrap())
                .collect();
            assemble_transcript(&parts, "auto")
        };
        let english: Vec<f32> = include_bytes!("../../resources/test_en.wav")[46..]
            .chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
            .collect();
        // 停一秒是同一塊；停八秒超過 `CHUNK_LEN`，字幕會先定稿第一句
        for (pause, chunks) in [(1, 1), (8, 2)] {
            let audio = [speech(), silence(pause), english.clone()].concat();
            let region = Region { base: 0, samples: &audio };
            assert_eq!(region.plan().unwrap().0.len(), chunks);
            let started = Instant::now();
            let batch = whole(&audio);
            let batch_ms = started.elapsed().as_millis();

            let sessions = Sessions::new();
            let (tx, rx) = mpsc::channel();
            let id = sessions
                .open("auto".into(), IDLE_LIMIT, EngineDecoder(engine.clone()), move |_, text| {
                    let _ = tx.send((Instant::now(), text));
                })
                .unwrap();
            let started = Instant::now();
            for frame in audio.chunks(SR / 5) {
                assert!(sessions.feed(id, &pcm(frame)));
                std::thread::sleep(Duration::from_millis(200));
            }
            let released = Instant::now();
            let text = sessions.finish(id, audio.len()).unwrap();
            let captions: Vec<(Instant, String)> = rx.try_iter().collect();
            let gaps: Vec<u128> = captions.windows(2).map(|w| (w[1].0 - w[0].0).as_millis()).collect();
            println!(
                "audio={}s chunks={chunks} whole={}ms first={:?} captions={} gap_max={:?} final={}ms chars={}/{}",
                audio.len() / SR,
                batch_ms,
                captions.first().map(|(at, _)| (*at - started).as_millis()),
                captions.len(),
                gaps.iter().max(),
                released.elapsed().as_millis(),
                text.chars().count(),
                batch.chars().count(),
            );
            assert!(!captions.is_empty() && !text.is_empty());
            assert!(text == batch, "字幕的最終文字與整段辨識不同");
        }
        gguf_asr::unload();
    }

    /// 日誌與錯誤只能有長度、次數與耗時；音訊與文字也不寫檔。
    #[test]
    fn nothing_spoken_is_logged_or_written_to_disk() {
        let source = include_str!("local_stream.rs");
        let product = &source[..source.find("#[cfg(test)]\nmod tests").unwrap()];
        for forbidden in ["std::fs", "File::", "println!", "log::", "env::var"] {
            assert!(!product.contains(forbidden), "不該出現 {forbidden}");
        }
        for (at, _) in product.match_indices("diag::log(") {
            let call = &product[at..at + product[at..].find(");").unwrap()];
            assert!(!call.contains("text") && !call.contains("samples"), "{call}");
        }
        // 字幕只送給主視窗，不廣播
        assert!(product.contains("app.emit_to(\"main\"") && !product.contains("app.emit("));
    }
}
