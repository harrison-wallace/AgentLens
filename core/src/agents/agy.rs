//! Antigravity CLI (`agy`) provider.
//!
//! Antigravity CLI keeps its state under `~/.gemini/antigravity-cli/`:
//!
//! 1. **Session index (`conversation_summaries.db`)**: a SQLite database whose
//!    `conversation_summaries` table records `conversation_id`,
//!    `workspace_uris` (a JSON array of `file://` URIs), `title`, `status`
//!    (`CASCADE_RUN_STATUS_RUNNING` / `CASCADE_RUN_STATUS_IDLE`),
//!    `not_fully_idle`, `killed`, `last_modified_time`,
//!    `parent_conversation_id`, and `nesting_depth`. Because `workspace_uris`
//!    carries the real workspace path, there is no lossy-slug collision.
//! 2. **Live presence (`presence/<id>.lock`)**: a running CLI session holds an
//!    exclusive OS lock on this file. Probing with a non-blocking shared lock
//!    (`File::try_lock_shared`) tells live sessions from exited ones on both
//!    Linux and Windows with a read-only handle. Subagent conversations have
//!    no lock file of their own; they count as live while their parent is
//!    locked and the child is running.
//! 3. **Transcript (`brain/<id>/.system_generated/logs/transcript.jsonl`)**:
//!    append-only JSONL written live per step. `PLANNER_RESPONSE` records
//!    carry `tool_calls` (`{ name, args }`) and `USER_INPUT` records carry the
//!    user prompt wrapped in `<USER_REQUEST>...</USER_REQUEST>`.
//!
//! The format is not a stable API. Every SQLite and JSON read is defensive:
//! a missing database, an unknown column, or a malformed JSON line degrades
//! cleanly to "nothing observed" rather than an error.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

use super::{epoch_millis, is_within_workspace, percent_decode, AgentProvider, ParseStats};
use crate::paths::to_workspace_relative;
use crate::protocol::{AgentActivity, AgentEvent, AgentKind, SessionRef};

/// Cap on a single `poll`, matching Claude Code and Grok.
const MAX_EVENTS_PER_POLL: usize = 500;

/// How long to wait on a concurrent SQLite writer before giving up on a tick.
/// The poller ticks every second, so a short busy timeout keeps it responsive.
const SQLITE_BUSY_TIMEOUT: Duration = Duration::from_millis(200);

/// Recency window when `presence/` does not exist at all on disk. Mirrors the
/// 5-minute fallback used by Claude Code and Grok.
const FRESH_WINDOW_MS: i64 = 5 * 60 * 1000;

/// Tool argument keys that name a file path. Antigravity's built-in file tools
/// (`read_file`, `write_file`, `edit_file`) use `Path`; the other keys cover
/// IDE/variant names and snake_case aliases defensively.
const PATH_INPUT_KEYS: [&str; 6] = [
    "Path",
    "TargetFile",
    "AbsolutePath",
    "file_path",
    "target_file",
    "path",
];

#[derive(Default)]
pub struct Antigravity {
    /// Byte offset already consumed, per `transcript.jsonl`.
    offsets: HashMap<PathBuf, u64>,
    /// Last activity emitted per session so `ActivityChanged` fires only on
    /// a real transition.
    last_activity: HashMap<String, AgentActivity>,
    /// Cached subagent flag per session id (`nesting_depth > 0` or non-empty
    /// `parent_conversation_id`). Avoids querying SQLite on every poll.
    sidechain_cache: HashMap<String, bool>,
    /// Cached open read-only SQLite connections keyed by root directory.
    db_conns: HashMap<PathBuf, Connection>,
    /// Inode/device of the cached SQLite file so atomic replacement on Unix
    /// invalidates the cached handle instead of reading an unlinked inode.
    #[cfg(unix)]
    db_inodes: HashMap<PathBuf, (u64, u64)>,
    /// Cached transcript path keyed by session id.
    transcript_paths: HashMap<String, PathBuf>,
    pub stats: ParseStats,
}

impl Antigravity {
    pub fn new() -> Self {
        Self::default()
    }
}

/// A directory with the shape of an Antigravity CLI root (`~/.gemini/antigravity-cli`).
///
/// Neither Claude Code (`projects/`, `sessions/*.json`) nor Grok
/// (`sessions/<encoded-cwd>/`) has `conversation_summaries.db` or the
/// `brain/` + `presence/` pair, so root claims stay disjoint.
fn looks_like_root(dir: &Path) -> bool {
    dir.join("conversation_summaries.db").is_file()
        || (dir.join("brain").is_dir() && dir.join("presence").is_dir())
}

