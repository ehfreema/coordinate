//! Wire protocol: constants, envelope helpers, and WebSocket frames.
//!
//! Byte-compatible with `@t3-board/shared` (`wire.ts`, `envelope.ts`, `protocol.ts`):
//! every JSON field is camelCase and every constant string is identical.

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MIN_PROTOCOL_VERSION: u32 = 1;
pub const ENVELOPE_VERSION: u32 = 1;
pub const BOARD_SERVER_VERSION: &str = "0.1.0-rs";

pub const MESSAGE_TYPES: [&str; 10] = [
    "question", "plan", "handoff", "claim", "decision", "feedback", "update", "blocker", "fyi",
    "human",
];

pub const RPC_METHODS: [&str; 20] = [
    "register", "post", "post_file", "reply", "wait", "inbox", "ack", "status", "threads",
    "messages", "join", "leave", "close", "delete", "invite", "accept", "decline", "claim",
    "release", "timeline",
];

pub const NEXT_MESSAGE: &str = "Act on this, post an update, board_ack it, then call board_wait again.";
pub const NEXT_TIMEOUT: &str = "No messages yet. Call board_wait again to keep listening.";
pub const NEXT_STOPPED: &str = "Listening ended. Post a short summary and link any PR/commit, then finish.";

/// Frame-level error codes used by the link server.
pub mod codes {
    pub const BAD_FRAME: &str = "BAD_FRAME";
    pub const EXPECTED_HELLO: &str = "EXPECTED_HELLO";
    pub const HELLO_TIMEOUT: &str = "HELLO_TIMEOUT";
    pub const UPDATE_REQUIRED: &str = "UPDATE_REQUIRED";
    pub const UNKNOWN_METHOD: &str = "UNKNOWN_METHOD";
    pub const RPC_FAILED: &str = "RPC_FAILED";
    /// The peer's owner lost access to the GitHub repository behind its workspace.
    pub const ACCESS_REVOKED: &str = "ACCESS_REVOKED";
    /// The workspace room budget (rolling agent-message cap) is exhausted.
    pub const ROOM_BUDGET: &str = "ROOM_BUDGET";
    /// The thread is paused as a runaway until a human resumes it.
    pub const THREAD_PAUSED: &str = "THREAD_PAUSED";
}

pub fn is_message_type(value: &str) -> bool {
    MESSAGE_TYPES.contains(&value)
}

pub fn is_rpc_method(value: &str) -> bool {
    RPC_METHODS.contains(&value)
}

/// Empty / missing `to` means `all`.
pub fn normalize_to(to: Option<&str>) -> String {
    match to {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => "all".to_string(),
    }
}

pub fn is_valid_to(to: &str) -> bool {
    if to.is_empty() || to.chars().any(char::is_whitespace) {
        return false;
    }
    if to == "all" {
        return true;
    }
    if let Some(role) = to.strip_prefix("role:") {
        return !role.is_empty();
    }
    true
}

/// Addressing filter: `all`, a specific instance, or `role:<name>`.
pub fn addressed_to(to: &str, instance_id: &str, roles: &[String]) -> bool {
    if to == "all" || to == instance_id {
        return true;
    }
    match to.strip_prefix("role:") {
        Some(role) => roles.iter().any(|r| r == role),
        None => false,
    }
}

// ---------------------------------------------------------------- frames

/// Frames sent by a client. `Unknown` swallows frames with an unrecognised `type`
/// (the TypeScript server ignores them after the handshake).
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum ClientFrame {
    Hello {
        protocol_version: u32,
        #[serde(default)]
        client_version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        head_commit: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        roles: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness: Option<String>,
    },
    Rpc {
        id: String,
        method: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        params: Option<Value>,
    },
    Ping,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct RpcError {
    pub code: String,
    pub message: String,
}

/// Frames sent by the server.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum ServerFrame {
    Welcome {
        protocol_version: u32,
        instance_id: String,
        session_id: String,
        project_id: Option<String>,
        server_version: String,
    },
    RpcResult {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<RpcError>,
    },
    Push {
        event: String,
        payload: Value,
    },
    Error {
        code: String,
        message: String,
    },
    Pong,
}

impl ServerFrame {
    pub fn error(code: &str, message: impl Into<String>) -> Self {
        ServerFrame::Error { code: code.to_string(), message: message.into() }
    }

    pub fn rpc_ok(id: impl Into<String>, result: Value) -> Self {
        ServerFrame::RpcResult { id: id.into(), result: Some(result), error: None }
    }

