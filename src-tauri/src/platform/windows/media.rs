//! Now playing on Windows, through the System Media Transport Controls
//! (SMTC): what Spotify, browsers and most players publish to the media
//! flyout. Event-driven: nothing runs until Windows reports a change.
//!
//! WinRT events arrive on arbitrary threads; they only post a message to a
//! worker thread, which reads the session and reports a snapshot.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as Manager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};
use windows::Storage::Streams::DataReader;
use windows::Win32::System::Com::{COINIT_MULTITHREADED, CoInitializeEx};
use windows::core::RuntimeType;

use crate::media::{Artwork, MediaSnapshot, MediaSource};
use crate::platform::{MediaCommand, MediaControl, RepeatMode};
use windows::Media::MediaPlaybackAutoRepeatMode as AutoRepeat;

#[derive(Clone, Copy)]
enum Msg {
    /// The current session may have changed.
    Rebind,
    /// Something changed in the current session; `properties` when title,
    /// artist or cover did (they are costlier to read).
    Refresh {
        properties: bool,
    },
    Command(MediaCommand),
}

/// 100 ns ticks between 1601-01-01 (Windows) and 1970-01-01 (Unix).
const UNIX_EPOCH_TICKS: i64 = 116_444_736_000_000_000;

/// A WinRT `DateTime` (100 ns ticks since 1601) as Unix milliseconds.
pub fn unix_ms(ticks: i64) -> u64 {
    u64::try_from((ticks - UNIX_EPOCH_TICKS) / 10_000).unwrap_or(0)
}

/// Position and duration in ms from SMTC timeline values (100 ns ticks).
/// Apps that do not publish a timeline report zeros: no duration then.
pub fn timeline_ms(start: i64, end: i64, position: i64) -> (Option<u64>, Option<u64>) {
    if end <= start {
        return (None, None);
    }
    let duration = u64::try_from((end - start) / 10_000).ok();
    let position = u64::try_from((position - start).max(0) / 10_000).ok();
    (position.map(|p| p.min(duration.unwrap_or(p))), duration)
}

pub fn start_media(
    on_update: impl Fn(Option<MediaSnapshot>) + Send + 'static,
) -> Option<MediaControl> {
    let (tx, rx) = mpsc::channel();
    let worker_tx = tx.clone();
    let spawned = std::thread::Builder::new()
        .name("quiera-media".into())
        .spawn(move || {
            if let Err(e) = run(worker_tx, rx, on_update) {
                log::error!("media watcher stopped: {e}");
            }
        });
    if let Err(e) = spawned {
        log::error!("could not start the media watcher: {e}");
        return None;
    }
    Some(MediaControl::new(move |command| {
        let _ = tx.send(Msg::Command(command));
    }))
}

struct Bound {
    session: Session,
    tokens: [i64; 3],
}

fn unbind(bound: Option<Bound>) {
    if let Some(b) = bound {
        let _ = b.session.RemoveMediaPropertiesChanged(b.tokens[0]);
        let _ = b.session.RemovePlaybackInfoChanged(b.tokens[1]);
        let _ = b.session.RemoveTimelinePropertiesChanged(b.tokens[2]);
    }
}

/// An event handler that only posts `msg` to the worker.
fn post<S, A>(tx: &Sender<Msg>, msg: Msg) -> TypedEventHandler<S, A>
where
    S: RuntimeType + 'static,
    A: RuntimeType + 'static,
{
    let tx = tx.clone();
    TypedEventHandler::new(move |_, _| {
        let _ = tx.send(msg);
        Ok(())
    })
}

fn bind(session: Session, tx: &Sender<Msg>) -> windows::core::Result<Bound> {
    let properties = Msg::Refresh { properties: true };
    let playback = Msg::Refresh { properties: false };
    let tokens = [
        session.MediaPropertiesChanged(&post(tx, properties))?,
        session.PlaybackInfoChanged(&post(tx, playback))?,
        session.TimelinePropertiesChanged(&post(tx, playback))?,
    ];
    Ok(Bound { session, tokens })
}

fn is_playing(session: &Session) -> bool {
    session
        .GetPlaybackInfo()
        .and_then(|info| info.PlaybackStatus())
        .is_ok_and(|status| status == Status::Playing)
}

