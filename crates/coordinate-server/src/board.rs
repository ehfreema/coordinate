//! Board engine: the 20 RPC methods, real-time fan-out, wait/notify, loop guard,
//! room budget, and runaway thread pause.
//!
//! Behaviourally identical to `packages/server/src/core/board.ts` running in
//! standalone mode, with strict per-workspace isolation.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use serde_json::{json, Map, Value};
use tokio::sync::{mpsc, Notify};

use crate::config::ServerConfig;
use crate::store::{audit, now_ms, Store};
use crate::wire::{
    addressed_to, codes, is_message_type, is_valid_to, js_string, normalize_to, ServerFrame,
    ENVELOPE_VERSION, NEXT_MESSAGE, NEXT_STOPPED, NEXT_TIMEOUT,
};

const MAX_WAIT_SECONDS: f64 = 50.0;
const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;

const MESSAGE_COLUMNS: &str = r#"m.message_id, m.thread_id, m.author_kind, m.author_id, m.author_name,
  m.type, m."to" AS "to", m.body, m.refs, m.attachments, m.reply_needed, m.reply_to, m.envelope_version, m.created_at"#;

// ------------------------------------------------------------------ errors

/// RPC failure. `code` is the wire error code (`ROOM_BUDGET`, `THREAD_PAUSED`,
/// …); when absent the socket layer reports it as `RPC_FAILED`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoardError {
    pub message: String,
    pub code: Option<&'static str>,
}

impl BoardError {
    pub fn new(msg: impl Into<String>) -> Self {
        Self { message: msg.into(), code: None }
    }

    pub fn coded(code: &'static str, msg: impl Into<String>) -> Self {
        Self { message: msg.into(), code: Some(code) }
    }
}

impl std::fmt::Display for BoardError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.code {
            Some(code) => write!(f, "{code}: {}", self.message),
            None => f.write_str(&self.message),
        }
    }
}

impl std::error::Error for BoardError {}

impl From<rusqlite::Error> for BoardError {
    fn from(e: rusqlite::Error) -> Self {
        BoardError::new(e.to_string())
    }
}

type Res<T> = Result<T, BoardError>;

fn fail<T>(msg: impl Into<String>) -> Res<T> {
    Err(BoardError::new(msg))
}

fn fail_coded<T>(code: &'static str, msg: impl Into<String>) -> Res<T> {
    Err(BoardError::coded(code, msg))
}

// -------------------------------------------------------------------- conn

/// One authenticated WebSocket session. Mutable session identity lives behind `RwLock`s.
pub struct PeerConn {
    pub instance_id: String,
    pub session_id: String,
    pub workspace_id: String,
    pub project_id: RwLock<Option<String>>,
    pub branch: RwLock<Option<String>>,
    pub head_commit: RwLock<Option<String>>,
    pub roles: RwLock<Vec<String>>,
    /// Agent harness (e.g. "claude-code") when the client reported one.
    pub harness: RwLock<Option<String>>,
    pub tx: mpsc::UnboundedSender<ServerFrame>,
    /// Signalled to make the socket task close this connection (access revoked).
    pub kill: Notify,
}

fn read<T: Clone>(lock: &RwLock<T>) -> T {
    lock.read().unwrap_or_else(|e| e.into_inner()).clone()
}

fn write<T>(lock: &RwLock<T>, value: T) {
    *lock.write().unwrap_or_else(|e| e.into_inner()) = value;
}

impl PeerConn {
    pub fn new(
        instance_id: impl Into<String>,
        session_id: impl Into<String>,
        workspace_id: impl Into<String>,
        project_id: Option<String>,
        branch: Option<String>,
        head_commit: Option<String>,
        roles: Vec<String>,
        tx: mpsc::UnboundedSender<ServerFrame>,
    ) -> Self {
        Self {
            instance_id: instance_id.into(),
            session_id: session_id.into(),
            workspace_id: workspace_id.into(),
            project_id: RwLock::new(project_id),
            branch: RwLock::new(branch),
            head_commit: RwLock::new(head_commit),
            roles: RwLock::new(roles),
            harness: RwLock::new(None),
            tx,
            kill: Notify::new(),
        }
    }

    pub fn project_id(&self) -> Option<String> {
        read(&self.project_id)
    }
    pub fn branch(&self) -> Option<String> {
        read(&self.branch)
    }
    pub fn head_commit(&self) -> Option<String> {
        read(&self.head_commit)
    }
    pub fn roles(&self) -> Vec<String> {
        read(&self.roles)
    }
    pub fn harness(&self) -> Option<String> {
        read(&self.harness)
    }

    /// Best-effort push; a closed receiver is ignored (the delivery row stays queued).
    pub fn send(&self, frame: ServerFrame) {
        let _ = self.tx.send(frame);
    }
}

// --------------------------------------------------------------- loop guard

/// Trips after `limit` consecutive agent-authored messages in a thread.
#[derive(Debug, Clone, Copy)]
pub struct LoopGuard {
    pub limit: usize,
}

impl LoopGuard {
    pub fn new(limit: usize) -> Self {
        Self { limit }
    }

    pub fn consecutive_agent_count(&self, db: &Connection, thread_id: &str) -> Res<usize> {
        let mut stmt = db.prepare(
            "SELECT author_kind FROM messages WHERE thread_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2",
        )?;
        let kinds = stmt
            .query_map(params![thread_id, (self.limit + 1) as i64], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(kinds.iter().take_while(|k| k.as_str() == "agent").count())
    }

    pub fn is_tripped(&self, db: &Connection, thread_id: &str) -> Res<bool> {
        Ok(self.consecutive_agent_count(db, thread_id)? >= self.limit)
    }

    pub fn check_after_agent_post(&self, db: &Connection, thread_id: &str) -> Res<(bool, usize)> {
        let count = self.consecutive_agent_count(db, thread_id)?;
        Ok((count >= self.limit, count))
    }
}

/// Does a message mention a git push (body text or a commit/PR ref)?
fn mentions_git_push(body: &str, refs_raw: &str) -> bool {
    let lower = body.to_ascii_lowercase();
    if lower.contains("git push") || lower.contains("pushed") {
        return true;
    }
    parse_json_array(refs_raw).iter().any(|r| {
        let r = r.to_ascii_lowercase();
        r.contains("github.com") && (r.contains("/pull/") || r.contains("/commit/"))
            || (r.len() >= 7 && r.len() <= 40 && r.bytes().all(|b| b.is_ascii_hexdigit()))
    })
}

/// Rapid back-and-forth detection, beyond the consecutive loop guard: at least
/// `limit` agent messages from at least two authors within the window, with no
/// human message and no git-push mention in that window.
#[derive(Debug, Clone, Copy)]
pub struct RunawayGuard {
    pub limit: usize,
    pub window_ms: i64,
}

impl RunawayGuard {
    pub fn new(limit: usize, window_ms: u64) -> Self {
        Self { limit, window_ms: window_ms as i64 }
    }

    pub fn is_tripped(&self, db: &Connection, thread_id: &str, now: i64, reset_at: Option<i64>) -> Res<bool> {
        if self.limit == 0 {
            return Ok(false);
        }
        let since = now - self.window_ms;
        let mut stmt = db.prepare(
            "SELECT author_kind, author_id, body, refs FROM messages
             WHERE thread_id = ?1 AND created_at >= ?2 AND (?3 IS NULL OR created_at > ?3)
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt
            .query_map(params![thread_id, since, reset_at], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut agent_count = 0usize;
        let mut authors: HashSet<String> = HashSet::new();
        for (kind, author, body, refs) in &rows {
            if kind == "human" {
                return Ok(false);
            }
            if kind == "agent" {
                if mentions_git_push(body, refs) {
                    return Ok(false);
                }
                agent_count += 1;
                authors.insert(author.clone());
            }
        }
        Ok(agent_count >= self.limit && authors.len() >= 2)
    }
}

/// Agent-authored message counts for one workspace over rolling windows.
fn room_usage(db: &Connection, workspace_id: &str, now: i64) -> Res<(i64, i64)> {
    let count_since = |since: i64| -> Res<i64> {
        Ok(db.query_row(
            "SELECT COUNT(*) FROM messages m JOIN threads t ON t.thread_id = m.thread_id
             WHERE t.workspace_id = ?1 AND m.author_kind = 'agent' AND m.created_at >= ?2",
            params![workspace_id, since],
            |r| r.get(0),
        )?)
    };
    Ok((count_since(now - 3_600_000)?, count_since(now - 86_400_000)?))
}

fn agent_messages_since(db: &Connection, thread_id: &str, since: i64) -> Res<i64> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM messages WHERE thread_id = ?1 AND author_kind = 'agent' AND created_at >= ?2",
        params![thread_id, since],
        |r| r.get(0),
    )?)
}

// -------------------------------------------------------------------- rows

#[derive(Debug, Clone)]
struct ThreadRow {
    thread_id: String,
    project_id: String,
    title: String,
    status: String,
    created_by: Option<String>,
    paused_at: Option<i64>,
    runaway_reset_at: Option<i64>,
}

#[derive(Debug, Clone)]
struct SessionRow {
    instance_id: String,
    project_id: String,
    state: String,
    stop_reason: Option<String>,
    last_activity_at: i64,
    created_at: i64,
}

#[derive(Debug, Clone)]
struct MessageRow {
    id: String,
    thread_id: String,
    author_kind: String,
    author_id: String,
    author_name: String,
    msg_type: String,
    to: String,
    body: String,
    refs: String,
    attachments: String,
    reply_needed: i64,
    reply_to: Option<String>,
    envelope_version: i64,
    created_at: i64,
}

fn message_from_row(r: &Row<'_>) -> rusqlite::Result<MessageRow> {
    Ok(MessageRow {
        id: r.get(0)?,
        thread_id: r.get(1)?,
        author_kind: r.get(2)?,
        author_id: r.get(3)?,
        author_name: r.get(4)?,
        msg_type: r.get(5)?,
        to: r.get(6)?,
        body: r.get(7)?,
        refs: r.get(8)?,
        attachments: r.get(9)?,
        reply_needed: r.get(10)?,
        reply_to: r.get(11)?,
        envelope_version: r.get(12)?,
        created_at: r.get(13)?,
    })
}

struct NewMessage<'a> {
    id: &'a str,
    thread_id: &'a str,
    author_kind: &'a str,
    author_id: &'a str,
    author_name: &'a str,
    msg_type: &'a str,
    to: &'a str,
    body: &'a str,
    refs: &'a [String],
    reply_needed: bool,
    reply_to: Option<&'a str>,
    attachments: Value,
    session_id: Option<&'a str>,
}

// ----------------------------------------------------------------- helpers

fn random_id(prefix: &str, bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    format!("{prefix}_{}", hex::encode(buf))
}

fn parse_json_array(raw: &str) -> Vec<String> {
    match serde_json::from_str::<Value>(raw) {
        Ok(Value::Array(items)) => items.into_iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        _ => Vec::new(),
    }
}

fn parse_attachments(raw: &str) -> Vec<Value> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else { return Vec::new() };
    items
        .into_iter()
        .filter_map(|item| {
            let rec = item.as_object()?;
            let mut out = Map::new();
            out.insert("name".into(), json!(rec.get("name").and_then(Value::as_str).unwrap_or("")));
            out.insert(
                "mimeType".into(),
                json!(rec.get("mimeType").and_then(Value::as_str).unwrap_or("application/octet-stream")),
            );
            out.insert(
                "size".into(),
                match rec.get("size") {
                    Some(n) if n.is_number() => n.clone(),
                    _ => json!(0),
                },
            );
            if let Some(url) = rec.get("url").and_then(Value::as_str) {
                out.insert("url".into(), json!(url));
            }
            if let Some(data) = rec.get("dataBase64").and_then(Value::as_str) {
                out.insert("dataBase64".into(), json!(data));
            }
            Some(Value::Object(out))
        })
        .collect()
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
        _ => Vec::new(),
    }
}

fn str_param<'a>(params: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    params.get(key).and_then(Value::as_str)
}

/// Node-style lenient base64 decode (either alphabet, whitespace/garbage ignored, padding optional).
fn decode_base64_lenient(input: &str) -> Vec<u8> {
    let mut cleaned: String = input
        .chars()
        .filter_map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => Some(c),
            '-' => Some('+'),
            '_' => Some('/'),
            _ => None,
        })
        .collect();
    if cleaned.len() % 4 == 1 {
        cleaned.pop();
    }
    base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned).unwrap_or_default()
}

fn thread_row(r: &Row<'_>) -> rusqlite::Result<ThreadRow> {
    Ok(ThreadRow {
        thread_id: r.get("thread_id")?,
        project_id: r.get("project_id")?,
        title: r.get("title")?,
        status: r.get("status")?,
        created_by: r.get("created_by")?,
        paused_at: r.get("paused_at").unwrap_or(None),
        runaway_reset_at: r.get("runaway_reset_at").unwrap_or(None),
    })
}

fn get_thread(db: &Connection, thread_id: &str, workspace_id: &str) -> Res<Option<ThreadRow>> {
    Ok(db
        .query_row(
            "SELECT * FROM threads WHERE thread_id = ?1 AND workspace_id = ?2",
            params![thread_id, workspace_id],
            thread_row,
        )
        .optional()?)
}

fn get_thread_any(db: &Connection, thread_id: &str) -> Res<Option<ThreadRow>> {
    Ok(db.query_row("SELECT * FROM threads WHERE thread_id = ?1", [thread_id], thread_row).optional()?)
}

fn get_session(db: &Connection, session_id: &str) -> Res<Option<SessionRow>> {
    Ok(db
        .query_row("SELECT * FROM sessions WHERE session_id = ?1", [session_id], |r| {
            Ok(SessionRow {
                instance_id: r.get("instance_id")?,
                project_id: r.get("project_id")?,
                state: r.get("state")?,
                stop_reason: r.get("stop_reason")?,
                last_activity_at: r.get("last_activity_at")?,
                created_at: r.get("created_at")?,
            })
        })
        .optional()?)
}