    pub fn rpc_err(id: impl Into<String>, code: &str, message: impl Into<String>) -> Self {
        ServerFrame::RpcResult {
            id: id.into(),
            result: None,
            error: Some(RpcError { code: code.to_string(), message: message.into() }),
        }
    }

    pub fn push(event: &str, payload: Value) -> Self {
        ServerFrame::Push { event: event.to_string(), payload }
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("server frame serializes")
    }
}

/// Parses a client frame. Any malformed input (bad JSON, non-object, missing `type`) is `"invalid frame"`.
pub fn parse_client_frame(raw: &str) -> Result<ClientFrame, String> {
    let value: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    match value.get("type") {
        Some(Value::String(_)) => {}
        _ => return Err("invalid frame".to_string()),
    }
    serde_json::from_value(value).map_err(|e| format!("invalid frame: {e}"))
}

/// JavaScript-style `String(value)` for error messages that must match the TypeScript server.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| match v {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn constants_match_typescript() {
        assert_eq!(PROTOCOL_VERSION, 1);
        assert_eq!(MIN_PROTOCOL_VERSION, 1);
        assert_eq!(ENVELOPE_VERSION, 1);
        assert_eq!(BOARD_SERVER_VERSION, "0.1.0-rs");
        assert_eq!(
            MESSAGE_TYPES,
            ["question", "plan", "handoff", "claim", "decision", "feedback", "update", "blocker", "fyi", "human"]
        );
        assert_eq!(RPC_METHODS.len(), 20);
        // Agents must not unpause their own runaway thread: resume is only
        // via a human post or the authenticated HTTP resume endpoint.
        assert!(!is_rpc_method("resume_thread"));
        assert_eq!(codes::ROOM_BUDGET, "ROOM_BUDGET");
        assert_eq!(codes::THREAD_PAUSED, "THREAD_PAUSED");
        assert_eq!(NEXT_MESSAGE, "Act on this, post an update, board_ack it, then call board_wait again.");
        assert_eq!(NEXT_TIMEOUT, "No messages yet. Call board_wait again to keep listening.");
        assert_eq!(NEXT_STOPPED, "Listening ended. Post a short summary and link any PR/commit, then finish.");
    }

    #[test]
    fn message_type_checks() {
        for t in MESSAGE_TYPES {
            assert!(is_message_type(t));
        }
        assert!(!is_message_type("Question"));
        assert!(!is_message_type(""));
        assert!(!is_message_type("chat"));
    }

    #[test]
    fn to_normalization_and_validation() {
        assert_eq!(normalize_to(None), "all");
        assert_eq!(normalize_to(Some("")), "all");
        assert_eq!(normalize_to(Some("inst_1")), "inst_1");
        assert!(is_valid_to("all"));
        assert!(is_valid_to("inst_abc"));
        assert!(is_valid_to("role:reviewer"));
        assert!(!is_valid_to("role:"));
        assert!(!is_valid_to(""));
        assert!(!is_valid_to("has space"));
        assert!(!is_valid_to("tab\there"));
    }

    #[test]
    fn addressing() {
        let roles = vec!["reviewer".to_string()];
        assert!(addressed_to("all", "i1", &roles));
        assert!(addressed_to("i1", "i1", &roles));
        assert!(!addressed_to("i2", "i1", &roles));
        assert!(addressed_to("role:reviewer", "i1", &roles));
        assert!(!addressed_to("role:other", "i1", &roles));
        assert!(!addressed_to("role:reviewer", "i1", &[]));
    }

    #[test]
    fn parses_hello_rpc_ping() {
        let hello = parse_client_frame(
            r#"{"type":"hello","protocolVersion":1,"clientVersion":"0.1.0","projectId":"p","branch":"main","headCommit":"abc","workspacePath":"/w","roles":["a"]}"#,
        )
        .unwrap();
        match hello {
            ClientFrame::Hello { protocol_version, project_id, branch, head_commit, workspace_path, roles, client_version, harness } => {
                assert_eq!(harness, None);
                assert_eq!(protocol_version, 1);
                assert_eq!(client_version, "0.1.0");
                assert_eq!(project_id.as_deref(), Some("p"));
                assert_eq!(branch.as_deref(), Some("main"));
                assert_eq!(head_commit.as_deref(), Some("abc"));
                assert_eq!(workspace_path.as_deref(), Some("/w"));
                assert_eq!(roles, Some(vec![json!("a")]));
            }
            other => panic!("unexpected {other:?}"),
        }
        let minimal = parse_client_frame(r#"{"type":"hello","protocolVersion":1,"clientVersion":"x"}"#).unwrap();
        assert!(matches!(minimal, ClientFrame::Hello { project_id: None, roles: None, .. }));

        let rpc = parse_client_frame(r#"{"type":"rpc","id":"1","method":"post","params":{"body":"x"}}"#).unwrap();
        assert_eq!(
            rpc,
            ClientFrame::Rpc { id: "1".into(), method: "post".into(), params: Some(json!({"body":"x"})) }
        );
        let no_params = parse_client_frame(r#"{"type":"rpc","id":"2","method":"status"}"#).unwrap();
        assert_eq!(no_params, ClientFrame::Rpc { id: "2".into(), method: "status".into(), params: None });

        assert_eq!(parse_client_frame(r#"{"type":"ping"}"#).unwrap(), ClientFrame::Ping);
        assert_eq!(parse_client_frame(r#"{"type":"future_thing"}"#).unwrap(), ClientFrame::Unknown);
    }

    #[test]
    fn rejects_invalid_frames() {
        assert!(parse_client_frame("not json").is_err());
        assert!(parse_client_frame("null").is_err());
        assert!(parse_client_frame("[]").is_err());
        assert_eq!(parse_client_frame("{}").unwrap_err(), "invalid frame");
        assert_eq!(parse_client_frame(r#"{"type":1}"#).unwrap_err(), "invalid frame");
        assert!(parse_client_frame(r#"{"type":"rpc","method":"post"}"#).is_err());
    }

    #[test]
    fn server_frames_serialize_like_typescript() {
        let welcome = ServerFrame::Welcome {
            protocol_version: 1,
            instance_id: "inst_1".into(),
            session_id: "ses_1".into(),
            project_id: None,
            server_version: BOARD_SERVER_VERSION.into(),
        };
        assert_eq!(
            serde_json::to_value(&welcome).unwrap(),
            json!({"type":"welcome","protocolVersion":1,"instanceId":"inst_1","sessionId":"ses_1","projectId":null,"serverVersion":"0.1.0-rs"})
        );

        assert_eq!(
            serde_json::to_value(ServerFrame::rpc_ok("7", json!({"ok":true}))).unwrap(),
            json!({"type":"rpc_result","id":"7","result":{"ok":true}})
        );
        assert_eq!(
            serde_json::to_value(ServerFrame::rpc_err("7", codes::RPC_FAILED, "boom")).unwrap(),
            json!({"type":"rpc_result","id":"7","error":{"code":"RPC_FAILED","message":"boom"}})
        );
        assert_eq!(
            serde_json::to_value(ServerFrame::push("message", json!({"id":"m"}))).unwrap(),
            json!({"type":"push","event":"message","payload":{"id":"m"}})
        );
        assert_eq!(
            serde_json::to_value(ServerFrame::error(codes::BAD_FRAME, "Could not parse frame")).unwrap(),
            json!({"type":"error","code":"BAD_FRAME","message":"Could not parse frame"})
        );
        assert_eq!(serde_json::to_value(ServerFrame::Pong).unwrap(), json!({"type":"pong"}));
    }

    #[test]
    fn server_frames_round_trip() {
        let frames = vec![
            ServerFrame::Pong,
            ServerFrame::rpc_ok("1", json!(null)),
            ServerFrame::push("stopped", json!({"reason":"idle"})),
            ServerFrame::error("X", "y"),
        ];
        for f in frames {
            let back: ServerFrame = serde_json::from_str(&f.to_json()).unwrap();
            // `result: null` collapses to None through Option<Value>; compare via JSON for that case.
            assert_eq!(serde_json::to_value(&back).unwrap()["type"], serde_json::to_value(&f).unwrap()["type"]);
        }
    }

    #[test]
    fn js_string_matches_javascript() {
        assert_eq!(js_string(None), "undefined");
        assert_eq!(js_string(Some(&json!(null))), "null");
        assert_eq!(js_string(Some(&json!("x"))), "x");
        assert_eq!(js_string(Some(&json!(2))), "2");
        assert_eq!(js_string(Some(&json!(true))), "true");
        assert_eq!(js_string(Some(&json!({"a":1}))), "[object Object]");
        assert_eq!(js_string(Some(&json!([1, "b"]))), "1,b");
    }
}