fn detected_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = crate::paths::home_dir() {
        let candidate = home.join(".gemini").join("antigravity-cli");
        if looks_like_root(&candidate) {
            roots.push(candidate);
        }
    }
    roots
}

/// Convert a `workspace_uris` entry (`file:///home/h/repo`,
/// `file:///C:/Users/h/repo`, or a bare path) to a filesystem path string
/// suitable for [`is_within_workspace`].
pub(crate) fn uri_to_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let Some(rest) = trimmed.strip_prefix("file://") else {
        return trimmed.to_string();
    };
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    let decoded = percent_decode(rest);
    // Windows file URIs carry a leading slash before the drive letter and
    // sometimes lowercase the drive (`file:///c%3A/foo` -> `/c:/foo`). Strip
    // the slash and uppercase the drive so `is_within_workspace` matches
    // canonicalized Windows paths (`C:/foo`).
    let bytes = decoded.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        let drive = (bytes[1] as char).to_ascii_uppercase();
        return format!("{drive}{}", &decoded[2..]);
    }
    decoded
}

#[derive(Debug, Clone)]
struct SummaryRow {
    conversation_id: String,
    title: Option<String>,
    status: String,
    not_fully_idle: bool,
    killed: bool,
    last_activity: i64,
    parent_conversation_id: String,
}

impl SummaryRow {
    fn is_running(&self) -> bool {
        self.status == "CASCADE_RUN_STATUS_RUNNING" || self.not_fully_idle
    }
}

fn open_summaries_db(root: &Path) -> Option<Connection> {
    let db_path = root.join("conversation_summaries.db");
    if !db_path.is_file() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(&db_path, flags).ok()?;
    let _ = conn.busy_timeout(SQLITE_BUSY_TIMEOUT);
    Some(conn)
}

fn db_file_identity(db_path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(db_path).ok()?;
        if !meta.is_file() {
            return None;
        }
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        db_path.is_file().then_some((0, 0))
    }
}

fn read_summaries_from_conn(
    conn: &Connection,
    root: &Path,
    workspace: &Path,
) -> rusqlite::Result<Vec<SummaryRow>> {
    let mut stmt = conn.prepare(
        "SELECT conversation_id, title, workspace_uris, status, not_fully_idle, killed, \
         last_modified_time, parent_conversation_id \
         FROM conversation_summaries",
    )?;
    let rows = stmt.query_map([], |row| {
        let conversation_id: String = row.get(0)?;
        let raw_title: String = row.get::<_, Option<String>>(1)?.unwrap_or_default();
        let raw_uris: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
        let status: String = row.get::<_, Option<String>>(3)?.unwrap_or_default();
        let not_fully_idle: i64 = row.get::<_, Option<i64>>(4)?.unwrap_or(0);
        let killed: i64 = row.get::<_, Option<i64>>(5)?.unwrap_or(0);
        let raw_time: String = row.get::<_, Option<String>>(6)?.unwrap_or_default();
        let parent_conversation_id: String = row.get::<_, Option<String>>(7)?.unwrap_or_default();
        Ok((
            conversation_id,
            raw_title,
            raw_uris,
            status,
            not_fully_idle != 0,
            killed != 0,
            raw_time,
            parent_conversation_id,
        ))
    })?;

    let mut out = Vec::new();
    for item in rows {
        let (
            conversation_id,
            raw_title,
            raw_uris,
            status,
            not_fully_idle,
            killed,
            raw_time,
            parent_conversation_id,
        ) = match item {
            Ok(row) => row,
            Err(err @ rusqlite::Error::SqliteFailure(..)) => return Err(err),
            Err(_) => continue,
        };
        if conversation_id.is_empty() {
            continue;
        }
        let workspace_uris: Vec<String> = serde_json::from_str(&raw_uris).unwrap_or_default();
        let matches_workspace = workspace_uris
            .iter()
            .map(|uri| uri_to_path(uri))
            .any(|path| is_within_workspace(&path, workspace));
        if !matches_workspace {
            continue;
        }
        let title = {
            let trimmed = raw_title.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        };
        let last_activity = epoch_millis(&raw_time)
            .or_else(|| transcript_mtime_millis(root, &conversation_id))
            .unwrap_or(0);
        out.push(SummaryRow {
            conversation_id,
            title,
            status,
            not_fully_idle,
            killed,
            last_activity,
            parent_conversation_id,
        });
    }
    Ok(out)
}

