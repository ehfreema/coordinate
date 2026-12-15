//! `GET /link` — the authenticated WebSocket endpoint (wire-compatible with `@t3-board/client`).

use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream::SplitStream;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;
use uuid::Uuid;

use crate::auth::{hash_secret, verify_secret};
use crate::board::PeerConn;
use crate::http::{client_ip, AppState, MaybeAddr};
use crate::store::PeerRow;
use crate::wire::{
    codes, is_rpc_method, parse_client_frame, ClientFrame, ServerFrame, BOARD_SERVER_VERSION,
    MIN_PROTOCOL_VERSION, PROTOCOL_VERSION,
};

pub const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_MESSAGE_BYTES: usize = 25 * 1024 * 1024;

fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|s| !s.is_empty())
}

pub async fn ws_handler(
    State(state): State<Arc<AppState>>,
    MaybeAddr(addr): MaybeAddr,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let ip = client_ip(&state.config, &headers, addr);

    if state.ws_rate_limiter.is_limited(&ip) {
        state.store.audit("unknown", "link:rate-limited", Some(&ip));
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }

    let peer = bearer_token(&headers).and_then(|secret| {
        let peer = state.store.find_peer_by_secret_hash(&hash_secret(secret)).ok().flatten()?;
        (peer.revoked_at.is_none() && verify_secret(secret, &peer.secret_hash)).then_some(peer)
    });
    let Some(peer) = peer else {
        state.ws_rate_limiter.record_failure(&ip);
        state.store.audit("unknown", "link:auth-failed", Some(&ip));
        return StatusCode::UNAUTHORIZED.into_response();
    };
    state.ws_rate_limiter.reset(&ip);

    match upgrade {
        Ok(ws) => ws
            .max_message_size(MAX_MESSAGE_BYTES)
            .max_frame_size(MAX_MESSAGE_BYTES)
            .on_upgrade(move |socket| run_socket(state, socket, peer)),
        Err(rejection) => rejection.into_response(),
    }
}

/// Next text payload from the socket; `None` once the peer closed or the stream errored.
async fn next_text(stream: &mut SplitStream<WebSocket>) -> Option<String> {
    loop {
        match stream.next().await? {
            Ok(Message::Text(t)) => return Some(t.as_str().to_string()),
            Ok(Message::Binary(b)) => return Some(String::from_utf8_lossy(&b).into_owned()),
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) => continue,
            Ok(Message::Close(_)) | Err(_) => return None,
        }
    }
}