/// The session to show. One the user chose comes first, while it exists.
/// Otherwise Windows' current one is not always right: it can stay on a
/// paused video while music plays in another app. So what plays comes
/// first, and while nothing plays the island stays where it was.
fn pick(
    manager: &Manager,
    sessions: &[Session],
    bound: Option<&Session>,
    chosen: Option<&Session>,
) -> Option<Session> {
    if let Some(chosen) = chosen.filter(|c| sessions.contains(c)) {
        return Some(chosen.clone());
    }
    let current = manager.GetCurrentSession().ok();
    current
        .iter()
        .chain(bound)
        .chain(sessions)
        .find(|s| is_playing(s))
        .or_else(|| bound.filter(|b| sessions.contains(b)))
        .cloned()
        .or(current)
}

/// Play and pause in every session, so music starting behind a paused
/// video is noticed. Re-subscribed only when the sessions change.
fn watch_all(sessions: &[Session], watched: &mut Vec<(Session, i64)>, tx: &Sender<Msg>) {
    if watched.len() == sessions.len() && watched.iter().zip(sessions).all(|((w, _), s)| w == s) {
        return;
    }
    for (session, token) in watched.drain(..) {
        let _ = session.RemovePlaybackInfoChanged(token);
    }
    for session in sessions {
        if let Ok(token) = session.PlaybackInfoChanged(&post(tx, Msg::Rebind)) {
            watched.push((session.clone(), token));
        }
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[derive(Default)]
struct Fallbacks {
    /// Emulated repeat mode for sessions whose SMTC declines repeat commands.
    emulated_repeat: HashMap<u32, RepeatMode>,
    /// Emulated shuffle state for sessions whose SMTC declines shuffle commands.
    emulated_shuffle: HashMap<u32, bool>,
    /// Remembered native state when SMTC accepts the command but reports `None`.
    native_repeat: HashMap<u32, RepeatMode>,
    native_shuffle: HashMap<u32, bool>,
}

impl Fallbacks {
    fn retain(&mut self, sources: &[(Session, u32)]) {
        let alive = |id: &u32| sources.iter().any(|(_, s)| s == id);
        self.emulated_repeat.retain(|id, _| alive(id));
        self.emulated_shuffle.retain(|id, _| alive(id));
        self.native_repeat.retain(|id, _| alive(id));
        self.native_shuffle.retain(|id, _| alive(id));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PlaybackModes {
    shuffle: Option<bool>,
    repeat: Option<RepeatMode>,
    can_shuffle: bool,
    can_repeat: bool,
}

#[allow(clippy::too_many_arguments)]
fn effective_playback_modes(
    native_shuffle: Option<bool>,
    native_repeat: Option<RepeatMode>,
    native_can_shuffle: bool,
    native_can_repeat: bool,
    can_next: bool,
    can_seek_track: bool,
    fallback_shuffle: Option<bool>,
    fallback_repeat: Option<RepeatMode>,
) -> PlaybackModes {
    let can_shuffle = native_can_shuffle || native_shuffle.is_some() || can_next;
    let can_repeat = native_can_repeat || native_repeat.is_some() || can_seek_track;
    let shuffle = native_shuffle
        .or(fallback_shuffle)
        .or_else(|| can_shuffle.then_some(false));
    let repeat = native_repeat
        .or(fallback_repeat)
        .or_else(|| can_repeat.then_some(RepeatMode::None));
    PlaybackModes {
        shuffle,
        repeat,
        can_shuffle,
        can_repeat,
    }
}

fn emulated_next_repeat(requested: RepeatMode) -> Option<RepeatMode> {
    match requested {
        RepeatMode::None => None,
        RepeatMode::List | RepeatMode::Track => Some(RepeatMode::Track),
    }
}

fn estimated_position_ms(snap: &MediaSnapshot, now_ms: u64) -> Option<u64> {
    let pos = snap.position_ms?;
    let elapsed = if snap.playing && snap.position_at_ms > 0 {
        now_ms.saturating_sub(snap.position_at_ms)
    } else {
        0
    };
    let total = pos.saturating_add(elapsed);
    Some(snap.duration_ms.map_or(total, |d| total.min(d)))
}

fn next_repeat_deadline(
    snap: &MediaSnapshot,
    emulated_repeat: Option<RepeatMode>,
    now_ms: u64,
    guard_active: bool,
) -> Option<Duration> {
    if guard_active || emulated_repeat != Some(RepeatMode::Track) || !snap.playing || !snap.can_seek
    {
        return None;
    }
    let duration = snap.duration_ms.filter(|&d| d >= 2_500)?;
    let pos = estimated_position_ms(snap, now_ms)?;
    let trigger = duration.saturating_sub(450);
    Some(Duration::from_millis(trigger.saturating_sub(pos)))
}

fn was_near_track_end(snap: &MediaSnapshot, now_ms: u64) -> bool {
    if !snap.playing {
        return false;
    }
    let Some(duration) = snap.duration_ms.filter(|&d| d >= 2_500) else {
        return false;
    };
    let Some(pos) = estimated_position_ms(snap, now_ms) else {
        return false;
    };
    duration.saturating_sub(pos) <= 3_500
}

fn random_extra_skips(seed: u64) -> usize {
    let mut x = seed ^ 0x9e37_79b9_7f4a_7c15;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    ((x.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 32) % 3) as usize + 1
}

fn source_id_of(session: &Session, sources: &[(Session, u32)]) -> u32 {
    sources
        .iter()
        .find(|(s, _)| s == session)
        .map_or(0, |(_, id)| *id)
}

fn run(
    tx: Sender<Msg>,
    rx: Receiver<Msg>,
    on_update: impl Fn(Option<MediaSnapshot>),
) -> windows::core::Result<()> {
    // SAFETY: initialises COM for this worker thread only. The blocking
    // `join()` calls below need a multithreaded apartment.
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok()?;
    let manager = Manager::RequestAsync()?.join()?;
    manager.CurrentSessionChanged(&post(&tx, Msg::Rebind))?;
    manager.SessionsChanged(&post(&tx, Msg::Rebind))?;
    log::info!("media watcher started");

    let mut bound: Option<Bound> = None;
    let mut watched = Vec::new();
    // Every session, each with an id that stays while it exists.
    let mut sources: Vec<(Session, u32)> = Vec::new();
    let mut next_id = 1u32;
    // The source the user chose, while it exists.
    let mut chosen: Option<Session> = None;
    // Title, artist and cover, re-read only when the app says they changed.
    let mut properties = Properties::default();
    let mut fallbacks = Fallbacks::default();
    let mut last_snap: Option<MediaSnapshot> = None;
    let mut pending_refresh: Option<Instant> = None;
    let mut loop_guard_until: Option<Instant> = None;
    let mut shuffle_guard_until: Option<Instant> = None;
    let mut skip_counter = 1u64;
    let _ = tx.send(Msg::Rebind);

    let emit = |bound: &Option<Bound>,
                properties: &Properties,
                sources: &[(Session, u32)],
                fallbacks: &Fallbacks,
                last_snap: &mut Option<MediaSnapshot>| {
        let next = bound
            .as_ref()
            .map(|b| snapshot(&b.session, properties, sources, fallbacks));
        *last_snap = next.clone();
        on_update(next);
    };

    loop {
        let now_inst = Instant::now();
        let wait_refresh = pending_refresh.map(|t| t.saturating_duration_since(now_inst));
        let wait_repeat = bound.as_ref().zip(last_snap.as_ref()).and_then(|(b, snap)| {
            let sid = source_id_of(&b.session, &sources);
            let guard = loop_guard_until.is_some_and(|t| now_inst < t);
            next_repeat_deadline(
                snap,
                fallbacks.emulated_repeat.get(&sid).copied(),
                now_unix_ms(),
                guard,
            )
        });
        let timeout = match (wait_refresh, wait_repeat) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };

        let msg = match timeout {
            Some(dur) => match rx.recv_timeout(dur) {
                Ok(m) => m,
                Err(RecvTimeoutError::Timeout) => {
                    let now_inst = Instant::now();
                    if pending_refresh.is_some_and(|t| now_inst >= t) {
                        pending_refresh = None;
                        emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
                    }
                    if let (Some(b), Some(snap)) = (&bound, &last_snap) {
                        let sid = source_id_of(&b.session, &sources);
                        let guard = loop_guard_until.is_some_and(|t| now_inst < t);
                        if next_repeat_deadline(
                            snap,
                            fallbacks.emulated_repeat.get(&sid).copied(),
                            now_unix_ms(),
                            guard,
                        )
                        .is_some_and(|d| d.is_zero())
                        {
                            loop_guard_until = Some(now_inst + Duration::from_secs(2));
                            let _ = execute(&b.session, MediaCommand::Seek(0));
                            pending_refresh = Some(now_inst + Duration::from_millis(200));
                        }
                    }
                    continue;
                }
                Err(RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(m) => m,
                Err(_) => break,
            },
        };

        match msg {
            Msg::Rebind => {
                let sessions: Vec<Session> = manager
                    .GetSessions()
                    .map(|list| list.into_iter().collect())
                    .unwrap_or_default();
                watch_all(&sessions, &mut watched, &tx);
                sources.retain(|(s, _)| sessions.contains(s));
                for session in &sessions {
                    if !sources.iter().any(|(s, _)| s == session) {
                        sources.push((session.clone(), next_id));
                        next_id += 1;
                    }
                }
                fallbacks.retain(&sources);
                if chosen.as_ref().is_some_and(|c| !sessions.contains(c)) {
                    chosen = None;
                }
                let current = pick(
                    &manager,
                    &sessions,
                    bound.as_ref().map(|b| &b.session),
                    chosen.as_ref(),
                );
                let same = match (&bound, &current) {
                    (Some(b), Some(c)) => b.session == *c,
                    (None, None) => true,
                    _ => false,
                };
                if !same {
                    unbind(bound.take());
                    bound = current.and_then(|s| bind(s, &tx).ok());
                    properties = Properties::default();
                    pending_refresh = None;
                }
                if let Some(b) = &bound {
                    properties = Properties::read(&b.session);
                }
                emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
            }
            Msg::Refresh {
                properties: changed,
            } => {
                if let Some(b) = &bound {
                    let prev_snap = last_snap.clone();
                    let prev_title = properties.title.clone();
                    let prev_artist = properties.artist.clone();
                    if changed {
                        properties = Properties::read(&b.session);
                    }
                    let track_changed = changed
                        && !prev_title.is_empty()
                        && (properties.title != prev_title || properties.artist != prev_artist);
                    if track_changed && let Some(prev) = prev_snap.as_ref() {
                        let sid = source_id_of(&b.session, &sources);
                        let now_inst = Instant::now();
                        let near_end = was_near_track_end(prev, now_unix_ms());
                        if near_end
                            && fallbacks.emulated_repeat.get(&sid) == Some(&RepeatMode::Track)
                            && loop_guard_until.is_none_or(|t| now_inst >= t)
                        {
                            loop_guard_until = Some(now_inst + Duration::from_secs(2));
                            let _ = execute(&b.session, MediaCommand::Previous);
                            let _ = execute(&b.session, MediaCommand::Seek(0));
                            pending_refresh = Some(now_inst + Duration::from_millis(200));
                        } else if near_end
                            && fallbacks.emulated_shuffle.get(&sid) == Some(&true)
                            && prev.can_next
                            && shuffle_guard_until.is_none_or(|t| now_inst >= t)
                        {
                            shuffle_guard_until = Some(now_inst + Duration::from_secs(2));
                            skip_counter = skip_counter.wrapping_add(1);
                            let extra = random_extra_skips(now_unix_ms() ^ skip_counter);
                            for _ in 0..extra {
                                let _ = execute(&b.session, MediaCommand::Next);
                            }
                            pending_refresh = Some(now_inst + Duration::from_millis(200));
                        }
                    }
                    emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
                }
            }
            Msg::Command(MediaCommand::Select(id)) => {
                if let Some((session, _)) = sources.iter().find(|(_, i)| *i == id) {
                    chosen = Some(session.clone());
                    let _ = tx.send(Msg::Rebind);
                }
            }
            Msg::Command(command) => {
                if let Some(b) = &bound {
                    let sid = source_id_of(&b.session, &sources);
                    let now_inst = Instant::now();
                    match command {
                        MediaCommand::SetShuffle(active) => match execute(&b.session, command) {
                            Ok(true) => {
                                fallbacks.emulated_shuffle.remove(&sid);
                                fallbacks.native_shuffle.insert(sid, active);
                                pending_refresh = Some(now_inst + Duration::from_millis(160));
                                emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
                            }
                            Ok(false) | Err(_) => {
                                fallbacks.native_shuffle.remove(&sid);
                                let can_next = last_snap.as_ref().is_some_and(|s| s.can_next);
                                if can_next {
                                    fallbacks.emulated_shuffle.insert(sid, active);
                                }
                                emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
                            }
                        },
                        MediaCommand::SetRepeat(mode) => match execute(&b.session, command) {
                            Ok(true) => {
                                fallbacks.emulated_repeat.remove(&sid);
                                fallbacks.native_repeat.insert(sid, mode);
                                pending_refresh = Some(now_inst + Duration::from_millis(160));
                                emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
                            }
                            Ok(false) | Err(_) => {
                                fallbacks.native_repeat.remove(&sid);
                                let can_seek_track = last_snap
                                    .as_ref()
                                    .is_some_and(|s| s.can_seek && s.duration_ms.is_some());
                                if can_seek_track {
                                    match emulated_next_repeat(mode) {
                                        Some(m) => {
                                            fallbacks.emulated_repeat.insert(sid, m);
                                        }
                                        None => {
                                            fallbacks.emulated_repeat.remove(&sid);
                                        }
                                    }
                                }
                                emit(&bound, &properties, &sources, &fallbacks, &mut last_snap);
                            }
                        },
                        MediaCommand::Next => {
                            if let Err(e) = execute(&b.session, command) {
                                log::warn!("media command {command:?} failed: {e}");
                            } else if fallbacks.emulated_shuffle.get(&sid) == Some(&true)
                                && fallbacks.emulated_repeat.get(&sid) != Some(&RepeatMode::Track)
                            {
                                shuffle_guard_until = Some(now_inst + Duration::from_secs(2));
                                skip_counter = skip_counter.wrapping_add(1);
                                let extra = random_extra_skips(now_unix_ms() ^ skip_counter);
                                for _ in 0..extra {
                                    let _ = execute(&b.session, MediaCommand::Next);
                                }
                            }
                        }
                        _ => {
                            if let Err(e) = execute(&b.session, command) {
                                log::warn!("media command {command:?} failed: {e}");
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

#[derive(Default)]
struct Properties {
    title: String,
    artist: String,
    album: String,
    artwork: Option<Arc<Artwork>>,
}

impl Properties {
    fn read(session: &Session) -> Self {
        let Ok(props) = session
            .TryGetMediaPropertiesAsync()
            .and_then(|op| op.join())
        else {
            return Self::default();
        };
        Self {
            title: props.Title().map(|s| s.to_string()).unwrap_or_default(),
            artist: props.Artist().map(|s| s.to_string()).unwrap_or_default(),
            album: props
                .AlbumTitle()
                .map(|s| s.to_string())
                .unwrap_or_default(),
            artwork: props
                .Thumbnail()
                .ok()
                .and_then(|t| read_artwork(&t).ok())
                .map(Arc::new),
        }
    }
}

pub(super) fn read_artwork(
    thumbnail: &windows::Storage::Streams::IRandomAccessStreamReference,
) -> windows::core::Result<Artwork> {
    let stream = thumbnail.OpenReadAsync()?.join()?;
    let size = u32::try_from(stream.Size()?).unwrap_or(0);
    let reader = DataReader::CreateDataReader(&stream)?;
    reader.LoadAsync(size)?.join()?;
    let mut bytes = vec![0u8; size as usize];
    reader.ReadBytes(&mut bytes)?;
    let mime = stream
        .ContentType()
        .map(|s| s.to_string())
        .unwrap_or_default();
    Ok(Artwork {
        bytes,
        mime: if mime.is_empty() {
            "image/png".into()
        } else {
            mime
        },
    })
}

fn snapshot(
    session: &Session,
    properties: &Properties,
    sources: &[(Session, u32)],
    fallbacks: &Fallbacks,
) -> MediaSnapshot {
    let app_id = session
        .SourceAppUserModelId()
        .map(|s| s.to_string())
        .unwrap_or_default();
    let info = session.GetPlaybackInfo().ok();
    let controls = info.as_ref().and_then(|i| i.Controls().ok());
    let enabled = |f: fn(
        &windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackControls,
    ) -> windows::core::Result<bool>| {
        controls.as_ref().and_then(|c| f(c).ok()).unwrap_or(false)
    };
    let playing = info
        .as_ref()
        .and_then(|i| i.PlaybackStatus().ok())
        .is_some_and(|s| s == Status::Playing);

    let (mut position_ms, mut duration_ms, mut position_at_ms) = (None, None, 0);
    if let Ok(t) = session.GetTimelineProperties() {
        let ticks = |r: windows::core::Result<windows::Foundation::TimeSpan>| {
            r.map(|v| v.Duration).unwrap_or(0)
        };
        (position_ms, duration_ms) = timeline_ms(
            ticks(t.StartTime()),
            ticks(t.EndTime()),
            ticks(t.Position()),
        );
        position_at_ms = t
            .LastUpdatedTime()
            .map(|d| unix_ms(d.UniversalTime))
            .unwrap_or(0);
    }

    let source = source_id_of(session, sources);
    let can_seek = enabled(|c| c.IsPlaybackPositionEnabled()) && duration_ms.is_some();
    let can_next = enabled(|c| c.IsNextEnabled());
    let native_shuffle = info
        .as_ref()
        .and_then(|i| i.IsShuffleActive().ok())
        .and_then(|v| v.Value().ok());
    let native_repeat = info
        .as_ref()
        .and_then(|i| i.AutoRepeatMode().ok())
        .and_then(|v| v.Value().ok())
        .map(|m| match m {
            AutoRepeat::Track => RepeatMode::Track,
            AutoRepeat::List => RepeatMode::List,
            _ => RepeatMode::None,
        });
    let fallback_shuffle = fallbacks
        .emulated_shuffle
        .get(&source)
        .or_else(|| fallbacks.native_shuffle.get(&source))
        .copied();
    let fallback_repeat = fallbacks
        .emulated_repeat
        .get(&source)
        .or_else(|| fallbacks.native_repeat.get(&source))
        .copied();
    let modes = effective_playback_modes(
        native_shuffle,
        native_repeat,
        enabled(|c| c.IsShuffleEnabled()),
        enabled(|c| c.IsRepeatEnabled()),
        can_next,
        can_seek && duration_ms.is_some(),
        fallback_shuffle,
        fallback_repeat,
    );

    MediaSnapshot {
        app_id,
        title: properties.title.clone(),
        artist: properties.artist.clone(),
        album: properties.album.clone(),
        playing,
        position_ms,
        duration_ms,
        position_at_ms,
        can_seek,
        can_previous: enabled(|c| c.IsPreviousEnabled()),
        can_next,
        can_play_pause: enabled(|c| c.IsPlayPauseToggleEnabled()),
        shuffle: modes.shuffle,
        repeat: modes.repeat,
        can_shuffle: modes.can_shuffle,
        can_repeat: modes.can_repeat,
        artwork: properties.artwork.clone(),
        sources: sources
            .iter()
            .map(|(s, id)| MediaSource {
                id: *id,
                playing: if s == session { playing } else { is_playing(s) },
            })
            .collect(),
        source,
    }
}

fn execute(session: &Session, command: MediaCommand) -> windows::core::Result<bool> {
    let done = match command {
        MediaCommand::PlayPause => session.TryTogglePlayPauseAsync()?.join()?,
        MediaCommand::Next => session.TrySkipNextAsync()?.join()?,
        MediaCommand::Previous => session.TrySkipPreviousAsync()?.join()?,
        MediaCommand::Seek(ms) => {
            let start = session
                .GetTimelineProperties()
                .and_then(|t| t.StartTime())
                .map(|s| s.Duration)
                .unwrap_or(0);
            let ticks = start + i64::try_from(ms).unwrap_or(i64::MAX / 10_000) * 10_000;
            session.TryChangePlaybackPositionAsync(ticks)?.join()?
        }
        MediaCommand::SetShuffle(active) => session.TryChangeShuffleActiveAsync(active)?.join()?,
        // Handled by the worker: it picks the session.
        MediaCommand::Select(_) => return Ok(true),
        MediaCommand::SetRepeat(mode) => {
            let mode = match mode {
                RepeatMode::None => AutoRepeat::None,
                RepeatMode::Track => AutoRepeat::Track,
                RepeatMode::List => AutoRepeat::List,
            };
            session.TryChangeAutoRepeatModeAsync(mode)?.join()?
        }
    };
    if !done {
        log::info!("the media app declined {command:?}");
    }
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_windows_time_to_unix_ms() {
        assert_eq!(unix_ms(UNIX_EPOCH_TICKS), 0);
        // 2026-01-01T00:00:00Z
        assert_eq!(
            unix_ms(UNIX_EPOCH_TICKS + 1_767_225_600_000 * 10_000),
            1_767_225_600_000
        );
        assert_eq!(unix_ms(0), 0, "before 1970 clamps to 0");
    }

    #[test]
    fn reads_position_and_duration_relative_to_the_start() {
        let s = 10_000_000; // 1 s
        assert_eq!(
            timeline_ms(s, s + 180 * 10_000_000, s + 42 * 10_000_000),
            (Some(42_000), Some(180_000))
        );
    }

    #[test]
    fn has_no_timeline_when_the_app_publishes_none() {
        assert_eq!(timeline_ms(0, 0, 0), (None, None));
    }

    #[test]
    fn clamps_the_position_into_the_track() {
        assert_eq!(
            timeline_ms(0, 100_000_000, 200_000_000),
            (Some(10_000), Some(10_000))
        );
        assert_eq!(
            timeline_ms(50_000_000, 150_000_000, 0),
            (Some(0), Some(10_000))
        );
    }

    #[test]
    fn enables_shuffle_and_repeat_with_nullable_native_state_or_fallbacks() {
        // Native controls enabled, but nullable WinRT state is None.
        let m = effective_playback_modes(None, None, true, true, false, false, None, None);
        assert_eq!(
            m,
            PlaybackModes {
                shuffle: Some(false),
                repeat: Some(RepeatMode::None),
                can_shuffle: true,
                can_repeat: true,
            }
        );

        // Browser / SMTC app that disables both flags, but supports next and seek.
        let m = effective_playback_modes(
            None,
            None,
            false,
            false,
            true,
            true,
            Some(true),
            Some(RepeatMode::Track),
        );
        assert_eq!(
            m,
            PlaybackModes {
                shuffle: Some(true),
                repeat: Some(RepeatMode::Track),
                can_shuffle: true,
                can_repeat: true,
            }
        );

        // Native values always take precedence over fallback state.
        let m = effective_playback_modes(
            Some(false),
            Some(RepeatMode::List),
            false,
            false,
            true,
            true,
            Some(true),
            Some(RepeatMode::Track),
        );
        assert_eq!(
            m,
            PlaybackModes {
                shuffle: Some(false),
                repeat: Some(RepeatMode::List),
                can_shuffle: true,
                can_repeat: true,
            }
        );
    }

    #[test]
    fn computes_emulated_repeat_deadline_before_track_end() {
        let snap = MediaSnapshot {
            playing: true,
            can_seek: true,
            position_ms: Some(10_000),
            duration_ms: Some(20_000),
            position_at_ms: 1_000,
            ..Default::default()
        };
        assert_eq!(
            next_repeat_deadline(&snap, Some(RepeatMode::Track), 6_000, false),
            Some(Duration::from_millis(4_550))
        );
        assert_eq!(
            next_repeat_deadline(&snap, Some(RepeatMode::Track), 10_600, false),
            Some(Duration::ZERO)
        );
        assert_eq!(
            next_repeat_deadline(&snap, Some(RepeatMode::Track), 10_600, true),
            None
        );
        assert_eq!(
            next_repeat_deadline(&snap, Some(RepeatMode::None), 6_000, false),
            None
        );
    }

    #[test]
    fn emulated_repeat_maps_list_and_track_to_track_and_none_to_off() {
        assert_eq!(emulated_next_repeat(RepeatMode::List), Some(RepeatMode::Track));
        assert_eq!(emulated_next_repeat(RepeatMode::Track), Some(RepeatMode::Track));
        assert_eq!(emulated_next_repeat(RepeatMode::None), None);
    }
}