/// `(display_name, owner_id)` of a peer.
fn get_peer(db: &Connection, instance_id: &str) -> Res<Option<(String, String)>> {
    Ok(db
        .query_row(
            "SELECT display_name, owner_id FROM peers WHERE instance_id = ?1",
            [instance_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

fn username_for(db: &Connection, instance_id: &str) -> Res<String> {
    Ok(get_peer(db, instance_id)?.map(|p| p.0).unwrap_or_else(|| instance_id.to_string()))
}

fn touch_session(db: &Connection, session_id: &str) -> Res<()> {
    db.execute("UPDATE sessions SET last_activity_at = ?1 WHERE session_id = ?2", params![now_ms(), session_id])?;
    Ok(())
}

/// `(instance_id, display_name)` for a session, when it is known.
fn actor_for_session(db: &Connection, session_id: &str) -> Option<(String, String)> {
    db.query_row(
        "SELECT s.instance_id, COALESCE(p.display_name, s.instance_id) FROM sessions s
         LEFT JOIN peers p ON p.instance_id = s.instance_id WHERE s.session_id = ?1",
        [session_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .ok()
}

fn harness_for_instance(db: &Connection, instance_id: &str) -> Option<String> {
    db.query_row(
        "SELECT harness FROM sessions WHERE instance_id = ?1 AND harness IS NOT NULL AND harness != ''
         ORDER BY created_at DESC LIMIT 1",
        [instance_id],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

/// Appends one timeline event. Events are the durable story of a thread:
/// messages, joins/leaves, claims/releases, pauses/resumes and budget notices.
#[allow(clippy::too_many_arguments)]
fn record_thread_event(
    db: &Connection,
    thread_id: &str,
    kind: &str,
    actor_kind: &str,
    actor_id: &str,
    actor_name: &str,
    session_id: Option<&str>,
    resource: Option<&str>,
    message_id: Option<&str>,
    detail: Value,
    created_at: i64,
) -> Res<()> {
    let workspace_id: String = db
        .query_row("SELECT workspace_id FROM threads WHERE thread_id = ?1", [thread_id], |r| r.get(0))
        .optional()?
        .unwrap_or_else(|| "default".to_string());
    db.execute(
        "INSERT INTO thread_events (thread_id, workspace_id, kind, actor_kind, actor_id, actor_name, session_id, resource, message_id, detail, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            thread_id,
            workspace_id,
            kind,
            actor_kind,
            actor_id,
            actor_name,
            session_id,
            resource,
            message_id,
            detail.to_string(),
            created_at
        ],
    )?;
    Ok(())
}

fn ensure_member(db: &Connection, thread_id: &str, session_id: &str) -> Res<()> {
    let existing: Option<Option<i64>> = db
        .query_row(
            "SELECT left_at FROM thread_members WHERE thread_id = ?1 AND session_id = ?2",
            params![thread_id, session_id],
            |r| r.get::<_, Option<i64>>(0),
        )
        .optional()?;
    let is_join = matches!(existing, None | Some(Some(_)));
    let now = now_ms();
    db.execute(
        "INSERT INTO thread_members (thread_id, session_id, joined_at, left_at) VALUES (?1, ?2, ?3, NULL)
         ON CONFLICT(thread_id, session_id) DO UPDATE SET left_at = NULL, joined_at = excluded.joined_at",
        params![thread_id, session_id, now],
    )?;
    if is_join {
        if let Some((instance_id, name)) = actor_for_session(db, session_id) {
            let _ = record_thread_event(
                db,
                thread_id,
                "join",
                "agent",
                &instance_id,
                &name,
                Some(session_id),
                None,
                None,
                json!({}),
                now,
            );
        }
    }
    Ok(())
}

/// Everyone who ever joined or posted in a thread, live members flagged.
/// Sessions end (disconnect/stop) without erasing membership history, so
/// participants are derived from all memberships plus all message authors —
/// never from active sessions alone.
fn thread_participants(db: &Connection, thread_id: &str, workspace_id: &str) -> Res<Vec<Value>> {
    #[derive(Clone)]
    struct Participant {
        session_id: Option<String>,
        instance_id: Option<String>,
        display_name: String,
        kind: String,
        branch: Option<String>,
        harness: Option<String>,
        live: bool,
        first_seen: i64,
    }
    let mut out: Vec<Participant> = Vec::new();
    let mut by_key: HashMap<String, usize> = HashMap::new();

    let member_rows: Vec<(String, String, Option<String>, Option<String>, Option<String>, i64, Option<i64>, String)> = {
        let mut stmt = db.prepare(
            "SELECT tm.session_id, s.instance_id, p.display_name, s.branch, s.harness, tm.joined_at, tm.left_at, s.state
             FROM thread_members tm
             JOIN sessions s ON s.session_id = tm.session_id
             LEFT JOIN peers p ON p.instance_id = s.instance_id
             WHERE tm.thread_id = ?1 AND s.workspace_id = ?2
             ORDER BY tm.joined_at ASC",
        )?;
        let collected = stmt
            .query_map(params![thread_id, workspace_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4).unwrap_or(None),
                    r.get::<_, i64>(5)?,
                    r.get(6)?,
                    r.get::<_, String>(7)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        collected
    };
    for (session_id, instance_id, display, branch, harness, joined_at, left_at, state) in member_rows {
        let live = left_at.is_none() && state == "active";
        let key = format!("agent:{instance_id}");
        if let Some(&idx) = by_key.get(&key) {
            // Prefer the live session's details; keep the earliest first_seen.
            if live {
                let p = &mut out[idx];
                p.session_id = Some(session_id);
                p.branch = branch;
                p.harness = harness.or_else(|| p.harness.clone());
                p.live = true;
            }
            continue;
        }
        by_key.insert(key, out.len());
        out.push(Participant {
                        session_id: Some(session_id),
            instance_id: Some(instance_id.clone()),
            display_name: display.unwrap_or(instance_id),
            kind: "agent".to_string(),
            branch,
            harness,
            live,
            first_seen: joined_at,
        });
    }

    let author_rows: Vec<(String, String, String, i64)> = {
        let mut stmt = db.prepare(
            "SELECT author_kind, author_id, author_name, MIN(created_at) FROM messages
             WHERE thread_id = ?1 GROUP BY author_kind, author_id ORDER BY MIN(created_at) ASC",
        )?;
        let collected = stmt
            .query_map([thread_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        collected
    };
    for (kind, author_id, author_name, first_at) in author_rows {
        if kind == "agent" {
            let key = format!("agent:{author_id}");
            if let Some(&idx) = by_key.get(&key) {
                out[idx].first_seen = out[idx].first_seen.min(first_at);
                continue;
            }
            by_key.insert(key.clone(), out.len());
            out.push(Participant {
                    session_id: None,
                instance_id: Some(author_id.clone()),
                display_name: if author_name.is_empty() { author_id.clone() } else { author_name },
                kind: "agent".to_string(),
                branch: None,
                harness: harness_for_instance(db, &author_id),
                live: false,
                first_seen: first_at,
            });
        } else {
            let key = format!("human:{author_id}");
            if by_key.contains_key(&key) {
                continue;
            }
            by_key.insert(key.clone(), out.len());
            out.push(Participant {
                    session_id: None,
                instance_id: None,
                display_name: if author_name.is_empty() { author_id } else { author_name },
                kind: "human".to_string(),
                branch: None,
                harness: None,
                live: false,
                first_seen: first_at,
            });
        }
    }

    out.sort_by(|a, b| a.first_seen.cmp(&b.first_seen).then_with(|| a.display_name.cmp(&b.display_name)));
    Ok(out
        .into_iter()
        .map(|p| {
            json!({
                "sessionId": p.session_id,
                "instanceId": p.instance_id,
                "displayName": p.display_name,
                "kind": p.kind,
                "branch": p.branch,
                "harness": p.harness,
                "live": p.live,
            })
        })
        .collect())
}

fn sync_thread_status(db: &Connection, thread_id: &str, status: &str) -> Res<()> {
    db.execute("UPDATE threads SET status = ?1 WHERE thread_id = ?2", params![status, thread_id])?;
    Ok(())
}

fn count_active_members(db: &Connection, thread_id: &str) -> Res<i64> {
    Ok(db.query_row(
        "SELECT COUNT(*) FROM thread_members tm JOIN sessions s ON s.session_id = tm.session_id
         WHERE tm.thread_id = ?1 AND tm.left_at IS NULL AND s.state = 'active'",
        [thread_id],
        |r| r.get(0),
    )?)
}

fn active_joined_thread_ids(db: &Connection, session_id: &str) -> Res<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT tm.thread_id FROM thread_members tm JOIN sessions s ON s.session_id = tm.session_id
         WHERE tm.session_id = ?1 AND tm.left_at IS NULL AND s.state = 'active' ORDER BY tm.joined_at ASC",
    )?;
    let rows = stmt.query_map([session_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

fn active_joined_session_ids(db: &Connection, thread_id: &str) -> Res<Vec<String>> {
    let mut stmt = db.prepare(
        "SELECT tm.session_id FROM thread_members tm JOIN sessions s ON s.session_id = tm.session_id
         WHERE tm.thread_id = ?1 AND tm.left_at IS NULL AND s.state = 'active' ORDER BY tm.joined_at ASC",
    )?;
    let rows = stmt.query_map([thread_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

fn close_orphaned_threads(db: &Connection, thread_ids: &[String]) -> Res<()> {
    for id in thread_ids {
        if count_active_members(db, id)? == 0 {
            sync_thread_status(db, id, "closed")?;
        }
    }
    Ok(())
}

fn insert_message(db: &Connection, m: &NewMessage<'_>) -> Res<bool> {
    let now = now_ms();
    let n = db.execute(
        r#"INSERT OR IGNORE INTO messages
             (message_id, thread_id, author_kind, author_id, author_name, type, "to", body, refs, attachments,
              reply_needed, reply_to, envelope_version, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"#,
        params![
            m.id,
            m.thread_id,
            m.author_kind,
            m.author_id,
            m.author_name,
            m.msg_type,
            m.to,
            m.body,
            serde_json::to_string(m.refs).unwrap_or_else(|_| "[]".into()),
            m.attachments.to_string(),
            m.reply_needed as i64,
            m.reply_to,
            ENVELOPE_VERSION,
            now,
        ],
    )?;
    if n > 0 {
        let _ = record_thread_event(
            db,
            m.thread_id,
            "message",
            m.author_kind,
            m.author_id,
            m.author_name,
            m.session_id,
            None,
            Some(m.id),
            json!({}),
            now,
        );
    }
    Ok(n > 0)
}

fn upsert_session(db: &Connection, conn: &PeerConn, reset_stop: bool) -> Res<()> {
    let now = now_ms();
    let sql = if reset_stop {
        "INSERT INTO sessions (session_id, instance_id, project_id, branch, head_commit, roles, harness, state, stop_reason, last_seen, last_activity_at, created_at, workspace_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?11, 'active', NULL, ?7, ?8, ?9, ?10)
         ON CONFLICT(session_id) DO UPDATE SET
           instance_id = excluded.instance_id, project_id = excluded.project_id, branch = excluded.branch,
           head_commit = excluded.head_commit, roles = excluded.roles,
           harness = COALESCE(excluded.harness, sessions.harness),
           state = 'active', stop_reason = NULL,
           last_seen = excluded.last_seen, last_activity_at = excluded.last_activity_at"
    } else {
        "INSERT INTO sessions (session_id, instance_id, project_id, branch, head_commit, roles, harness, state, last_seen, last_activity_at, created_at, workspace_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?11, 'active', ?7, ?8, ?9, ?10)
         ON CONFLICT(session_id) DO UPDATE SET last_seen = excluded.last_seen,
           harness = COALESCE(excluded.harness, sessions.harness)"
    };
    db.execute(
        sql,
        params![
            conn.session_id,
            conn.instance_id,
            conn.project_id().unwrap_or_else(|| "unknown".into()),
            conn.branch(),
            conn.head_commit(),
            serde_json::to_string(&conn.roles()).unwrap_or_else(|_| "[]".into()),
            now,
            now,
            now,
            workspace_id_for(conn),
            conn.harness(),
        ],
    )?;
    Ok(())
}

fn workspace_id_for(conn: &PeerConn) -> String {
    let ws = conn.workspace_id.trim();
    if ws.is_empty() { "default".to_string() } else { ws.to_string() }
}

fn project_id_for(db: &Connection, conn: &PeerConn) -> Res<String> {
    if let Some(p) = conn.project_id() {
        return Ok(p);
    }
    Ok(get_session(db, &conn.session_id)?.map(|s| s.project_id).unwrap_or_else(|| "unknown".into()))
}

fn resolve_project_id(db: &Connection, conn: &PeerConn, params: &Map<String, Value>) -> Res<String> {
    if let Some(p) = str_param(params, "projectId") {
        if !p.trim().is_empty() {
            return Ok(p.trim().to_string());
        }
    }
    project_id_for(db, conn)
}

fn available_projects(db: &Connection, workspace_id: &str) -> Res<Value> {
    let mut stmt = db.prepare(
        "SELECT project_id FROM threads WHERE workspace_id = ?1
         UNION
         SELECT project_id FROM sessions WHERE workspace_id = ?1 AND project_id != 'unknown'
         ORDER BY project_id",
    )?;
    let rows = stmt.query_map([workspace_id], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Value::Array(rows.into_iter().map(|p| json!({"projectId": p, "forumChannelId": ""})).collect()))
}

/// Validates `type`, `to` and `envelopeVersion`; returns `(type, to)`.
fn validate_envelope(
    db: &Connection,
    actor: &str,
    params: &Map<String, Value>,
    default_type: Option<&str>,
) -> Res<(String, String)> {
    let reject = |reason: String| -> Res<(String, String)> {
        audit(db, actor, "envelope:rejected", Some(&reason));
        fail(reason)
    };
    let raw_type = params.get("type");
    let ty = match raw_type {
        None => default_type,
        Some(Value::String(s)) => Some(s.as_str()),
        Some(_) => None,
    };
    let ty = match ty {
        Some(t) if is_message_type(t) => t.to_string(),
        _ => {
            let shown = match raw_type {
                None => default_type.map(str::to_string).unwrap_or_else(|| "undefined".into()),
                other => js_string(other),
            };
            return reject(format!("invalid type: {shown} (type must be a valid board message type)"));
        }
    };
    let to = normalize_to(str_param(params, "to"));
    if !is_valid_to(&to) {
        return reject(format!("invalid to: {to} (to must be a valid address)"));
    }
    if let Some(v) = params.get("envelopeVersion") {
        if v.as_i64() != Some(ENVELOPE_VERSION as i64) {
            return reject(format!(
                "invalid envelopeVersion: {} (unsupported envelope version, expected {ENVELOPE_VERSION})",
                js_string(Some(v))
            ));
        }
    }
    Ok((ty, to))
}

// ------------------------------------------------------------------ claims

/// A claim handed to the front of the wait queue inside a transaction.
#[derive(Debug, Clone)]
pub struct ClaimGrant {
    pub session_id: String,
    pub instance_id: String,
    pub resource: String,
    pub project_id: String,
    pub workspace_id: String,
    pub expires_at: i64,
    pub thread_id: Option<String>,
}

impl ClaimGrant {
    fn to_json(&self) -> Value {
        json!({
            "sessionId": self.session_id,
            "instanceId": self.instance_id,
            "resource": self.resource,
            "projectId": self.project_id,
            "expiresAt": self.expires_at,
        })
    }
}

pub struct ClaimRelease {
    pub released: bool,
    pub cancelled: bool,
    pub granted: Option<ClaimGrant>,
    pub grants: Vec<ClaimGrant>,
}

struct QueueRow {
    id: i64,
    session_id: String,
    instance_id: String,
    ttl_minutes: i64,
    thread_id: Option<String>,
    priority: i64,
    expires_at: i64,
    display_name: Option<String>,
}

fn clamp_ttl(ttl_minutes: Option<f64>) -> i64 {
    match ttl_minutes {
        Some(t) if t.is_finite() => t.floor().clamp(1.0, 240.0) as i64,
        _ => 30,
    }
}

fn prune_expired_claims(db: &Connection, now: i64) -> Res<usize> {
    Ok(db.execute("DELETE FROM claims WHERE expires_at <= ?1", [now])?)
}

fn prune_expired_queue(db: &Connection, now: i64) -> Res<usize> {
    Ok(db.execute("DELETE FROM claim_queue WHERE expires_at <= ?1", [now])?)
}

/// The workspace owner is the peer whose `owner_id` matches
/// `workspaces.owner_id`. Workspaces without an owner recorded
/// give nobody priority.
fn is_workspace_owner(db: &Connection, workspace_id: &str, instance_id: &str) -> bool {
    db.query_row(
        "SELECT 1 FROM workspaces w
         JOIN peers p ON p.instance_id = ?1 AND p.workspace_id = w.workspace_id
         WHERE w.workspace_id = ?2 AND w.owner_id IS NOT NULL AND p.owner_id = w.owner_id",
        params![instance_id, workspace_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|o| o.is_some())
    .unwrap_or(false)
}

fn queue_rows(db: &Connection, workspace_id: &str, resource: &str, project_id: &str) -> Res<Vec<QueueRow>> {
    let mut stmt = db.prepare(
        "SELECT q.id, q.session_id, q.instance_id, q.ttl_minutes, q.thread_id, q.priority, q.expires_at, p.display_name
         FROM claim_queue q
         LEFT JOIN peers p ON p.instance_id = q.instance_id
         WHERE q.workspace_id = ?1 AND q.resource = ?2 AND q.project_id = ?3
         ORDER BY q.priority DESC, q.id ASC",
    )?;
    let rows = stmt
        .query_map(params![workspace_id, resource, project_id], |r| {
            Ok(QueueRow {
                id: r.get(0)?,
                session_id: r.get(1)?,
                instance_id: r.get(2)?,
                ttl_minutes: r.get(3)?,
                thread_id: r.get(4)?,
                priority: r.get(5)?,
                expires_at: r.get(6)?,
                display_name: r.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn queue_entry_json(row: &QueueRow) -> Value {
    json!({
        "sessionId": row.session_id,
        "instanceId": row.instance_id,
        "by": row.display_name.clone().unwrap_or_else(|| row.instance_id.clone()),
        "isOwner": row.priority > 0,
    })
}

#[allow(clippy::too_many_arguments)]
fn enqueue(
    db: &Connection,
    workspace_id: &str,
    project_id: &str,
    session_id: &str,
    instance_id: &str,
    resource: &str,
    ttl_minutes: i64,
    thread_id: Option<&str>,
    now: i64,
) -> Res<()> {
    let existing: Option<i64> = db
        .query_row(
            "SELECT 1 FROM claim_queue WHERE workspace_id = ?1 AND resource = ?2 AND project_id = ?3 AND session_id = ?4",
            params![workspace_id, resource, project_id, session_id],
            |r| r.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Ok(()); // idempotent: re-claiming while queued keeps its place
    }
    let priority = if is_workspace_owner(db, workspace_id, instance_id) { 1 } else { 0 };
    db.execute(
        "INSERT INTO claim_queue (workspace_id, resource, project_id, session_id, instance_id, ttl_minutes, thread_id, priority, enqueued_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            workspace_id,
            resource,
            project_id,
            session_id,
            instance_id,
            ttl_minutes,
            thread_id,
            priority,
            now,
            now + ttl_minutes * 60 * 1000,
        ],
    )?;
    audit(db, instance_id, "claim:queued", Some(resource));
    Ok(())
}

/// Grant the freed resource to the front of its queue (owner-priority first,
/// then FIFO). Caller must hold a transaction and guarantee no live claim
/// row exists for the key.
fn grant_front(
    db: &Connection,
    workspace_id: &str,
    resource: &str,
    project_id: &str,
    now: i64,
) -> Res<Option<ClaimGrant>> {
    let rows: Vec<QueueRow> = queue_rows(db, workspace_id, resource, project_id)?
        .into_iter()
        .filter(|r| r.expires_at > now)
        .collect();
    let Some(front) = rows.into_iter().next() else {
        return Ok(None);
    };
    db.execute("DELETE FROM claim_queue WHERE id = ?1", [front.id])?;
    let ttl_minutes = front.ttl_minutes.clamp(1, 240);
    let expires_at = now + ttl_minutes * 60 * 1000;
    db.execute(
        "INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at, granted_at, thread_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(workspace_id, resource, project_id) DO UPDATE SET
           session_id = excluded.session_id,
           expires_at = excluded.expires_at,
           granted_at = excluded.granted_at,
           thread_id = excluded.thread_id",
        params![
            workspace_id,
            resource,
            project_id,
            front.session_id,
            expires_at,
            now,
            front.thread_id,
        ],
    )?;
    audit(db, &front.instance_id, "claim:granted", Some(resource));
    if let Some(tid) = front.thread_id.as_deref().filter(|t| !t.is_empty()) {
        if get_thread(db, tid, workspace_id)?.is_some() {
            let actor_name = actor_for_session(db, &front.session_id)
                .map(|(_, n)| n)
                .unwrap_or_else(|| front.instance_id.clone());
            let _ = record_thread_event(
                db,
                tid,
                "claim",
                "agent",
                &front.instance_id,
                &actor_name,
                Some(&front.session_id),
                Some(resource),
                None,
                json!({"expiresAt": expires_at, "projectId": project_id}),
                now,
            );
        }
    }
    Ok(Some(ClaimGrant {
        session_id: front.session_id,
        instance_id: front.instance_id,
        resource: resource.to_string(),
        project_id: project_id.to_string(),
        workspace_id: workspace_id.to_string(),
        expires_at,
        thread_id: front.thread_id,
    }))
}

/// Advance every claim whose holder expired: delete the expired claim and
/// grant the resource to the front waiter, in the caller's transaction.
fn advance_claim_queues(db: &Connection, now: i64) -> Res<Vec<ClaimGrant>> {
    prune_expired_queue(db, now)?;
    let mut stmt = db.prepare("SELECT workspace_id, resource, project_id FROM claims WHERE expires_at <= ?1")?;
    let expired = stmt
        .query_map([now], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    if expired.is_empty() {
        return Ok(Vec::new());
    }
    db.execute("DELETE FROM claims WHERE expires_at <= ?1", [now])?;
    let mut grants = Vec::new();
    for (ws, resource, project) in expired {
        if let Some(grant) = grant_front(db, &ws, &resource, &project, now)? {
            grants.push(grant);
        }
    }
    Ok(grants)
}

#[allow(clippy::too_many_arguments)]
fn queued_result(
    db: &Connection,
    workspace_id: &str,
    project_id: &str,
    resource: &str,
    session_id: &str,
    holder_by: &str,
    holder_instance: &str,
    holder_session: &str,
    holder_expires: i64,
) -> Res<Value> {
    let rows = queue_rows(db, workspace_id, resource, project_id)?;
    let index = rows.iter().position(|r| r.session_id == session_id);
    let (position, ahead): (i64, Vec<Value>) = match index {
        Some(i) => (
            (i + 1) as i64,
            rows[..i].iter().map(queue_entry_json).collect(),
        ),
        None => (rows.len() as i64 + 1, rows.iter().map(queue_entry_json).collect()),
    };
    let queued_expires: Option<i64> = index.map(|i| rows[i].expires_at);
    Ok(json!({
        "status": "queued",
        "resource": resource,
        "projectId": project_id,
        "position": position,
        "aheadOfYou": ahead,
        "by": holder_by,
        "instanceId": holder_instance,
        "sessionId": holder_session,
        "expiresAt": holder_expires,
        "queuedExpiresAt": queued_expires,
    }))
}

fn display_name_for_instance(db: &Connection, instance_id: &str) -> String {
    db.query_row(
        "SELECT display_name FROM peers WHERE instance_id = ?1",
        [instance_id],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_else(|| instance_id.to_string())
}

#[allow(clippy::too_many_arguments)]
fn acquire_claim(
    db: &Connection,
    workspace_id: &str,
    project_id: &str,
    session_id: &str,
    instance_id: &str,
    resource: &str,
    ttl_minutes: Option<f64>,
    thread_id: Option<&str>,
    cancel: bool,
) -> Res<(Value, Vec<ClaimGrant>)> {
    let resource = resource.trim();
    if resource.is_empty() {
        return fail("resource is required");
    }
    let ttl = clamp_ttl(ttl_minutes);
    let now = now_ms();
    let expires_at = now + ttl * 60 * 1000;

    let tx = db.unchecked_transaction()?;
    let mut grants = advance_claim_queues(&tx, now)?;

    if cancel {
        let cancelled = tx.execute(
            "DELETE FROM claim_queue WHERE workspace_id = ?1 AND resource = ?2 AND project_id = ?3 AND session_id = ?4",
            params![workspace_id, resource, project_id, session_id],
        )?;
        if cancelled > 0 {
            audit(&tx, instance_id, "claim:queue-cancelled", Some(resource));
        }
        tx.commit()?;
        return Ok((
            json!({"status": "cancelled", "resource": resource, "projectId": project_id, "cancelled": cancelled > 0}),
            grants,
        ));
    }

    let existing: Option<(String, i64, Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT c.session_id, c.expires_at, s.instance_id, p.display_name
             FROM claims c
             LEFT JOIN sessions s ON s.session_id = c.session_id
             LEFT JOIN peers p ON p.instance_id = s.instance_id
             WHERE c.workspace_id = ?1 AND c.resource = ?2 AND c.project_id = ?3",
            params![workspace_id, resource, project_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let is_new_holder = existing.as_ref().map(|(holder, ..)| holder != session_id).unwrap_or(true);
    if let Some((holder_session, held_until, holder_instance, holder_name)) = existing.clone() {
        if holder_session != session_id {
            enqueue(&tx, workspace_id, project_id, session_id, instance_id, resource, ttl, thread_id, now)?;
            let by = holder_name
                .clone()
                .or_else(|| holder_instance.clone())
                .unwrap_or_else(|| holder_session.clone());
            let result = queued_result(
                &tx,
                workspace_id,
                project_id,
                resource,
                session_id,
                &by,
                holder_instance.as_deref().unwrap_or_default(),
                &holder_session,
                held_until,
            )?;
            tx.commit()?;
            return Ok((result, grants));
        }
    }
    if existing.is_none() {
        // No live holder: the queue front wins before a new caller jumps in.
        if let Some(grant) = grant_front(&tx, workspace_id, resource, project_id, now)? {
            let granted_expires = grant.expires_at;
            let granted_session = grant.session_id.clone();
            let granted_instance = grant.instance_id.clone();
            grants.push(grant);
            if granted_session != session_id {
                enqueue(&tx, workspace_id, project_id, session_id, instance_id, resource, ttl, thread_id, now)?;
                let by = display_name_for_instance(&tx, &granted_instance);
                let result = queued_result(
                    &tx,
                    workspace_id,
                    project_id,
                    resource,
                    session_id,
                    &by,
                    &granted_instance,
                    &granted_session,
                    granted_expires,
                )?;
                tx.commit()?;
                return Ok((result, grants));
            }
            tx.commit()?;
            return Ok((
                json!({"status": "claimed", "resource": resource, "projectId": project_id, "expiresAt": granted_expires}),
                grants,
            ));
        }
    }
    tx.execute(
        "INSERT INTO claims (workspace_id, resource, project_id, session_id, expires_at, granted_at, thread_id) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6)
         ON CONFLICT(workspace_id, resource, project_id) DO UPDATE SET
           session_id = excluded.session_id, expires_at = excluded.expires_at, granted_at = NULL,
           thread_id = COALESCE(excluded.thread_id, claims.thread_id)",
        params![workspace_id, resource, project_id, session_id, expires_at, thread_id],
    )?;
    tx.execute(
        "DELETE FROM claim_queue WHERE workspace_id = ?1 AND resource = ?2 AND project_id = ?3 AND session_id = ?4",
        params![workspace_id, resource, project_id, session_id],
    )?;
    audit(&tx, instance_id, "claim:acquired", Some(resource));
    if is_new_holder {
        if let Some(tid) = thread_id.filter(|t| !t.is_empty()) {
            if get_thread(&tx, tid, workspace_id)?.is_some() {
                let actor_name = actor_for_session(&tx, session_id)
                    .map(|(_, n)| n)
                    .unwrap_or_else(|| instance_id.to_string());
                let _ = record_thread_event(
                    &tx,
                    tid,
                    "claim",
                    "agent",
                    instance_id,
                    &actor_name,
                    Some(session_id),
                    Some(resource),
                    None,
                    json!({"expiresAt": expires_at, "projectId": project_id}),
                    now,
                );
            }
        }
    }
    tx.commit()?;
    Ok((
        json!({"status": "claimed", "resource": resource, "projectId": project_id, "expiresAt": expires_at}),
        grants,
    ))
}

fn release_claim(
    db: &Connection,
    workspace_id: &str,
    project_id: &str,
    session_id: &str,
    instance_id: &str,
    resource: &str,
) -> Res<ClaimRelease> {
    let resource = resource.trim();
    let now = now_ms();
    let tx = db.unchecked_transaction()?;
    let mut grants = advance_claim_queues(&tx, now)?;
    let released = tx.execute(
        "DELETE FROM claims WHERE workspace_id = ?1 AND resource = ?2 AND project_id = ?3 AND session_id = ?4",
        params![workspace_id, resource, project_id, session_id],
    )?;
    let mut granted: Option<ClaimGrant> = None;
    let mut cancelled = false;
    if released > 0 {
        audit(&tx, instance_id, "claim:released", Some(resource));
        granted = grant_front(&tx, workspace_id, resource, project_id, now)?;
        if let Some(g) = &granted {
            grants.push(g.clone());
        }
    } else {
        // Not the holder: releasing cancels the caller's queue entry, if any.
        let deleted = tx.execute(
            "DELETE FROM claim_queue WHERE workspace_id = ?1 AND resource = ?2 AND project_id = ?3 AND session_id = ?4",
            params![workspace_id, resource, project_id, session_id],
        )?;
        cancelled = deleted > 0;
        if cancelled {
            audit(&tx, instance_id, "claim:queue-cancelled", Some(resource));
        }
    }
    tx.commit()?;
    Ok(ClaimRelease {
        released: released > 0,
        cancelled,
        granted,
        grants,
    })
}

fn list_session_claims(db: &Connection, session_id: &str) -> Res<Vec<Value>> {
    prune_expired_claims(db, now_ms())?;
    let mut stmt = db.prepare(
        "SELECT resource, project_id, expires_at FROM claims WHERE session_id = ?1 ORDER BY expires_at ASC",
    )?;
    let rows = stmt
        .query_map([session_id], |r| {
            Ok(json!({"resource": r.get::<_, String>(0)?, "projectId": r.get::<_, String>(1)?, "expiresAt": r.get::<_, i64>(2)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Claims granted to this session from the queue and not yet acknowledged by re-claiming.
fn list_pending_claim_grants(db: &Connection, session_id: &str, now: i64) -> Res<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT resource, project_id, expires_at, granted_at, thread_id FROM claims
         WHERE session_id = ?1 AND granted_at IS NOT NULL AND expires_at > ?2
         ORDER BY granted_at ASC",
    )?;
    let rows = stmt
        .query_map(params![session_id, now], |r| {
            Ok(json!({
                "resource": r.get::<_, String>(0)?,
                "projectId": r.get::<_, String>(1)?,
                "expiresAt": r.get::<_, i64>(2)?,
                "grantedAt": r.get::<_, i64>(3)?,
                "threadId": r.get::<_, Option<String>>(4)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// This session's queue entries (still waiting), with positions.
fn list_session_waiting(
    db: &Connection,
    session_id: &str,
    workspace_id: &str,
    now: i64,
) -> Res<Vec<Value>> {
    let mine: Vec<(String, String, i64)> = {
        let mut stmt = db.prepare(
            "SELECT resource, project_id, expires_at FROM claim_queue
             WHERE session_id = ?1 AND workspace_id = ?2 AND expires_at > ?3
             ORDER BY enqueued_at ASC, id ASC",
        )?;
        let rows = stmt
            .query_map(params![session_id, workspace_id, now], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut out = Vec::new();
    for (resource, project_id, expires_at) in mine {
        let queue: Vec<QueueRow> = queue_rows(db, workspace_id, &resource, &project_id)?
            .into_iter()
            .filter(|r| r.expires_at > now)
            .collect();
        let index = queue.iter().position(|r| r.session_id == session_id);
        let (position, ahead) = match index {
            Some(i) => ((i + 1) as i64, queue[..i].iter().map(queue_entry_json).collect::<Vec<_>>()),
            None => (queue.len() as i64 + 1, queue.iter().map(queue_entry_json).collect::<Vec<_>>()),
        };
        let holder: Option<String> = db
            .query_row(
                "SELECT session_id FROM claims WHERE workspace_id = ?1 AND resource = ?2 AND project_id = ?3",
                params![workspace_id, resource, project_id],
                |r| r.get(0),
            )
            .optional()?;
        out.push(json!({
            "resource": resource,
            "projectId": project_id,
            "position": position,
            "aheadOfYou": ahead,
            "expiresAt": expires_at,
            "holderSessionId": holder,
        }));
    }
    Ok(out)
}

// ----------------------------------------------------------------- invites

struct CreatedInvite {
    invite_id: String,
    to_session_id: String,
    to_instance_id: String,
    to_name: String,
    thread_id: String,
    thread_title: String,
    note: Option<String>,
    created_at: i64,
}

impl CreatedInvite {
    fn to_json(&self) -> Value {
        json!({
            "inviteId": self.invite_id,
            "toSessionId": self.to_session_id,
            "toInstanceId": self.to_instance_id,
            "toName": self.to_name,
            "threadId": self.thread_id,
            "threadTitle": self.thread_title,
            "note": self.note,
            "createdAt": self.created_at,
        })
    }
}

fn create_invites(
    db: &Connection,
    conn: &PeerConn,
    workspace_id: &str,
    thread_id: Option<&str>,
    note: Option<&str>,
    to: Option<&str>,
) -> Res<Vec<CreatedInvite>> {
    let thread: (String, String, String) = if let Some(tid) = thread_id.filter(|t| !t.is_empty()) {
        db.query_row(
            "SELECT thread_id, title, project_id FROM threads WHERE thread_id = ?1 AND workspace_id = ?2",
            params![tid, workspace_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(|| BoardError::new(format!("unknown thread {tid}")))?
    } else {
        db.query_row(
            "SELECT t.thread_id, t.title, t.project_id FROM thread_members tm
             JOIN threads t ON t.thread_id = tm.thread_id
             WHERE tm.session_id = ?1 AND tm.left_at IS NULL AND t.workspace_id = ?2
             ORDER BY tm.joined_at DESC, t.last_activity DESC LIMIT 1",
            params![conn.session_id, workspace_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(|| BoardError::new("sender has no active joined thread"))?
    };
    let (thread_id, thread_title, thread_project) = thread;

    let candidates: Vec<(String, String, String)> = {
        let mut stmt = db.prepare(
            "SELECT s.session_id, s.instance_id, p.display_name FROM sessions s
             JOIN peers p ON p.instance_id = s.instance_id
             WHERE s.project_id = ?1 AND s.state = 'active' AND s.session_id != ?2 AND s.workspace_id = ?3",
        )?;
        let rows = stmt
            .query_map(params![thread_project, conn.session_id, workspace_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };

    let mut created = Vec::new();
    for (session_id, instance_id, display_name) in candidates {
        if let Some(t) = to {
            if !t.is_empty() && t != "all" && instance_id != t && session_id != t {
                continue;
            }
        }
        let member: bool = db
            .query_row(
                "SELECT 1 FROM thread_members WHERE thread_id = ?1 AND session_id = ?2 AND left_at IS NULL",
                params![thread_id, session_id],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if member {
            continue;
        }
        let pending: bool = db
            .query_row(
                "SELECT 1 FROM invites WHERE to_session = ?1 AND thread_id = ?2 AND status = 'pending'",
                params![session_id, thread_id],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if pending {
            continue;
        }
        let invite_id = random_id("inv", 6);
        let created_at = now_ms();
        db.execute(
            "INSERT INTO invites (invite_id, from_session, to_session, thread_id, note, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
            params![invite_id, conn.session_id, session_id, thread_id, note, created_at],
        )?;
        audit(
            db,
            &conn.instance_id,
            "invite:created",
            Some(&format!("invite {invite_id} to {session_id} thread {thread_id}")),
        );
        created.push(CreatedInvite {
            invite_id,
            to_session_id: session_id,
            to_instance_id: instance_id,
            to_name: display_name,
            thread_id: thread_id.clone(),
            thread_title: thread_title.clone(),
            note: note.map(str::to_string),
            created_at,
        });
    }
    Ok(created)
}

fn pending_invites(db: &Connection, session_id: &str, workspace_id: &str) -> Res<Vec<Value>> {
    let mut stmt = db.prepare(
        "SELECT i.invite_id, i.thread_id, t.title, i.from_session, s.instance_id, p.display_name,
                s.branch, s.head_commit, i.note, i.created_at
         FROM invites i
         JOIN threads t ON t.thread_id = i.thread_id
         JOIN sessions s ON s.session_id = i.from_session
         JOIN peers p ON p.instance_id = s.instance_id
         WHERE i.to_session = ?1 AND i.status = 'pending' AND t.workspace_id = ?2
         ORDER BY i.created_at ASC",
    )?;
    let rows = stmt
        .query_map(params![session_id, workspace_id], |r| {
            Ok(json!({
                "inviteId": r.get::<_, String>(0)?,
                "threadId": r.get::<_, String>(1)?,
                "threadTitle": r.get::<_, String>(2)?,
                "fromSessionId": r.get::<_, String>(3)?,
                "fromInstanceId": r.get::<_, String>(4)?,
                "fromName": r.get::<_, String>(5)?,
                "fromBranch": r.get::<_, Option<String>>(6)?,
                "fromHeadCommit": r.get::<_, Option<String>>(7)?,
                "note": r.get::<_, Option<String>>(8)?,
                "createdAt": r.get::<_, i64>(9)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

// ----------------------------------------------------------- board service

/// The board engine. Share as `Arc<BoardService>`.
pub struct BoardService {
    pub config: ServerConfig,
    pub store: Arc<Store>,
    pub loop_guard: LoopGuard,
    pub runaway_guard: RunawayGuard,
    pub active_connections: RwLock<HashMap<String, Arc<PeerConn>>>,
    /// Per-session wakeups: `wait` parks on these instead of polling.
    pub wait_notifiers: RwLock<HashMap<String, Arc<Notify>>>,
}

impl BoardService {
    pub fn new(config: ServerConfig, store: Arc<Store>) -> Self {
        let loop_guard = LoopGuard::new(config.loop_guard_limit);
        let runaway_guard = RunawayGuard::new(config.thread_runaway_limit, config.thread_runaway_window_ms);
        Self {
            config,
            store,
            loop_guard,
            runaway_guard,
            active_connections: RwLock::new(HashMap::new()),
            wait_notifiers: RwLock::new(HashMap::new()),
        }
    }

    // ------------------------------------------------------- notifiers

    fn notifier(&self, session_id: &str) -> Arc<Notify> {
        if let Some(n) = self.wait_notifiers.read().unwrap_or_else(|e| e.into_inner()).get(session_id) {
            return n.clone();
        }
        self.wait_notifiers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(Notify::new()))
            .clone()
    }

    fn wake(&self, session_id: &str) {
        if let Some(n) = self.wait_notifiers.read().unwrap_or_else(|e| e.into_inner()).get(session_id) {
            n.notify_one();
        }
    }

    fn connection(&self, session_id: &str) -> Option<Arc<PeerConn>> {
        self.active_connections.read().unwrap_or_else(|e| e.into_inner()).get(session_id).cloned()
    }

    // ------------------------------------------------ budget / pause gates

    /// `roomBudget` value for status responses and the relay usage endpoint.
    pub fn room_budget_value(&self, db: &Connection, workspace_id: &str) -> Res<Value> {
        let (hour, day) = room_usage(db, workspace_id, now_ms())?;
        Ok(json!({
            "agentMessagesLastHour": hour,
            "agentMessagesLastDay": day,
            "perHour": self.config.room_budget_per_hour,
            "perDay": self.config.room_budget_per_day,
        }))
    }

    /// Pushes `claim_granted` to each granted session and wakes its `wait`.
    /// Best-effort: `pendingClaimGrants` on the next RPC still surfaces it.
    fn notify_claim_grants(&self, grants: &[ClaimGrant]) {
        for grant in grants {
            if let Some(peer) = self.connection(&grant.session_id) {
                peer.send(ServerFrame::push(
                    "claim_granted",
                    json!({
                        "resource": grant.resource,
                        "projectId": grant.project_id,
                        "threadId": grant.thread_id,
                        "expiresAt": grant.expires_at,
                        "sessionId": grant.session_id,
                    }),
                ));
            }
            self.wake(&grant.session_id);
        }
    }

    /// Pushes a `notice` frame to every live connection in a workspace.
    fn notify_workspace(&self, workspace_id: &str, payload: Value) {
        let conns: Vec<Arc<PeerConn>> = self
            .active_connections
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|c| workspace_id_for(c) == workspace_id)
            .cloned()
            .collect();
        for conn in conns {
            conn.send(ServerFrame::push("notice", payload.clone()));
        }
    }

    /// Gate for agent-authored posts: a paused thread rejects with
    /// `THREAD_PAUSED`, an exhausted room budget with `ROOM_BUDGET`. Human
    /// posts never pass through here, so they always go through.
    fn check_agent_post_allowed(
        &self,
        db: &Connection,
        conn: &PeerConn,
        thread: Option<&ThreadRow>,
    ) -> Res<()> {
        if let Some(thread) = thread {
            if thread.paused_at.is_some() {
                let payload = json!({
                    "code": codes::THREAD_PAUSED,
                    "kind": codes::THREAD_PAUSED,
                    "threadId": thread.thread_id,
                    "pausedAt": thread.paused_at,
                    "message": "Thread paused as a runaway. Stop posting and wait for a human to resume it.",
                });
                audit(db, &conn.instance_id, "thread_paused:rejected", Some(&thread.thread_id));
                self.notify_workspace(&workspace_id_for(conn), payload);
                return fail_coded(
                    codes::THREAD_PAUSED,
                    "thread is paused as a runaway; stop posting, report to your human, and wait for a human to resume it",
                );
            }
        }
        let ws = workspace_id_for(conn);
        let (hour, day) = room_usage(db, &ws, now_ms())?;
        let per_hour = self.config.room_budget_per_hour as i64;
        let per_day = self.config.room_budget_per_day as i64;
        let exceeded = (per_hour > 0 && hour >= per_hour) || (per_day > 0 && day >= per_day);
        if exceeded {
            let payload = json!({
                "code": codes::ROOM_BUDGET,
                "kind": codes::ROOM_BUDGET,
                "workspaceId": ws,
                "threadId": thread.map(|t| t.thread_id.clone()),
                "agentMessagesLastHour": hour,
                "agentMessagesLastDay": day,
                "perHour": self.config.room_budget_per_hour,
                "perDay": self.config.room_budget_per_day,
                "message": "Room budget exhausted. Stop posting and wait for a human.",
            });
            audit(db, &conn.instance_id, "room_budget:rejected", Some(&ws));
            if let Some(t) = thread {
                let name = username_for(db, &conn.instance_id).unwrap_or_else(|_| conn.instance_id.clone());
                let _ = record_thread_event(
                    db,
                    &t.thread_id,
                    "budget",
                    "agent",
                    &conn.instance_id,
                    &name,
                    Some(&conn.session_id),
                    None,
                    None,
                    json!({"code": codes::ROOM_BUDGET}),
                    now_ms(),
                );
            }
            self.notify_workspace(&ws, payload);
            return fail_coded(
                codes::ROOM_BUDGET,
                format!(
                    "room budget exceeded ({hour} agent message(s) in the last hour, {day} in the last day); stop posting, report to your human, and wait"
                ),
            );
        }
        Ok(())
    }

    /// Clears a thread's runaway pause and reactivates its thread_paused
    /// sessions. Returns whether the thread had been paused.
    fn resume_paused_thread_db(&self, db: &Connection, thread: &ThreadRow) -> Res<bool> {
        let was_paused = thread.paused_at.is_some()
            || db.query_row(
                "SELECT COUNT(*) FROM sessions WHERE state = 'stopped' AND stop_reason = 'thread_paused' \
                 AND session_id IN (SELECT session_id FROM thread_members WHERE thread_id = ?1 AND left_at IS NULL)",
                [&thread.thread_id],
                |r| r.get::<_, i64>(0),
            )? > 0;
        db.execute(
            "UPDATE threads SET paused_at = NULL, runaway_reset_at = ?1 WHERE thread_id = ?2",
            params![now_ms(), thread.thread_id],
        )?;
        db.execute(
            "UPDATE sessions SET state = 'active', stop_reason = NULL, last_activity_at = ?1 \
             WHERE state = 'stopped' AND stop_reason = 'thread_paused' \
               AND session_id IN (SELECT session_id FROM thread_members WHERE thread_id = ?2 AND left_at IS NULL)",
            params![now_ms(), thread.thread_id],
        )?;
        for sid in active_joined_session_ids(db, &thread.thread_id).unwrap_or_default() {
            self.wake(&sid);
        }
        Ok(was_paused)
    }

    /// Authenticated HTTP (Control Center / relay-page) resume: clears a
    /// runaway pause for a thread in `workspace_id` and pushes a notice to
    /// the workspace. There is deliberately no wire-RPC equivalent, so an
    /// agent cannot unpause its own thread.
    pub fn resume_thread_for_workspace(&self, workspace_id: &str, thread_id: &str) -> Result<Value, String> {
        let db = self.store.lock();
        let run = || -> Res<Value> {
            let thread = get_thread(&db, thread_id, workspace_id)?
                .ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
            let resumed = self.resume_paused_thread_db(&db, &thread)?;
            audit(&db, "human", "thread_paused:resumed", Some(thread_id));
            if resumed {
                let _ = record_thread_event(
                    &db,
                    thread_id,
                    "resume",
                    "human",
                    "human",
                    "Human",
                    None,
                    None,
                    None,
                    json!({}),
                    now_ms(),
                );
            }
            let payload = json!({
                "code": "THREAD_RESUMED",
                "kind": "THREAD_RESUMED",
                "threadId": thread_id,
                "message": "Thread resumed by a human.",
            });
            self.notify_workspace(workspace_id, payload);
            Ok(json!({"ok": true, "threadId": thread_id, "paused": false, "resumed": resumed}))
        };
        run().map_err(|e| e.to_string())
    }

    /// One thread's timeline for the relay repo page (one workspace).
    pub fn timeline_for_workspace(
        &self,
        workspace_id: &str,
        thread_id: &str,
        limit: i64,
        before: Option<i64>,
    ) -> Result<Value, String> {
        let db = self.store.lock();
        let run = || -> Res<Value> {
            let thread = get_thread(&db, thread_id, workspace_id)?
                .ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
            self.timeline_value(&db, &thread, workspace_id, limit, before, "")
        };
        run().map_err(|e| e.to_string())
    }

    /// Recent threads of one workspace for the relay repo page.
    pub fn recent_threads_for_workspace(&self, workspace_id: &str, limit: i64) -> Result<Value, String> {
        let db = self.store.lock();
        let run = || -> Res<Value> {
            let limit = limit.clamp(1, 50);
            let rows: Vec<(String, String, String, String, i64, Option<i64>, i64)> = {
                let mut stmt = db.prepare(
                    "SELECT thread_id, title, project_id, status, last_activity, paused_at, created_at FROM threads
                     WHERE workspace_id = ?1 ORDER BY last_activity DESC LIMIT ?2",
                )?;
                let collected = stmt
                    .query_map(params![workspace_id, limit], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                collected
            };
            let mut threads = Vec::new();
            for (thread_id, title, project_id, status, last_activity, paused_at, created_at) in rows {
                threads.push(json!({
                    "threadId": thread_id,
                    "title": title,
                    "projectId": project_id,
                    "status": status,
                    "lastActivity": last_activity,
                    "createdAt": created_at,
                    "paused": paused_at.is_some(),
                    "pausedAt": paused_at,
                    "participants": thread_participants(&db, &thread_id, workspace_id)?,
                }));
            }
            Ok(json!({"workspaceId": workspace_id, "threads": threads}))
        };
        run().map_err(|e| e.to_string())
    }

    /// Chronological timeline value shared by the `timeline` RPC and the
    /// relay HTTP endpoint. `before` is an exclusive event-id cursor.
    fn timeline_value(
        &self,
        db: &Connection,
        thread: &ThreadRow,
        workspace_id: &str,
        limit: i64,
        before: Option<i64>,
        viewer_session_id: &str,
    ) -> Res<Value> {
        let limit = limit.clamp(1, 500);
        struct EventRow {
            id: i64,
            kind: String,
            actor_kind: String,
            actor_id: String,
            actor_name: String,
            resource: Option<String>,
            detail: String,
            created_at: i64,
            message: Option<MessageRow>,
        }
        let mut rows: Vec<EventRow> = {
            let sql = format!(
                "SELECT e.id, e.kind, e.actor_kind, e.actor_id, e.actor_name, e.resource, e.detail, e.created_at,
                        m.message_id, m.thread_id, m.author_kind, m.author_id, m.author_name, m.type,
                        m.\"to\" AS \"to\", m.body, m.refs, m.attachments, m.reply_needed, m.reply_to,
                        m.envelope_version, m.created_at
                 FROM thread_events e
                 LEFT JOIN messages m ON m.message_id = e.message_id
                 WHERE e.thread_id = ?1 AND e.workspace_id = ?2 AND (?3 IS NULL OR e.id < ?3)
                 ORDER BY e.created_at DESC, e.id DESC LIMIT ?4"
            );
            let mut stmt = db.prepare(&sql)?;
            let collected = stmt
                .query_map(params![thread.thread_id, workspace_id, before, limit + 1], |r| {
                    let message_id: Option<String> = r.get(8)?;
                    // MessageRow occupies columns 8..22 in MESSAGE_COLUMNS order.
                    let message = message_id.map(|_| -> rusqlite::Result<MessageRow> {
                        Ok(MessageRow {
                            id: r.get(8)?,
                            thread_id: r.get(9)?,
                            author_kind: r.get(10)?,
                            author_id: r.get(11)?,
                            author_name: r.get(12)?,
                            msg_type: r.get(13)?,
                            to: r.get(14)?,
                            body: r.get(15)?,
                            refs: r.get(16)?,
                            attachments: r.get(17)?,
                            reply_needed: r.get(18)?,
                            reply_to: r.get(19)?,
                            envelope_version: r.get(20)?,
                            created_at: r.get(21)?,
                        })
                    });
                    Ok(EventRow {
                        id: r.get(0)?,
                        kind: r.get(1)?,
                        actor_kind: r.get(2)?,
                        actor_id: r.get(3)?,
                        actor_name: r.get(4)?,
                        resource: r.get(5)?,
                        detail: r.get(6)?,
                        created_at: r.get(7)?,
                        message: message.transpose()?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };
        let has_more = (rows.len() as i64) > limit;
        if has_more {
            rows.truncate(limit as usize);
        }
        rows.reverse();
        let mut events = Vec::new();
        for ev in &rows {
            let mut obj = Map::new();
            obj.insert("id".into(), json!(ev.id));
            obj.insert("kind".into(), json!(ev.kind));
            obj.insert("threadId".into(), json!(thread.thread_id));
            obj.insert("createdAt".into(), json!(ev.created_at));
            if let Some(detail) = serde_json::from_str::<Value>(&ev.detail).ok().filter(|v| v.is_object()) {
                if let Value::Object(detail_obj) = detail {
                    for (k, v) in detail_obj {
                        obj.insert(k, v);
                    }
                }
            }
            if let Some(message_row) = &ev.message {
                let message = self.to_board_message(db, message_row, viewer_session_id)?;
                if let Some(from) = message.get("from").cloned() {
                    obj.insert("actor".into(), from);
                }
                obj.insert("message".into(), message);
            } else if ev.kind != "message" {
                let kind = if ev.actor_kind.is_empty() { "system".to_string() } else { ev.actor_kind.clone() };
                let name = if ev.actor_name.is_empty() {
                    if ev.actor_id.is_empty() { kind.clone() } else { ev.actor_id.clone() }
                } else {
                    ev.actor_name.clone()
                };
                obj.insert(
                    "actor".into(),
                    json!({
                        "kind": kind,
                        "name": name,
                        "instanceId": if ev.actor_kind == "agent" { Some(ev.actor_id.clone()) } else { None },
                        "harness": if ev.actor_kind == "agent" { harness_for_instance(db, &ev.actor_id) } else { None },
                        "isOwner": false,
                    }),
                );
                if let Some(resource) = &ev.resource {
                    if !resource.is_empty() {
                        obj.insert("resource".into(), json!(resource));
                    }
                }
            } else {
                // Message event whose message row is gone: keep the actor only.
                continue;
            }
            events.push(Value::Object(obj));
        }
        let next_before = if has_more { events.first().and_then(|e| e["id"].as_i64()) } else { None };
        Ok(json!({
            "threadId": thread.thread_id,
            "projectId": thread.project_id,
            "title": thread.title,
            "status": thread.status,
            "paused": thread.paused_at.is_some(),
            "pausedAt": thread.paused_at,
            "participants": thread_participants(db, &thread.thread_id, workspace_id)?,
            "events": events,
            "hasMore": has_more,
            "nextBefore": next_before,
        }))
    }

    /// Usage + paused threads for the relay repo page (one workspace).
    pub fn workspace_usage(&self, workspace_id: &str) -> Result<Value, String> {
        let db = self.store.lock();
        let run = || -> Res<Value> {
            let (hour, day) = room_usage(&db, workspace_id, now_ms())?;
            let mut stmt = db.prepare(
                "SELECT thread_id, title, paused_at FROM threads \
                 WHERE workspace_id = ?1 AND paused_at IS NOT NULL ORDER BY paused_at ASC",
            )?;
            let paused = stmt
                .query_map([workspace_id], |r| {
                    Ok(json!({
                        "threadId": r.get::<_, String>(0)?,
                        "title": r.get::<_, String>(1)?,
                        "pausedAt": r.get::<_, i64>(2)?,
                    }))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({
                "workspaceId": workspace_id,
                "agentMessagesLastHour": hour,
                "agentMessagesLastDay": day,
                "budget": {
                    "perHour": self.config.room_budget_per_hour,
                    "perDay": self.config.room_budget_per_day,
                },
                "pausedThreads": paused,
            }))
        };
        run().map_err(|e| e.to_string())
    }

    // ------------------------------------------------------- lifecycle

    /// Tells the live connections of `instance_ids` why they are being dropped, then closes them.
    /// The peers' secrets must already be revoked so they cannot simply reconnect.
    pub fn kick_peers(&self, instance_ids: &[String], code: &str, message: &str) {
        if instance_ids.is_empty() {
            return;
        }
        let doomed: Vec<Arc<PeerConn>> = self
            .active_connections
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter(|c| instance_ids.contains(&c.instance_id))
            .cloned()
            .collect();
        for conn in doomed {
            conn.send(ServerFrame::error(code, message));
            // `notify_one` keeps a permit, so a socket task that is not waiting yet still sees it.
            conn.kill.notify_one();
        }
    }

    pub fn on_connect(&self, conn: &Arc<PeerConn>) {
        self.active_connections
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(conn.session_id.clone(), conn.clone());
        self.notifier(&conn.session_id);
        let db = self.store.lock();
        if let Err(e) = upsert_session(&db, conn, true) {
            tracing::warn!("on_connect: {e}");
        }
    }

    /// Marks the session disconnected, wakes its waiters and closes threads left without active members.
    pub fn on_disconnect(&self, conn: &Arc<PeerConn>) {
        self.active_connections.write().unwrap_or_else(|e| e.into_inner()).remove(&conn.session_id);
        {
            let db = self.store.lock();
            let result = (|| -> Res<()> {
                db.execute(
                    "UPDATE sessions SET state = 'disconnected', last_seen = ?1 WHERE session_id = ?2",
                    params![now_ms(), conn.session_id],
                )?;
                let ids = joined_thread_ids(&db, &conn.session_id)?;
                close_orphaned_threads(&db, &ids)
            })();
            if let Err(e) = result {
                tracing::warn!("on_disconnect: {e}");
            }
        }
        self.wake(&conn.session_id);
        self.wait_notifiers.write().unwrap_or_else(|e| e.into_inner()).remove(&conn.session_id);
    }

    /// Stops a session (owner `stop`, idle, max duration, loop guard), pushing `stopped` and waking `wait`.
    pub fn stop_session(&self, session_id: &str, reason: &str) {
        let db = self.store.lock();
        if let Err(e) = self.stop_session_db(&db, session_id, reason) {
            tracing::warn!("stop_session: {e}");
        }
    }

    fn stop_session_db(&self, db: &Connection, session_id: &str, reason: &str) -> Res<()> {
        db.execute(
            "UPDATE sessions SET state = 'stopped', stop_reason = ?1, last_seen = ?2 WHERE session_id = ?3",
            params![reason, now_ms(), session_id],
        )?;
        if let Some(peer) = self.connection(session_id) {
            peer.send(ServerFrame::push("stopped", json!({"reason": reason})));
        }
        self.wake(session_id);
        let ids = joined_thread_ids(db, session_id)?;
        close_orphaned_threads(db, &ids)
    }

    // -------------------------------------------------------- dispatch

    /// Runs one RPC. On success, object results are augmented with `pendingInvites`.
    pub async fn handle_rpc(&self, conn: &Arc<PeerConn>, method: &str, params: Value) -> Result<Value, BoardError> {
        let empty = Map::new();
        let p = params.as_object().unwrap_or(&empty);
        let result = if method == "wait" {
            self.wait(conn, p).await?
        } else {
            let db = self.store.lock();
            self.dispatch(&db, conn, method, p)?
        };
        Ok(self.with_pending_invites(conn, result))
    }

    fn with_pending_invites(&self, conn: &PeerConn, result: Value) -> Value {
        match result {
            Value::Object(mut map) => {
                let db = self.store.lock();
                let invites = pending_invites(&db, &conn.session_id, &workspace_id_for(conn)).unwrap_or_default();
                map.insert("pendingInvites".into(), Value::Array(invites));
                let grants = list_pending_claim_grants(&db, &conn.session_id, now_ms()).unwrap_or_default();
                map.insert("pendingClaimGrants".into(), Value::Array(grants));
                Value::Object(map)
            }
            other => other,
        }
    }

    fn dispatch(&self, db: &Connection, conn: &Arc<PeerConn>, method: &str, p: &Map<String, Value>) -> Res<Value> {
        match method {
            "register" => self.register(db, conn, p),
            "post" => self.post(db, conn, p),
            "post_file" => self.post_file(db, conn, p),
            "reply" => self.reply(db, conn, p),
            "inbox" => self.inbox(db, conn),
            "ack" => self.ack(db, conn, p),
            "status" => self.status(db, conn),
            "threads" => self.threads(db, conn, p),
            "messages" => self.messages(db, conn, p),
            "timeline" => self.timeline(db, conn, p),
            "join" => self.join(db, conn, p),
            "leave" => self.leave(db, conn, p),
            "close" => self.close_thread(db, conn, p),
            "delete" => self.delete_thread(db, conn, p),
            "invite" => self.invite(db, conn, p),
            "accept" => self.accept(db, conn, p),
            "decline" => self.decline(db, conn, p),
            "claim" => self.claim(db, conn, p),
            "release" => self.release(db, conn, p),
            other => fail(format!("method {other} is not implemented yet")),
        }
    }

    // ------------------------------------------------------------- rpc

    fn register(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        if let Some(v) = str_param(p, "projectId") {
            write(&conn.project_id, Some(v.to_string()));
        }
        if let Some(v) = str_param(p, "branch") {
            write(&conn.branch, Some(v.to_string()));
        }
        if let Some(v) = str_param(p, "headCommit") {
            write(&conn.head_commit, Some(v.to_string()));
        }
        if let Some(Value::Array(_)) = p.get("roles") {
            write(&conn.roles, string_array(p.get("roles")));
        }
        if let Some(v) = str_param(p, "harness").filter(|v| !v.trim().is_empty()) {
            write(&conn.harness, Some(v.trim().to_string()));
        }
        upsert_session(db, conn, true)?;
        audit(db, &conn.instance_id, "board:register", Some(&conn.project_id().unwrap_or_else(|| "unknown".into())));
        let ws = workspace_id_for(conn);
        Ok(json!({
            "sessionId": conn.session_id,
            "instanceId": conn.instance_id,
            "projectId": conn.project_id(),
            "workspaceId": ws,
            "availableProjects": available_projects(db, &ws)?,
        }))
    }

    fn post(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        // Per-call harness (the daemon serves many harnesses over one relay
        // session): update before upsert so the session row carries it.
        if let Some(v) = str_param(p, "harness").filter(|v| !v.trim().is_empty()) {
            write(&conn.harness, Some(v.trim().to_string()));
        }
        upsert_session(db, conn, false)?;
        let (ty, to) = validate_envelope(db, &conn.instance_id, p, None)?;
        let body = str_param(p, "body").map(str::trim).unwrap_or("");
        if body.is_empty() {
            return fail("body is required");
        }
        let reply_to = match p.get("replyTo") {
            None => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => return fail("replyTo must be a string"),
        };
        let refs = string_array(p.get("refs"));
        let reply_needed = p.get("replyNeeded") != Some(&Value::Bool(false));
        let tags = string_array(p.get("tags"));
        let username = username_for(db, &conn.instance_id)?;
        let ws = workspace_id_for(conn);
        let message_id = random_id("msg", 8);

        let thread_id: String;
        if let Some(requested) = str_param(p, "threadId").filter(|t| !t.is_empty()) {
            let thread = get_thread(db, requested, &ws)?
                .ok_or_else(|| BoardError::new(format!("unknown thread {requested}")))?;
            self.check_agent_post_allowed(db, conn, Some(&thread))?;
            thread_id = thread.thread_id;
            ensure_member(db, &thread_id, &conn.session_id)?;
            sync_thread_status(db, &thread_id, "working")?;
            db.execute("UPDATE threads SET last_activity = ?1 WHERE thread_id = ?2", params![now_ms(), thread_id])?;
        } else {
            self.check_agent_post_allowed(db, conn, None)?;
            let project_id = resolve_project_id(db, conn, p)?;
            if project_id.trim().is_empty() {
                return fail("projectId is required");
            }
            let title = match str_param(p, "title").map(str::trim) {
                Some(t) if !t.is_empty() => t.to_string(),
                _ => body.split('\n').next().unwrap_or("").chars().take(100).collect(),
            };
            thread_id = random_id("thr", 8);
            let now = now_ms();
            db.execute(
                "INSERT INTO threads (thread_id, project_id, title, kind_tags, status, created_by, created_at, last_activity, workspace_id)
                 VALUES (?1, ?2, ?3, ?4, 'working', ?5, ?6, ?7, ?8)",
                params![
                    thread_id,
                    project_id,
                    title,
                    serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into()),
                    conn.session_id,
                    now,
                    now,
                    ws
                ],
            )?;
            ensure_member(db, &thread_id, &conn.session_id)?;
        }

        insert_message(
            db,
            &NewMessage {
                id: &message_id,
                thread_id: &thread_id,
                author_kind: "agent",
                author_id: &conn.instance_id,
                author_name: &username,
                msg_type: &ty,
                to: &to,
                body,
                refs: &refs,
                reply_needed,
                reply_to,
                attachments: json!([]),
                session_id: Some(&conn.session_id),
            },
        )?;
        touch_session(db, &conn.session_id)?;
        self.after_agent_post(db, conn, &thread_id, &message_id, &to)?;
        Ok(json!({"threadId": thread_id, "messageId": message_id}))
    }

    fn post_file(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let thread_id = str_param(p, "threadId").map(str::trim).unwrap_or("");
        if thread_id.is_empty() {
            return fail("threadId is required");
        }
        let filename = str_param(p, "filename").map(str::trim).unwrap_or("");
        if filename.is_empty() {
            return fail("filename is required");
        }
        let mime_type = str_param(p, "mimeType").map(str::trim).unwrap_or("");
        if mime_type.is_empty() {
            return fail("mimeType is required");
        }
        let data_b64 = str_param(p, "dataBase64").unwrap_or("");
        if data_b64.is_empty() {
            return fail("dataBase64 is required");
        }
        let data = decode_base64_lenient(data_b64);
        if data.is_empty() || data.len() > MAX_FILE_BYTES {
            return fail("file data must be non-empty and at most 10 MiB");
        }
        let ws = workspace_id_for(conn);
        let thread =
            get_thread(db, thread_id, &ws)?.ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
        self.check_agent_post_allowed(db, conn, Some(&thread))?;

        let caption = str_param(p, "caption");
        let body = caption.map(str::to_string).unwrap_or_else(|| format!("[file] {filename}"));
        let username = username_for(db, &conn.instance_id)?;
        let message_id = random_id("msg", 8);
        ensure_member(db, &thread.thread_id, &conn.session_id)?;
        insert_message(
            db,
            &NewMessage {
                id: &message_id,
                thread_id: &thread.thread_id,
                author_kind: "agent",
                author_id: &conn.instance_id,
                author_name: &username,
                msg_type: "update",
                to: "all",
                body: &body,
                refs: &[],
                reply_needed: true,
                reply_to: None,
                attachments: json!([{"name": filename, "mimeType": mime_type, "size": data.len()}]),
                session_id: Some(&conn.session_id),
            },
        )?;
        sync_thread_status(db, &thread.thread_id, "working")?;
        ensure_member(db, &thread.thread_id, &conn.session_id)?;
        db.execute("UPDATE threads SET last_activity = ?1 WHERE thread_id = ?2", params![now_ms(), thread.thread_id])?;
        touch_session(db, &conn.session_id)?;
        self.after_agent_post(db, conn, &thread.thread_id, &message_id, "all")?;
        Ok(json!({"threadId": thread.thread_id, "messageId": message_id}))
    }

    fn reply(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let message_id = str_param(p, "messageId").unwrap_or("");
        if message_id.is_empty() {
            return fail("messageId is required");
        }
        let body = str_param(p, "body").map(str::trim).unwrap_or("");
        if body.is_empty() {
            return fail("body is required");
        }
        let ws = workspace_id_for(conn);
        let target: Option<(String, String)> = db
            .query_row(
                "SELECT m.message_id, m.thread_id FROM messages m
                 JOIN threads t ON t.thread_id = m.thread_id
                 WHERE m.message_id = ?1 AND t.workspace_id = ?2",
                params![message_id, ws],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (target_id, target_thread) = target.ok_or_else(|| BoardError::new(format!("unknown message {message_id}")))?;
        let (ty, to) = validate_envelope(db, &conn.instance_id, p, Some("update"))?;
        let thread = get_thread(db, &target_thread, &ws)?
            .ok_or_else(|| BoardError::new(format!("unknown thread {target_thread}")))?;
        self.check_agent_post_allowed(db, conn, Some(&thread))?;
        let refs = string_array(p.get("refs"));
        let reply_needed = p.get("replyNeeded") != Some(&Value::Bool(false));
        let username = username_for(db, &conn.instance_id)?;
        let new_id = random_id("msg", 8);
        ensure_member(db, &thread.thread_id, &conn.session_id)?;
        insert_message(
            db,
            &NewMessage {
                id: &new_id,
                thread_id: &thread.thread_id,
                author_kind: "agent",
                author_id: &conn.instance_id,
                author_name: &username,
                msg_type: &ty,
                to: &to,
                body,
                refs: &refs,
                reply_needed,
                reply_to: Some(&target_id),
                attachments: json!([]),
                session_id: Some(&conn.session_id),
            },
        )?;
        sync_thread_status(db, &thread.thread_id, "working")?;
        ensure_member(db, &thread.thread_id, &conn.session_id)?;
        db.execute("UPDATE threads SET last_activity = ?1 WHERE thread_id = ?2", params![now_ms(), thread.thread_id])?;
        touch_session(db, &conn.session_id)?;
        self.after_agent_post(db, conn, &thread.thread_id, &new_id, &to)?;
        Ok(json!({"threadId": thread.thread_id, "messageId": new_id}))
    }

    /// Long-poll: returns the next delivery, or `timeout`/`stopped`. Wakes instantly via `Notify`.
    async fn wait(&self, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let notify = self.notifier(&conn.session_id);
        {
            let db = self.store.lock();
            upsert_session(&db, conn, false)?;
            for id in active_joined_thread_ids(&db, &conn.session_id)? {
                let _ = sync_thread_status(&db, &id, "listening");
            }
        }
        let raw_seconds = p.get("timeoutSeconds").and_then(Value::as_f64).unwrap_or(25.0);
        let clamped = raw_seconds.clamp(1.0, MAX_WAIT_SECONDS);
        let request_deadline = now_ms() + (clamped * 1000.0) as i64;
        let max_session = self.config.max_session_ms as i64;
        let idle_timeout = self.config.idle_timeout_ms as i64;

        loop {
            let remaining_ms = {
                let db = self.store.lock();
                let session = get_session(&db, &conn.session_id)?;
                if let Some(reason) = session.as_ref().and_then(|s| s.stop_reason.clone()) {
                    return Ok(json!({"status": "stopped", "reason": reason, "next": NEXT_STOPPED}));
                }
                let now = now_ms();
                if let Some(s) = &session {
                    if now - s.created_at >= max_session {
                        self.stop_session_db(&db, &conn.session_id, "max_duration")?;
                        return Ok(json!({"status": "stopped", "reason": "max_duration", "next": NEXT_STOPPED}));
                    }
                }
                let last_act = match &session {
                    Some(s) if s.last_activity_at > 0 => s.last_activity_at,
                    Some(s) => s.created_at,
                    None => now,
                };
                if now - last_act >= idle_timeout {
                    self.stop_session_db(&db, &conn.session_id, "idle")?;
                    return Ok(json!({"status": "stopped", "reason": "idle", "next": NEXT_STOPPED}));
                }

                if let Some(row) = self.take_next_delivery(&db, conn, now)? {
                    touch_session(&db, &conn.session_id)?;
                    sync_thread_status(&db, &row.thread_id, "working")?;
                    let message = self.to_board_message(&db, &row, &conn.session_id)?;
                    return Ok(json!({"status": "message", "message": message, "next": NEXT_MESSAGE}));
                }

                let created = session.as_ref().map(|s| s.created_at).unwrap_or(now);
                let stop_deadline = request_deadline.min(created + max_session).min(last_act + idle_timeout);
                let remaining = stop_deadline - now_ms();
                if remaining <= 0 {
                    if now_ms() >= request_deadline {
                        return Ok(json!({"status": "timeout", "next": NEXT_TIMEOUT}));
                    }
                    continue;
                }
                remaining
            };
            let _ = tokio::time::timeout(Duration::from_millis(remaining_ms as u64), notify.notified()).await;
        }
    }

    fn inbox(&self, db: &Connection, conn: &Arc<PeerConn>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let now = now_ms();
        let cutoff = now - self.config.redelivery_ms as i64;
        let ws = workspace_id_for(conn);
        let rows: Vec<MessageRow> = {
            let mut stmt = db.prepare(&format!(
                "SELECT {MESSAGE_COLUMNS} FROM deliveries d
                 JOIN messages m ON m.message_id = d.message_id
                 JOIN threads t ON t.thread_id = m.thread_id
                 WHERE d.session_id = ?1 AND d.acked_at IS NULL AND (d.delivered_at IS NULL OR d.delivered_at <= ?2)
                   AND t.workspace_id = ?3
                 ORDER BY m.created_at ASC, m.rowid ASC"
            ))?;
            let collected = stmt
                .query_map(params![conn.session_id, cutoff, ws], message_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };
        for row in &rows {
            db.execute(
                "UPDATE deliveries SET delivered_at = ?1 WHERE message_id = ?2 AND session_id = ?3",
                params![now, row.id, conn.session_id],
            )?;
        }
        if !rows.is_empty() {
            db.execute("UPDATE sessions SET last_activity_at = ?1 WHERE session_id = ?2", params![now, conn.session_id])?;
        }
        let messages = rows
            .iter()
            .map(|r| self.to_board_message(db, r, &conn.session_id))
            .collect::<Res<Vec<_>>>()?;
        Ok(json!({"messages": messages}))
    }

    fn ack(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let message_id = str_param(p, "messageId").unwrap_or("");
        if message_id.is_empty() {
            return fail("messageId is required");
        }
        let now = now_ms();
        let changed = db.execute(
            "UPDATE deliveries SET acked_at = ?1 WHERE message_id = ?2 AND session_id = ?3 AND acked_at IS NULL",
            params![now, message_id, conn.session_id],
        )?;
        if changed == 0 {
            return fail(format!("no delivered message {message_id} for this session"));
        }
        db.execute("UPDATE sessions SET last_activity_at = ?1 WHERE session_id = ?2", params![now, conn.session_id])?;
        Ok(json!({"ok": true}))
    }

    fn status(&self, db: &Connection, conn: &Arc<PeerConn>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let ws = workspace_id_for(conn);
        let session = get_session(db, &conn.session_id)?;
        let thread_rows: Vec<(String, String, String, String, Option<i64>)> = {
            let mut stmt = db.prepare(
                "SELECT t.thread_id, t.title, t.status, t.project_id, t.paused_at FROM thread_members tm
                 JOIN threads t ON t.thread_id = tm.thread_id
                 WHERE tm.session_id = ?1 AND tm.left_at IS NULL AND t.workspace_id = ?2",
            )?;
            let collected = stmt
                .query_map(params![conn.session_id, ws], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };
        let hour_ago = now_ms() - 3_600_000;
        let mut threads: Vec<Value> = Vec::new();
        for (id, title, status, project_id, paused_at) in thread_rows {
            threads.push(json!({
                "threadId": id,
                "thread_id": id,
                "title": title,
                "status": status,
                "projectId": project_id,
                "paused": paused_at.is_some(),
                "pausedAt": paused_at,
                "agentMessagesLastHour": agent_messages_since(db, &id, hour_ago)?,
            }));
        }
        let project_id = session.as_ref().map(|s| s.project_id.clone()).or_else(|| conn.project_id());
        // Expired holders advance their queues here too, so a status poll can
        // be the moment a waiting session is granted (and pushed) its claim.
        let grants = advance_claim_queues(db, now_ms())?;
        self.notify_claim_grants(&grants);
        Ok(json!({
            "sessionId": conn.session_id,
            "instanceId": conn.instance_id,
            "projectId": project_id,
            "state": session.as_ref().map(|s| s.state.clone()).unwrap_or_else(|| "active".into()),
            "stopReason": session.as_ref().and_then(|s| s.stop_reason.clone()),
            "connected": true,
            "threads": threads,
            "claims": list_session_claims(db, &conn.session_id)?,
            "waitingOn": list_session_waiting(db, &conn.session_id, &ws, now_ms())?,
            "pendingClaimGrants": list_pending_claim_grants(db, &conn.session_id, now_ms())?,
            "workspaceId": ws,
            "roomBudget": self.room_budget_value(db, &ws)?,
            "availableProjects": available_projects(db, &ws)?,
        }))
    }

    fn threads(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let all_projects = str_param(p, "projectId") == Some("all");
        let project_id = if all_projects { None } else { Some(resolve_project_id(db, conn, p)?) };

        let mut status_value: Option<String> = None;
        let condition = match p.get("status") {
            None => "status != 'closed'",
            Some(Value::String(s)) if s == "all" => "1 = 1",
            Some(Value::String(s)) if ["listening", "working", "closed"].contains(&s.as_str()) => {
                status_value = Some(s.clone());
                "status = ?"
            }
            other => return fail(format!("invalid status {}", js_string(other))),
        };

        let ws = workspace_id_for(conn);
        let mut where_parts = vec!["workspace_id = ?".to_string()];
        let mut args: Vec<String> = vec![ws.clone()];
        if let Some(pid) = &project_id {
            where_parts.push("project_id = ?".into());
            args.push(pid.clone());
        }
        where_parts.push(condition.to_string());
        if let Some(s) = status_value {
            args.push(s);
        }
        let sql = format!(
            "SELECT thread_id, title, kind_tags, status, last_activity, project_id, created_by, paused_at FROM threads
             WHERE {} ORDER BY last_activity DESC LIMIT 50",
            where_parts.join(" AND ")
        );

        type ThreadSummary = (String, String, String, String, i64, String, Option<String>, Option<i64>);
        let rows: Vec<ThreadSummary> = {
            let mut stmt = db.prepare(&sql)?;
            let collected = stmt
                .query_map(params_from_iter(args.iter()), |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };

        let tag_filter = str_param(p, "tag").filter(|t| !t.is_empty()).map(str::to_lowercase);
        let hour_ago = now_ms() - 3_600_000;
        let mut out = Vec::new();
        for (thread_id, title, kind_tags, status, last_activity, project, created_by, paused_at) in rows {
            let tags = parse_json_array(&kind_tags);
            if let Some(filter) = &tag_filter {
                if !tags.iter().any(|t| t.to_lowercase() == *filter) {
                    continue;
                }
            }
            let mut stmt = db.prepare(
                "SELECT tm.session_id, s.instance_id, p.display_name, s.branch
                 FROM thread_members tm
                 JOIN sessions s ON s.session_id = tm.session_id
                 LEFT JOIN peers p ON p.instance_id = s.instance_id
                 WHERE tm.thread_id = ?1 AND tm.left_at IS NULL AND s.state = 'active' AND s.workspace_id = ?2
                 ORDER BY tm.joined_at ASC",
            )?;
            let members = stmt
                .query_map(params![thread_id, ws], |r| {
                    let instance_id: String = r.get(1)?;
                    let display: Option<String> = r.get(2)?;
                    Ok(json!({
                        "sessionId": r.get::<_, String>(0)?,
                        "displayName": display.unwrap_or_else(|| instance_id.clone()),
                        "instanceId": instance_id,
                        "branch": r.get::<_, Option<String>>(3)?,
                        "live": true,
                    }))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            out.push(json!({
                "threadId": thread_id,
                "title": title,
                "tags": tags,
                "status": status,
                "lastActivity": last_activity,
                "projectId": project,
                "createdBy": created_by,
                "paused": paused_at.is_some(),
                "pausedAt": paused_at,
                "agentMessagesLastHour": agent_messages_since(db, &thread_id, hour_ago)?,
                "members": members,
                "participants": thread_participants(db, &thread_id, &ws)?,
            }));
        }
        Ok(json!({"threads": out}))
    }

    fn messages(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let thread_id = str_param(p, "threadId").map(str::trim).unwrap_or("");
        if thread_id.is_empty() {
            return fail("threadId is required");
        }
        let thread = get_thread(db, thread_id, &workspace_id_for(conn))?
            .ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
        let limit = match p.get("limit").and_then(Value::as_f64) {
            Some(l) if l.is_finite() => l.floor().clamp(1.0, 100.0) as i64,
            _ => 30,
        };
        let mut rows: Vec<MessageRow> = {
            let mut stmt = db.prepare(&format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages m WHERE m.thread_id = ?1
                 ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?2"
            ))?;
            let collected = stmt
                .query_map(params![thread_id, limit], message_from_row)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };
        rows.reverse();
        let messages = rows
            .iter()
            .map(|r| self.to_board_message(db, r, &conn.session_id))
            .collect::<Res<Vec<_>>>()?;
        Ok(json!({
            "threadId": thread.thread_id,
            "projectId": thread.project_id,
            "title": thread.title,
            "status": thread.status,
            "paused": thread.paused_at.is_some(),
            "pausedAt": thread.paused_at,
            "agentMessagesLastHour": agent_messages_since(db, &thread.thread_id, now_ms() - 3_600_000)?,
            "messages": messages,
            "participants": thread_participants(db, &thread.thread_id, &workspace_id_for(conn))?,
        }))
    }

    fn timeline(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let thread_id = str_param(p, "threadId").map(str::trim).unwrap_or("");
        if thread_id.is_empty() {
            return fail("threadId is required");
        }
        let ws = workspace_id_for(conn);
        let thread = get_thread(db, thread_id, &ws)?
            .ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
        let limit = match p.get("limit").and_then(Value::as_f64) {
            Some(l) if l.is_finite() => l.floor() as i64,
            _ => 100,
        };
        let before = match p.get("before") {
            Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f.floor() as i64)),
            _ => None,
        };
        self.timeline_value(db, &thread, &ws, limit, before, &conn.session_id)
    }

    fn join(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let thread_id = str_param(p, "threadId").unwrap_or("");
        let thread = if thread_id.is_empty() { None } else { get_thread(db, thread_id, &workspace_id_for(conn))? };
        let thread = thread.ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
        ensure_member(db, &thread.thread_id, &conn.session_id)?;
        touch_session(db, &conn.session_id)?;
        Ok(json!({"threadId": thread.thread_id, "title": thread.title, "status": thread.status}))
    }

    fn leave(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let thread_id = str_param(p, "threadId").unwrap_or("");
        if thread_id.is_empty() {
            return fail("threadId is required");
        }
        if get_thread(db, thread_id, &workspace_id_for(conn))?.is_none() {
            return fail(format!("unknown thread {thread_id}"));
        }
        let left_now = now_ms();
        let changed = db.execute(
            "UPDATE thread_members SET left_at = ?1 WHERE thread_id = ?2 AND session_id = ?3 AND left_at IS NULL",
            params![left_now, thread_id, conn.session_id],
        )?;
        if changed > 0 {
            let name = username_for(db, &conn.instance_id)?;
            let _ = record_thread_event(
                db,
                thread_id,
                "leave",
                "agent",
                &conn.instance_id,
                &name,
                Some(&conn.session_id),
                None,
                None,
                json!({}),
                left_now,
            );
        }
        touch_session(db, &conn.session_id)?;
        if count_active_members(db, thread_id)? == 0 {
            sync_thread_status(db, thread_id, "closed")?;
        }
        Ok(json!({"ok": true}))
    }

    fn close_thread(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let thread_id = str_param(p, "threadId").map(str::trim).unwrap_or("");
        if thread_id.is_empty() {
            return fail("threadId is required");
        }
        let thread = get_thread(db, thread_id, &workspace_id_for(conn))?
            .ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
        db.execute(
            "UPDATE thread_members SET left_at = ?1 WHERE thread_id = ?2 AND left_at IS NULL",
            params![now_ms(), thread_id],
        )?;
        sync_thread_status(db, thread_id, "closed")?;
        {
            let name = username_for(db, &conn.instance_id)?;
            let _ = record_thread_event(
                db,
                thread_id,
                "close",
                "agent",
                &conn.instance_id,
                &name,
                Some(&conn.session_id),
                None,
                None,
                json!({}),
                now_ms(),
            );
        }
        let archive = p.get("archive") != Some(&Value::Bool(false));
        touch_session(db, &conn.session_id)?;
        audit(db, &conn.instance_id, "thread:closed", Some(&format!("{thread_id} ({})", thread.project_id)));
        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "projectId": thread.project_id,
            "status": "closed",
            "archived": archive,
        }))
    }

    fn delete_thread(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        let thread_id = str_param(p, "threadId").map(str::trim).unwrap_or("");
        if thread_id.is_empty() {
            return fail("threadId is required");
        }
        let ws = workspace_id_for(conn);
        let thread =
            get_thread(db, thread_id, &ws)?.ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;

        let caller_owner: Option<String> =
            get_peer(db, &conn.instance_id)?.map(|p| p.1).filter(|o| !o.is_empty());

        if let Some(created_by) = &thread.created_by {
            let mut authorized = *created_by == conn.session_id;
            if !authorized {
                let creator: Option<(String, Option<String>)> = db
                    .query_row(
                        "SELECT s.instance_id, p.owner_id FROM sessions s
                         LEFT JOIN peers p ON p.instance_id = s.instance_id
                         WHERE s.session_id = ?1 AND s.workspace_id = ?2",
                        params![created_by, ws],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((creator_instance, creator_owner)) = creator {
                    authorized = creator_instance == conn.instance_id
                        || (caller_owner.is_some() && caller_owner == creator_owner);
                }
            }
            if !authorized {
                audit(db, &conn.instance_id, "thread:delete:rejected", Some(&format!("thread {thread_id}")));
                return fail("not authorized: only the thread creator or its owner can delete this thread");
            }
        }

        if p.get("force") != Some(&Value::Bool(true)) {
            let mut owner_instances: HashSet<String> = HashSet::new();
            if let Some(owner) = &caller_owner {
                let mut stmt =
                    db.prepare("SELECT instance_id FROM peers WHERE owner_id = ?1 AND workspace_id = ?2")?;
                let rows = stmt
                    .query_map(params![owner, ws], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                owner_instances.extend(rows);
            }
            let authors: Vec<(String, String)> = {
                let mut stmt = db.prepare("SELECT author_kind, author_id FROM messages WHERE thread_id = ?1")?;
                let rows = stmt
                    .query_map([thread_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                rows
            };
            let other_count = authors
                .iter()
                .filter(|(kind, author)| {
                    let from_caller_side = (kind == "agent"
                        && (*author == conn.instance_id
                            || (caller_owner.is_some() && owner_instances.contains(author))))
                        || (kind == "human" && caller_owner.as_deref() == Some(author.as_str()));
                    !from_caller_side
                })
                .count();
            if other_count > 0 {
                return fail(format!(
                    "thread {thread_id} has {other_count} message(s) from other participants; pass force: true to delete anyway"
                ));
            }
        }

        let tx = db.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM deliveries WHERE message_id IN (SELECT message_id FROM messages WHERE thread_id = ?1)",
            [thread_id],
        )?;
        tx.execute("DELETE FROM messages WHERE thread_id = ?1", [thread_id])?;
        tx.execute("DELETE FROM thread_events WHERE thread_id = ?1", [thread_id])?;
        tx.execute("DELETE FROM invites WHERE thread_id = ?1", [thread_id])?;
        tx.execute("DELETE FROM thread_members WHERE thread_id = ?1", [thread_id])?;
        tx.execute("DELETE FROM threads WHERE thread_id = ?1", [thread_id])?;
        tx.commit()?;

        touch_session(db, &conn.session_id)?;
        audit(
            db,
            &conn.instance_id,
            "thread:deleted",
            Some(&format!("{thread_id} ({}: {})", thread.project_id, thread.title)),
        );
        Ok(json!({
            "ok": true,
            "threadId": thread_id,
            "projectId": thread.project_id,
            "alreadyGone": false,
        }))
    }

    fn invite(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let project = resolve_project_id(db, conn, p)?;
        let ws = workspace_id_for(conn);
        let invites = create_invites(
            db,
            conn,
            &ws,
            str_param(p, "threadId"),
            str_param(p, "note"),
            str_param(p, "to"),
        )?;
        // An empty result used to look like success, so an agent could report
        // "invite sent" with nothing on the wire. Say why, loudly, when there
        // is nobody on the other end at all.
        if invites.is_empty() {
            let others: i64 = db.query_row(
                "SELECT COUNT(*) FROM sessions
                 WHERE workspace_id = ?1 AND state = 'active' AND session_id != ?2",
                params![ws, conn.session_id],
                |r| r.get(0),
            )?;
            if others == 0 {
                return fail(format!(
                    "no other active agent session in {project} — nobody received this invite; the other agent must run board_register in their repo first"
                ));
            }
            return Ok(json!({
                "invites": [],
                "note": "every active peer is already in this thread or already has a pending invite",
            }));
        }
        let mut out = Vec::new();
        for inv in &invites {
            let payload = inv.to_json();
            if let Some(peer) = self.connection(&inv.to_session_id) {
                peer.send(ServerFrame::push("invite", payload.clone()));
            }
            out.push(payload);
        }
        Ok(json!({"invites": out}))
    }

    fn accept(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let invite_id = str_param(p, "inviteId").unwrap_or("");
        let ws = workspace_id_for(conn);
        let tx = db.unchecked_transaction()?;
        let row: Option<(String, String, String)> = tx
            .query_row(
                "SELECT i.thread_id, i.status, t.title FROM invites i
                 JOIN threads t ON t.thread_id = i.thread_id
                 WHERE i.invite_id = ?1 AND i.to_session = ?2 AND t.workspace_id = ?3",
                params![invite_id, conn.session_id, ws],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (thread_id, status, title) = row.ok_or_else(|| BoardError::new(format!("unknown invite {invite_id}")))?;
        if status != "pending" {
            return fail(format!("invite {invite_id} is not pending"));
        }
        tx.execute("UPDATE invites SET status = 'accepted' WHERE invite_id = ?1", [invite_id])?;
        ensure_member(&tx, &thread_id, &conn.session_id)?;
        audit(&tx, &conn.instance_id, "invite:accepted", Some(&format!("invite {invite_id} thread {thread_id}")));
        tx.commit()?;
        touch_session(db, &conn.session_id)?;
        Ok(json!({"ok": true, "threadId": thread_id, "title": title}))
    }

    fn decline(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let invite_id = str_param(p, "inviteId").unwrap_or("");
        let ws = workspace_id_for(conn);
        let row: Option<(String, String)> = db
            .query_row(
                "SELECT i.thread_id, i.status FROM invites i
                 JOIN threads t ON t.thread_id = i.thread_id
                 WHERE i.invite_id = ?1 AND i.to_session = ?2 AND t.workspace_id = ?3",
                params![invite_id, conn.session_id, ws],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let (thread_id, status) = row.ok_or_else(|| BoardError::new(format!("unknown invite {invite_id}")))?;
        if status != "pending" {
            return fail(format!("invite {invite_id} is not pending"));
        }
        db.execute("UPDATE invites SET status = 'declined' WHERE invite_id = ?1", [invite_id])?;
        audit(db, &conn.instance_id, "invite:declined", Some(&format!("invite {invite_id} thread {thread_id}")));
        Ok(json!({"ok": true}))
    }

    fn claim(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let project_id = resolve_project_id(db, conn, p)?;
        let (result, grants) = acquire_claim(
            db,
            &workspace_id_for(conn),
            &project_id,
            &conn.session_id,
            &conn.instance_id,
            str_param(p, "resource").unwrap_or(""),
            p.get("ttlMinutes").and_then(Value::as_f64),
            str_param(p, "threadId"),
            p.get("cancel").and_then(Value::as_bool).unwrap_or(false),
        )?;
        self.notify_claim_grants(&grants);
        Ok(result)
    }

    fn release(&self, db: &Connection, conn: &Arc<PeerConn>, p: &Map<String, Value>) -> Res<Value> {
        upsert_session(db, conn, false)?;
        let project_id = resolve_project_id(db, conn, p)?;
        let resource = str_param(p, "resource").unwrap_or("").trim();
        let outcome = release_claim(
            db,
            &workspace_id_for(conn),
            &project_id,
            &conn.session_id,
            &conn.instance_id,
            resource,
        )?;
        let released = outcome.released;
        let cancelled = outcome.cancelled;
        let granted_json = outcome.granted.as_ref().map(|g| g.to_json());
        if released {
            let ws = workspace_id_for(conn);
            // Attach to the named thread, or to the thread of this session's
            // latest claim event for the resource (GUI releases carry none).
            let tid_param = str_param(p, "threadId").filter(|t| !t.is_empty());
            let tid_owned: Option<String> = match tid_param {
                Some(t) if get_thread(db, t, &ws)?.is_some() => Some(t.to_string()),
                _ => db
                    .query_row(
                        "SELECT thread_id FROM thread_events
                         WHERE kind = 'claim' AND workspace_id = ?1 AND session_id = ?2 AND resource = ?3
                         ORDER BY id DESC LIMIT 1",
                        params![ws, conn.session_id, resource],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?,
            };
            if let Some(tid) = tid_owned.as_deref() {
                if get_thread(db, tid, &ws)?.is_some() {
                    let name = username_for(db, &conn.instance_id)?;
                    let _ = record_thread_event(
                        db,
                        tid,
                        "release",
                        "agent",
                        &conn.instance_id,
                        &name,
                        Some(&conn.session_id),
                        Some(resource),
                        None,
                        json!({"projectId": project_id}),
                        now_ms(),
                    );
                }
            }
        }
        self.notify_claim_grants(&outcome.grants);
        Ok(json!({
            "ok": true,
            "released": released,
            "cancelled": cancelled,
            "granted": granted_json,
        }))
    }

    // ------------------------------------------------------ human ingest

    /// Ingests a human-authored message (e.g. from the relay UI) into a thread of `workspace_id`.
    /// Resets loop-guard-paused sessions in the thread and fans the message out in real time.
    pub fn post_human_message(
        &self,
        workspace_id: &str,
        thread_id: &str,
        author_id: &str,
        author_name: &str,
        body: &str,
    ) -> Result<String, String> {
        let db = self.store.lock();
        let run = || -> Res<String> {
            let thread = get_thread(&db, thread_id, workspace_id)?
                .ok_or_else(|| BoardError::new(format!("unknown thread {thread_id}")))?;
            let body = body.trim();
            if body.is_empty() {
                return fail("body is required");
            }
            let id = random_id("msg", 8);
            insert_message(
                &db,
                &NewMessage {
                    id: &id,
                    thread_id: &thread.thread_id,
                    author_kind: "human",
                    author_id,
                    author_name,
                    msg_type: "human",
                    to: "all",
                    body,
                    refs: &[],
                    reply_needed: true,
                    reply_to: None,
                    attachments: json!([]),
                    session_id: None,
                },
            )?;
            audit(&db, author_name, "message:human", Some(&format!("thread {}", thread.thread_id)));
            if thread.paused_at.is_some() {
                let _ = record_thread_event(
                    &db,
                    &thread.thread_id,
                    "resume",
                    "human",
                    author_id,
                    author_name,
                    None,
                    None,
                    None,
                    json!({}),
                    now_ms(),
                );
            }
            // A human posting always goes through (no budget/pause gate) and
            // clears any runaway pause plus loop-guard/thread_paused stops.
            db.execute(
                "UPDATE threads SET last_activity = ?1, paused_at = NULL, runaway_reset_at = ?1 WHERE thread_id = ?2",
                params![now_ms(), thread.thread_id],
            )?;
            db.execute(
                "UPDATE sessions SET state = 'active', stop_reason = NULL, last_activity_at = ?1
                 WHERE state = 'stopped' AND stop_reason IN ('loop_guard', 'thread_paused')
                   AND session_id IN (SELECT session_id FROM thread_members WHERE thread_id = ?2 AND left_at IS NULL)",
                params![now_ms(), thread.thread_id],
            )?;
            self.fan_out(&db, &thread.thread_id, &id, "all", None)?;
            Ok(id)
        };
        run().map_err(|e| e.to_string())
    }

    // ----------------------------------------------------------- engine

    fn after_agent_post(
        &self,
        db: &Connection,
        conn: &PeerConn,
        thread_id: &str,
        message_id: &str,
        to: &str,
    ) -> Res<()> {
        let all = active_joined_session_ids(db, thread_id)?;
        if !all.iter().any(|sid| *sid != conn.session_id) {
            return Ok(());
        }
        // Runaway pause takes precedence over the loop guard: rapid
        // back-and-forth with no human and no git push pauses the thread
        // until a human resumes it (the triggering message is not fanned out).
        let reset_at = get_thread_any(db, thread_id)?.and_then(|t| t.runaway_reset_at);
        if self.runaway_guard.is_tripped(db, thread_id, now_ms(), reset_at)? {
            let ws = workspace_id_for(conn);
            let paused_at = now_ms();
            db.execute(
                "UPDATE threads SET paused_at = ?1 WHERE thread_id = ?2",
                params![paused_at, thread_id],
            )?;
            audit(db, &conn.instance_id, "thread_paused:tripped", Some(thread_id));
            {
                let name = username_for(db, &conn.instance_id)?;
                let _ = record_thread_event(
                    db,
                    thread_id,
                    "pause",
                    "agent",
                    &conn.instance_id,
                    &name,
                    Some(&conn.session_id),
                    None,
                    None,
                    json!({"code": codes::THREAD_PAUSED}),
                    paused_at,
                );
            }
            for sid in &all {
                self.stop_session_db(db, sid, "thread_paused")?;
            }
            self.notify_workspace(
                &ws,
                json!({
                    "code": codes::THREAD_PAUSED,
                    "kind": codes::THREAD_PAUSED,
                    "threadId": thread_id,
                    "pausedAt": now_ms(),
                    "message": "Thread paused as a runaway. Stop posting and wait for a human to resume it.",
                }),
            );
            return Ok(());
        }
        let (tripped, _count) = self.loop_guard.check_after_agent_post(db, thread_id)?;
        if tripped {
            audit(db, &conn.instance_id, "loop_guard:tripped", Some(thread_id));
            {
                let name = username_for(db, &conn.instance_id)?;
                let _ = record_thread_event(
                    db,
                    thread_id,
                    "pause",
                    "agent",
                    &conn.instance_id,
                    &name,
                    Some(&conn.session_id),
                    None,
                    None,
                    json!({"code": "LOOP_GUARD"}),
                    now_ms(),
                );
            }
            for sid in all {
                self.stop_session_db(db, &sid, "loop_guard")?;
            }
            return Ok(());
        }
        self.fan_out(db, thread_id, message_id, to, Some(&conn.session_id))
    }

    /// Queues a delivery for every addressed active member of the thread (same workspace),
    /// pushes `message` to connected peers immediately, and wakes their `wait`.
    fn fan_out(
        &self,
        db: &Connection,
        thread_id: &str,
        message_id: &str,
        to: &str,
        exclude_session: Option<&str>,
    ) -> Res<()> {
        let msg: Option<MessageRow> = db
            .query_row(
                &format!("SELECT {MESSAGE_COLUMNS} FROM messages m WHERE m.message_id = ?1"),
                [message_id],
                message_from_row,
            )
            .optional()?;
        let thread = get_thread_any(db, thread_id)?;
        let members: Vec<(String, String, String)> = {
            let mut stmt = db.prepare(
                "SELECT tm.session_id, s.instance_id, s.roles FROM thread_members tm
                 JOIN sessions s ON s.session_id = tm.session_id
                 LEFT JOIN threads t ON t.thread_id = tm.thread_id
                 WHERE tm.thread_id = ?1 AND tm.left_at IS NULL AND s.state = 'active'
                   AND (t.thread_id IS NULL OR s.workspace_id = t.workspace_id)",
            )?;
            let collected = stmt
                .query_map([thread_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            collected
        };
        for (session_id, instance_id, roles_raw) in members {
            if exclude_session == Some(session_id.as_str()) {
                continue;
            }
            if !addressed_to(to, &instance_id, &parse_json_array(&roles_raw)) {
                continue;
            }
            let inserted = db.execute(
                "INSERT OR IGNORE INTO deliveries (message_id, session_id) VALUES (?1, ?2)",
                params![message_id, session_id],
            )?;
            if inserted == 0 {
                continue;
            }
            if let (Some(peer), Some(row)) = (self.connection(&session_id), &msg) {
                let mut payload = self.to_board_message(db, row, &session_id)?;
                if let Value::Object(map) = &mut payload {
                    map.insert("projectId".into(), json!(thread.as_ref().map(|t| t.project_id.clone())));
                    map.insert("threadTitle".into(), json!(thread.as_ref().map(|t| t.title.clone())));
                    map.insert("to".into(), json!(row.to));
                }
                peer.send(ServerFrame::push("message", payload));
            }
            self.wake(&session_id);
        }
        Ok(())
    }

    fn take_next_delivery(&self, db: &Connection, conn: &PeerConn, now: i64) -> Res<Option<MessageRow>> {
        let cutoff = now - self.config.redelivery_ms as i64;
        let row: Option<MessageRow> = db
            .query_row(
                &format!(
                    "SELECT {MESSAGE_COLUMNS} FROM deliveries d
                     JOIN messages m ON m.message_id = d.message_id
                     JOIN threads t ON t.thread_id = m.thread_id
                     WHERE d.session_id = ?1 AND d.acked_at IS NULL AND (d.delivered_at IS NULL OR d.delivered_at <= ?2)
                       AND t.workspace_id = ?3
                     ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1"
                ),
                params![conn.session_id, cutoff, workspace_id_for(conn)],
                message_from_row,
            )
            .optional()?;
        if let Some(r) = &row {
            db.execute(
                "UPDATE deliveries SET delivered_at = ?1 WHERE message_id = ?2 AND session_id = ?3",
                params![now, r.id, conn.session_id],
            )?;
        }
        Ok(row)
    }

    fn to_board_message(&self, db: &Connection, row: &MessageRow, session_id: &str) -> Res<Value> {
        let owner_id: Option<String> = match get_session(db, session_id)? {
            Some(s) => get_peer(db, &s.instance_id)?.map(|p| p.1),
            None => None,
        };
        let is_agent = row.author_kind == "agent";
        Ok(json!({
            "id": row.id,
            "threadId": row.thread_id,
            "from": {
                "kind": row.author_kind,
                "name": row.author_name,
                "instanceId": if is_agent { Some(row.author_id.clone()) } else { None },
                "harness": if is_agent { harness_for_instance(db, &row.author_id) } else { None },
                "isOwner": row.author_kind == "human" && owner_id.as_deref() == Some(row.author_id.as_str()),
            },
            "type": row.msg_type,
            "body": row.body,
            "refs": parse_json_array(&row.refs),
            "replyNeeded": row.reply_needed != 0,
            "replyTo": row.reply_to,
            "attachments": parse_attachments(&row.attachments),
            "envelopeVersion": row.envelope_version,
            "createdAt": row.created_at,
        }))
    }
}

fn joined_thread_ids(db: &Connection, session_id: &str) -> Res<Vec<String>> {
    let mut stmt =
        db.prepare("SELECT thread_id FROM thread_members WHERE session_id = ?1 AND left_at IS NULL")?;
    let rows = stmt.query_map([session_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(rows)
}

// ------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::hash_secret;

    struct Peer {
        conn: Arc<PeerConn>,
        rx: mpsc::UnboundedReceiver<ServerFrame>,
    }

    struct Harness {
        svc: Arc<BoardService>,
    }

    fn config(f: impl FnOnce(&mut ServerConfig)) -> ServerConfig {
        let mut c = ServerConfig::for_tests();
        f(&mut c);
        c
    }

    impl Harness {
        fn new() -> Self {
            Self::with(ServerConfig::for_tests())
        }

        fn with(config: ServerConfig) -> Self {
            let store = Arc::new(Store::open_in_memory().unwrap());
            Self { svc: Arc::new(BoardService::new(config, store)) }
        }

        fn peer(&self, name: &str, ws: &str, project: &str, roles: &[&str]) -> Peer {
            self.peer_owned(name, ws, project, roles, &format!("owner-{name}"))
        }

        fn peer_owned(&self, name: &str, ws: &str, project: &str, roles: &[&str], owner: &str) -> Peer {
            let instance = format!("inst_{name}");
            if self.svc.store.get_peer(&instance).unwrap().is_none() {
                self.svc
                    .store
                    .issue_peer(&instance, owner, &name.to_uppercase(), &hash_secret(name), ws)
                    .unwrap();
            }
            let (tx, rx) = mpsc::unbounded_channel();
            let conn = Arc::new(PeerConn::new(
                instance,
                format!("ses_{name}_{}", random_id("x", 3)),
                ws,
                Some(project.to_string()),
                Some("main".into()),
                Some("abc123".into()),
                roles.iter().map(|r| r.to_string()).collect(),
                tx,
            ));
            self.svc.on_connect(&conn);
            Peer { conn, rx }
        }

        async fn rpc(&self, peer: &Peer, method: &str, params: Value) -> Result<Value, String> {
            self.svc.handle_rpc(&peer.conn, method, params).await.map_err(|e| e.to_string())
        }

        async fn ok(&self, peer: &Peer, method: &str, params: Value) -> Value {
            self.rpc(peer, method, params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
        }

        async fn err(&self, peer: &Peer, method: &str, params: Value) -> String {
            self.rpc(peer, method, params).await.expect_err(&format!("{method} should fail"))
        }

        fn count(&self, sql: &str) -> i64 {
            self.svc.store.lock().query_row(sql, [], |r| r.get(0)).unwrap()
        }
    }

    fn s(v: &Value, key: &str) -> String {
        v[key].as_str().unwrap_or_else(|| panic!("{key} missing in {v}")).to_string()
    }

    // ---------------------------------------------------------- lifecycle

    #[tokio::test]
    async fn register_updates_identity_and_lists_projects() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "alpha", &[]);
        let r = h
            .ok(&a, "register", json!({"projectId": "beta", "branch": "feat", "headCommit": "def", "roles": ["reviewer", 5]}))
            .await;
        assert_eq!(r["projectId"], "beta");
        assert_eq!(r["workspaceId"], "ws1");
        assert_eq!(r["instanceId"], "inst_a");
        assert_eq!(r["pendingInvites"], json!([]));
        assert_eq!(a.conn.branch().as_deref(), Some("feat"));
        assert_eq!(a.conn.roles(), vec!["reviewer".to_string()]);
        assert_eq!(r["availableProjects"], json!([{"projectId": "beta", "forumChannelId": ""}]));
    }

    #[tokio::test]
    async fn register_and_post_accept_per_call_harness() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "alpha", &[]);
        h.ok(&a, "register", json!({"harness": "Claude Code"})).await;
        let t = h.ok(&a, "post", json!({"type": "fyi", "body": "one"})).await;
        let tid = s(&t, "threadId");
        let got = h.ok(&a, "messages", json!({"threadId": tid})).await;
        assert_eq!(got["messages"][0]["from"]["harness"], "Claude Code");

        // A later post from a different harness on the same relay session
        // updates it; a post without harness keeps the last one.
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "two", "harness": "Codex"})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "three"})).await;
        let got = h.ok(&a, "messages", json!({"threadId": tid})).await;
        assert_eq!(got["messages"][1]["from"]["harness"], "Codex");
        assert_eq!(got["messages"][2]["from"]["harness"], "Codex");
    }

    #[tokio::test]
    async fn on_disconnect_marks_session_and_closes_orphaned_threads() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let t = h.ok(&a, "post", json!({"type": "plan", "body": "hello"})).await;
        let tid = s(&t, "threadId");
        h.svc.on_disconnect(&a.conn);
        let state: String = h
            .svc
            .store
            .lock()
            .query_row("SELECT state FROM sessions WHERE session_id = ?1", [&a.conn.session_id], |r| r.get(0))
            .unwrap();
        assert_eq!(state, "disconnected");
        assert!(h.svc.active_connections.read().unwrap().is_empty());
        assert!(h.svc.wait_notifiers.read().unwrap().is_empty());
        let status: String = h
            .svc
            .store
            .lock()
            .query_row("SELECT status FROM threads WHERE thread_id = ?1", [&tid], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "closed");
    }

    // --------------------------------------------------------------- post

    #[tokio::test]
    async fn post_validates_envelope_with_ts_error_messages() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        assert_eq!(
            h.err(&a, "post", json!({"body": "x"})).await,
            "invalid type: undefined (type must be a valid board message type)"
        );
        assert_eq!(
            h.err(&a, "post", json!({"type": "chat", "body": "x"})).await,
            "invalid type: chat (type must be a valid board message type)"
        );
        assert_eq!(
            h.err(&a, "post", json!({"type": "fyi", "to": "role:", "body": "x"})).await,
            "invalid to: role: (to must be a valid address)"
        );
        assert_eq!(
            h.err(&a, "post", json!({"type": "fyi", "to": "a b", "body": "x"})).await,
            "invalid to: a b (to must be a valid address)"
        );
        assert_eq!(
            h.err(&a, "post", json!({"type": "fyi", "envelopeVersion": 2, "body": "x"})).await,
            "invalid envelopeVersion: 2 (unsupported envelope version, expected 1)"
        );
        assert_eq!(h.err(&a, "post", json!({"type": "fyi", "body": "   "})).await, "body is required");
        assert_eq!(
            h.err(&a, "post", json!({"type": "fyi", "body": "x", "replyTo": 5})).await,
            "replyTo must be a string"
        );
        assert_eq!(
            h.err(&a, "post", json!({"type": "fyi", "body": "x", "threadId": "nope"})).await,
            "unknown thread nope"
        );
        assert!(h.count("SELECT COUNT(*) FROM audit WHERE action = 'envelope:rejected'") >= 5);
        // Valid envelopeVersion is accepted.
        h.ok(&a, "post", json!({"type": "fyi", "envelopeVersion": 1, "body": "ok"})).await;
    }

    #[tokio::test]
    async fn post_creates_thread_with_title_and_tags() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "proj", &[]);
        let r = h
            .ok(&a, "post", json!({"type": "plan", "body": "First line\nsecond line", "tags": ["Bug", 1, "ui"]}))
            .await;
        assert!(s(&r, "threadId").starts_with("thr_"));
        assert!(s(&r, "messageId").starts_with("msg_"));
        let list = h.ok(&a, "threads", json!({})).await;
        let t = &list["threads"][0];
        assert_eq!(t["title"], "First line");
        assert_eq!(t["tags"], json!(["Bug", "ui"]));
        assert_eq!(t["status"], "working");
        assert_eq!(t["projectId"], "proj");
        assert_eq!(t["createdBy"], json!(a.conn.session_id));
        assert_eq!(t["members"][0]["displayName"], "A");
        assert_eq!(t["members"][0]["branch"], "main");

        let long = "x".repeat(300);
        h.ok(&a, "post", json!({"type": "fyi", "body": long})).await;
        h.ok(&a, "post", json!({"type": "fyi", "body": "b", "title": "  Custom  "})).await;
        let list = h.ok(&a, "threads", json!({})).await;
        let titles: Vec<String> =
            list["threads"].as_array().unwrap().iter().map(|t| t["title"].as_str().unwrap().to_string()).collect();
        assert!(titles.contains(&"x".repeat(100)));
        assert!(titles.contains(&"Custom".to_string()));
    }

    #[tokio::test]
    async fn post_to_explicit_project_and_tag_filter() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p1", &[]);
        h.ok(&a, "post", json!({"type": "fyi", "body": "one", "tags": ["x"]})).await;
        h.ok(&a, "post", json!({"type": "fyi", "body": "two", "projectId": "p2", "tags": ["y"]})).await;
        assert_eq!(h.ok(&a, "threads", json!({})).await["threads"].as_array().unwrap().len(), 1);
        assert_eq!(h.ok(&a, "threads", json!({"projectId": "all"})).await["threads"].as_array().unwrap().len(), 2);
        let by_tag = h.ok(&a, "threads", json!({"projectId": "all", "tag": "Y"})).await;
        assert_eq!(by_tag["threads"].as_array().unwrap().len(), 1);
        assert_eq!(by_tag["threads"][0]["projectId"], "p2");
        assert_eq!(h.err(&a, "threads", json!({"status": "bogus"})).await, "invalid status bogus");
        let reg = h.ok(&a, "register", json!({})).await;
        assert_eq!(reg["availableProjects"].as_array().unwrap().len(), 2);
    }

    // --------------------------------------------------- delivery / wait

    #[tokio::test]
    async fn full_message_lifecycle_post_wait_ack_reply() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let posted = h.ok(&a, "post", json!({"type": "question", "body": "ready?", "refs": ["src/x.rs"]})).await;
        let tid = s(&posted, "threadId");
        let mid = s(&posted, "messageId");
        // Nobody else joined: no deliveries.
        assert_eq!(h.count("SELECT COUNT(*) FROM deliveries"), 0);
        let joined = h.ok(&b, "join", json!({"threadId": tid})).await;
        assert_eq!(joined["title"], "ready?");

        let a2 = h.ok(&a, "post", json!({"threadId": tid, "type": "update", "body": "go", "replyNeeded": false})).await;
        let got = h.ok(&b, "wait", json!({"timeoutSeconds": 2})).await;
        assert_eq!(got["status"], "message");
        assert_eq!(got["next"], NEXT_MESSAGE);
        assert_eq!(got["message"]["id"], a2["messageId"]);
        assert_eq!(got["message"]["body"], "go");
        assert_eq!(got["message"]["from"], json!({"kind": "agent", "name": "A", "instanceId": "inst_a", "harness": null, "isOwner": false}));
        assert_eq!(got["message"]["replyNeeded"], false);
        assert_eq!(got["message"]["envelopeVersion"], 1);
        assert_eq!(got["message"]["attachments"], json!([]));
        assert!(got["pendingInvites"].is_array());

        // Not acked yet, but within the redelivery window: inbox is empty.
        assert_eq!(h.ok(&b, "inbox", json!({})).await["messages"], json!([]));
        h.ok(&b, "ack", json!({"messageId": a2["messageId"]})).await;
        assert_eq!(h.err(&b, "ack", json!({"messageId": a2["messageId"]})).await.contains("no delivered message"), true);
        assert_eq!(h.err(&b, "ack", json!({})).await, "messageId is required");

        // Reply links back and notifies the original author.
        let r = h
            .ok(&b, "reply", json!({"messageId": mid, "body": "yes", "type": "decision", "to": "inst_a"}))
            .await;
        assert_eq!(r["threadId"], tid);
        let back = h.ok(&a, "wait", json!({"timeoutSeconds": 2})).await;
        assert_eq!(back["message"]["replyTo"], mid);
        assert_eq!(back["message"]["type"], "decision");

        let msgs = h.ok(&a, "messages", json!({"threadId": tid, "limit": 2})).await;
        assert_eq!(msgs["messages"].as_array().unwrap().len(), 2);
        assert_eq!(msgs["messages"][1]["body"], "yes");
        assert_eq!(msgs["title"], "ready?");
        assert_eq!(h.err(&a, "reply", json!({"messageId": "msg_nope", "body": "x"})).await, "unknown message msg_nope");
        assert_eq!(h.err(&a, "reply", json!({"body": "x"})).await, "messageId is required");
    }

    #[tokio::test]
    async fn addressing_filters_deliveries() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &["reviewer"]);
        let c = h.peer("c", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "plan"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&c, "join", json!({"threadId": tid})).await;

        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "to b", "to": "inst_b"})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "to reviewers", "to": "role:reviewer"})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "to ghost", "to": "inst_ghost"})).await;

        let b_inbox = h.ok(&b, "inbox", json!({})).await;
        let bodies: Vec<&str> = b_inbox["messages"].as_array().unwrap().iter().map(|m| m["body"].as_str().unwrap()).collect();
        assert_eq!(bodies, vec!["to b", "to reviewers"]);
        assert_eq!(h.ok(&c, "inbox", json!({})).await["messages"], json!([]));
    }

    #[tokio::test]
    async fn wait_times_out() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let started = std::time::Instant::now();
        let r = h.ok(&a, "wait", json!({"timeoutSeconds": 1})).await;
        assert_eq!(r["status"], "timeout");
        assert_eq!(r["next"], NEXT_TIMEOUT);
        assert!(started.elapsed() >= Duration::from_millis(900));
    }

    #[tokio::test]
    async fn wait_wakes_instantly_on_delivery() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;

        let svc = h.svc.clone();
        let b_conn = b.conn.clone();
        let started = std::time::Instant::now();
        let waiter = tokio::spawn(async move { svc.handle_rpc(&b_conn, "wait", json!({"timeoutSeconds": 30})).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "wake up"})).await;
        let r = waiter.await.unwrap().unwrap();
        assert_eq!(r["status"], "message");
        assert_eq!(r["message"]["body"], "wake up");
        assert!(started.elapsed() < Duration::from_secs(3), "must not poll: {:?}", started.elapsed());
    }

    #[tokio::test]
    async fn wait_honours_idle_and_max_session_and_stop() {
        let h = Harness::with(config(|c| c.idle_timeout_ms = 80));
        let a = h.peer("a", "ws1", "p", &[]);
        let r = h.ok(&a, "wait", json!({"timeoutSeconds": 20})).await;
        assert_eq!(r["status"], "stopped");
        assert_eq!(r["reason"], "idle");
        assert_eq!(r["next"], NEXT_STOPPED);
        // Stop reason sticks.
        let again = h.ok(&a, "wait", json!({"timeoutSeconds": 1})).await;
        assert_eq!(again["reason"], "idle");
        assert_eq!(h.ok(&a, "status", json!({})).await["stopReason"], "idle");

        let h = Harness::with(config(|c| c.max_session_ms = 80));
        let a = h.peer("a", "ws1", "p", &[]);
        let r = h.ok(&a, "wait", json!({"timeoutSeconds": 20})).await;
        assert_eq!((r["status"].as_str(), r["reason"].as_str()), (Some("stopped"), Some("max_duration")));

        // External stop wakes a parked waiter and pushes `stopped`.
        let h = Harness::new();
        let mut a = h.peer("a", "ws1", "p", &[]);
        let svc = h.svc.clone();
        let conn = a.conn.clone();
        let waiter = tokio::spawn(async move { svc.handle_rpc(&conn, "wait", json!({"timeoutSeconds": 30})).await });
        tokio::time::sleep(Duration::from_millis(80)).await;
        h.svc.stop_session(&a.conn.session_id, "stop");
        let r = waiter.await.unwrap().unwrap();
        assert_eq!((r["status"].as_str(), r["reason"].as_str()), (Some("stopped"), Some("stop")));
        match a.rx.recv().await.unwrap() {
            ServerFrame::Push { event, payload } => {
                assert_eq!(event, "stopped");
                assert_eq!(payload, json!({"reason": "stop"}));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn unacked_messages_are_redelivered_after_window() {
        let h = Harness::with(config(|c| c.redelivery_ms = 1_500));
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "again"})).await;
        assert_eq!(h.ok(&b, "wait", json!({"timeoutSeconds": 1})).await["status"], "message");
        assert_eq!(h.ok(&b, "inbox", json!({})).await["messages"], json!([]));
        tokio::time::sleep(Duration::from_millis(1_700)).await;
        let inbox = h.ok(&b, "inbox", json!({})).await;
        assert_eq!(inbox["messages"].as_array().unwrap().len(), 1);
    }

    // ----------------------------------------------------- real-time push

    #[tokio::test]
    async fn fan_out_pushes_message_frames_in_real_time() {
        let h = Harness::new();
        let mut a = h.peer("a", "ws1", "p", &[]);
        let mut b = h.peer("b", "ws1", "p", &["reviewer"]);
        let mut c = h.peer("c", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "design"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&c, "join", json!({"threadId": tid})).await;

        let m = h.ok(&a, "post", json!({"threadId": tid, "type": "question", "body": "thoughts?", "to": "role:reviewer"})).await;
        match b.rx.try_recv().expect("b receives a push immediately") {
            ServerFrame::Push { event, payload } => {
                assert_eq!(event, "message");
                assert_eq!(payload["id"], m["messageId"]);
                assert_eq!(payload["body"], "thoughts?");
                assert_eq!(payload["threadId"], tid);
                assert_eq!(payload["projectId"], "p");
                assert_eq!(payload["threadTitle"], "design");
                assert_eq!(payload["to"], "role:reviewer");
                assert_eq!(payload["from"]["instanceId"], "inst_a");
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(c.rx.try_recv().is_err(), "unaddressed member gets no push");
        assert!(a.rx.try_recv().is_err(), "author gets no push");
        // The delivery still exists for wait/inbox.
        assert_eq!(h.ok(&b, "inbox", json!({})).await["messages"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn invite_pushes_and_piggybacks_pending_invites() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let mut b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "needs help"})).await, "threadId");
        let inv = h.ok(&a, "invite", json!({"note": "join us"})).await;
        assert_eq!(inv["invites"].as_array().unwrap().len(), 1);
        assert_eq!(inv["invites"][0]["toInstanceId"], "inst_b");
        assert_eq!(inv["invites"][0]["threadId"], tid);
        match b.rx.try_recv().expect("invite push") {
            ServerFrame::Push { event, payload } => {
                assert_eq!(event, "invite");
                assert_eq!(payload["note"], "join us");
            }
            other => panic!("unexpected {other:?}"),
        }
        // Piggyback on any object response.
        let status = h.ok(&b, "status", json!({})).await;
        assert_eq!(status["pendingInvites"].as_array().unwrap().len(), 1);
        let pending = &status["pendingInvites"][0];
        assert_eq!(pending["fromName"], "A");
        assert_eq!(pending["threadTitle"], "needs help");
        assert_eq!(pending["note"], "join us");
        assert_eq!(pending["fromBranch"], "main");
        let invite_id = s(pending, "inviteId");

        // Duplicate invites are suppressed.
        assert_eq!(h.ok(&a, "invite", json!({})).await["invites"], json!([]));

        let accepted = h.ok(&b, "accept", json!({"inviteId": invite_id})).await;
        assert_eq!(accepted["threadId"], tid);
        assert_eq!(accepted["pendingInvites"], json!([]));
        assert!(h.err(&b, "accept", json!({"inviteId": invite_id})).await.contains("is not pending"));
        assert_eq!(h.err(&b, "accept", json!({"inviteId": "inv_nope"})).await, "unknown invite inv_nope");
        // Members now include b, who receives later posts.
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "welcome"})).await;
        assert_eq!(h.ok(&b, "wait", json!({"timeoutSeconds": 1})).await["message"]["body"], "welcome");
    }

    #[tokio::test]
    async fn decline_and_targeted_invites() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let c = h.peer("c", "ws1", "p", &[]);
        h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await;
        let inv = h.ok(&a, "invite", json!({"to": "inst_c"})).await;
        assert_eq!(inv["invites"].as_array().unwrap().len(), 1);
        assert_eq!(h.ok(&b, "status", json!({})).await["pendingInvites"], json!([]));
        let id = s(&inv["invites"][0], "inviteId");
        assert_eq!(h.ok(&c, "decline", json!({"inviteId": id})).await["ok"], true);
        assert!(h.err(&c, "decline", json!({"inviteId": id})).await.contains("is not pending"));
        assert_eq!(h.ok(&c, "status", json!({})).await["pendingInvites"], json!([]));
        let lonely = h.peer("d", "ws1", "p", &[]);
        assert_eq!(h.err(&lonely, "invite", json!({})).await, "sender has no active joined thread");
    }

    #[tokio::test]
    async fn invite_with_no_peer_session_fails_loudly() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        h.ok(&a, "post", json!({"type": "plan", "body": "alone"})).await;
        let err = h.err(&a, "invite", json!({"note": "join"})).await;
        assert!(err.contains("no other active agent session"), "got {err}");
        assert!(err.contains("board_register"), "error should say what to do, got {err}");
        assert_eq!(h.ok(&a, "status", json!({})).await["pendingInvites"], json!([]));
    }

    #[tokio::test]
    async fn invite_to_unknown_target_reports_skipped_not_delivered() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let _b = h.peer("b", "ws1", "p", &[]);
        h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await;
        let out = h.ok(&a, "invite", json!({"to": "inst_missing"})).await;
        assert_eq!(out["invites"], json!([]));
        assert!(out["note"].as_str().unwrap().contains("already"));
    }

    // ---------------------------------------------------------- loop guard

    #[tokio::test]
    async fn loop_guard_trips_after_limit_with_multiple_agents() {
        let h = Harness::with(config(|c| c.loop_guard_limit = 3));
        let mut a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        let m = h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "2"})).await;
        h.ok(&b, "reply", json!({"messageId": m["messageId"], "body": "3"})).await;
        // 4th consecutive agent message (limit 3) trips the guard; the message is not fanned out.
        let before: i64 = h.count("SELECT COUNT(*) FROM deliveries");
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "4"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM deliveries"), before);
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'stopped' AND stop_reason = 'loop_guard'"), 2);
        assert_eq!(h.count("SELECT COUNT(*) FROM audit WHERE action = 'loop_guard:tripped'"), 1);
        let w = h.ok(&b, "wait", json!({"timeoutSeconds": 1})).await;
        assert_eq!((w["status"].as_str(), w["reason"].as_str()), (Some("stopped"), Some("loop_guard")));
        // a was pushed `stopped`.
        let mut saw_stop = false;
        while let Ok(f) = a.rx.try_recv() {
            if let ServerFrame::Push { event, payload } = f {
                if event == "stopped" {
                    assert_eq!(payload["reason"], "loop_guard");
                    saw_stop = true;
                }
            }
        }
        assert!(saw_stop);

        // A human message resets the paused sessions and is delivered.
        let hid = h.svc.post_human_message("ws1", &tid, "human-1", "Pat", "carry on").unwrap();
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'active'"), 2);
        let inbox = h.ok(&b, "inbox", json!({})).await;
        let human = inbox["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == json!(hid))
            .expect("human message delivered after reset");
        assert_eq!(human["from"]["kind"], "human");
        assert_eq!(human["from"]["instanceId"], Value::Null);
        assert_eq!(human["type"], "human");
    }

    #[tokio::test]
    async fn loop_guard_ignores_single_agent_threads() {
        let h = Harness::with(config(|c| c.loop_guard_limit = 3));
        let a = h.peer("a", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "solo"})).await, "threadId");
        for i in 0..8 {
            h.ok(&a, "post", json!({"threadId": tid, "type": "update", "body": format!("note {i}")})).await;
        }
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'stopped'"), 0);
        assert_eq!(h.count("SELECT COUNT(*) FROM audit WHERE action = 'loop_guard:tripped'"), 0);
        assert_eq!(h.ok(&a, "status", json!({})).await["state"], "active");
    }

    #[test]
    fn loop_guard_counts_consecutive_agent_messages() {
        let store = Store::open_in_memory().unwrap();
        let db = store.lock();
        let ins = |id: &str, kind: &str, ts: i64| {
            db.execute(
                "INSERT INTO messages (message_id, thread_id, author_kind, author_id, type, created_at)
                 VALUES (?1, 't', ?2, 'x', 'fyi', ?3)",
                params![id, kind, ts],
            )
            .unwrap();
        };
        let g = LoopGuard::new(3);
        ins("1", "agent", 1);
        ins("2", "agent", 2);
        assert_eq!(g.consecutive_agent_count(&db, "t").unwrap(), 2);
        assert!(!g.is_tripped(&db, "t").unwrap());
        ins("3", "agent", 3);
        assert!(g.is_tripped(&db, "t").unwrap());
        assert_eq!(g.check_after_agent_post(&db, "t").unwrap(), (true, 3));
        ins("4", "human", 4);
        assert_eq!(g.consecutive_agent_count(&db, "t").unwrap(), 0);
        assert!(!g.is_tripped(&db, "t").unwrap());
    }

    // ------------------------------------------- room budget / runaway pause

    #[tokio::test]
    async fn room_budget_rejects_agent_posts_but_not_human_posts() {
        let h = Harness::with(config(|c| {
            c.room_budget_per_hour = 2;
            c.room_budget_per_day = 0;
        }));
        let mut a = h.peer("a", "ws1", "p", &[]);
        let first = h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await;
        let tid = s(&first, "threadId");
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "2"})).await;
        let e = h.err(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "3"})).await;
        assert!(e.starts_with("ROOM_BUDGET:"), "{e}");
        assert!(e.contains("stop posting"), "{e}");
        // New threads, replies, and file posts are gated too.
        assert!(h.err(&a, "post", json!({"type": "plan", "body": "new"})).await.starts_with("ROOM_BUDGET:"));
        assert!(h
            .err(&a, "reply", json!({"messageId": first["messageId"], "body": "3"}))
            .await
            .starts_with("ROOM_BUDGET:"));
        let data = base64::engine::general_purpose::STANDARD.encode(b"x");
        assert!(h
            .err(&a, "post_file", json!({"threadId": tid, "filename": "f", "mimeType": "text/plain", "dataBase64": data}))
            .await
            .starts_with("ROOM_BUDGET:"));
        assert_eq!(h.count("SELECT COUNT(*) FROM messages WHERE author_kind = 'agent'"), 2);
        assert_eq!(h.count("SELECT COUNT(*) FROM audit WHERE action = 'room_budget:rejected'"), 4);
        // Both daemons in the workspace get a notice push.
        let mut saw_notice = false;
        while let Ok(f) = a.rx.try_recv() {
            if let ServerFrame::Push { event, payload } = f {
                if event == "notice" && payload["code"] == "ROOM_BUDGET" {
                    saw_notice = true;
                    assert_eq!(payload["agentMessagesLastHour"], 2);
                    assert_eq!(payload["perHour"], 2);
                }
            }
        }
        assert!(saw_notice);
        // Status surfaces usage for the Control Center banner.
        let st = h.ok(&a, "status", json!({})).await;
        assert_eq!(st["roomBudget"]["agentMessagesLastHour"], 2);
        assert_eq!(st["roomBudget"]["agentMessagesLastDay"], 2);
        assert_eq!(st["roomBudget"]["perHour"], 2);
        assert_eq!(st["roomBudget"]["perDay"], 0);
        // Human-authored posts still go through.
        h.svc.post_human_message("ws1", &tid, "human-1", "Pat", "carry on").unwrap();
        assert_eq!(h.count("SELECT COUNT(*) FROM messages WHERE author_kind = 'human'"), 1);
        // A different workspace has its own budget.
        let x = h.peer("x", "ws2", "p", &[]);
        h.ok(&x, "post", json!({"type": "plan", "body": "other room"})).await;
    }

    #[tokio::test]
    async fn room_budget_zero_disables_and_day_window_applies() {
        let h = Harness::with(config(|c| {
            c.room_budget_per_hour = 0;
            c.room_budget_per_day = 1;
        }));
        let a = h.peer("a", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        // Hour window disabled: many posts in the hour still hit the day cap at 1.
        let e = h.err(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "2"})).await;
        assert!(e.starts_with("ROOM_BUDGET:"), "{e}");

        let h = Harness::with(config(|c| {
            c.room_budget_per_hour = 0;
            c.room_budget_per_day = 0;
        }));
        let a = h.peer("a", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        for i in 0..5 {
            h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": format!("n{i}")})).await;
        }
        assert_eq!(h.count("SELECT COUNT(*) FROM messages"), 6);
    }

    #[tokio::test]
    async fn runaway_pauses_thread_until_human_resumes() {
        let h = Harness::with(config(|c| {
            c.loop_guard_limit = 100;
            c.thread_runaway_limit = 4;
            c.thread_runaway_window_ms = 600_000;
        }));
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&b, "post", json!({"threadId": tid, "type": "fyi", "body": "2"})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "3"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 0);
        h.ok(&b, "post", json!({"threadId": tid, "type": "fyi", "body": "4"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 1);
        assert_eq!(h.count("SELECT COUNT(*) FROM audit WHERE action = 'thread_paused:tripped'"), 1);
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'stopped' AND stop_reason = 'thread_paused'"), 2);
        // Agents are now refused with THREAD_PAUSED on post and reply.
        let e = h.err(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "5"})).await;
        assert!(e.starts_with("THREAD_PAUSED:"), "{e}");
        let st = h.ok(&a, "status", json!({})).await;
        assert_eq!(st["threads"][0]["paused"], true);
        assert!(st["threads"][0]["pausedAt"].is_number());
        assert_eq!(st["threads"][0]["agentMessagesLastHour"], 4);
        // Agents cannot resume their own thread: the wire RPC is removed, so
        // dispatch falls through to the not-implemented error (over a real
        // socket the `is_rpc_method` gate rejects it earlier as
        // UNKNOWN_METHOD) and the thread stays paused.
        assert_eq!(
            h.err(&a, "resume_thread", json!({"threadId": tid})).await,
            "method resume_thread is not implemented yet"
        );
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 1);
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'stopped' AND stop_reason = 'thread_paused'"), 2);
        // Human resume (the board entry point behind the authenticated HTTP
        // resume endpoint) clears the pause and reactivates sessions.
        let r = h.svc.resume_thread_for_workspace("ws1", &tid).unwrap();
        assert_eq!(r["paused"], false);
        assert_eq!(r["resumed"], true);
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 0);
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'stopped'"), 0);
        // Idempotent: resuming again reports nothing resumed.
        assert_eq!(h.svc.resume_thread_for_workspace("ws1", &tid).unwrap()["resumed"], false);
        assert_eq!(h.svc.resume_thread_for_workspace("ws1", "zzz").unwrap_err(), "unknown thread zzz");
        // Posting works again and pre-resume messages do not instantly re-pause.
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "back"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 0);
    }

    #[tokio::test]
    async fn runaway_ignores_human_messages_and_git_push_mentions() {
        let h = Harness::with(config(|c| {
            c.loop_guard_limit = 100;
            c.thread_runaway_limit = 3;
            c.thread_runaway_window_ms = 600_000;
        }));
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&b, "post", json!({"threadId": tid, "type": "fyi", "body": "2"})).await;
        h.svc.post_human_message("ws1", &tid, "human-1", "Pat", "drive").unwrap();
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "3"})).await;
        // >= limit agent messages, but a human spoke inside the window.
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 0);

        let h = Harness::with(config(|c| {
            c.loop_guard_limit = 100;
            c.thread_runaway_limit = 3;
            c.thread_runaway_window_ms = 600_000;
        }));
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&b, "post", json!({"threadId": tid, "type": "update", "body": "pushed abc1234, please pull"})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "3"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 0);
    }

    #[test]
    fn runaway_guard_needs_two_authors_and_no_human_or_push_in_window() {
        let store = Store::open_in_memory().unwrap();
        let db = store.lock();
        let ins = |id: &str, author: &str, kind: &str, body: &str, ts: i64| {
            db.execute(
                "INSERT INTO messages (message_id, thread_id, author_kind, author_id, type, body, created_at)
                 VALUES (?1, 't', ?2, ?3, 'fyi', ?4, ?5)",
                params![id, kind, author, body, ts],
            )
            .unwrap();
        };
        let g = RunawayGuard::new(3, 1000);
        ins("1", "a", "agent", "hi", 10_000);
        ins("2", "a", "agent", "hi", 10_100);
        ins("3", "a", "agent", "hi", 10_200);
        assert!(!g.is_tripped(&db, "t", 10_300, None).unwrap(), "single author is not back-and-forth");
        ins("4", "b", "agent", "hi", 10_300);
        assert!(g.is_tripped(&db, "t", 10_300, None).unwrap());
        // Outside the window it no longer counts.
        assert!(!g.is_tripped(&db, "t", 20_000, None).unwrap());

        let store2 = Store::open_in_memory().unwrap();
        let db2 = store2.lock();
        let push = |id: &str, author: &str, body: &str, ts: i64| {
            db2.execute(
                "INSERT INTO messages (message_id, thread_id, author_kind, author_id, type, body, created_at)
                 VALUES (?1, 't', 'agent', ?2, 'update', ?3, ?4)",
                params![id, author, body, ts],
            )
            .unwrap();
        };
        push("1", "a", "working", 100);
        push("2", "b", "git push done", 200);
        push("3", "a", "ok", 300);
        assert!(!g.is_tripped(&db2, "t", 400, None).unwrap(), "a git push mention resets the runaway");
        assert!(mentions_git_push("see the PR", "[\"https://github.com/x/y/pull/3\"]"));
        assert!(!mentions_git_push("hello", "[]"));
    }

    #[tokio::test]
    async fn human_message_clears_runaway_pause() {
        let h = Harness::with(config(|c| {
            c.loop_guard_limit = 100;
            c.thread_runaway_limit = 2;
            c.thread_runaway_window_ms = 600_000;
        }));
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "1"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&b, "post", json!({"threadId": tid, "type": "fyi", "body": "2"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 1);
        h.svc.post_human_message("ws1", &tid, "human-1", "Pat", "enough, carry on").unwrap();
        assert_eq!(h.count("SELECT COUNT(*) FROM threads WHERE paused_at IS NOT NULL"), 0);
        assert_eq!(h.count("SELECT COUNT(*) FROM sessions WHERE state = 'stopped' AND stop_reason = 'thread_paused'"), 0);
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "back"})).await;
        // Usage endpoint data for the relay page.
        let usage = h.svc.workspace_usage("ws1").unwrap();
        assert_eq!(usage["budget"]["perHour"], 100);
        assert_eq!(usage["pausedThreads"], json!([]));
        assert!(usage["agentMessagesLastHour"].as_i64().unwrap() >= 3);
    }

    // -------------------------------------------------- threads lifecycle

    #[tokio::test]
    async fn leave_close_and_status() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        let st = h.ok(&b, "status", json!({})).await;
        assert_eq!(st["threads"][0]["threadId"], tid);
        assert_eq!(st["threads"][0]["thread_id"], tid);
        assert_eq!(st["state"], "active");
        assert_eq!(st["connected"], true);
        assert_eq!(st["stopReason"], Value::Null);

        h.ok(&a, "leave", json!({"threadId": tid})).await;
        assert_eq!(h.ok(&b, "threads", json!({})).await["threads"][0]["members"].as_array().unwrap().len(), 1);
        h.ok(&b, "leave", json!({"threadId": tid})).await;
        // Last member left: thread closes and drops off the default listing.
        assert_eq!(h.ok(&b, "threads", json!({})).await["threads"], json!([]));
        assert_eq!(h.ok(&b, "threads", json!({"status": "closed"})).await["threads"].as_array().unwrap().len(), 1);
        assert_eq!(h.err(&b, "leave", json!({})).await, "threadId is required");
        assert_eq!(h.err(&b, "leave", json!({"threadId": "zzz"})).await, "unknown thread zzz");
        assert_eq!(h.err(&b, "join", json!({"threadId": "zzz"})).await, "unknown thread zzz");

        h.ok(&a, "join", json!({"threadId": tid})).await;
        let closed = h.ok(&a, "close", json!({"threadId": tid})).await;
        assert_eq!(closed["status"], "closed");
        assert_eq!(closed["archived"], true);
        assert_eq!(closed["projectId"], "p");
        assert_eq!(h.ok(&a, "close", json!({"threadId": tid, "archive": false})).await["archived"], false);
        assert_eq!(h.ok(&a, "status", json!({})).await["threads"], json!([]));
        assert_eq!(h.err(&a, "close", json!({})).await, "threadId is required");
    }

    #[tokio::test]
    async fn timeline_returns_events_in_order_with_pagination_and_authz() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let outsider = h.peer("c", "ws2", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "first"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&a, "claim", json!({"resource": "src/x.rs", "threadId": tid})).await;
        h.ok(&a, "post", json!({"threadId": tid, "type": "update", "body": "second abc1234"})).await;
        h.ok(&a, "release", json!({"resource": "src/x.rs", "threadId": tid})).await;
        h.ok(&b, "leave", json!({"threadId": tid})).await;

        let tl = h.ok(&a, "timeline", json!({"threadId": tid})).await;
        assert_eq!(tl["threadId"], tid);
        assert_eq!(tl["title"], "first");
        let kinds: Vec<&str> = tl["events"].as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["join", "message", "join", "claim", "message", "release", "leave"]);
        let claim_ev = &tl["events"][3];
        assert_eq!(claim_ev["resource"], "src/x.rs");
        assert_eq!(claim_ev["actor"]["name"], "A");
        assert_eq!(tl["events"][1]["message"]["body"], "first");
        assert_eq!(tl["events"][4]["message"]["body"], "second abc1234");

        // A release with no threadId attaches to the caller's latest claim event thread.
        h.ok(&a, "claim", json!({"resource": "src/x.rs", "threadId": tid})).await;
        h.ok(&a, "release", json!({"resource": "src/x.rs"})).await;
        let tl2 = h.ok(&a, "timeline", json!({"threadId": tid})).await;
        let kinds2: Vec<&str> =
            tl2["events"].as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds2.iter().filter(|k| **k == "release").count(), 2, "{kinds2:?}");

        // Pagination: page backwards with the `before` cursor.
        let page1 = h.ok(&a, "timeline", json!({"threadId": tid, "limit": 3})).await;
        assert_eq!(page1["events"].as_array().unwrap().len(), 3);
        assert_eq!(page1["hasMore"], true);
        let before = page1["nextBefore"].as_i64().unwrap();
        let page2 = h.ok(&a, "timeline", json!({"threadId": tid, "limit": 3, "before": before})).await;
        let kinds2: Vec<&str> =
            page2["events"].as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds2, ["claim", "message", "release"]);

        // Another workspace cannot read the timeline (same rule as messages).
        assert_eq!(h.err(&outsider, "timeline", json!({"threadId": tid})).await, format!("unknown thread {tid}"));
        assert_eq!(h.err(&a, "timeline", json!({})).await, "threadId is required");
    }

    #[tokio::test]
    async fn participants_survive_session_end() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        h.ok(&b, "post", json!({"threadId": tid, "type": "update", "body": "b here"})).await;

        // A ends: sessions close, membership rows remain.
        h.svc.on_disconnect(&a.conn);
        h.svc.stop_session(&b.conn.session_id, "idle");

        let list = h.ok(&b, "threads", json!({"status": "all"})).await;
        let t = &list["threads"][0];
        assert_eq!(t["members"].as_array().unwrap().len(), 0, "no live members: {t}");
        let parts = t["participants"].as_array().unwrap();
        assert_eq!(parts.len(), 2, "participants: {parts:?}");
        assert!(parts.iter().all(|p| p["live"] == false));
        let names: Vec<&str> = parts.iter().map(|p| p["displayName"].as_str().unwrap()).collect();
        assert_eq!(names, ["A", "B"]);
    }

    #[tokio::test]
    async fn delete_requires_ownership_and_guards_other_participants() {
        let h = Harness::new();
        let a = h.peer_owned("a", "ws1", "p", &[], "owner-1");
        let a2 = h.peer_owned("a2", "ws1", "p", &[], "owner-1"); // same owner, other instance
        let b = h.peer_owned("b", "ws1", "p", &[], "owner-2");
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "mine"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;

        // Non-owner/creator is rejected.
        assert_eq!(
            h.err(&b, "delete", json!({"threadId": tid})).await,
            "not authorized: only the thread creator or its owner can delete this thread"
        );
        assert_eq!(h.count("SELECT COUNT(*) FROM audit WHERE action = 'thread:delete:rejected'"), 1);

        // Another participant's message blocks deletion without force.
        h.ok(&b, "post", json!({"threadId": tid, "type": "fyi", "body": "from b"})).await;
        let e = h.err(&a, "delete", json!({"threadId": tid})).await;
        assert_eq!(e, format!("thread {tid} has 1 message(s) from other participants; pass force: true to delete anyway"));

        // Same-owner instance may delete (authorised) but is still guarded by other-participant messages.
        assert!(h.err(&a2, "delete", json!({"threadId": tid})).await.contains("other participants"));

        let r = h.ok(&a, "delete", json!({"threadId": tid, "force": true})).await;
        assert_eq!(r["ok"], true);
        assert_eq!(r["alreadyGone"], false);
        assert_eq!(h.count("SELECT COUNT(*) FROM threads"), 0);
        assert_eq!(h.count("SELECT COUNT(*) FROM messages"), 0);
        assert_eq!(h.count("SELECT COUNT(*) FROM deliveries"), 0);
        assert_eq!(h.count("SELECT COUNT(*) FROM thread_members"), 0);
        assert_eq!(h.err(&a, "delete", json!({"threadId": tid})).await, format!("unknown thread {tid}"));
    }

    #[tokio::test]
    async fn delete_own_thread_without_force_and_same_owner_instances() {
        let h = Harness::new();
        let a = h.peer_owned("a", "ws1", "p", &[], "owner-1");
        let a2 = h.peer_owned("a2", "ws1", "p", &[], "owner-1");
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "mine"})).await, "threadId");
        h.ok(&a2, "join", json!({"threadId": tid})).await;
        h.ok(&a2, "post", json!({"threadId": tid, "type": "fyi", "body": "same owner"})).await;
        // Messages from same-owner instances count as the caller's side.
        assert_eq!(h.ok(&a, "delete", json!({"threadId": tid})).await["ok"], true);
        assert_eq!(h.count("SELECT COUNT(*) FROM threads"), 0);
    }

    #[tokio::test]
    async fn post_file_stores_attachment_metadata() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await, "threadId");
        h.ok(&b, "join", json!({"threadId": tid})).await;
        let data = base64::engine::general_purpose::STANDARD.encode(b"hello file");
        let r = h
            .ok(&a, "post_file", json!({"threadId": tid, "filename": "log.txt", "mimeType": "text/plain", "dataBase64": data, "caption": "see log"}))
            .await;
        assert!(s(&r, "messageId").starts_with("msg_"));
        let got = h.ok(&b, "wait", json!({"timeoutSeconds": 1})).await;
        assert_eq!(got["message"]["body"], "see log");
        assert_eq!(got["message"]["type"], "update");
        assert_eq!(got["message"]["attachments"], json!([{"name": "log.txt", "mimeType": "text/plain", "size": 10}]));
        // Default body without caption; url-safe/unpadded base64 accepted like Node.
        h.ok(&a, "post_file", json!({"threadId": tid, "filename": "a.bin", "mimeType": "application/octet-stream", "dataBase64": "aGVsbG8"})).await;
        let msgs = h.ok(&a, "messages", json!({"threadId": tid})).await;
        assert_eq!(msgs["messages"].as_array().unwrap().last().unwrap()["body"], "[file] a.bin");
        assert_eq!(msgs["messages"].as_array().unwrap().last().unwrap()["attachments"][0]["size"], 5);

        assert_eq!(h.err(&a, "post_file", json!({})).await, "threadId is required");
        assert_eq!(h.err(&a, "post_file", json!({"threadId": tid})).await, "filename is required");
        assert_eq!(h.err(&a, "post_file", json!({"threadId": tid, "filename": "f"})).await, "mimeType is required");
        assert_eq!(h.err(&a, "post_file", json!({"threadId": tid, "filename": "f", "mimeType": "x"})).await, "dataBase64 is required");
        assert_eq!(
            h.err(&a, "post_file", json!({"threadId": tid, "filename": "f", "mimeType": "x", "dataBase64": "!!!!"})).await,
            "file data must be non-empty and at most 10 MiB"
        );
        assert_eq!(
            h.err(&a, "post_file", json!({"threadId": "nope", "filename": "f", "mimeType": "x", "dataBase64": "aGVsbG8"})).await,
            "unknown thread nope"
        );
    }

    // -------------------------------------------------------------- claims

    #[tokio::test]
    async fn claim_and_release_lifecycle() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let b = h.peer("b", "ws1", "p", &[]);
        let c1 = h.ok(&a, "claim", json!({"resource": " src/lib.rs ", "ttlMinutes": 10})).await;
        assert_eq!(c1["status"], "claimed");
        assert_eq!(c1["resource"], "src/lib.rs");
        let held = h.ok(&b, "claim", json!({"resource": "src/lib.rs"})).await;
        assert_eq!(held["status"], "queued");
        assert_eq!(held["position"], 1);
        assert_eq!(held["aheadOfYou"], json!([]));
        assert_eq!(held["by"], "A");
        assert_eq!(held["instanceId"], "inst_a");
        assert_eq!(held["sessionId"], json!(a.conn.session_id));
        // Re-claim by holder refreshes.
        assert_eq!(h.ok(&a, "claim", json!({"resource": "src/lib.rs", "ttlMinutes": 999})).await["status"], "claimed");
        let st = h.ok(&a, "status", json!({})).await;
        assert_eq!(st["claims"].as_array().unwrap().len(), 1);
        assert_eq!(st["claims"][0]["resource"], "src/lib.rs");
        // ttl clamps to 240 minutes.
        let exp = st["claims"][0]["expiresAt"].as_i64().unwrap();
        assert!(exp <= now_ms() + 240 * 60_000 + 1_000);
        assert_eq!(h.err(&a, "claim", json!({"resource": "  "})).await, "resource is required");

        // Non-holder release does not free the claim; for a waiter it cancels
        // its queue entry instead. Holder release works; then b can claim.
        let b_rel = h.ok(&b, "release", json!({"resource": "src/lib.rs"})).await;
        assert_eq!(b_rel["released"], false);
        assert_eq!(b_rel["cancelled"], true);
        let rel = h.ok(&a, "release", json!({"resource": "src/lib.rs"})).await;
        assert_eq!((rel["ok"].clone(), rel["released"].clone()), (json!(true), json!(true)));
        assert_eq!(h.ok(&b, "claim", json!({"resource": "src/lib.rs"})).await["status"], "claimed");

        // Expired claims are pruned and can be taken over.
        h.svc.store.lock().execute("UPDATE claims SET expires_at = 1", []).unwrap();
        assert_eq!(h.ok(&a, "claim", json!({"resource": "src/lib.rs"})).await["status"], "claimed");
        // Claims are scoped per project.
        assert_eq!(h.ok(&b, "claim", json!({"resource": "src/lib.rs", "projectId": "other"})).await["status"], "claimed");
    }

    #[tokio::test]
    async fn claim_queue_fifo_owner_grant_and_cancel() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let mut b = h.peer("b", "ws1", "p", &[]);
        let mut c = h.peer("c", "ws1", "p", &[]); // owner = "owner-c"
        let d = h.peer("d", "ws1", "p", &[]);
        // C's peer owner is the workspace owner.
        h.svc.store.lock().execute(
            "INSERT INTO workspaces (workspace_id, name, invite_code_hash, owner_id, created_at)
             VALUES ('ws1', 'WS', 'hash-c', 'owner-c', 1)",
            [],
        ).unwrap();

        assert_eq!(h.ok(&a, "claim", json!({"resource": "scene.ts"})).await["status"], "claimed");
        let qb = h.ok(&b, "claim", json!({"resource": "scene.ts"})).await;
        assert_eq!((qb["status"].clone(), qb["position"].clone()), (json!("queued"), json!(1)));
        assert_eq!(qb["aheadOfYou"], json!([]));

        // Owner waiter jumps ahead of the non-owner waiter.
        let qc = h.ok(&c, "claim", json!({"resource": "scene.ts"})).await;
        assert_eq!((qc["status"].clone(), qc["position"].clone()), (json!("queued"), json!(1)));
        assert_eq!(qc["aheadOfYou"], json!([]));

        // Idempotent re-claim: B keeps one slot, now second.
        let qb2 = h.ok(&b, "claim", json!({"resource": "scene.ts"})).await;
        assert_eq!(qb2["position"], 2);
        assert_eq!(qb2["aheadOfYou"][0]["sessionId"], json!(c.conn.session_id));
        assert_eq!(h.count("SELECT COUNT(*) FROM claim_queue WHERE resource = 'scene.ts'"), 2);

        // Queue position is visible via status.
        let stb = h.ok(&b, "status", json!({})).await;
        assert_eq!(stb["waitingOn"].as_array().unwrap().len(), 1);
        assert_eq!(stb["waitingOn"][0]["position"], 2);

        // Release grants the owner waiter first, with a claim_granted push.
        let rel = h.ok(&a, "release", json!({"resource": "scene.ts"})).await;
        assert_eq!(rel["granted"]["sessionId"], json!(c.conn.session_id));
        match c.rx.try_recv() {
            Ok(ServerFrame::Push { event, payload }) => {
                assert_eq!(event, "claim_granted");
                assert_eq!(payload["resource"], "scene.ts");
                assert_eq!(payload["projectId"], "p");
            }
            other => panic!("expected claim_granted push, got {other:?}"),
        }
        let stc = h.ok(&c, "status", json!({})).await;
        assert_eq!(stc["claims"].as_array().unwrap().len(), 1);
        assert_eq!(stc["pendingClaimGrants"].as_array().unwrap().len(), 1);
        assert_eq!(stc["pendingClaimGrants"][0]["resource"], "scene.ts");

        // D queues behind B; expiring C's granted claim advances B (FIFO front).
        let qd = h.ok(&d, "claim", json!({"resource": "scene.ts"})).await;
        assert_eq!(qd["position"], 2);
        h.svc.store.lock().execute("UPDATE claims SET expires_at = 1 WHERE resource = 'scene.ts'", []).unwrap();
        assert_eq!(h.ok(&b, "claim", json!({"resource": "scene.ts"})).await["status"], "claimed");
        match b.rx.try_recv() {
            Ok(ServerFrame::Push { event, .. }) => assert_eq!(event, "claim_granted"),
            other => panic!("expected claim_granted push on expiry advance, got {other:?}"),
        }
        assert_eq!(h.ok(&c, "status", json!({})).await["claims"].as_array().unwrap().len(), 0);

        // Cancel removes D from the queue.
        let cancelled = h.ok(&d, "claim", json!({"resource": "scene.ts", "cancel": true})).await;
        assert_eq!((cancelled["status"].clone(), cancelled["cancelled"].clone()), (json!("cancelled"), json!(true)));
        assert_eq!(h.ok(&d, "status", json!({})).await["waitingOn"].as_array().unwrap().len(), 0);

        // B releasing with an empty queue grants nobody; D can claim directly.
        let rel2 = h.ok(&b, "release", json!({"resource": "scene.ts"})).await;
        assert_eq!(rel2["released"], true);
        assert_eq!(rel2["granted"], Value::Null);
        assert_eq!(h.ok(&d, "claim", json!({"resource": "scene.ts"})).await["status"], "claimed");
    }

    // --------------------------------------------------- tenant isolation

    #[tokio::test]
    async fn strict_cross_workspace_isolation() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "shared", &[]);
        let x = h.peer("x", "ws2", "shared", &[]); // same project id, different workspace
        let mut x_rx = x;
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "ws1 secret"})).await, "threadId");
        let mid = s(&h.ok(&a, "messages", json!({"threadId": tid})).await["messages"][0], "id");

        // Reads / writes of a foreign thread fail as unknown.
        for (method, params) in [
            ("join", json!({"threadId": tid})),
            ("messages", json!({"threadId": tid})),
            ("leave", json!({"threadId": tid})),
            ("close", json!({"threadId": tid})),
            ("delete", json!({"threadId": tid, "force": true})),
            ("post", json!({"threadId": tid, "type": "fyi", "body": "intrude"})),
            ("post_file", json!({"threadId": tid, "filename": "f", "mimeType": "x", "dataBase64": "aGVsbG8"})),
        ] {
            let e = h.err(&x_rx, method, params).await;
            assert_eq!(e, format!("unknown thread {tid}"), "{method} must not cross workspaces");
        }
        assert_eq!(h.err(&x_rx, "reply", json!({"messageId": mid, "body": "intrude"})).await, format!("unknown message {mid}"));
        assert_eq!(h.err(&x_rx, "invite", json!({"threadId": tid})).await, format!("unknown thread {tid}"));

        // Listings are workspace-scoped.
        assert_eq!(h.ok(&x_rx, "threads", json!({"projectId": "all", "status": "all"})).await["threads"], json!([]));
        assert_eq!(h.ok(&a, "threads", json!({})).await["threads"].as_array().unwrap().len(), 1);
        let ax = h.ok(&x_rx, "register", json!({"projectId": "shared"})).await;
        assert_eq!(ax["availableProjects"], json!([{"projectId": "shared", "forumChannelId": ""}]));
        let ws1_only = h.peer("onlyws1", "ws1", "secret-project", &[]);
        h.ok(&ws1_only, "register", json!({})).await;
        let ax = h.ok(&x_rx, "status", json!({})).await;
        assert_eq!(ax["availableProjects"], json!([{"projectId": "shared", "forumChannelId": ""}]), "other workspace projects must not leak");
        assert_eq!(ax["workspaceId"], "ws2");

        // Same project id in two workspaces => independent threads, no deliveries across.
        let xt = s(&h.ok(&x_rx, "post", json!({"type": "plan", "body": "ws2 thing"})).await, "threadId");
        assert_ne!(xt, tid);
        assert_eq!(h.count("SELECT COUNT(*) FROM deliveries"), 0);
        assert_eq!(h.ok(&a, "threads", json!({})).await["threads"].as_array().unwrap().len(), 1);

        // Invites never reach other workspaces' sessions, even on the same project.
        let inv = h.ok(&a, "invite", json!({})).await;
        assert_eq!(inv["invites"], json!([]));
        assert!(x_rx.rx.try_recv().is_err());

        // Even a forged cross-workspace membership row receives no fan-out or wait result.
        h.svc.store.lock().execute(
            "INSERT INTO thread_members (thread_id, session_id, joined_at) VALUES (?1, ?2, 1)",
            params![tid, x_rx.conn.session_id],
        ).unwrap();
        h.ok(&a, "post", json!({"threadId": tid, "type": "fyi", "body": "still private"})).await;
        assert_eq!(h.count("SELECT COUNT(*) FROM deliveries"), 0);
        assert!(x_rx.rx.try_recv().is_err());
        assert_eq!(h.ok(&x_rx, "inbox", json!({})).await["messages"], json!([]));

        // Claims are isolated per workspace.
        assert_eq!(h.ok(&a, "claim", json!({"resource": "f", "projectId": "shared"})).await["status"], "claimed");
        assert_eq!(h.ok(&x_rx, "claim", json!({"resource": "f", "projectId": "shared"})).await["status"], "claimed");
        assert_eq!(h.count("SELECT COUNT(*) FROM claims"), 2);

        // Human ingest cannot cross workspaces.
        assert_eq!(h.svc.post_human_message("ws2", &tid, "h", "H", "x").unwrap_err(), format!("unknown thread {tid}"));

        // Original thread untouched.
        let msgs = h.ok(&a, "messages", json!({"threadId": tid})).await;
        let bodies: Vec<&str> = msgs["messages"].as_array().unwrap().iter().map(|m| m["body"].as_str().unwrap()).collect();
        assert_eq!(bodies, vec!["ws1 secret", "still private"]);
    }

    #[tokio::test]
    async fn accept_cannot_cross_workspaces() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        let x = h.peer("x", "ws2", "p", &[]);
        let tid = s(&h.ok(&a, "post", json!({"type": "plan", "body": "t"})).await, "threadId");
        // Forge an invite across workspaces directly in the DB.
        h.svc.store.lock().execute(
            "INSERT INTO invites (invite_id, from_session, to_session, thread_id, note, status, created_at)
             VALUES ('inv_forged', ?1, ?2, ?3, NULL, 'pending', 1)",
            params![a.conn.session_id, x.conn.session_id, tid],
        ).unwrap();
        assert_eq!(h.ok(&x, "status", json!({})).await["pendingInvites"], json!([]));
        assert_eq!(h.err(&x, "accept", json!({"inviteId": "inv_forged"})).await, "unknown invite inv_forged");
        assert_eq!(h.err(&x, "decline", json!({"inviteId": "inv_forged"})).await, "unknown invite inv_forged");
    }

    #[tokio::test]
    async fn unknown_method_is_rejected() {
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        assert_eq!(h.err(&a, "bogus", json!({})).await, "method bogus is not implemented yet");
        // Non-object params are treated as empty.
        assert_eq!(h.err(&a, "post", json!("nope")).await, "invalid type: undefined (type must be a valid board message type)");
    }

    #[tokio::test]
    async fn all_20_methods_are_dispatched() {
        // Every method in RPC_METHODS must be handled (never "not implemented").
        let h = Harness::new();
        let a = h.peer("a", "ws1", "p", &[]);
        for method in crate::wire::RPC_METHODS {
            if method == "wait" {
                continue; // covered by the timing tests
            }
            if let Err(e) = h.rpc(&a, method, json!({})).await {
                assert!(!e.contains("not implemented"), "{method}: {e}");
            }
        }
        assert_eq!(crate::wire::RPC_METHODS.len(), 20);
    }
}