async fn run_socket(state: Arc<AppState>, socket: WebSocket, peer: PeerRow) {
    let (mut sink, mut stream) = socket.split();

    macro_rules! send_and_close {
        ($frame:expr) => {{
            let _ = sink.send(Message::Text($frame.to_json().into())).await;
            let _ = sink.send(Message::Close(None)).await;
            let _ = sink.close().await;
            return;
        }};
    }

    // ---- handshake: the first frame must be a supported `hello` within HELLO_TIMEOUT.
    let deadline = Instant::now() + HELLO_TIMEOUT;
    let hello = loop {
        let next = match tokio::time::timeout_at(deadline, next_text(&mut stream)).await {
            Err(_) => send_and_close!(ServerFrame::error(codes::HELLO_TIMEOUT, "No hello received")),
            Ok(None) => return,
            Ok(Some(text)) => text,
        };
        match parse_client_frame(&next) {
            Err(_) => {
                let _ = sink
                    .send(Message::Text(ServerFrame::error(codes::BAD_FRAME, "Could not parse frame").to_json().into()))
                    .await;
            }
            Ok(hello @ ClientFrame::Hello { .. }) => break hello,
            Ok(_) => send_and_close!(ServerFrame::error(codes::EXPECTED_HELLO, "First frame must be hello")),
        }
    };
    let ClientFrame::Hello { protocol_version, project_id, branch, head_commit, roles, harness, .. } = hello else {
        return;
    };
    if !(MIN_PROTOCOL_VERSION..=PROTOCOL_VERSION).contains(&protocol_version) {
        send_and_close!(ServerFrame::error(
            codes::UPDATE_REQUIRED,
            format!(
                "Protocol {protocol_version} is not supported (server speaks {PROTOCOL_VERSION}). Update your client."
            ),
        ));
    }

    // ---- GitHub workspaces: the peer's owner must still have access to the repository.
    if !crate::github_app::authorize_peer(&state, &peer).await {
        send_and_close!(ServerFrame::error(codes::ACCESS_REVOKED, "Repository access revoked"));
    }

    // ---- session setup
    let session_id = format!("ses_{}", Uuid::new_v4());
    let (tx, mut rx) = mpsc::unbounded_channel::<ServerFrame>();
    let roles: Vec<String> = roles
        .unwrap_or_default()
        .into_iter()
        .filter_map(|r| r.as_str().map(str::to_string))
        .collect();
    let conn = Arc::new(PeerConn::new(
        peer.instance_id.clone(),
        session_id.clone(),
        peer.workspace_id.clone(),
        project_id.clone(),
        branch,
        head_commit,
        roles,
        tx,
    ));
    if let Some(h) = harness.filter(|h| !h.trim().is_empty()) {
        *conn.harness.write().unwrap_or_else(|e| e.into_inner()) = Some(h.trim().to_string());
    }

    let mut writer = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if sink.send(Message::Text(frame.to_json().into())).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    conn.send(ServerFrame::Welcome {
        protocol_version: PROTOCOL_VERSION,
        instance_id: peer.instance_id.clone(),
        session_id: session_id.clone(),
        project_id,
        server_version: BOARD_SERVER_VERSION.to_string(),
    });
    state.store.audit(&peer.display_name, "link:connected", Some(&format!("session {session_id}")));
    state.board.on_connect(&conn);
    // Revoked between authentication and registration: the kick above would have missed this socket.
    if state.store.get_peer(&peer.instance_id).ok().flatten().is_none_or(|p| p.revoked_at.is_some()) {
        conn.send(ServerFrame::error(codes::ACCESS_REVOKED, "Repository access revoked"));
        conn.kill.notify_one();
    }

    // ---- message loop. RPCs run in their own tasks so a long `wait` never blocks the socket.
    let mut rpcs: JoinSet<()> = JoinSet::new();
    let mut killed = false;
    loop {
        tokio::select! {
            _ = conn.kill.notified() => {
                killed = true;
                break;
            }
            msg = next_text(&mut stream) => {
                let Some(text) = msg else { break };
                match parse_client_frame(&text) {
                    Err(_) => conn.send(ServerFrame::error(codes::BAD_FRAME, "Could not parse frame")),
                    Ok(ClientFrame::Ping) => conn.send(ServerFrame::Pong),
                    Ok(ClientFrame::Rpc { id, method, params }) => {
                        if !is_rpc_method(&method) {
                            conn.send(ServerFrame::rpc_err(
                                id,
                                codes::UNKNOWN_METHOD,
                                format!("Unknown method {method}"),
                            ));
                            continue;
                        }
                        let board = state.board.clone();
                        let conn = conn.clone();
                        rpcs.spawn(async move {
                            let params = params.unwrap_or(Value::Null);
                            let frame = match board.handle_rpc(&conn, &method, params).await {
                                Ok(result) => ServerFrame::rpc_ok(id, result),
                                Err(e) => ServerFrame::rpc_err(id, e.code.unwrap_or(codes::RPC_FAILED), e.message),
                            };
                            conn.send(frame);
                        });
                    }
                    // A repeated hello or an unknown frame type is ignored after the handshake.
                    Ok(ClientFrame::Hello { .. }) | Ok(ClientFrame::Unknown) => {}
                }
            }
            Some(_) = rpcs.join_next(), if !rpcs.is_empty() => {}
        }
    }

    // ---- teardown
    rpcs.shutdown().await;
    state.board.on_disconnect(&conn);
    state.store.audit(&peer.display_name, "link:disconnected", Some(&format!("session {session_id}")));
    drop(conn);
    if killed {
        // Let the queued error frame out before the socket goes away.
        let _ = tokio::time::timeout(Duration::from_millis(500), &mut writer).await;
    }
    writer.abort();
}