/// Guard against path traversal when a `session_id` comes from an external
/// command or an untrusted database row.
fn is_safe_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id != "."
        && session_id != ".."
        && !session_id.contains(['/', '\\', '\0'])
}

fn transcript_path_in(root: &Path, session_id: &str) -> Option<PathBuf> {
    if !is_safe_session_id(session_id) {
        return None;
    }
    Some(
        root.join("brain")
            .join(session_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl"),
    )
}

fn transcript_mtime_millis(root: &Path, session_id: &str) -> Option<i64> {
    let path = transcript_path_in(root, session_id)?;
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as i64)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PresenceLock {
    Locked,
    Unlocked,
    Missing,
}

/// Probe `presence/<id>.lock` with a non-blocking shared lock.
///
/// A running `agy` process holds an exclusive lock on the file, so
/// `try_lock_shared` fails with `WouldBlock` while the session is alive and
/// succeeds (then immediately releases on drop) once the process exits.
fn probe_presence_lock(root: &Path, session_id: &str) -> PresenceLock {
    if !is_safe_session_id(session_id) {
        return PresenceLock::Missing;
    }
    let lock_path = root.join("presence").join(format!("{session_id}.lock"));
    let Ok(file) = File::open(&lock_path) else {
        return PresenceLock::Missing;
    };
    match file.try_lock_shared() {
        Ok(()) => {
            let _ = file.unlock();
            PresenceLock::Unlocked
        }
        Err(std::fs::TryLockError::WouldBlock) => PresenceLock::Locked,
        Err(std::fs::TryLockError::Error(_)) => PresenceLock::Missing,
    }
}

fn activity_for_row(root: &Path, row: &SummaryRow, now: i64) -> AgentActivity {
    if row.killed {
        return AgentActivity::Stale;
    }

    match probe_presence_lock(root, &row.conversation_id) {
        PresenceLock::Locked => {
            if row.is_running() {
                AgentActivity::Working { detail: None }
            } else {
                AgentActivity::Idle
            }
        }
        PresenceLock::Unlocked => AgentActivity::Stale,
        PresenceLock::Missing => {
            // Subagents do not hold their own lock file; treat a running child
            // of a locked parent as Working so its tool calls are tailed.
            if !row.parent_conversation_id.is_empty()
                && row.is_running()
                && probe_presence_lock(root, &row.parent_conversation_id) == PresenceLock::Locked
            {
                return AgentActivity::Working { detail: None };
            }
            // Fallback only when the root has no `presence/` directory at all.
            if !root.join("presence").is_dir()
                && row.is_running()
                && row.last_activity > 0
                && now.saturating_sub(row.last_activity) <= FRESH_WINDOW_MS
            {
                return AgentActivity::Working { detail: None };
            }
            AgentActivity::Stale
        }
    }
}

/// Extract the user's actual request from a `USER_INPUT` content field.
///
/// `agy` wraps prompts in `<USER_REQUEST>...</USER_REQUEST>` followed by
/// metadata blocks. Extracting the inner block keeps the intent line focused
/// on what the user typed rather than timestamp/settings boilerplate.
fn extract_user_request(content: &str) -> Option<String> {
    let body = if let Some(after_open) = content.split_once("<USER_REQUEST>").map(|(_, r)| r) {
        after_open
            .split_once("</USER_REQUEST>")
            .map(|(inner, _)| inner)
            .unwrap_or(after_open)
    } else {
        content
    };
    let trimmed = body.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn workspace_paths(args: &Value, workspace: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    for key in PATH_INPUT_KEYS {
        let Some(raw) = args.get(key).and_then(Value::as_str) else {
            continue;
        };
        let Some(relative) = to_workspace_relative(workspace, Path::new(raw)) else {
            continue;
        };
        if !relative.is_empty() && !paths.contains(&relative) {
            paths.push(relative);
        }
    }
    paths
}

fn tool_summary(args: &Value) -> Option<String> {
    ["toolSummary", "description"]
        .iter()
        .find_map(|key| args.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn events_from(
    record: &Value,
    workspace: &Path,
    session_id: &str,
    sidechain: bool,
) -> Vec<AgentEvent> {
    match record.get("type").and_then(Value::as_str) {
        Some("PLANNER_RESPONSE") => {
            let Some(at) = record
                .get("created_at")
                .and_then(Value::as_str)
                .and_then(epoch_millis)
            else {
                return Vec::new();
            };
            record
                .get("tool_calls")
                .and_then(Value::as_array)
                .map(|calls| {
                    calls
                        .iter()
                        .filter_map(|call| {
                            let tool = call.get("name").and_then(Value::as_str)?;
                            let args = call.get("args");
                            Some(AgentEvent::ToolCall {
                                session_id: session_id.to_string(),
                                agent: Some(AgentKind::Antigravity),
                                at,
                                tool: tool.to_string(),
                                summary: args.and_then(tool_summary),
                                paths: args
                                    .map(|a| workspace_paths(a, workspace))
                                    .unwrap_or_default(),
                                sidechain,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default()
        }
        Some("USER_INPUT") => {
            let at = record
                .get("created_at")
                .and_then(Value::as_str)
                .and_then(epoch_millis)
                .unwrap_or(0);
            record
                .get("content")
                .and_then(Value::as_str)
                .and_then(extract_user_request)
                .map(|text| {
                    vec![AgentEvent::AssistantNote {
                        session_id: session_id.to_string(),
                        agent: Some(AgentKind::Antigravity),
                        at,
                        text,
                    }]
                })
                .unwrap_or_default()
        }
        _ => Vec::new(),
    }
}

impl Antigravity {
    fn drop_db_conn(&mut self, root: &Path) {
        self.db_conns.remove(root);
        #[cfg(unix)]
        self.db_inodes.remove(root);
    }

    fn query_db_with_retry<T>(
        &mut self,
        root: &Path,
        mut query: impl FnMut(&Connection) -> rusqlite::Result<T>,
    ) -> Option<rusqlite::Result<T>> {
        let db_path = root.join("conversation_summaries.db");
        let Some(identity) = db_file_identity(&db_path) else {
            self.drop_db_conn(root);
            return None;
        };
        #[cfg(unix)]
        if self.db_inodes.get(root).copied() != Some(identity) {
            self.drop_db_conn(root);
        }
        #[cfg(not(unix))]
        let _ = identity;

        if !self.db_conns.contains_key(root) {
            let conn = open_summaries_db(root)?;
            self.db_conns.insert(root.to_path_buf(), conn);
            #[cfg(unix)]
            self.db_inodes.insert(root.to_path_buf(), identity);
        }

        let first = {
            let conn = self.db_conns.get(root)?;
            query(conn)
        };
        match first {
            Ok(val) => Some(Ok(val)),
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                Some(Err(rusqlite::Error::QueryReturnedNoRows))
            }
            Err(_) => {
                self.drop_db_conn(root);
                let new_identity = db_file_identity(&db_path)?;
                let conn = open_summaries_db(root)?;
                let retry = query(&conn);
                if matches!(retry, Ok(_) | Err(rusqlite::Error::QueryReturnedNoRows)) {
                    self.db_conns.insert(root.to_path_buf(), conn);
                    #[cfg(unix)]
                    self.db_inodes.insert(root.to_path_buf(), new_identity);
                    #[cfg(not(unix))]
                    let _ = new_identity;
                }
                Some(retry)
            }
        }
    }

    fn read_summaries(&mut self, root: &Path, workspace: &Path) -> Vec<SummaryRow> {
        match self.query_db_with_retry(root, |conn| read_summaries_from_conn(conn, root, workspace))
        {
            Some(Ok(rows)) => rows,
            Some(Err(_)) | None => Vec::new(),
        }
    }

    fn transcript_path(&mut self, session: &SessionRef, roots: &[PathBuf]) -> Option<PathBuf> {
        if let Some(cached) = self.transcript_paths.get(&session.id) {
            if cached.is_file() {
                return Some(cached.clone());
            }
            self.transcript_paths.remove(&session.id);
        }
        for root in roots {
            if !looks_like_root(root) {
                continue;
            }
            let candidate = transcript_path_in(root, &session.id)?;
            if candidate.is_file() {
                self.transcript_paths
                    .insert(session.id.clone(), candidate.clone());
                return Some(candidate);
            }
        }
        None
    }

    fn is_sidechain(&mut self, session_id: &str, roots: &[PathBuf]) -> bool {
        if let Some(&cached) = self.sidechain_cache.get(session_id) {
            return cached;
        }
        for root in roots {
            let result = self.query_db_with_retry(root, |conn| {
                conn.query_row(
                    "SELECT parent_conversation_id, nesting_depth \
                     FROM conversation_summaries WHERE conversation_id = ?1",
                    [session_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            });
            if let Some(Ok((parent, depth))) = result {
                let (parent, depth): (Option<String>, Option<i64>) = (parent, depth);
                let sidechain = depth.unwrap_or(0) > 0 || !parent.unwrap_or_default().is_empty();
                self.sidechain_cache
                    .insert(session_id.to_string(), sidechain);
                return sidechain;
            }
        }
        false
    }
}

impl AgentProvider for Antigravity {
    fn kind(&self) -> AgentKind {
        AgentKind::Antigravity
    }

    fn detect_roots(&self) -> Vec<PathBuf> {
        detected_roots()
    }

    fn claims_root(&self, dir: &Path) -> bool {
        looks_like_root(dir)
    }

    fn discover(&mut self, workspace: &Path, roots: &[PathBuf]) -> Vec<SessionRef> {
        let now = now_millis();
        let mut by_id: HashMap<String, SessionRef> = HashMap::new();

        for root in roots {
            if !looks_like_root(root) {
                continue;
            }
            for row in self.read_summaries(root, workspace) {
                let activity = activity_for_row(root, &row, now);
                let entry = SessionRef {
                    id: row.conversation_id.clone(),
                    agent: AgentKind::Antigravity,
                    title: row.title,
                    last_activity: row.last_activity,
                    activity,
                };
                // Prefer a live entry over a stale one if the same id appears
                // in two configured roots.
                match by_id.get(&entry.id) {
                    Some(existing) if existing.activity != AgentActivity::Stale => {}
                    _ => {
                        by_id.insert(entry.id.clone(), entry);
                    }
                }
            }
        }

        let mut sessions: Vec<SessionRef> = by_id.into_values().collect();
        sessions.sort_by_key(|session| -session.last_activity);
        sessions
    }

    fn poll(
        &mut self,
        workspace: &Path,
        session: &SessionRef,
        roots: &[PathBuf],
    ) -> Vec<AgentEvent> {
        let mut events = Vec::new();

        if self.last_activity.get(&session.id) != Some(&session.activity) {
            self.last_activity
                .insert(session.id.clone(), session.activity.clone());
            let at = if session.last_activity > 0 {
                session.last_activity
            } else {
                now_millis()
            };
            events.push(AgentEvent::ActivityChanged {
                session_id: session.id.clone(),
                agent: Some(AgentKind::Antigravity),
                at,
                activity: session.activity.clone(),
            });
        }

        let Some(path) = self.transcript_path(session, roots) else {
            return events;
        };
        let Ok(mut file) = File::open(&path) else {
            return events;
        };
        let Ok(len) = file.metadata().map(|m| m.len()) else {
            return events;
        };

        // First sight starts at EOF — same "watching since" rule as Claude Code
        // and Grok so opening a workspace mid-task never replays old history.
        let offset = *self.offsets.entry(path.clone()).or_insert(len);
        let offset = if offset > len { 0 } else { offset };

        if offset == len {
            return events;
        }
        if file.seek(SeekFrom::Start(offset)).is_err() {
            return events;
        }
        let mut bytes = Vec::new();
        if file.read_to_end(&mut bytes).is_err() {
            return events;
        }

        let Some(last_newline) = bytes.iter().rposition(|byte| *byte == b'\n') else {
            return events;
        };
        let complete = &bytes[..=last_newline];
        self.offsets.insert(path, offset + complete.len() as u64);

        let sidechain = self.is_sidechain(&session.id, roots);
        for line in String::from_utf8_lossy(complete).lines() {
            if line.trim().is_empty() {
                continue;
            }
            self.stats.records += 1;
            match serde_json::from_str::<Value>(line) {
                Ok(record) => {
                    events.extend(events_from(&record, workspace, &session.id, sidechain))
                }
                Err(_) => self.stats.skipped += 1,
            }
            if events.len() >= MAX_EVENTS_PER_POLL {
                break;
            }
        }
        events
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> &'static Path {
        Path::new("/work/demo")
    }

    fn create_summaries_db(root: &Path) -> Connection {
        std::fs::create_dir_all(root).unwrap();
        let conn = Connection::open(root.join("conversation_summaries.db")).unwrap();
        conn.execute(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                workspace_uris TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT '',
                not_fully_idle INTEGER NOT NULL DEFAULT 0,
                killed INTEGER NOT NULL DEFAULT 0,
                last_modified_time TEXT NOT NULL,
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0
            )",
            [],
        )
        .unwrap();
        conn
    }

    #[allow(clippy::too_many_arguments)]
    fn insert_summary(
        conn: &Connection,
        id: &str,
        title: &str,
        uris: &str,
        status: &str,
        not_fully_idle: i64,
        killed: i64,
        modified: &str,
        parent: &str,
        depth: i64,
    ) {
        conn.execute(
            "INSERT INTO conversation_summaries \
             (conversation_id, title, workspace_uris, status, not_fully_idle, killed, \
              last_modified_time, parent_conversation_id, nesting_depth) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            rusqlite::params![
                id,
                title,
                uris,
                status,
                not_fully_idle,
                killed,
                modified,
                parent,
                depth
            ],
        )
        .unwrap();
    }

    fn hold_presence_lock(root: &Path, id: &str) -> File {
        let dir = root.join("presence");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{id}.lock"));
        let file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(path)
            .unwrap();
        file.try_lock().unwrap();
        file
    }

    fn write_transcript(root: &Path, id: &str, content: &str) -> PathBuf {
        let path = transcript_path_in(root, id).expect("safe test session id");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path
    }

    #[test]
    fn decodes_unix_windows_and_percent_encoded_workspace_uris() {
        assert_eq!(uri_to_path("file:///work/demo"), "/work/demo");
        assert_eq!(uri_to_path("file://localhost/work/demo"), "/work/demo");
        assert_eq!(uri_to_path("file:///work/my%20repo"), "/work/my repo");
        assert_eq!(
            uri_to_path("file:///C:/Users/dev/AgentLens"),
            "C:/Users/dev/AgentLens"
        );
        let decoded = uri_to_path("file:///c%3A/Users/dev/AgentLens");
        assert_eq!(decoded, "C:/Users/dev/AgentLens");
        assert!(is_within_workspace(
            &decoded,
            Path::new("C:/Users/dev/AgentLens")
        ));
        assert_eq!(uri_to_path("/work/demo"), "/work/demo");
    }

    #[test]
    fn rejects_path_traversal_in_session_id() {
        let dir = tempfile::tempdir().unwrap();
        for bad in ["", ".", "..", "../escape", "a/b", "a\\b", "/etc/passwd"] {
            assert_eq!(transcript_path_in(dir.path(), bad), None, "{bad}");
            assert_eq!(
                probe_presence_lock(dir.path(), bad),
                PresenceLock::Missing,
                "{bad}"
            );
        }
    }

    #[test]
    fn is_sidechain_does_not_cache_a_temporary_lookup_miss() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let roots = vec![root.to_path_buf()];
        let mut provider = Antigravity::new();

        // DB does not exist yet: returns false without pinning the miss.
        assert!(!provider.is_sidechain("s-child", &roots));

        let conn = create_summaries_db(root);
        insert_summary(
            &conn,
            "s-child",
            "Subagent",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_RUNNING",
            1,
            0,
            "2026-12-07 09:30:00.000+00:00",
            "s-parent",
            1,
        );
        drop(conn);

        assert!(provider.is_sidechain("s-child", &roots));
    }

    #[test]
    fn discovers_live_idle_stale_and_subagent_sessions_for_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let conn = create_summaries_db(root);

        insert_summary(
            &conn,
            "live-working",
            "Add agy support",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_RUNNING",
            1,
            0,
            "2026-12-07 09:30:43.000+00:00",
            "",
            0,
        );
        insert_summary(
            &conn,
            "live-idle",
            "Idle chat",
            r#"["file:///work/demo/sub"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            0,
            0,
            "2026-12-07 09:29:00.000+00:00",
            "",
            0,
        );
        insert_summary(
            &conn,
            "closed-session",
            "Closed",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            0,
            0,
            "2026-12-07 09:20:00.000+00:00",
            "",
            0,
        );
        insert_summary(
            &conn,
            "killed-session",
            "Killed",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_RUNNING",
            1,
            1,
            "2026-12-07 09:31:00.000+00:00",
            "",
            0,
        );
        insert_summary(
            &conn,
            "child-running",
            "",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_RUNNING",
            1,
            0,
            "2026-12-07 09:30:50.000+00:00",
            "live-working",
            1,
        );
        insert_summary(
            &conn,
            "other-workspace",
            "Other",
            r#"["file:///work/elsewhere"]"#,
            "CASCADE_RUN_STATUS_RUNNING",
            1,
            0,
            "2026-12-07 09:32:00.000+00:00",
            "",
            0,
        );
        drop(conn);

        let _lock1 = hold_presence_lock(root, "live-working");
        let _lock2 = hold_presence_lock(root, "live-idle");
        let _lock_killed = hold_presence_lock(root, "killed-session");
        // Closed session has an unlocked presence file.
        std::fs::write(root.join("presence").join("closed-session.lock"), "").unwrap();

        let mut provider = Antigravity::new();
        let found = provider.discover(workspace(), &[root.to_path_buf()]);
        let by_id: HashMap<&str, &SessionRef> = found.iter().map(|s| (s.id.as_str(), s)).collect();

        assert!(!by_id.contains_key("other-workspace"));
        assert_eq!(
            by_id["live-working"].activity,
            AgentActivity::Working { detail: None }
        );
        assert_eq!(
            by_id["live-working"].title.as_deref(),
            Some("Add agy support")
        );
        assert_eq!(by_id["live-idle"].activity, AgentActivity::Idle);
        assert_eq!(by_id["closed-session"].activity, AgentActivity::Stale);
        assert_eq!(by_id["killed-session"].activity, AgentActivity::Stale);
        assert_eq!(
            by_id["child-running"].activity,
            AgentActivity::Working { detail: None }
        );
        assert_eq!(by_id["child-running"].title, None);
    }

    #[test]
    fn poll_starts_at_eof_then_emits_tool_calls_notes_and_sidechain() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let conn = create_summaries_db(root);
        insert_summary(
            &conn,
            "s-child",
            "Subagent",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_RUNNING",
            1,
            0,
            "2026-12-07 09:30:00.000+00:00",
            "s-parent",
            1,
        );
        drop(conn);

        let initial = concat!(
            r#"{"type":"USER_INPUT","created_at":"2026-12-07T09:29:00Z","content":"old prompt"}"#,
            "\n"
        );
        let transcript = write_transcript(root, "s-child", initial);

        let session = SessionRef {
            id: "s-child".into(),
            agent: AgentKind::Antigravity,
            title: Some("Subagent".into()),
            last_activity: 1_000,
            activity: AgentActivity::Working { detail: None },
        };

        let mut provider = Antigravity::new();
        let roots = vec![root.to_path_buf()];

        // First poll starts at EOF: only ActivityChanged, no replayed old prompt.
        let first = provider.poll(workspace(), &session, &roots);
        assert_eq!(first.len(), 1);
        assert!(matches!(
            &first[0],
            AgentEvent::ActivityChanged {
                agent: Some(AgentKind::Antigravity),
                activity: AgentActivity::Working { detail: None },
                ..
            }
        ));

        // Append a USER_INPUT, a PLANNER_RESPONSE with file + shell tools, and one malformed line.
        let appended = concat!(
            r#"{"type":"USER_INPUT","created_at":"2026-12-07T09:30:05Z","content":"<USER_REQUEST>\nFix parser\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>"}"#,
            "\n",
            r#"{"type":"PLANNER_RESPONSE","created_at":"2026-12-07T09:30:06Z","tool_calls":[{"name":"edit_file","args":{"Path":"/work/demo/src/lib.rs"}},{"name":"read_file","args":{"Path":"/etc/hosts"}},{"name":"run_command","args":{"CommandLine":"cargo test","toolSummary":"Run unit tests"}}]}"#,
            "\n",
            "not valid json\n"
        );
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&transcript)
            .unwrap();
        std::io::Write::write_all(&mut f, appended.as_bytes()).unwrap();

        let second = provider.poll(workspace(), &session, &roots);
        assert_eq!(provider.stats.records, 3);
        assert_eq!(provider.stats.skipped, 1);
        assert_eq!(second.len(), 4);

        assert!(matches!(
            &second[0],
            AgentEvent::AssistantNote {
                agent: Some(AgentKind::Antigravity),
                text,
                ..
            } if text == "Fix parser"
        ));
        assert!(matches!(
            &second[1],
            AgentEvent::ToolCall {
                agent: Some(AgentKind::Antigravity),
                tool,
                paths,
                sidechain: true,
                ..
            } if tool == "edit_file" && paths == &vec!["src/lib.rs".to_string()]
        ));
        assert!(matches!(
            &second[2],
            AgentEvent::ToolCall {
                tool,
                paths,
                sidechain: true,
                ..
            } if tool == "read_file" && paths.is_empty()
        ));
        assert!(matches!(
            &second[3],
            AgentEvent::ToolCall {
                tool,
                summary: Some(summary),
                paths,
                sidechain: true,
                ..
            } if tool == "run_command" && summary == "Run unit tests" && paths.is_empty()
        ));

        // Third poll with same activity and no new lines emits nothing.
        assert!(provider.poll(workspace(), &session, &roots).is_empty());

        // Transition to Idle emits exactly one ActivityChanged.
        let idle = SessionRef {
            activity: AgentActivity::Idle,
            ..session
        };
        let fourth = provider.poll(workspace(), &idle, &roots);
        assert_eq!(fourth.len(), 1);
        assert!(matches!(
            &fourth[0],
            AgentEvent::ActivityChanged {
                activity: AgentActivity::Idle,
                ..
            }
        ));
    }

    #[test]
    fn missing_or_corrupt_database_degrades_to_empty_without_panicking() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("conversation_summaries.db"), "not sqlite").unwrap();
        let mut provider = Antigravity::new();
        assert!(provider.claims_root(dir.path()));
        assert!(provider
            .discover(workspace(), &[dir.path().to_path_buf()])
            .is_empty());
    }

    #[test]
    fn db_connection_is_reused_and_recovers_when_database_is_replaced() {
        fn assert_send<T: Send>() {}
        assert_send::<Antigravity>();

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let roots = vec![root.to_path_buf()];
        let db_path = root.join("conversation_summaries.db");

        let conn = create_summaries_db(root);
        insert_summary(
            &conn,
            "s-initial",
            "Initial",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            0,
            0,
            "2026-12-07 09:30:00.000+00:00",
            "",
            0,
        );
        drop(conn);

        let mut provider = Antigravity::new();
        let first = provider.discover(workspace(), &roots);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, "s-initial");
        assert!(provider.db_conns.contains_key(root));

        // Second discover reuses the cached connection and returns the same result.
        let second = provider.discover(workspace(), &roots);
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].id, "s-initial");
        assert_eq!(provider.db_conns.len(), 1);

        // Corrupt / overwrite the DB: query fails, drops connection, degrades to empty.
        std::fs::write(&db_path, "not sqlite").unwrap();
        assert!(provider.discover(workspace(), &roots).is_empty());
        assert!(!provider.db_conns.contains_key(root));

        // Recreate the DB with a new session: provider reopens cleanly and discovers it.
        std::fs::remove_file(&db_path).unwrap();
        let conn2 = create_summaries_db(root);
        insert_summary(
            &conn2,
            "s-reopened",
            "Reopened",
            r#"["file:///work/demo"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            0,
            0,
            "2026-12-07 09:31:00.000+00:00",
            "",
            0,
        );
        drop(conn2);

        let third = provider.discover(workspace(), &roots);
        assert_eq!(third.len(), 1);
        assert_eq!(third[0].id, "s-reopened");
        assert!(provider.db_conns.contains_key(root));

        // Unix allows unlinking an open SQLite file and recreating it at the
        // same path (`db_inodes` detects the inode change). Windows forbids
        // removing a file while SQLite holds a handle without FILE_SHARE_DELETE.
        #[cfg(unix)]
        {
            std::fs::remove_file(&db_path).unwrap();
            let conn3 = create_summaries_db(root);
            insert_summary(
                &conn3,
                "s-replaced",
                "Replaced",
                r#"["file:///work/demo"]"#,
                "CASCADE_RUN_STATUS_IDLE",
                0,
                0,
                "2026-12-07 09:32:00.000+00:00",
                "",
                0,
            );
            drop(conn3);

            let fourth = provider.discover(workspace(), &roots);
            assert_eq!(fourth.len(), 1);
            assert_eq!(fourth[0].id, "s-replaced");
        }
    }
}
