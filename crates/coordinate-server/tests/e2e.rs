//! End-to-end tests: a real Axum server on `127.0.0.1:0`, real HTTP and WebSocket clients,
//! and (for OAuth) a local mock GitHub / Google / Discord provider.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Form, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coordinate_server::auth::hash_secret;
use coordinate_server::board::BoardService;
use coordinate_server::config::ServerConfig;
use coordinate_server::http::{build_router, AppState};
use coordinate_server::store::{NewOAuthSession, Store};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

// ------------------------------------------------------------------ harness

struct TestServer {
    addr: SocketAddr,
    state: Arc<AppState>,
}

impl TestServer {
    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }
}

async fn serve(app: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
    });
    addr
}

async fn start_custom(configure: impl FnOnce(&mut ServerConfig), tweak: impl FnOnce(&mut AppState)) -> TestServer {
    let mut config = ServerConfig::for_tests();
    config.public_relay = true;
    configure(&mut config);
    let store = Arc::new(Store::open_in_memory().unwrap());
    let board = Arc::new(BoardService::new(config.clone(), store.clone()));
    let mut state = AppState::new(config, store, board);
    tweak(&mut state);
    let state = Arc::new(state);
    let addr = serve(build_router(state.clone())).await;
    TestServer { addr, state }
}

async fn start_with(configure: impl FnOnce(&mut ServerConfig), discord_api_base: Option<String>) -> TestServer {
    start_custom(configure, |state| {
        if let Some(base) = discord_api_base {
            state.discord_api_base = base;
        }
    })
    .await
}

async fn start() -> TestServer {
    start_with(|_| {}, None).await
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

async fn create_workspace(srv: &TestServer, name: &str, agent: &str) -> Value {
    let res = http()
        .post(srv.url("/api/workspaces"))
        .json(&json!({"name": name, "displayName": agent}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    assert_eq!(res.headers()["cache-control"], "no-store");
    res.json().await.unwrap()
}

async fn join_workspace(srv: &TestServer, invite: &str, agent: &str) -> Value {
    let res = http()
        .post(srv.url("/api/workspaces/join"))
        .json(&json!({"inviteCode": invite, "displayName": agent}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    assert_eq!(res.headers()["cache-control"], "no-store");
    res.json().await.unwrap()
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Peer {
    ws: Socket,
    pushes: VecDeque<Value>,
    next_id: u64,
}

impl Peer {
    async fn try_connect(addr: SocketAddr, secret: &str) -> Result<Peer, tokio_tungstenite::tungstenite::Error> {
        let mut req = format!("ws://{addr}/link").into_client_request().unwrap();
        req.headers_mut().insert("authorization", format!("Bearer {secret}").parse().unwrap());
        let (ws, _) = connect_async(req).await?;
        Ok(Peer { ws, pushes: VecDeque::new(), next_id: 0 })
    }

    async fn connect(addr: SocketAddr, secret: &str) -> Peer {
        Peer::try_connect(addr, secret).await.expect("websocket connects")
    }

    async fn send(&mut self, frame: Value) {
        self.ws.send(Message::Text(frame.to_string().into())).await.unwrap();
    }

    /// Next JSON text frame, or `None` on close / timeout.
    async fn recv_opt(&mut self, timeout: Duration) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let msg = tokio::time::timeout_at(deadline, self.ws.next()).await.ok()??;
            match msg {
                Ok(Message::Text(t)) => return Some(serde_json::from_str(t.as_str()).unwrap()),
                Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Binary(_)) | Ok(Message::Frame(_)) => {}
                Ok(Message::Close(_)) | Err(_) => return None,
            }
        }
    }

    async fn recv(&mut self) -> Value {
        self.recv_opt(Duration::from_secs(5)).await.expect("expected a frame")
    }

    async fn hello(&mut self, project: &str, roles: &[&str]) -> Value {
        self.send(json!({
            "type": "hello",
            "protocolVersion": 1,
            "clientVersion": "e2e",
            "projectId": project,
            "branch": "main",
            "roles": roles,
        }))
        .await;
        let welcome = self.recv().await;
        assert_eq!(welcome["type"], "welcome", "{welcome}");
        welcome
    }

    /// Sends an RPC and waits for its result; `push` frames that arrive meanwhile are queued.
    async fn rpc(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.next_id += 1;
        let id = format!("rpc-{}", self.next_id);
        self.send(json!({"type": "rpc", "id": id, "method": method, "params": params})).await;
        loop {
            let frame = self.recv().await;
            match frame["type"].as_str().unwrap() {
                "rpc_result" if frame["id"] == id => {
                    return match frame.get("error") {
                        Some(err) if !err.is_null() => Err(format!("{}: {}", err["code"], err["message"])),
                        _ => Ok(frame["result"].clone()),
                    };
                }
                "push" => self.pushes.push_back(frame),
                other => panic!("unexpected frame {other}: {frame}"),
            }
        }
    }

    async fn ok(&mut self, method: &str, params: Value) -> Value {
        self.rpc(method, params).await.unwrap_or_else(|e| panic!("{method} failed: {e}"))
    }

    async fn push(&mut self, event: &str) -> Value {
        if let Some(i) = self.pushes.iter().position(|p| p["event"] == event) {
            return self.pushes.remove(i).unwrap();
        }
        loop {
            let frame = self.recv().await;
            if frame["type"] == "push" {
                if frame["event"] == event {
                    return frame;
                }
                self.pushes.push_back(frame);
            } else {
                panic!("unexpected frame while waiting for push: {frame}");
            }
        }
    }
}

// ------------------------------------------------------------------- tests

#[tokio::test]
async fn health_reports_rust_engine() {
    let srv = start().await;
    let res = http().get(srv.url("/health")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let body: Value = res.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["engine"], "rust");
    assert_eq!(body["mode"], "standalone");
    assert_eq!(body["publicRelay"], true);
    assert_eq!(body["oauthEnabled"], false);
    assert_eq!(body["discord"], false);
}

#[tokio::test]
async fn relay_page_is_hardened() {
    let srv = start().await;
    for path in ["/", "/index.html"] {
        let res = http().get(srv.url(path)).send().await.unwrap();
        assert_eq!(res.status(), 200);
        let h = res.headers().clone();
        assert_eq!(h["content-type"], "text/html; charset=utf-8");
        assert_eq!(h["x-frame-options"], "DENY");
        assert_eq!(h["x-content-type-options"], "nosniff");
        assert_eq!(h["referrer-policy"], "no-referrer");
        let csp = h["content-security-policy"].to_str().unwrap();
        assert!(csp.contains("default-src 'none'"), "{csp}");
        assert!(csp.contains("connect-src 'self'"), "{csp}");
        assert!(csp.contains("form-action 'self'"), "{csp}");
        let img = csp.split(';').map(str::trim).find(|d| d.starts_with("img-src")).expect("img-src directive");
        assert_eq!(
            img,
            "img-src 'self' data: https://avatars.githubusercontent.com https://*.googleusercontent.com https://cdn.discordapp.com"
        );
        assert!(res.text().await.unwrap().contains("Coordinate Public Relay"));
    }
    let head = http().head(srv.url("/")).send().await.unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["x-frame-options"], "DENY");
}

#[tokio::test]
async fn relay_is_disabled_without_public_relay() {
    let srv = start_with(|c| c.public_relay = false, None).await;
    assert_eq!(http().get(srv.url("/")).send().await.unwrap().status(), 404);
    let res = http()
        .post(srv.url("/api/workspaces"))
        .json(&json!({"name": "x", "displayName": "y"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 404);
    let health: Value = http().get(srv.url("/health")).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["publicRelay"], false);
}

#[tokio::test]
async fn install_script_is_served_by_public_relay() {
    let srv = start().await;
    let res = http().get(srv.url("/install.sh")).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let h = res.headers().clone();
    assert_eq!(h["content-type"], "text/x-shellscript; charset=utf-8");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert_eq!(h["cache-control"], "public, max-age=300");
    let body = res.text().await.unwrap();
    assert!(body.starts_with("#!/usr/bin/env sh"), "{body}");
    assert!(body.contains("install-client.sh"));
    let head = http().head(srv.url("/install.sh")).send().await.unwrap();
    assert_eq!(head.status(), 200);
    assert_eq!(head.headers()["content-type"], "text/x-shellscript; charset=utf-8");

    let off = start_with(|c| c.public_relay = false, None).await;
    assert_eq!(http().get(off.url("/install.sh")).send().await.unwrap().status(), 404);
}

#[tokio::test]
async fn relay_page_has_install_command_and_invite_links_without_html_sinks() {
    let srv = start().await;
    let html = http().get(srv.url("/")).send().await.unwrap().text().await.unwrap();
    assert!(html.contains("#join="), "invite hash handling missing");
    assert!(html.contains("install.sh"), "install command missing");
    assert!(html.contains("How Coordinate works"), "landing diagram heading missing");
    assert!(html.contains("Shared room"), "landing diagram room label missing");
    assert!(!html.contains("Discord · optional"), "Discord pill should not be on the landing diagram");
    for sink in ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"] {
        assert!(!html.contains(sink), "relay.html must not use {sink}");
    }
}

#[tokio::test]
async fn relay_api_validation() {
    let srv = start().await;
    let post = |path: &'static str, body: Value| {
        let url = srv.url(path);
        async move { http().post(url).json(&body).send().await.unwrap() }
    };

    assert_eq!(post("/api/workspaces", json!({"name": "", "displayName": "a"})).await.status(), 400);
    assert_eq!(post("/api/workspaces", json!({"name": "x"})).await.status(), 400);
    assert_eq!(post("/api/workspaces", json!({"name": "x".repeat(65), "displayName": "a"})).await.status(), 400);
    assert_eq!(post("/api/workspaces", json!({"name": "bad\u{7}name", "displayName": "a"})).await.status(), 400);
    assert_eq!(post("/api/workspaces", json!([1, 2])).await.status(), 400);
    let res = post("/api/workspaces", json!({"name": "x", "displayName": ""})).await;
    assert_eq!(res.status(), 400);
    assert!(res.json::<Value>().await.unwrap()["error"].as_str().unwrap().contains("Agent name"));

    assert_eq!(post("/api/workspaces/join", json!({"inviteCode": "join_nope", "displayName": "b"})).await.status(), 401);
    assert_eq!(post("/api/workspaces/join", json!({"inviteCode": "", "displayName": "b"})).await.status(), 400);

    // Body limit: 16 KiB.
    let huge = http()
        .post(srv.url("/api/workspaces"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"name":"{}","displayName":"a"}}"#, "x".repeat(20 * 1024)))
        .send()
        .await
        .unwrap();
    assert_eq!(huge.status(), 413);

    // Minting needs a signed-in owner.
    assert_eq!(post("/api/workspaces/ws_x/peers", json!({"displayName": "a"})).await.status(), 401);
}

#[tokio::test]
async fn relay_create_is_rate_limited_per_ip() {
    let srv = start_with(|c| c.trust_proxy = true, None).await;
    let client = http();
    let mut statuses = Vec::new();
    for _ in 0..21 {
        let res = client
            .post(srv.url("/api/workspaces"))
            .header("x-forwarded-for", "203.0.113.7, 10.0.0.1")
            .json(&json!({"name": "w", "displayName": "a"}))
            .send()
            .await
            .unwrap();
        statuses.push(res.status().as_u16());
    }
    assert!(statuses[..20].iter().all(|s| *s == 201), "{statuses:?}");
    assert_eq!(statuses[20], 429);

    // Another IP is unaffected.
    let res = client
        .post(srv.url("/api/workspaces"))
        .header("x-forwarded-for", "203.0.113.8")
        .json(&json!({"name": "w", "displayName": "a"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
}

#[tokio::test]
async fn full_board_flow_over_websocket() {
    let srv = start().await;
    let created = create_workspace(&srv, "Acme", "Alice's agent").await;
    assert!(created["workspaceId"].as_str().unwrap().starts_with("ws_"));
    assert!(created["inviteCode"].as_str().unwrap().starts_with("join_"));
    assert!(created["instanceId"].as_str().unwrap().starts_with("inst_"));
    assert_eq!(created["name"], "Acme");
    assert_eq!(created["serverUrl"], format!("ws://{}/link", srv.addr));

    // Only hashes are stored.
    let secret_a = created["peerSecret"].as_str().unwrap();
    let invite = created["inviteCode"].as_str().unwrap();
    let all_peers = srv.state.store.list_peers().unwrap();
    assert!(all_peers.iter().all(|p| p.secret_hash != secret_a));
    let ws_row = srv.state.store.get_workspace(created["workspaceId"].as_str().unwrap()).unwrap().unwrap();
    assert_ne!(ws_row.invite_code_hash, invite);
    assert_eq!(ws_row.owner_discord_id, None);

    let joined = join_workspace(&srv, invite, "Bob's agent").await;
    assert_eq!(joined["workspaceId"], created["workspaceId"]);
    assert_eq!(joined["name"], "Acme");
    assert!(joined.get("inviteCode").is_none());
    let secret_b = joined["peerSecret"].as_str().unwrap();

    let mut a = Peer::connect(srv.addr, secret_a).await;
    let mut b = Peer::connect(srv.addr, secret_b).await;
    let welcome_a = a.hello("proj", &[]).await;
    let welcome_b = b.hello("proj", &["reviewer"]).await;
    assert_eq!(welcome_a["instanceId"], created["instanceId"]);
    assert_eq!(welcome_a["protocolVersion"], 1);
    assert_eq!(welcome_a["projectId"], "proj");
    assert_eq!(welcome_a["serverVersion"], "0.1.0-rs");
    assert!(welcome_a["sessionId"].as_str().unwrap().starts_with("ses_"));
    assert_eq!(welcome_b["instanceId"], joined["instanceId"]);

    // A posts and creates a thread; B discovers and joins it.
    let posted = a.ok("post", json!({"type": "plan", "body": "Refactor the parser", "title": "Parser"})).await;
    let thread_id = posted["threadId"].as_str().unwrap().to_string();
    let first_message = posted["messageId"].as_str().unwrap().to_string();

    let listed = b.ok("threads", json!({})).await;
    assert_eq!(listed["threads"].as_array().unwrap().len(), 1);
    assert_eq!(listed["threads"][0]["threadId"], thread_id.as_str());
    assert_eq!(listed["threads"][0]["title"], "Parser");
    b.ok("join", json!({"threadId": thread_id})).await;

    // Real-time push: B receives A's next post immediately, no polling.
    let started = std::time::Instant::now();
    let second = a
        .ok("post", json!({"threadId": thread_id, "type": "question", "body": "Which module first?", "to": "all"}))
        .await;
    let push = b.push("message").await;
    assert!(started.elapsed() < Duration::from_secs(2), "push took {:?}", started.elapsed());
    assert_eq!(push["type"], "push");
    assert_eq!(push["payload"]["id"], second["messageId"]);
    assert_eq!(push["payload"]["body"], "Which module first?");
    assert_eq!(push["payload"]["threadId"], thread_id.as_str());
    assert_eq!(push["payload"]["from"]["instanceId"], created["instanceId"]);
    assert_eq!(push["payload"]["type"], "question");

    // B replies; A gets it pushed.
    let reply = b
        .ok("reply", json!({"messageId": second["messageId"], "type": "update", "body": "Start with the lexer"}))
        .await;
    let push = a.push("message").await;
    assert_eq!(push["payload"]["id"], reply["messageId"]);
    assert_eq!(push["payload"]["replyTo"], second["messageId"]);
    b.ok("ack", json!({"messageId": second["messageId"]})).await;

    // History.
    let history = a.ok("messages", json!({"threadId": thread_id})).await;
    let bodies: Vec<&str> =
        history["messages"].as_array().unwrap().iter().map(|m| m["body"].as_str().unwrap()).collect();
    assert_eq!(bodies, ["Refactor the parser", "Which module first?", "Start with the lexer"]);
    assert_eq!(history["messages"][0]["id"], first_message.as_str());
    assert_eq!(history["title"], "Parser");

    // Claims: exclusive until released.
    let claim = a.ok("claim", json!({"resource": "src/lexer.rs"})).await;
    assert_eq!(claim["status"], "claimed");
    let held = b.ok("claim", json!({"resource": "src/lexer.rs"})).await;
    assert_eq!(held["status"], "queued");
    assert_eq!(held["position"], 1);
    assert_eq!(held["instanceId"], created["instanceId"]);
    // Release grants the queued waiter (B) automatically.
    let rel = a.ok("release", json!({"resource": "src/lexer.rs"})).await;
    assert_eq!(rel["released"], true);
    assert!(rel["granted"].is_object());
    assert_eq!(b.ok("claim", json!({"resource": "src/lexer.rs"})).await["status"], "claimed");

    // Status, close, delete.
    let status = a.ok("status", json!({})).await;
    assert!(status.is_object());
    let closed = a.ok("close", json!({"threadId": thread_id})).await;
    assert_eq!(closed["status"], "closed");
    assert!(a.ok("threads", json!({})).await["threads"].as_array().unwrap().is_empty());
    let deleted = a.ok("delete", json!({"threadId": thread_id, "force": true})).await;
    assert_eq!(deleted["ok"], true);
    let gone = a.rpc("messages", json!({"threadId": thread_id})).await.unwrap_err();
    assert!(gone.contains("RPC_FAILED") && gone.contains("unknown thread"), "{gone}");

    // Audit trail.
    let actions: Vec<String> = srv.state.store.list_audit(100).unwrap().into_iter().map(|r| r.action).collect();
    for expected in ["workspace:created", "workspace:joined", "link:connected"] {
        assert!(actions.iter().any(|a| a == expected), "missing audit {expected}: {actions:?}");
    }
}

#[tokio::test]
async fn disconnect_marks_session_and_is_audited() {
    let srv = start().await;
    let created = create_workspace(&srv, "Acme", "Alice").await;
    let mut a = Peer::connect(srv.addr, created["peerSecret"].as_str().unwrap()).await;
    let welcome = a.hello("proj", &[]).await;
    let session_id = welcome["sessionId"].as_str().unwrap().to_string();
    assert!(srv.state.board.active_connections.read().unwrap().contains_key(&session_id));
    drop(a);
    for _ in 0..50 {
        if !srv.state.board.active_connections.read().unwrap().contains_key(&session_id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!srv.state.board.active_connections.read().unwrap().contains_key(&session_id));
    let actions: Vec<String> = srv.state.store.list_audit(50).unwrap().into_iter().map(|r| r.action).collect();
    assert!(actions.iter().any(|a| a == "link:disconnected"), "{actions:?}");
}

#[tokio::test]
async fn wait_does_not_block_other_rpcs_on_the_same_socket() {
    let srv = start().await;
    let created = create_workspace(&srv, "Acme", "Alice").await;
    let mut a = Peer::connect(srv.addr, created["peerSecret"].as_str().unwrap()).await;
    a.hello("proj", &[]).await;

    a.send(json!({"type": "rpc", "id": "slow", "method": "wait", "params": {"timeoutSeconds": 2}})).await;
    let started = std::time::Instant::now();
    let status = a.ok("status", json!({})).await;
    assert!(status.is_object());
    assert!(started.elapsed() < Duration::from_millis(1500), "status was blocked by wait");

    a.send(json!({"type": "ping"})).await;
    assert_eq!(a.recv().await["type"], "pong");

    let waited = a.recv().await;
    assert_eq!(waited["type"], "rpc_result");
    assert_eq!(waited["id"], "slow");
    assert_eq!(waited["result"]["status"], "timeout");
}

#[tokio::test]
async fn handshake_errors() {
    let srv = start().await;
    let created = create_workspace(&srv, "Acme", "Alice").await;
    let secret = created["peerSecret"].as_str().unwrap();

    // Non-hello first frame.
    let mut p = Peer::connect(srv.addr, secret).await;
    p.send(json!({"type": "ping"})).await;
    let err = p.recv().await;
    assert_eq!(err["type"], "error");
    assert_eq!(err["code"], "EXPECTED_HELLO");
    assert!(p.recv_opt(Duration::from_secs(2)).await.is_none(), "socket should close");

    // Unsupported protocol version.
    let mut p = Peer::connect(srv.addr, secret).await;
    p.send(json!({"type": "hello", "protocolVersion": 99, "clientVersion": "x"})).await;
    let err = p.recv().await;
    assert_eq!(err["code"], "UPDATE_REQUIRED");
    assert!(p.recv_opt(Duration::from_secs(2)).await.is_none());

    // Garbage before hello and after hello.
    let mut p = Peer::connect(srv.addr, secret).await;
    p.send(json!({"nope": true})).await;
    assert_eq!(p.recv().await["code"], "BAD_FRAME");
    p.hello("proj", &[]).await;
    p.ws.send(Message::Text("not json".into())).await.unwrap();
    assert_eq!(p.recv().await["code"], "BAD_FRAME");
    let unknown = p.rpc("nope", json!({})).await.unwrap_err();
    assert!(unknown.contains("UNKNOWN_METHOD"), "{unknown}");
    // Still usable.
    assert!(p.ok("status", json!({})).await.is_object());
}

#[tokio::test]
async fn tenants_are_isolated_over_live_websockets() {
    let srv = start().await;
    let ws1 = create_workspace(&srv, "Alpha", "Alice").await;
    let ws2 = create_workspace(&srv, "Beta", "Carol").await;
    assert_ne!(ws1["workspaceId"], ws2["workspaceId"]);

    let mut a = Peer::connect(srv.addr, ws1["peerSecret"].as_str().unwrap()).await;
    let mut c = Peer::connect(srv.addr, ws2["peerSecret"].as_str().unwrap()).await;
    a.hello("shared-project", &[]).await;
    c.hello("shared-project", &[]).await;

    let posted = a.ok("post", json!({"type": "plan", "body": "Alpha secret plan"})).await;
    let thread_id = posted["threadId"].as_str().unwrap().to_string();
    let message_id = posted["messageId"].as_str().unwrap().to_string();

    // Cannot list.
    assert!(c.ok("threads", json!({})).await["threads"].as_array().unwrap().is_empty());
    assert!(c.ok("threads", json!({"projectId": "all", "status": "all"})).await["threads"]
        .as_array()
        .unwrap()
        .is_empty());
    // Cannot read / join / post / reply / delete / close.
    for (method, params) in [
        ("messages", json!({"threadId": thread_id})),
        ("join", json!({"threadId": thread_id})),
        ("post", json!({"threadId": thread_id, "type": "fyi", "body": "intrusion"})),
        ("reply", json!({"messageId": message_id, "body": "intrusion"})),
        ("close", json!({"threadId": thread_id})),
        ("delete", json!({"threadId": thread_id, "force": true})),
    ] {
        let err = c.rpc(method, params).await.expect_err(method);
        assert!(err.contains("RPC_FAILED"), "{method}: {err}");
        assert!(err.contains("unknown"), "{method} should look like a missing resource: {err}");
    }

    // Alpha's thread is intact and untouched.
    let history = a.ok("messages", json!({"threadId": thread_id})).await;
    assert_eq!(history["messages"].as_array().unwrap().len(), 1);
    assert_eq!(history["status"], "working");

    // Same resource name in different workspaces never collides.
    assert_eq!(a.ok("claim", json!({"resource": "main.rs"})).await["status"], "claimed");
    assert_eq!(c.ok("claim", json!({"resource": "main.rs"})).await["status"], "claimed");

    // C never receives pushes from Alpha.
    a.ok("post", json!({"threadId": thread_id, "type": "fyi", "body": "more alpha"})).await;
    assert!(c.recv_opt(Duration::from_millis(300)).await.is_none());

    // A peer secret from workspace 2 cannot be replayed to join Alpha.
    let join = http()
        .post(srv.url("/api/workspaces/join"))
        .json(&json!({"inviteCode": ws2["peerSecret"], "displayName": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(join.status(), 401);
}

#[tokio::test]
async fn bad_secret_is_401_then_rate_limited() {
    let srv = start_with(|c| (c.auth_rate_limit_max, c.trust_proxy) = (3, true), None).await;
    let created = create_workspace(&srv, "Acme", "Alice").await;

    let status_of = |res: Result<Peer, tokio_tungstenite::tungstenite::Error>| match res {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => r.status().as_u16(),
        Err(e) => panic!("unexpected error {e}"),
        Ok(_) => 101,
    };

    for _ in 0..3 {
        assert_eq!(status_of(Peer::try_connect(srv.addr, "definitely-wrong").await), 401);
    }
    // Locked out, even with the right secret.
    assert_eq!(status_of(Peer::try_connect(srv.addr, "definitely-wrong").await), 429);
    assert_eq!(status_of(Peer::try_connect(srv.addr, created["peerSecret"].as_str().unwrap()).await), 429);

    // A different client IP is not affected and a good secret resets its counter.
    let mut req = format!("ws://{}/link", srv.addr).into_client_request().unwrap();
    req.headers_mut().insert("x-forwarded-for", "198.51.100.9".parse().unwrap());
    req.headers_mut()
        .insert("authorization", format!("Bearer {}", created["peerSecret"].as_str().unwrap()).parse().unwrap());
    let (mut ws, _) = connect_async(req).await.expect("other IP can connect");
    let _ = ws.close(None).await;

    // Missing header.
    let mut req = format!("ws://{}/link", srv.addr).into_client_request().unwrap();
    req.headers_mut().insert("x-forwarded-for", "198.51.100.10".parse().unwrap());
    match connect_async(req).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 401),
        other => panic!("expected 401, got {other:?}"),
    }

    let actions: Vec<String> = srv.state.store.list_audit(50).unwrap().into_iter().map(|r| r.action).collect();
    assert!(actions.iter().any(|a| a == "link:auth-failed"));
    assert!(actions.iter().any(|a| a == "link:rate-limited"));
}

// -------------------------------------------------------------------- OAuth

/// One recorded token-endpoint call.
struct TokenCall {
    provider: &'static str,
    accept: Option<String>,
    form: HashMap<String, String>,
}

/// In-process stand-in for the GitHub, Google and Discord endpoints (one port, distinct paths).
struct MockProvider {
    token_calls: Mutex<Vec<TokenCall>>,
    user_calls: Mutex<Vec<(&'static str, HeaderMap)>>,
    users: Mutex<HashMap<&'static str, Value>>,
    oversize: AtomicBool,
}

impl MockProvider {
    fn new() -> Self {
        let users = HashMap::from([
            (
                "github",
                json!({"id": 583231, "login": "octocat", "name": "The Octocat",
                       "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4"}),
            ),
            (
                "google",
                json!({"sub": "110169484474386276334", "name": "Gina Google",
                       "picture": "https://lh3.googleusercontent.com/a/gina"}),
            ),
            (
                "discord",
                json!({"id": "1234567890", "username": "alice", "global_name": "Alice", "avatar": "abc123"}),
            ),
        ]);
        Self {
            token_calls: Mutex::new(Vec::new()),
            user_calls: Mutex::new(Vec::new()),
            users: Mutex::new(users),
            oversize: AtomicBool::new(false),
        }
    }

    fn set_user(&self, provider: &'static str, user: Value) {
        self.users.lock().unwrap().insert(provider, user);
    }

    fn last_token_call(&self) -> TokenCall {
        let mut calls = self.token_calls.lock().unwrap();
        calls.pop().expect("no token call recorded")
    }

    fn token_call_count(&self) -> usize {
        self.token_calls.lock().unwrap().len()
    }
}

fn token_provider(path: &str) -> &'static str {
    if path.starts_with("/login/oauth") {
        "github"
    } else if path.starts_with("/api/v10") {
        "discord"
    } else {
        "google"
    }
}

async fn mock_token(
    State(mock): State<Arc<MockProvider>>,
    uri: Uri,
    headers: HeaderMap,
    Form(form): Form<HashMap<String, String>>,
) -> (StatusCode, Json<Value>) {
    let valid = form.get("code").map(String::as_str) == Some("mock-code")
        && form.get("client_secret").map(String::as_str) == Some("client-secret")
        && form.get("grant_type").map(String::as_str) == Some("authorization_code")
        && form.get("code_verifier").is_some_and(|v| v.len() >= 43)
        && form.get("redirect_uri").is_some_and(|v| !v.is_empty());
    mock.token_calls.lock().unwrap().push(TokenCall {
        provider: token_provider(uri.path()),
        accept: headers.get("accept").and_then(|v| v.to_str().ok()).map(str::to_string),
        form,
    });
    if valid {
        (StatusCode::OK, Json(json!({"access_token": "mock-access", "token_type": "Bearer"})))
    } else {
        (StatusCode::BAD_REQUEST, Json(json!({"error": "invalid_grant"})))
    }
}

async fn mock_user(State(mock): State<Arc<MockProvider>>, uri: Uri, headers: HeaderMap) -> axum::response::Response {
    use axum::response::IntoResponse;
    let provider = match uri.path() {
        "/user" => "github",
        "/v1/userinfo" => "google",
        _ => "discord",
    };
    mock.user_calls.lock().unwrap().push((provider, headers.clone()));
    let bearer_ok = headers.get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer mock-access");
    // GitHub rejects API calls without a User-Agent.
    let github_ok = provider != "github" || headers.get("user-agent").is_some_and(|v| !v.is_empty());
    if !bearer_ok || !github_ok {
        return (StatusCode::UNAUTHORIZED, Json(json!({"message": "unauthorized"}))).into_response();
    }
    if mock.oversize.load(Ordering::SeqCst) {
        return (StatusCode::OK, Json(json!({"id": 1, "login": "x".repeat(200_000)}))).into_response();
    }
    let user = mock.users.lock().unwrap().get(provider).cloned().unwrap();
    (StatusCode::OK, Json(user)).into_response()
}

async fn start_mock_provider() -> (String, Arc<MockProvider>) {
    let mock = Arc::new(MockProvider::new());
    let app = Router::new()
        .route("/api/v10/oauth2/token", post(mock_token))
        .route("/login/oauth/access_token", post(mock_token))
        .route("/token", post(mock_token))
        .route("/api/v10/users/@me", get(mock_user))
        .route("/user", get(mock_user))
        .route("/v1/userinfo", get(mock_user))
        .with_state(mock.clone());
    let addr = serve(app).await;
    (format!("http://{addr}"), mock)
}

/// A relay with the given providers configured and every provider endpoint pointed at the mock.
async fn start_oauth(
    providers: &[&str],
    configure: impl FnOnce(&mut ServerConfig),
) -> (TestServer, String, Arc<MockProvider>) {
    let (base, mock) = start_mock_provider().await;
    let srv = start_custom(
        |c| {
            for p in providers {
                let (id, secret) = (Some("client-id".to_string()), Some("client-secret".to_string()));
                match *p {
                    "github" => (c.github_client_id, c.github_client_secret) = (id, secret),
                    "google" => (c.google_client_id, c.google_client_secret) = (id, secret),
                    "discord" => (c.discord_client_id, c.discord_client_secret) = (id, secret),
                    other => panic!("unknown provider {other}"),
                }
            }
            configure(c);
        },
        |state| {
            state.discord_api_base = base.clone();
            state.github_web_base = base.clone();
            state.github_api_base = base.clone();
            state.google_accounts_base = base.clone();
            state.google_token_base = base.clone();
            state.google_userinfo_base = base.clone();
        },
    )
    .await;
    (srv, base, mock)
}

/// A minimal browser: keeps cookies by hand and sends `Origin` on POSTs like a same-origin `fetch`.
struct Browser {
    client: reqwest::Client,
    origin: String,
    jar: Mutex<BTreeMap<String, String>>,
}

impl Browser {
    fn new(srv: &TestServer) -> Self {
        Self { client: http(), origin: format!("http://{}", srv.addr), jar: Mutex::new(BTreeMap::new()) }
    }

    fn cookie_header(&self) -> Option<String> {
        let jar = self.jar.lock().unwrap();
        (!jar.is_empty()).then(|| jar.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; "))
    }

    fn cookie(&self, name: &str) -> Option<String> {
        self.jar.lock().unwrap().get(name).cloned()
    }

    fn set_cookie(&self, name: &str, value: &str) {
        self.jar.lock().unwrap().insert(name.to_string(), value.to_string());
    }

    fn drop_cookie(&self, name: &str) {
        self.jar.lock().unwrap().remove(name);
    }

    fn get(&self, url: &str) -> reqwest::RequestBuilder {
        let rb = self.client.get(url);
        match self.cookie_header() {
            Some(c) => rb.header("cookie", c),
            None => rb,
        }
    }

    /// POST without an `Origin` header.
    fn post_raw(&self, url: &str) -> reqwest::RequestBuilder {
        let rb = self.client.post(url);
        match self.cookie_header() {
            Some(c) => rb.header("cookie", c),
            None => rb,
        }
    }

    fn post(&self, url: &str) -> reqwest::RequestBuilder {
        self.post_raw(url).header("origin", &self.origin)
    }

    async fn send(&self, rb: reqwest::RequestBuilder) -> reqwest::Response {
        let res = rb.send().await.unwrap();
        for v in res.headers().get_all("set-cookie") {
            let v = v.to_str().unwrap();
            let (pair, attrs) = v.split_once(';').unwrap_or((v, ""));
            let (name, value) = pair.split_once('=').unwrap();
            if attrs.contains("Max-Age=0") || value.is_empty() {
                self.drop_cookie(name);
            } else {
                self.set_cookie(name, value);
            }
        }
        res
    }

    async fn get_json(&self, srv: &TestServer, path: &str) -> Value {
        self.send(self.get(&srv.url(path))).await.json().await.unwrap()
    }
}

fn location(res: &reqwest::Response) -> String {
    res.headers()["location"].to_str().unwrap().to_string()
}

fn query_param(url: &str, key: &str) -> Option<String> {
    url::Url::parse(url).unwrap().query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

fn set_cookies(res: &reqwest::Response) -> Vec<String> {
    res.headers().get_all("set-cookie").iter().map(|v| v.to_str().unwrap().to_string()).collect()
}

fn find_cookie(res: &reqwest::Response, name: &str) -> String {
    set_cookies(res)
        .into_iter()
        .find(|c| c.starts_with(&format!("{name}=")))
        .unwrap_or_else(|| panic!("no {name} cookie in {:?}", set_cookies(res)))
}

/// Name of the nonce cookie bound to `state` (without the `__Host-` prefix).
fn nonce_name(state: &str) -> String {
    format!("coordinate_oauth_{}", &hash_secret(state)[..16])
}

fn s256(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Starts a login and returns `(authorize_url, state)`; the browser keeps the nonce cookie.
async fn begin_login(b: &Browser, srv: &TestServer, provider: &str) -> (String, String) {
    let res = b.send(b.get(&srv.url(&format!("/auth/{provider}")))).await;
    assert_eq!(res.status(), 302, "{provider} login start");
    let authorize = location(&res);
    let state = query_param(&authorize, "state").unwrap();
    (authorize, state)
}

async fn callback(b: &Browser, srv: &TestServer, provider: &str, state: &str, code: &str) -> reqwest::Response {
    b.send(b.get(&srv.url(&format!("/auth/{provider}/callback?code={code}&state={state}")))).await
}

/// Full successful login; returns the browser's session after `/auth/me`.
async fn login(b: &Browser, srv: &TestServer, provider: &str) -> Value {
    let (_, state) = begin_login(b, srv, provider).await;
    let res = callback(b, srv, provider, &state, "mock-code").await;
    assert_eq!(res.status(), 302, "{provider} callback");
    assert_eq!(location(&res), "/");
    b.get_json(srv, "/auth/me").await
}

fn session_row(srv: &TestServer, token: &str) -> Option<coordinate_server::store::OAuthSessionRow> {
    srv.state.store.get_oauth_session(&hash_secret(token), 0).unwrap()
}

#[tokio::test]
async fn oauth_disabled_returns_503() {
    let srv = start().await;
    let client = http();
    for provider in ["github", "google", "discord"] {
        let res = client.get(srv.url(&format!("/auth/{provider}"))).send().await.unwrap();
        assert_eq!(res.status(), 503, "{provider}");
        let name = match provider {
            "github" => "GitHub",
            "google" => "Google",
            _ => "Discord",
        };
        assert_eq!(res.json::<Value>().await.unwrap()["error"], format!("{name} OAuth is not configured"));
        let res = client.get(srv.url(&format!("/auth/{provider}/callback?code=x&state=y"))).send().await.unwrap();
        assert_eq!(res.status(), 503);
    }
    assert_eq!(client.get(srv.url("/auth/discord/bot?workspaceId=x")).send().await.unwrap().status(), 503);
    assert_eq!(client.get(srv.url("/auth/facebook")).send().await.unwrap().status(), 404);

    let me: Value = client.get(srv.url("/auth/me")).send().await.unwrap().json().await.unwrap();
    assert_eq!(me, json!({"authenticated": false, "providers": []}));
    let providers: Value = client.get(srv.url("/auth/providers")).send().await.unwrap().json().await.unwrap();
    assert_eq!(providers, json!({"providers": []}));
    let health: Value = client.get(srv.url("/health")).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["oauthEnabled"], false);
}

#[tokio::test]
async fn providers_lists_only_configured_ones() {
    let (srv, _, _) = start_oauth(&["discord", "github"], |c| {
        // Half-configured providers do not count.
        c.google_client_id = Some("only-id".into());
    })
    .await;
    let client = http();
    let providers: Value = client.get(srv.url("/auth/providers")).send().await.unwrap().json().await.unwrap();
    assert_eq!(
        providers,
        json!({"providers": [{"id": "github", "name": "GitHub"}, {"id": "discord", "name": "Discord"}]})
    );
    let me: Value = client.get(srv.url("/auth/me")).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["authenticated"], false);
    assert_eq!(me["providers"], providers["providers"]);

    assert_eq!(client.get(srv.url("/auth/google")).send().await.unwrap().status(), 503);
    assert_eq!(client.get(srv.url("/auth/github")).send().await.unwrap().status(), 302);
    let health: Value = client.get(srv.url("/health")).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["oauthEnabled"], true);

    // Only GitHub configured is enough for oauthEnabled.
    let (only_github, _, _) = start_oauth(&["github"], |_| {}).await;
    let health: Value = client.get(only_github.url("/health")).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["oauthEnabled"], true);
}

#[tokio::test]
async fn github_login_end_to_end() {
    let (srv, mock_base, mock) = start_oauth(&["github"], |_| {}).await;
    let b = Browser::new(&srv);

    // 1. Authorize redirect: PKCE, scope, redirect URI, nonce cookie.
    let res = b.send(b.get(&srv.url("/auth/github"))).await;
    assert_eq!(res.status(), 302);
    let authorize = location(&res);
    assert!(authorize.starts_with(&format!("{mock_base}/login/oauth/authorize?")), "{authorize}");
    assert_eq!(query_param(&authorize, "client_id").as_deref(), Some("client-id"));
    assert_eq!(query_param(&authorize, "response_type").as_deref(), Some("code"));
    assert_eq!(query_param(&authorize, "scope").as_deref(), Some("read:user"));
    assert_eq!(query_param(&authorize, "code_challenge_method").as_deref(), Some("S256"));
    assert_eq!(
        query_param(&authorize, "redirect_uri").unwrap(),
        format!("http://{}/auth/github/callback", srv.addr)
    );
    let challenge = query_param(&authorize, "code_challenge").unwrap();
    assert_eq!(challenge.len(), 43);
    let state = query_param(&authorize, "state").unwrap();
    assert!(state.len() >= 32);
    let nonce_cookie = find_cookie(&res, &nonce_name(&state));
    for attr in ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=600"] {
        assert!(nonce_cookie.contains(attr), "{nonce_cookie}");
    }
    assert!(!nonce_cookie.contains("Secure"));
    // The verifier is stored server-side only.
    assert!(!authorize.contains("code_verifier"));

    // 2. Callback.
    let res = callback(&b, &srv, "github", &state, "mock-code").await;
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");
    let session_cookie = find_cookie(&res, "coordinate_session");
    assert!(find_cookie(&res, &nonce_name(&state)).contains("Max-Age=0"), "nonce cleared");
    for attr in ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"] {
        assert!(session_cookie.contains(attr), "{session_cookie}");
    }
    assert!(!session_cookie.contains("Secure") && !session_cookie.contains("Domain"));

    // PKCE verifier reached the token endpoint and matches the challenge; Accept: application/json.
    let call = mock.last_token_call();
    assert_eq!(call.provider, "github");
    assert_eq!(call.accept.as_deref(), Some("application/json"));
    assert_eq!(call.form["client_id"], "client-id");
    assert_eq!(call.form["redirect_uri"], format!("http://{}/auth/github/callback", srv.addr));
    assert_eq!(s256(&call.form["code_verifier"]), challenge);
    assert_ne!(call.form["code_verifier"], challenge);
    assert!(!authorize.contains(&call.form["code_verifier"]));

    // User request carried a User-Agent and the GitHub media type.
    {
        let calls = mock.user_calls.lock().unwrap();
        let (provider, headers) = calls.last().unwrap();
        assert_eq!(*provider, "github");
        assert!(!headers["user-agent"].is_empty());
        assert_eq!(headers["accept"], "application/vnd.github+json");
        assert_eq!(headers["authorization"], "Bearer mock-access");
    }

    // Token stored hashed only.
    let token = session_cookie.split(';').next().unwrap().trim_start_matches("coordinate_session=").to_string();
    assert!(token.len() >= 43);
    assert!(srv.state.store.get_oauth_session(&token, 0).unwrap().is_none());
    let row = session_row(&srv, &token).unwrap();
    assert_eq!((row.discord_user_id.as_str(), row.provider.as_str()), ("github:583231", "github"));

    // 3. /auth/me.
    let me = b.get_json(&srv, "/auth/me").await;
    assert_eq!(me["authenticated"], true);
    assert_eq!(me["providers"], json!([{"id": "github", "name": "GitHub"}]));
    assert_eq!(
        me["user"],
        json!({"id": "github:583231", "provider": "github", "username": "octocat", "displayName": "The Octocat",
               "avatarUrl": "https://avatars.githubusercontent.com/u/583231?v=4"})
    );
    assert_eq!(me["workspaces"], json!([]));

    // 4. A workspace created now is owned by the namespaced identity.
    let res = b
        .send(b.post(&srv.url("/api/workspaces")).json(&json!({"name": "Acme", "displayName": "Octo's agent"})))
        .await;
    assert_eq!(res.status(), 201);
    let created: Value = res.json().await.unwrap();
    let workspace_id = created["workspaceId"].as_str().unwrap().to_string();
    let ws = srv.state.store.get_workspace(&workspace_id).unwrap().unwrap();
    assert_eq!(ws.owner_discord_id.as_deref(), Some("github:583231"));

    // 5. Renaming the GitHub login must not change the identity (the numeric id is the subject).
    mock.set_user(
        "github",
        json!({"id": 583231, "login": "octocat-renamed", "name": "The Octocat",
               "avatar_url": "https://avatars.githubusercontent.com/u/583231?v=4"}),
    );
    let b2 = Browser::new(&srv);
    let me2 = login(&b2, &srv, "github").await;
    assert_eq!(me2["user"]["id"], "github:583231");
    assert_eq!(me2["user"]["username"], "octocat-renamed");
    assert_eq!(me2["workspaces"][0]["workspaceId"], workspace_id.as_str());

    // 6. Someone who takes over the old login name is a different identity without access.
    mock.set_user("github", json!({"id": 999, "login": "octocat", "name": "Impostor"}));
    let b3 = Browser::new(&srv);
    let me3 = login(&b3, &srv, "github").await;
    assert_eq!(me3["user"]["id"], "github:999");
    assert_eq!(me3["workspaces"], json!([]));

    let actions: Vec<String> = srv.state.store.list_audit(100).unwrap().into_iter().map(|r| r.action).collect();
    assert!(actions.iter().any(|a| a == "auth:github-login"), "{actions:?}");
}

#[tokio::test]
async fn google_login_end_to_end() {
    let (srv, mock_base, mock) = start_oauth(&["google"], |_| {}).await;
    let b = Browser::new(&srv);

    let (authorize, state) = begin_login(&b, &srv, "google").await;
    assert!(authorize.starts_with(&format!("{mock_base}/o/oauth2/v2/auth?")), "{authorize}");
    assert_eq!(query_param(&authorize, "scope").as_deref(), Some("openid profile"));
    assert_eq!(query_param(&authorize, "response_type").as_deref(), Some("code"));
    assert_eq!(query_param(&authorize, "code_challenge_method").as_deref(), Some("S256"));
    assert_eq!(
        query_param(&authorize, "redirect_uri").unwrap(),
        format!("http://{}/auth/google/callback", srv.addr)
    );
    let challenge = query_param(&authorize, "code_challenge").unwrap();

    let res = callback(&b, &srv, "google", &state, "mock-code").await;
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");

    let call = mock.last_token_call();
    assert_eq!(call.provider, "google");
    assert_eq!(s256(&call.form["code_verifier"]), challenge);
    assert_eq!(mock.user_calls.lock().unwrap().last().unwrap().0, "google");

    let me = b.get_json(&srv, "/auth/me").await;
    assert_eq!(
        me["user"],
        json!({"id": "google:110169484474386276334", "provider": "google", "username": "Gina Google",
               "displayName": "Gina Google", "avatarUrl": "https://lh3.googleusercontent.com/a/gina"})
    );
    assert_eq!(me["providers"], json!([{"id": "google", "name": "Google"}]));

    // Two logins never reuse a verifier or a state.
    let (authorize2, state2) = begin_login(&Browser::new(&srv), &srv, "google").await;
    assert_ne!(query_param(&authorize2, "code_challenge").unwrap(), challenge);
    assert_ne!(state2, state);
}

#[tokio::test]
async fn failed_exchange_is_generic_and_creates_no_session() {
    let (srv, _, mock) = start_oauth(&["github"], |_| {}).await;
    let b = Browser::new(&srv);
    let (_, state) = begin_login(&b, &srv, "github").await;
    let res = callback(&b, &srv, "github", &state, "wrong-code").await;
    assert_eq!(res.status(), 502);
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_session=")));
    let body = res.text().await.unwrap();
    assert_eq!(body, r#"{"error":"GitHub login failed"}"#);
    assert!(!body.contains("wrong-code") && !body.contains("client-secret") && !body.contains("invalid_grant"));
    assert_eq!(mock.token_call_count(), 1);

    // A malformed or oversized user profile is rejected too.
    mock.set_user("github", json!({"login": "no-id"}));
    let (_, state) = begin_login(&b, &srv, "github").await;
    assert_eq!(callback(&b, &srv, "github", &state, "mock-code").await.status(), 502);

    mock.oversize.store(true, Ordering::SeqCst);
    let (_, state) = begin_login(&b, &srv, "github").await;
    assert_eq!(callback(&b, &srv, "github", &state, "mock-code").await.status(), 502);
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], false);

    // The user declining on the consent screen just returns home.
    let (_, state) = begin_login(&b, &srv, "github").await;
    let res = b.send(b.get(&srv.url(&format!("/auth/github/callback?error=access_denied&state={state}")))).await;
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], false);
}

#[tokio::test]
async fn provider_profiles_are_sanitised() {
    let (srv, _, mock) = start_oauth(&["github"], |_| {}).await;
    mock.set_user(
        "github",
        json!({"id": 7, "login": format!("evil\u{0}\n{}", "x".repeat(300)), "name": "\u{202E}Bob\u{7}",
               "avatar_url": "http://insecure.example/a.png"}),
    );
    let b = Browser::new(&srv);
    let me = login(&b, &srv, "github").await;
    let user = &me["user"];
    assert_eq!(user["username"].as_str().unwrap().chars().count(), 64);
    assert!(user["username"].as_str().unwrap().starts_with("evilxxx"));
    assert_eq!(user["displayName"], "Bob");
    assert_eq!(user["avatarUrl"], Value::Null);
}

#[tokio::test]
async fn state_is_single_use() {
    let (srv, _, mock) = start_oauth(&["github"], |_| {}).await;
    let b = Browser::new(&srv);
    let (_, state) = begin_login(&b, &srv, "github").await;
    let nonce = b.cookie(&nonce_name(&state)).unwrap();
    assert_eq!(callback(&b, &srv, "github", &state, "mock-code").await.status(), 302);
    assert_eq!(mock.token_call_count(), 1);

    // Replay with the same state, even with the original nonce cookie.
    let attacker = Browser::new(&srv);
    attacker.set_cookie(&nonce_name(&state), &nonce);
    let res = callback(&attacker, &srv, "github", &state, "mock-code").await;
    assert_eq!(res.status(), 400);
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_session=")));
    assert_eq!(mock.token_call_count(), 1, "replay must not reach the provider");

    // Unknown state.
    let res = callback(&b, &srv, "github", "bogus", "mock-code").await;
    assert_eq!(res.status(), 400);
    let res = b.send(b.get(&srv.url("/auth/github/callback?code=mock-code"))).await;
    assert_eq!(res.status(), 400);
}

#[tokio::test]
async fn state_for_one_provider_is_rejected_on_another() {
    let (srv, _, mock) = start_oauth(&["github", "google"], |_| {}).await;
    let b = Browser::new(&srv);
    let (_, state) = begin_login(&b, &srv, "github").await;
    let res = callback(&b, &srv, "google", &state, "mock-code").await;
    assert_eq!(res.status(), 400);
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_session=")));
    assert_eq!(mock.token_call_count(), 0);
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], false);

    // The mismatched attempt burned the state.
    b.set_cookie(&nonce_name(&state), "irrelevant");
    let res = callback(&b, &srv, "github", &state, "mock-code").await;
    assert_eq!(res.status(), 400);
}

#[tokio::test]
async fn nonce_cookie_must_match_the_starting_browser() {
    let (srv, _, mock) = start_oauth(&["github"], |_| {}).await;
    let victim = Browser::new(&srv);

    // Missing nonce: an attacker feeds the victim a callback URL for the attacker's own flow.
    let attacker = Browser::new(&srv);
    let (_, state) = begin_login(&attacker, &srv, "github").await;
    let res = callback(&victim, &srv, "github", &state, "mock-code").await;
    assert_eq!(res.status(), 400);
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_session=")));
    assert_eq!(victim.get_json(&srv, "/auth/me").await["authenticated"], false);

    // Mismatched nonce (the victim has a nonce from their own, different flow).
    let (_, attacker_state) = begin_login(&attacker, &srv, "github").await;
    let (_, _victim_state) = begin_login(&victim, &srv, "github").await;
    let res = callback(&victim, &srv, "github", &attacker_state, "mock-code").await;
    assert_eq!(res.status(), 400);
    assert!(find_cookie(&res, &nonce_name(&attacker_state)).contains("Max-Age=0"));

    assert_eq!(mock.token_call_count(), 0, "no code is ever exchanged without a matching nonce");

    // The rightful browser still completes its own flow.
    let (_, state) = begin_login(&attacker, &srv, "github").await;
    assert_eq!(callback(&attacker, &srv, "github", &state, "mock-code").await.status(), 302);
}

#[tokio::test]
async fn login_always_issues_a_new_session_token() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let b = Browser::new(&srv);
    login(&b, &srv, "github").await;
    let first = b.cookie("coordinate_session").unwrap();

    // Logging in again while holding a session rotates it and retires the old one.
    login(&b, &srv, "github").await;
    let second = b.cookie("coordinate_session").unwrap();
    assert_ne!(first, second);
    assert!(session_row(&srv, &first).is_none(), "old session row removed");
    assert!(session_row(&srv, &second).is_some());

    // A session cookie value planted by an attacker is never adopted.
    let victim = Browser::new(&srv);
    victim.set_cookie("coordinate_session", "attacker-chosen-token");
    login(&victim, &srv, "github").await;
    assert_ne!(victim.cookie("coordinate_session").unwrap(), "attacker-chosen-token");
}

#[tokio::test]
async fn cookies_are_host_prefixed_and_secure_behind_https() {
    let (srv, _, _) = start_oauth(&["google"], |c| c.public_url = Some("https://relay.example.com".into())).await;
    let b = Browser::new(&srv);
    let res = b.send(b.get(&srv.url("/auth/google"))).await;
    let authorize = location(&res);
    assert_eq!(query_param(&authorize, "redirect_uri").unwrap(), "https://relay.example.com/auth/google/callback");
    let state = query_param(&authorize, "state").unwrap();
    let nonce = find_cookie(&res, &format!("__Host-{}", nonce_name(&state)));
    assert!(nonce.contains("; Secure") && nonce.contains("Path=/") && !nonce.contains("Domain"), "{nonce}");

    let res = callback(&b, &srv, "google", &state, "mock-code").await;
    assert_eq!(res.status(), 302);
    let session = find_cookie(&res, "__Host-coordinate_session");
    for attr in ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000", "; Secure"] {
        assert!(session.contains(attr), "{session}");
    }
    assert!(!session.contains("Domain"));
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_session=")));

    // The un-prefixed name is not accepted over HTTPS (it could have been planted by a sibling subdomain).
    let token = b.cookie("__Host-coordinate_session").unwrap();
    let planted = Browser::new(&srv);
    planted.set_cookie("coordinate_session", &token);
    assert_eq!(planted.get_json(&srv, "/auth/me").await["authenticated"], false);
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], true);

    // Logout clears the prefixed cookie with the same attributes.
    let res = b.send(b.client.post(srv.url("/auth/logout")).header("origin", "https://relay.example.com")
        .header("cookie", b.cookie_header().unwrap())).await;
    assert_eq!(res.status(), 200);
    let cleared = find_cookie(&res, "__Host-coordinate_session");
    assert!(cleared.contains("Max-Age=0") && cleared.contains("; Secure") && cleared.contains("HttpOnly"), "{cleared}");
}

#[tokio::test]
async fn logout_deletes_the_session_and_rejects_cross_origin() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let b = Browser::new(&srv);
    login(&b, &srv, "github").await;
    let token = b.cookie("coordinate_session").unwrap();
    let logout = srv.url("/auth/logout");
    let still_signed_in = |srv: &TestServer| session_row(srv, &token).is_some();

    // Cross-origin: foreign Origin, "null" Origin, cross-site / same-site fetch metadata, bare cookie.
    let attempts = [
        b.post_raw(&logout).header("origin", "https://evil.example"),
        b.post_raw(&logout).header("origin", "null"),
        b.post_raw(&logout).header("origin", format!("{}.evil.example", b.origin)),
        b.post(&logout).header("sec-fetch-site", "cross-site"),
        b.post(&logout).header("sec-fetch-site", "same-site"),
        b.post_raw(&logout).header("sec-fetch-site", "cross-site"),
        b.post_raw(&logout),
    ];
    for attempt in attempts {
        let res = attempt.send().await.unwrap();
        assert_eq!(res.status(), 403);
        assert!(still_signed_in(&srv), "rejected logout must not touch the session");
    }
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], true);

    // Same-origin without Origin but vouched by the browser.
    let res = b.post_raw(&logout).header("sec-fetch-site", "same-origin").send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert!(!still_signed_in(&srv), "server-side row deleted");

    // A non-browser client with no cookie and no Origin is fine.
    let res = http().post(&logout).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(res.json::<Value>().await.unwrap(), json!({"ok": true}));

    // Normal same-origin logout.
    login(&b, &srv, "github").await;
    let token = b.cookie("coordinate_session").unwrap();
    let res = b.send(b.post(&logout)).await;
    assert_eq!(res.status(), 200);
    assert!(find_cookie(&res, "coordinate_session").starts_with("coordinate_session=;"));
    assert!(session_row(&srv, &token).is_none());
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], false);
    // The old cookie no longer works even if replayed.
    let replay = Browser::new(&srv);
    replay.set_cookie("coordinate_session", &token);
    assert_eq!(replay.get_json(&srv, "/auth/me").await["authenticated"], false);
}

/// A signed-in browser whose session row is written directly (no provider round trip).
fn seed_session(srv: &TestServer, identity: &str, provider: &str) -> Browser {
    let b = Browser::new(srv);
    let token = format!("seeded-token-{identity}");
    srv.state
        .store
        .create_oauth_session(&NewOAuthSession {
            session_token_hash: &hash_secret(&token),
            identity,
            provider,
            username: "seeded",
            display_name: "Seeded",
            avatar: None,
            avatar_url: None,
            expires_at: i64::MAX,
        })
        .unwrap();
    b.set_cookie("coordinate_session", &token);
    b
}

#[tokio::test]
async fn namespaced_identities_own_workspaces_exclusively() {
    let (srv, _, _) = start_oauth(&["github", "discord"], |_| {}).await;
    let owner = seed_session(&srv, "github:123", "github");

    let res = owner
        .send(owner.post(&srv.url("/api/workspaces")).json(&json!({"name": "Mine", "displayName": "agent"})))
        .await;
    assert_eq!(res.status(), 201);
    let created: Value = res.json().await.unwrap();
    let workspace_id = created["workspaceId"].as_str().unwrap().to_string();
    assert_eq!(
        srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().owner_discord_id.as_deref(),
        Some("github:123")
    );
    assert_eq!(srv.state.store.get_peer(created["instanceId"].as_str().unwrap()).unwrap().unwrap().owner_discord_id, "github:123");

    let me = owner.get_json(&srv, "/auth/me").await;
    assert_eq!(me["user"]["id"], "github:123");
    assert_eq!(me["workspaces"][0]["workspaceId"], workspace_id.as_str());

    let mint = srv.url(&format!("/api/workspaces/{workspace_id}/peers"));
    let res = owner.send(owner.post(&mint).json(&json!({"displayName": "CI"}))).await;
    assert_eq!(res.status(), 201);
    assert_eq!(
        srv.state.store.get_peer(res.json::<Value>().await.unwrap()["instanceId"].as_str().unwrap()).unwrap().unwrap().owner_discord_id,
        "github:123"
    );

    // Other identities, including a Discord user whose bare id equals the GitHub subject, are locked out.
    let bot = srv.url(&format!("/auth/discord/bot?workspaceId={workspace_id}"));
    for (identity, provider) in [("github:124", "github"), ("google:123", "google"), ("123", "discord")] {
        let other = seed_session(&srv, identity, provider);
        let res = other.send(other.post(&mint).json(&json!({"displayName": "intruder"}))).await;
        assert_eq!(res.status(), 403, "{identity} must not mint");
        assert_eq!(other.send(other.get(&bot)).await.status(), 403, "{identity} must not start bot install");
        assert_eq!(other.get_json(&srv, "/auth/me").await["workspaces"], json!([]), "{identity}");
    }

    // Any provider's owner session can start the Discord bot install, and the guild binds on callback.
    let res = owner.send(owner.get(&bot)).await;
    assert_eq!(res.status(), 302);
    let install = location(&res);
    assert!(install.contains("scope=bot%20applications.commands") && install.contains("permissions=536995920"), "{install}");
    assert!(!install.contains("code_challenge"), "bot flow has no code exchange");
    let state = query_param(&install, "state").unwrap();

    // Without the owner's session the callback refuses to bind (nonce is present, session is not).
    let anon = Browser::new(&srv);
    anon.set_cookie(&nonce_name(&state), &owner.cookie(&nonce_name(&state)).unwrap());
    let res = anon.send(anon.get(&srv.url(&format!("/auth/discord/callback?code=x&state={state}&guild_id=12345678901234567")))).await;
    assert_eq!(res.status(), 401);
    assert!(srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().discord_guild_id.is_none());

    let res = owner.send(owner.get(&bot)).await;
    let state = query_param(&location(&res), "state").unwrap();
    let res = owner.send(owner.get(&srv.url(&format!("/auth/discord/callback?code=x&state={state}&guild_id=98765432109876543")))).await;
    assert_eq!(res.status(), 302);
    assert_eq!(
        srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().discord_guild_id.as_deref(),
        Some("98765432109876543")
    );

    // A bot state is also useless without the nonce cookie.
    let res = owner.send(owner.get(&bot)).await;
    let state = query_param(&location(&res), "state").unwrap();
    owner.drop_cookie(&nonce_name(&state));
    let res = owner.send(owner.get(&srv.url(&format!("/auth/discord/callback?code=x&state={state}&guild_id=12345678901234567")))).await;
    assert_eq!(res.status(), 400);
}

#[tokio::test]
async fn workspace_audit_and_own_peer_revocation() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let owner = seed_session(&srv, "github:42", "github");

    // Workspace + first agent via the relay API, then a second minted agent.
    let created: Value = owner
        .send(owner.post(&srv.url("/api/workspaces")).json(&json!({"name": "W", "displayName": "first"})))
        .await
        .json()
        .await
        .unwrap();
    let ws = created["workspaceId"].as_str().unwrap().to_string();
    let first = created["instanceId"].as_str().unwrap().to_string();
    let mint = srv.url(&format!("/api/workspaces/{ws}/peers"));
    let ci: Value = owner.send(owner.post(&mint).json(&json!({"displayName": "CI"}))).await.json().await.unwrap();
    let ci_id = ci["instanceId"].as_str().unwrap().to_string();

    // A peer belonging to somebody else in the same workspace, issued directly.
    srv.state.store.issue_peer("inst_other", "github:99", "Other", &hash_secret("other-secret"), &ws).unwrap();

    // Audit: owner sees this workspace's minted/created events, nothing else.
    let audit_url = srv.url(&format!("/api/workspaces/{ws}/audit"));
    let audit: Value = owner.send(owner.get(&audit_url)).await.json().await.unwrap();
    assert_eq!(audit["workspaceId"], ws.as_str());
    let events = audit["events"].as_array().unwrap();
    let text: Vec<String> = events.iter().map(|e| format!("{} {}", e["action"], e["detail"])).collect();
    assert!(text.iter().any(|t| t.contains("peer:minted") && t.contains(&ci_id)), "{text:?}");
    assert!(text.iter().any(|t| t.contains("workspace:created")), "{text:?}");
    assert!(!text.iter().any(|t| t.contains("inst_other")), "{text:?} must not leak other workspaces' peers");

    // Anonymous and non-owner sessions are refused like mint_peer.
    let anon = Browser::new(&srv);
    assert_eq!(anon.send(anon.get(&audit_url)).await.status(), 401);
    let other = seed_session(&srv, "github:99", "github");
    assert_eq!(other.send(other.get(&audit_url)).await.status(), 403);
    assert_eq!(owner.send(owner.get(&srv.url("/api/workspaces/ws_missing/audit"))).await.status(), 403);

    // Own-peers list: metadata for the owner's agents only, never secret material.
    let peers: Value = owner.send(owner.get(&mint)).await.json().await.unwrap();
    let ids: Vec<&str> = peers["peers"].as_array().unwrap().iter().map(|p| p["instanceId"].as_str().unwrap()).collect();
    assert!(ids.contains(&first.as_str()) && ids.contains(&ci_id.as_str()), "{ids:?}");
    assert!(!ids.contains(&"inst_other"));
    let raw = peers.to_string();
    assert!(!raw.contains("secretHash") && !raw.contains("secret_hash"), "{raw}");
    let ci_hash = srv.state.store.get_peer(&ci_id).unwrap().unwrap().secret_hash;
    assert!(!raw.contains(&ci_hash), "secret hash must not be exposed");
    assert_eq!(other.send(other.get(&srv.url(&format!("/api/workspaces/{ws}/peers")))).await.status(), 403);
    assert_eq!(anon.send(anon.get(&mint)).await.status(), 401);

    // Revoke: only the peer's owner, same-origin only.
    let revoke = srv.url(&format!("/api/workspaces/{ws}/peers/{ci_id}/revoke"));
    assert_eq!(other.send(other.post(&revoke)).await.status(), 403, "non-owner must not revoke");
    assert!(srv.state.store.get_peer(&ci_id).unwrap().unwrap().revoked_at.is_none());
    assert_eq!(owner.send(owner.post(&srv.url(&format!("/api/workspaces/{ws}/peers/inst_other/revoke")))).await.status(), 403, "someone else's peer");
    let evil = owner.post_raw(&revoke).header("origin", "https://evil.example");
    assert_eq!(owner.send(evil).await.status(), 403, "cross-origin revoke");

    let res: Value = owner.send(owner.post(&revoke)).await.json().await.unwrap();
    assert_eq!(res, json!({"ok": true, "workspaceId": ws, "instanceId": ci_id, "revoked": true}));
    assert!(srv.state.store.get_peer(&ci_id).unwrap().unwrap().revoked_at.is_some());
    // Idempotent: a second revoke reports revoked=false rather than erroring.
    let res: Value = owner.send(owner.post(&revoke)).await.json().await.unwrap();
    assert_eq!(res["revoked"], false);

    // The revocation lands in the workspace audit exactly once.
    let audit: Value = owner.send(owner.get(&audit_url)).await.json().await.unwrap();
    let revoked_events: Vec<&Value> = audit["events"].as_array().unwrap().iter()
        .filter(|e| e["action"] == "peer:revoked" && e["detail"].as_str().unwrap_or("").contains(&ci_id))
        .collect();
    assert_eq!(revoked_events.len(), 1, "{audit}");

    // The relay page wires the audit list and revoke control.
    let html = http().get(srv.url("/")).send().await.unwrap().text().await.unwrap();
    for needle in ["/audit", "/revoke", "Activity & agents", "Your agents"] {
        assert!(html.contains(needle), "relay page missing {needle}");
    }
}

#[tokio::test]
async fn relay_usage_and_resume_endpoints() {
    let (srv, _, _) = start_oauth(&["github"], |c| {
        c.thread_runaway_limit = 2;
        c.loop_guard_limit = 100;
    })
    .await;
    let owner = seed_session(&srv, "github:42", "github");
    let created: Value = owner
        .send(owner.post(&srv.url("/api/workspaces")).json(&json!({"name": "W", "displayName": "first"})))
        .await
        .json()
        .await
        .unwrap();
    let ws = created["workspaceId"].as_str().unwrap().to_string();
    let secret1 = created["peerSecret"].as_str().unwrap().to_string();
    let mint: Value = owner
        .send(owner.post(&srv.url(&format!("/api/workspaces/{ws}/peers"))).json(&json!({"displayName": "second"})))
        .await
        .json()
        .await
        .unwrap();
    let secret2 = mint["peerSecret"].as_str().unwrap().to_string();

    let mut p1 = Peer::connect(srv.addr, &secret1).await;
    p1.hello("p", &[]).await;
    let posted = p1.ok("post", json!({"type": "plan", "body": "go"})).await;
    let tid = posted["threadId"].as_str().unwrap().to_string();
    let mut p2 = Peer::connect(srv.addr, &secret2).await;
    p2.hello("p", &[]).await;
    p2.ok("join", json!({"threadId": tid})).await;
    p2.ok("post", json!({"threadId": tid, "type": "fyi", "body": "back at you"})).await;

    let usage_url = srv.url(&format!("/api/workspaces/{ws}/usage"));
    let usage: Value = owner.send(owner.get(&usage_url)).await.json().await.unwrap();
    assert_eq!(usage["agentMessagesLastHour"], 2);
    assert_eq!(usage["budget"]["perHour"], 100);
    assert_eq!(usage["pausedThreads"].as_array().unwrap().len(), 1, "{usage}");
    assert_eq!(usage["pausedThreads"][0]["threadId"], tid.as_str());
    let anon = Browser::new(&srv);
    assert_eq!(anon.send(anon.get(&usage_url)).await.status(), 401);
    let other = seed_session(&srv, "github:99", "github");
    assert_eq!(other.send(other.get(&usage_url)).await.status(), 403);

    let resume_url = srv.url(&format!("/api/workspaces/{ws}/threads/{tid}/resume"));
    let evil = owner.post_raw(&resume_url).header("origin", "https://evil.example");
    assert_eq!(owner.send(evil).await.status(), 403, "cross-origin resume");
    let res: Value = owner.send(owner.post(&resume_url)).await.json().await.unwrap();
    assert_eq!(res["resumed"], true, "{res}");
    let usage: Value = owner.send(owner.get(&usage_url)).await.json().await.unwrap();
    assert_eq!(usage["pausedThreads"], json!([]));
    let missing = srv.url(&format!("/api/workspaces/{ws}/threads/nope/resume"));
    assert_eq!(owner.send(owner.post(&missing)).await.status(), 404);
    // The relay page wires usage + resume into the workspace row.
    let html = http().get(srv.url("/")).send().await.unwrap().text().await.unwrap();
    for needle in ["/usage", "/resume", "today"] {
        assert!(html.contains(needle), "relay page missing {needle}");
    }
}

#[tokio::test]
async fn relay_thread_timeline_endpoints_require_workspace_access() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let owner = seed_session(&srv, "github:42", "github");
    let created: Value = owner
        .send(owner.post(&srv.url("/api/workspaces")).json(&json!({"name": "W", "displayName": "first"})))
        .await
        .json()
        .await
        .unwrap();
    let ws = created["workspaceId"].as_str().unwrap().to_string();
    let secret = created["peerSecret"].as_str().unwrap().to_string();

    let mut p = Peer::connect(srv.addr, &secret).await;
    p.hello("p", &[]).await;
    let posted = p.ok("post", json!({"type": "plan", "body": "ship it abc1234"})).await;
    let tid = posted["threadId"].as_str().unwrap().to_string();
    p.ok("claim", json!({"resource": "src/a.rs", "threadId": tid})).await;

    let threads_url = srv.url(&format!("/api/workspaces/{ws}/threads"));
    let list: Value = owner.send(owner.get(&threads_url)).await.json().await.unwrap();
    assert_eq!(list["threads"].as_array().unwrap().len(), 1, "{list}");
    assert_eq!(list["threads"][0]["threadId"], tid.as_str());
    assert_eq!(list["threads"][0]["participants"][0]["displayName"], "first");
    assert_eq!(list["threads"][0]["participants"][0]["live"], true);

    let timeline_url = srv.url(&format!("/api/workspaces/{ws}/threads/{tid}/timeline"));
    let tl: Value = owner.send(owner.get(&timeline_url)).await.json().await.unwrap();
    let kinds: Vec<&str> = tl["events"].as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["join", "message", "claim"], "{tl}");
    assert_eq!(tl["events"][2]["resource"], "src/a.rs");

    // Authorisation mirrors the audit endpoint: anonymous 401, non-owner 403.
    let anon = Browser::new(&srv);
    assert_eq!(anon.send(anon.get(&threads_url)).await.status(), 401);
    assert_eq!(anon.send(anon.get(&timeline_url)).await.status(), 401);
    let other = seed_session(&srv, "github:99", "github");
    assert_eq!(other.send(other.get(&threads_url)).await.status(), 403);
    assert_eq!(other.send(other.get(&timeline_url)).await.status(), 403);
    assert_eq!(owner.send(owner.get(&srv.url(&format!("/api/workspaces/{ws}/threads/nope/timeline")))).await.status(), 404);

    let html = http().get(srv.url("/")).send().await.unwrap().text().await.unwrap();
    for needle in ["/threads", "/timeline", "Recent threads"] {
        assert!(html.contains(needle), "relay page missing {needle}");
    }
}

#[tokio::test]
async fn cross_origin_cookie_posts_are_rejected() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let owner = seed_session(&srv, "github:5", "github");
    let created: Value = owner
        .send(owner.post(&srv.url("/api/workspaces")).json(&json!({"name": "W", "displayName": "a"})))
        .await
        .json()
        .await
        .unwrap();
    let workspace_id = created["workspaceId"].as_str().unwrap();
    let mint = srv.url(&format!("/api/workspaces/{workspace_id}/peers"));
    let body = json!({"displayName": "x"});

    for url in [mint.clone(), srv.url("/api/workspaces")] {
        let evil = owner.post_raw(&url).header("origin", "https://evil.example").json(&json!({"name": "n", "displayName": "x"}));
        assert_eq!(evil.send().await.unwrap().status(), 403, "{url}");
        let cross_site = owner.post(&url).header("sec-fetch-site", "cross-site").json(&json!({"name": "n", "displayName": "x"}));
        assert_eq!(cross_site.send().await.unwrap().status(), 403, "{url}");
    }
    let join = owner.post_raw(&srv.url("/api/workspaces/join")).header("origin", "https://evil.example")
        .json(&json!({"inviteCode": created["inviteCode"], "displayName": "x"}));
    assert_eq!(join.send().await.unwrap().status(), 403);
    assert_eq!(owner.post(&mint).json(&body).send().await.unwrap().status(), 201);

    // With OAuth on, sign up and join are OAuth-only: anonymous callers get 401.
    let res = http().post(srv.url("/api/workspaces")).json(&json!({"name": "n", "displayName": "x"})).send().await.unwrap();
    assert_eq!(res.status(), 401);
    let res = http()
        .post(srv.url("/api/workspaces/join"))
        .json(&json!({"inviteCode": created["inviteCode"], "displayName": "x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
}

#[tokio::test]
async fn legacy_unprefixed_discord_owner_still_resolves() {
    let (srv, _, _) = start_oauth(&["discord"], |_| {}).await;
    // A workspace stored before multi-provider login: bare Discord snowflake as owner.
    srv.state.store.create_workspace("ws_legacy", "Legacy", &hash_secret("invite"), Some("1234567890")).unwrap();

    let b = Browser::new(&srv);
    let me = login(&b, &srv, "discord").await;
    assert_eq!(
        me["user"],
        json!({"id": "1234567890", "provider": "discord", "username": "alice", "displayName": "Alice",
               "avatarUrl": "https://cdn.discordapp.com/avatars/1234567890/abc123.png"})
    );
    assert_eq!(me["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(me["workspaces"][0]["workspaceId"], "ws_legacy");

    // And it can be managed with that session.
    let mint = srv.url("/api/workspaces/ws_legacy/peers");
    assert_eq!(b.send(b.post(&mint).json(&json!({"displayName": "CI"}))).await.status(), 201);
    let bot = srv.url("/auth/discord/bot?workspaceId=ws_legacy");
    assert_eq!(b.send(b.get(&bot)).await.status(), 302);

    // A Discord profile whose id is not a snowflake cannot impersonate a namespaced identity.
    let (srv2, _, mock2) = start_oauth(&["discord"], |_| {}).await;
    mock2.set_user("discord", json!({"id": "github:583231", "username": "evil"}));
    let evil = Browser::new(&srv2);
    let (_, state) = begin_login(&evil, &srv2, "discord").await;
    assert_eq!(callback(&evil, &srv2, "discord", &state, "mock-code").await.status(), 502);
    assert_eq!(evil.get_json(&srv2, "/auth/me").await["authenticated"], false);
}

#[tokio::test]
async fn discord_oauth_end_to_end() {
    let (srv, mock_base, mock) = start_oauth(&["discord"], |_| {}).await;
    let b = Browser::new(&srv);

    let health: Value = b.get_json(&srv, "/health").await;
    assert_eq!(health["oauthEnabled"], true);
    let me = b.get_json(&srv, "/auth/me").await;
    assert_eq!(me, json!({"authenticated": false, "providers": [{"id": "discord", "name": "Discord"}]}));

    // 1. /auth/discord redirects to Discord's authorize URL.
    let res = b.send(b.get(&srv.url("/auth/discord"))).await;
    assert_eq!(res.status(), 302);
    let authorize = location(&res);
    assert!(authorize.starts_with(&format!("{mock_base}/oauth2/authorize?")), "{authorize}");
    assert_eq!(query_param(&authorize, "client_id").as_deref(), Some("client-id"));
    assert_eq!(query_param(&authorize, "response_type").as_deref(), Some("code"));
    assert_eq!(query_param(&authorize, "scope").as_deref(), Some("identify"));
    assert_eq!(query_param(&authorize, "code_challenge_method").as_deref(), Some("S256"));
    assert_eq!(
        query_param(&authorize, "redirect_uri").unwrap(),
        format!("http://{}/auth/discord/callback", srv.addr)
    );
    assert_eq!(b.cookie(&nonce_name(&query_param(&authorize, "state").unwrap())).unwrap().len(), 43);

    // Bad / unknown state is rejected; a failed token exchange does not create a session.
    assert_eq!(callback(&b, &srv, "discord", "bogus", "mock-code").await.status(), 400);
    let (_, failing_state) = begin_login(&b, &srv, "discord").await;
    let res = callback(&b, &srv, "discord", &failing_state, "wrong").await;
    assert_eq!(res.status(), 502);
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_session=")));

    // 2. Callback exchanges the code and sets the session cookie.
    let (authorize, state) = begin_login(&b, &srv, "discord").await;
    let challenge = query_param(&authorize, "code_challenge").unwrap();
    let res = callback(&b, &srv, "discord", &state, "mock-code").await;
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");
    let set_cookie = find_cookie(&res, "coordinate_session");
    for attr in ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=2592000"] {
        assert!(set_cookie.contains(attr), "{set_cookie}");
    }
    assert!(!set_cookie.contains("Secure"));
    let call = mock.last_token_call();
    assert_eq!(call.provider, "discord");
    assert_eq!(call.form["client_id"], "client-id");
    assert_eq!(call.form["redirect_uri"], format!("http://{}/auth/discord/callback", srv.addr));
    assert_eq!(s256(&call.form["code_verifier"]), challenge);

    // The session token is stored hashed only.
    let token = b.cookie("coordinate_session").unwrap();
    assert!(srv.state.store.get_oauth_session(&token, 0).unwrap().is_none());

    // State is single-use.
    assert_eq!(callback(&b, &srv, "discord", &state, "mock-code").await.status(), 400);

    // 3. /auth/me.
    let me = b.get_json(&srv, "/auth/me").await;
    assert_eq!(me["authenticated"], true);
    assert_eq!(me["user"]["id"], "1234567890");
    assert_eq!(me["user"]["provider"], "discord");
    assert_eq!(me["user"]["username"], "alice");
    assert_eq!(me["user"]["displayName"], "Alice");
    assert_eq!(me["workspaces"], json!([]));

    // 4. Creating a workspace while signed in binds ownership to the Discord user (unprefixed).
    let res = b.send(b.post(&srv.url("/api/workspaces")).json(&json!({"name": "Acme", "displayName": "Alice's agent"}))).await;
    assert_eq!(res.status(), 201);
    let created: Value = res.json().await.unwrap();
    let workspace_id = created["workspaceId"].as_str().unwrap().to_string();
    let ws_row = srv.state.store.get_workspace(&workspace_id).unwrap().unwrap();
    assert_eq!(ws_row.owner_discord_id.as_deref(), Some("1234567890"));
    let founder = srv.state.store.get_peer(created["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(founder.owner_discord_id, "1234567890");
    let me = b.get_json(&srv, "/auth/me").await;
    assert_eq!(me["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(me["workspaces"][0]["name"], "Acme");
    assert!(me["workspaces"][0]["discordGuildId"].is_null());

    // Anonymous signup and join are refused while OAuth is on.
    let anon = http().post(srv.url("/api/workspaces")).json(&json!({"name": "Anon", "displayName": "Someone"})).send().await.unwrap();
    assert_eq!(anon.status(), 401);
    let anon_join = http()
        .post(srv.url("/api/workspaces/join"))
        .json(&json!({"inviteCode": created["inviteCode"], "displayName": "Someone"}))
        .send()
        .await
        .unwrap();
    assert_eq!(anon_join.status(), 401);

    // Joining while signed in attributes the new peer to the Discord user.
    let join = b
        .send(b.post(&srv.url("/api/workspaces/join")).json(&json!({"inviteCode": created["inviteCode"], "displayName": "Alice again"})))
        .await;
    assert_eq!(join.status(), 201);
    let joined: Value = join.json().await.unwrap();
    let joined_peer = srv.state.store.get_peer(joined["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(joined_peer.owner_discord_id, "1234567890");

    // 5. Mint an agent secret for the owned workspace.
    let mint_url = srv.url(&format!("/api/workspaces/{workspace_id}/peers"));
    let signed_out = Browser::new(&srv);
    assert_eq!(signed_out.send(signed_out.post(&mint_url).json(&json!({"displayName": "CI agent"}))).await.status(), 401);
    srv.state.store.create_workspace("ws_unowned", "Unowned", &"x".repeat(64), None).unwrap();
    let others = srv.url("/api/workspaces/ws_unowned/peers");
    assert_eq!(b.send(b.post(&others).json(&json!({"displayName": "CI agent"}))).await.status(), 403);
    assert_eq!(b.send(b.post(&srv.url("/api/workspaces/ws_missing/peers")).json(&json!({"displayName": "CI agent"}))).await.status(), 403);
    assert_eq!(b.send(b.post(&mint_url).json(&json!({"displayName": ""}))).await.status(), 400);
    let res = b.send(b.post(&mint_url).json(&json!({"displayName": "CI agent"}))).await;
    assert_eq!(res.status(), 201);
    assert_eq!(res.headers()["cache-control"], "no-store");
    let minted: Value = res.json().await.unwrap();
    assert_eq!(minted["workspaceId"], workspace_id.as_str());
    assert_eq!(minted["serverUrl"], format!("ws://{}/link", srv.addr));
    let minted_peer = srv.state.store.get_peer(minted["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(minted_peer.owner_discord_id, "1234567890");

    // The minted secret is a working credential in that workspace.
    let mut agent = Peer::connect(srv.addr, minted["peerSecret"].as_str().unwrap()).await;
    let welcome = agent.hello("proj", &[]).await;
    assert_eq!(welcome["instanceId"], minted["instanceId"]);
    assert_eq!(agent.ok("register", json!({"projectId": "proj"})).await["workspaceId"], workspace_id.as_str());

    // 6. Bot install: needs sign-in + ownership, then binds the guild on callback.
    let bot_url = srv.url(&format!("/auth/discord/bot?workspaceId={workspace_id}"));
    assert_eq!(signed_out.send(signed_out.get(&bot_url)).await.status(), 401);
    let not_mine = srv.url("/auth/discord/bot?workspaceId=ws_unowned");
    assert_eq!(b.send(b.get(&not_mine)).await.status(), 403);
    let res = b.send(b.get(&bot_url)).await;
    assert_eq!(res.status(), 302);
    let install = location(&res);
    assert!(install.starts_with(&format!("{mock_base}/oauth2/authorize?")), "{install}");
    assert!(install.contains("scope=bot%20applications.commands"), "{install}");
    assert!(install.contains("permissions=536995920"), "{install}");
    assert_eq!(query_param(&install, "client_id").as_deref(), Some("client-id"));
    let bot_state = query_param(&install, "state").unwrap();
    let callback_url = srv.url(&format!("/auth/discord/callback?code=x&state={bot_state}&guild_id=98765432109876543"));
    let res = b.send(b.get(&callback_url)).await;
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");
    assert_eq!(srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().discord_guild_id.as_deref(), Some("98765432109876543"));
    assert_eq!(b.get_json(&srv, "/auth/me").await["workspaces"][0]["discordGuildId"], "98765432109876543");
    let actions: Vec<String> = srv.state.store.list_audit(100).unwrap().into_iter().map(|r| r.action).collect();
    for expected in ["auth:discord-login", "workspace:discord-connected"] {
        assert!(actions.iter().any(|a| a == expected), "missing audit {expected}: {actions:?}");
    }

    // 7. Logout clears the session.
    let res = b.send(b.post(&srv.url("/auth/logout"))).await;
    assert_eq!(res.status(), 200);
    let cleared = find_cookie(&res, "coordinate_session");
    assert!(cleared.starts_with("coordinate_session=;") && cleared.contains("Max-Age=0") && cleared.contains("HttpOnly"), "{cleared}");
    assert_eq!(res.json::<Value>().await.unwrap(), json!({"ok": true}));
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], false);
    assert_eq!(b.send(b.post(&mint_url).json(&json!({"displayName": "late"}))).await.status(), 401);
}

#[tokio::test]
async fn oauth_endpoints_are_rate_limited_per_ip() {
    let (srv, _, _) = start_oauth(&["github"], |c| c.trust_proxy = true).await;
    let client = http();
    let get = |path: &'static str, ip: &'static str| {
        let url = srv.url(path);
        let client = client.clone();
        async move { client.get(url).header("x-forwarded-for", ip).send().await.unwrap().status().as_u16() }
    };
    let mut statuses = Vec::new();
    for i in 0..32 {
        let path = if i % 2 == 0 { "/auth/github" } else { "/auth/github/callback?state=x" };
        statuses.push(get(path, "203.0.113.7").await);
    }
    assert!(statuses[..30].iter().all(|s| *s == 302 || *s == 400), "{statuses:?}");
    assert_eq!(statuses[30], 429);
    assert_eq!(statuses[31], 429);
    // Another IP is unaffected.
    assert_eq!(get("/auth/github", "203.0.113.8").await, 302);
}

// ------------------------------------------------- hardening regressions

/// `n` requests to `path` from one socket with a different, client-chosen `X-Forwarded-For` each.
async fn rotating_xff_statuses(srv: &TestServer, path: &str, n: usize, hop: impl Fn(usize) -> String) -> Vec<u16> {
    let client = http();
    let mut statuses = Vec::new();
    for i in 0..n {
        let res = client.get(srv.url(path)).header("x-forwarded-for", hop(i)).send().await.unwrap();
        statuses.push(res.status().as_u16());
    }
    statuses
}

#[tokio::test]
async fn forwarded_for_is_ignored_unless_the_proxy_is_trusted() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let statuses = rotating_xff_statuses(&srv, "/auth/github", 32, |i| format!("10.0.{}.{}", i / 250, i % 250)).await;
    assert!(statuses[..30].iter().all(|s| *s == 302), "{statuses:?}");
    assert_eq!(&statuses[30..], [429, 429], "a rotating header must not mint fresh limiter keys");
    // Nor can it be aimed at someone else's bucket.
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let statuses = rotating_xff_statuses(&srv, "/auth/github", 31, |_| "203.0.113.50".to_string()).await;
    assert_eq!(statuses[30], 429);
}

#[tokio::test]
async fn trusted_proxy_uses_only_its_own_forwarded_for_entry() {
    let (srv, _, _) = start_oauth(&["github"], |c| c.trust_proxy = true).await;
    // The client-supplied first entries change every time; the proxy's (last) entry does not.
    let statuses = rotating_xff_statuses(&srv, "/auth/github", 31, |i| format!("10.9.{i}.1, 203.0.113.9")).await;
    assert!(statuses[..30].iter().all(|s| *s == 302), "{statuses:?}");
    assert_eq!(statuses[30], 429);
    // A different proxy-observed client is unaffected; garbage falls back to the socket address.
    let other = rotating_xff_statuses(&srv, "/auth/github", 1, |_| "203.0.113.10".to_string()).await;
    assert_eq!(other, [302]);
    let junk = rotating_xff_statuses(&srv, "/auth/github", 1, |i| format!("{}{i}", "x".repeat(5000))).await;
    assert_eq!(junk, [302]);
}

#[tokio::test]
async fn bot_install_is_rate_limited() {
    let (srv, _, _) = start_oauth(&["discord"], |_| {}).await;
    let owner = seed_session(&srv, "github:123", "github");
    let created = create_workspace_as(&srv, &owner, "Acme").await;
    let url = srv.url(&format!("/auth/discord/bot?workspaceId={created}"));
    let mut statuses = Vec::new();
    for _ in 0..31 {
        statuses.push(owner.send(owner.get(&url)).await.status().as_u16());
    }
    assert!(statuses[..30].iter().all(|s| *s == 302), "{statuses:?}");
    assert_eq!(statuses[30], 429);
}

async fn create_workspace_as(srv: &TestServer, b: &Browser, name: &str) -> String {
    let res = b.send(b.post(&srv.url("/api/workspaces")).json(&json!({"name": name, "displayName": "a"}))).await;
    assert_eq!(res.status(), 201);
    res.json::<Value>().await.unwrap()["workspaceId"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn pending_states_are_capped() {
    let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
    let expires_at = i64::MAX;
    for i in 0..10_000 {
        let state = format!("filler-{i}");
        srv.state
            .store
            .create_oauth_state(&coordinate_server::store::NewOAuthState {
                state: &state,
                kind: "login",
                workspace_id: None,
                provider: "github",
                nonce_hash: "n",
                code_verifier: Some("v"),
                expires_at,
            })
            .unwrap();
    }
    let res = http().get(srv.url("/auth/github")).send().await.unwrap();
    assert_eq!(res.status(), 429);
    assert!(set_cookies(&res).is_empty());
}

#[tokio::test]
async fn bot_callback_only_accepts_a_snowflake_guild_id() {
    let (srv, _, _) = start_oauth(&["discord"], |_| {}).await;
    let owner = seed_session(&srv, "github:123", "github");
    let workspace_id = create_workspace_as(&srv, &owner, "Acme").await;
    let bot = srv.url(&format!("/auth/discord/bot?workspaceId={workspace_id}"));
    let bad = [
        "1%0Aauth:fake%20guild".to_string(),
        "9".repeat(3000),
        "1234".to_string(),
        "123456789012345678901".to_string(),
        "12345678901234567x".to_string(),
    ];
    for guild_id in bad {
        let res = owner.send(owner.get(&bot)).await;
        let state = query_param(&location(&res), "state").unwrap();
        let url = srv.url(&format!("/auth/discord/callback?code=x&state={state}&guild_id={guild_id}"));
        let res = owner.send(owner.get(&url)).await;
        assert_eq!(res.status(), 400, "guild_id {:.30}", guild_id);
        assert!(srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().discord_guild_id.is_none());
    }
    let actions: Vec<String> = srv.state.store.list_audit(100).unwrap().into_iter().map(|r| r.action).collect();
    assert!(!actions.iter().any(|a| a == "workspace:discord-connected"));
}

#[tokio::test]
async fn a_stray_callback_cannot_cancel_a_login_in_flight() {
    let (srv, _, _) = start_oauth(&["github", "google"], |_| {}).await;
    let b = Browser::new(&srv);
    let (_, state) = begin_login(&b, &srv, "github").await;
    // A third-party page navigates the browser to the callback with a made-up state.
    let res = callback(&b, &srv, "github", "junk", "mock-code").await;
    assert_eq!(res.status(), 400);
    assert!(set_cookies(&res).iter().all(|c| !c.starts_with("coordinate_oauth")), "{:?}", set_cookies(&res));
    assert!(b.cookie(&nonce_name(&state)).is_some());
    assert_eq!(callback(&b, &srv, "github", &state, "mock-code").await.status(), 302);

    // Flows started in parallel (another tab, another provider) do not overwrite each other.
    let b = Browser::new(&srv);
    let (_, first) = begin_login(&b, &srv, "github").await;
    let (_, second) = begin_login(&b, &srv, "google").await;
    assert_eq!(callback(&b, &srv, "github", &first, "mock-code").await.status(), 302);
    assert_eq!(callback(&b, &srv, "google", &second, "mock-code").await.status(), 302);
}

#[tokio::test]
async fn redirect_override_origin_is_accepted_for_cookie_posts() {
    let (srv, _, _) =
        start_oauth(&["github"], |c| c.github_oauth_redirect_uri = Some("https://relay.example/auth/github/callback".into()))
            .await;
    let b = seed_session(&srv, "github:123", "github");
    let post = |origin: &str| b.post_raw(&srv.url("/auth/logout")).header("origin", origin.to_string());
    assert_eq!(b.send(post("https://evil.example")).await.status(), 403);
    assert_eq!(b.send(post("https://relay.example")).await.status(), 200);
    assert_eq!(b.get_json(&srv, "/auth/me").await["authenticated"], false);
}

#[tokio::test]
async fn provider_requests_never_follow_redirects() {
    let hits = Arc::new(AtomicUsize::new(0));
    let internal = {
        let hits = hits.clone();
        let app = Router::new().fallback(move || {
            let hits = hits.clone();
            async move {
                hits.fetch_add(1, Ordering::SeqCst);
                (StatusCode::OK, Json(json!({"access_token": "mock-access"})))
            }
        });
        format!("http://{}/internal", serve(app).await)
    };
    let redirecting = {
        let app = Router::new().route(
            "/login/oauth/access_token",
            post(move || {
                let location = internal.clone();
                async move { (StatusCode::FOUND, [("location", location)]) }
            }),
        );
        format!("http://{}", serve(app).await)
    };
    let srv = start_custom(
        |c| (c.github_client_id, c.github_client_secret) = (Some("client-id".into()), Some("client-secret".into())),
        |state| state.github_web_base = redirecting,
    )
    .await;
    let b = Browser::new(&srv);
    let (_, state) = begin_login(&b, &srv, "github").await;
    assert_eq!(callback(&b, &srv, "github", &state, "mock-code").await.status(), 502);
    assert_eq!(hits.load(Ordering::SeqCst), 0, "the redirect target must never be requested");
}

// ------------------------------------------------------------ GitHub App mode

mod github_app_mode {
    use super::*;
    use axum::extract::{Path, Query};
    use axum::response::{IntoResponse, Response};
    use coordinate_server::config::GithubAppConfig;
    use coordinate_server::github_app::{parse_private_key, sweep_once};
    use ring::signature::{UnparsedPublicKey, RSA_PKCS1_2048_8192_SHA256};
    use std::collections::{BTreeSet, HashSet};

    const APP_KEY_PEM: &str = include_str!("fixtures/throwaway-app-key.pem");
    const APP_ID: &str = "424242";
    const MIN: i64 = 60 * 1000;

    // ---- mock GitHub

    struct Repo {
        id: u64,
        full_name: String,
        installation: u64,
        /// user id -> `admin` | `maintain` | `write` | `triage` | `read`
        access: HashMap<u64, &'static str>,
    }

    struct Data {
        users: HashMap<u64, String>,
        repos: Vec<Repo>,
        gone: HashSet<u64>,
        /// Installations that answer token requests with 403 (suspended).
        suspended: HashSet<u64>,
        /// Installations whose repository listing fails with 403.
        failing_installations: HashSet<u64>,
        /// Status for `/user/installations` and the per-installation repository listing.
        list_status: u16,
        /// `(status, throttled)` answer for the collaborator-permission endpoint.
        permission_override: Option<(u16, bool)>,
        token_ttl_secs: i64,
        mints: HashMap<u64, usize>,
        /// Token string -> repositories it is scoped to.
        scopes: HashMap<String, Vec<u64>>,
        /// Body of every installation-token request.
        token_requests: Vec<Value>,
    }

    struct MockGh {
        data: Mutex<Data>,
        permission_calls: AtomicUsize,
        id_lookups: AtomicUsize,
        public_key: Vec<u8>,
        jwt_failures: Mutex<Vec<String>>,
        jwts_ok: AtomicUsize,
        /// `(path, bearer)` of every request.
        calls: Mutex<Vec<(String, String)>>,
    }

    impl MockGh {
        fn mints(&self, installation: u64) -> usize {
            self.data.lock().unwrap().mints.get(&installation).copied().unwrap_or(0)
        }
        fn permission_calls(&self) -> usize {
            self.permission_calls.load(Ordering::SeqCst)
        }
        fn set_access(&self, repo: u64, user: u64, level: Option<&'static str>) {
            let mut d = self.data.lock().unwrap();
            let r = d.repos.iter_mut().find(|r| r.id == repo).unwrap();
            match level {
                Some(l) => r.access.insert(user, l),
                None => r.access.remove(&user),
            };
        }
    }

    fn repo(id: u64, full_name: &str, installation: u64, access: &[(u64, &'static str)]) -> Repo {
        Repo { id, full_name: full_name.into(), installation, access: access.iter().copied().collect() }
    }

    fn default_data() -> Data {
        Data {
            users: HashMap::from([
                (1, "alice".to_string()),
                (2, "bob".to_string()),
                (3, "carol".to_string()),
                (4, "octocat_acme".to_string()),
            ]),
            repos: vec![
                repo(100, "acme/api", 10, &[(1, "admin"), (2, "write")]),
                repo(101, "acme/web", 10, &[(1, "read"), (2, "read")]),
                repo(200, "bob/tool", 11, &[(2, "admin")]),
            ],
            gone: HashSet::new(),
            suspended: HashSet::new(),
            failing_installations: HashSet::new(),
            list_status: 200,
            permission_override: None,
            token_ttl_secs: 3600,
            mints: HashMap::new(),
            scopes: HashMap::new(),
            token_requests: Vec::new(),
        }
    }

    fn iso(secs: i64) -> String {
        let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let y = yoe + era * 400 + i64::from(m <= 2);
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
    }

    fn now_secs() -> i64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64
    }

    fn bearer(headers: &HeaderMap) -> String {
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .unwrap_or_default()
            .to_string()
    }

    fn record(gh: &MockGh, uri: &Uri, headers: &HeaderMap) -> String {
        let token = bearer(headers);
        gh.calls.lock().unwrap().push((uri.path().to_string(), token.clone()));
        token
    }

    fn unauthorized() -> Response {
        (StatusCode::UNAUTHORIZED, Json(json!({"message": "Bad credentials"}))).into_response()
    }

    fn user_token(token: &str) -> Option<u64> {
        token.strip_prefix("utok-")?.parse().ok()
    }

    fn installation_of(token: &str) -> Option<u64> {
        token.strip_prefix("itok-")?.split('-').next()?.parse().ok()
    }

    fn page_of<T: Clone>(items: &[T], q: &HashMap<String, String>) -> Vec<T> {
        let per: usize = q.get("per_page").and_then(|v| v.parse().ok()).unwrap_or(30);
        let page: usize = q.get("page").and_then(|v| v.parse().ok()).unwrap_or(1);
        items.iter().skip((page - 1) * per).take(per).cloned().collect()
    }

    fn permissions_of(level: &str) -> Value {
        let rank = ["read", "triage", "write", "maintain", "admin"].iter().position(|l| *l == level).unwrap();
        json!({"pull": true, "triage": rank >= 1, "push": rank >= 2, "maintain": rank >= 3, "admin": rank >= 4})
    }

    async fn gh_token(State(gh): State<Arc<MockGh>>, Form(form): Form<HashMap<String, String>>) -> Response {
        let uid = form.get("code").and_then(|c| c.strip_prefix("code-")).and_then(|u| u.parse::<u64>().ok());
        let valid = form.get("client_secret").map(String::as_str) == Some("client-secret")
            && form.get("code_verifier").is_some_and(|v| v.len() >= 43);
        match uid {
            Some(uid) if valid && gh.data.lock().unwrap().users.contains_key(&uid) => {
                Json(json!({"access_token": format!("utok-{uid}"), "token_type": "bearer"})).into_response()
            }
            _ => (StatusCode::BAD_REQUEST, Json(json!({"error": "bad_verification_code"}))).into_response(),
        }
    }

    async fn gh_me(State(gh): State<Arc<MockGh>>, uri: Uri, headers: HeaderMap) -> Response {
        let token = record(&gh, &uri, &headers);
        let d = gh.data.lock().unwrap();
        match user_token(&token).and_then(|id| d.users.get(&id).map(|l| (id, l.clone()))) {
            Some((id, login)) => Json(json!({"id": id, "login": login, "name": login})).into_response(),
            None => unauthorized(),
        }
    }

    async fn gh_user_by_id(
        State(gh): State<Arc<MockGh>>,
        Path(id): Path<u64>,
        uri: Uri,
        headers: HeaderMap,
    ) -> Response {
        let token = record(&gh, &uri, &headers);
        gh.id_lookups.fetch_add(1, Ordering::SeqCst);
        let d = gh.data.lock().unwrap();
        if installation_of(&token).is_none_or(|i| d.gone.contains(&i)) {
            return unauthorized();
        }
        match d.users.get(&id) {
            Some(login) => Json(json!({"id": id, "login": login, "type": "User"})).into_response(),
            None => (StatusCode::NOT_FOUND, Json(json!({"message": "Not Found"}))).into_response(),
        }
    }

    async fn gh_user_installations(
        State(gh): State<Arc<MockGh>>,
        Query(q): Query<HashMap<String, String>>,
        uri: Uri,
        headers: HeaderMap,
    ) -> Response {
        let token = record(&gh, &uri, &headers);
        let d = gh.data.lock().unwrap();
        let Some(uid) = user_token(&token) else { return unauthorized() };
        if d.list_status != 200 {
            return StatusCode::from_u16(d.list_status).unwrap().into_response();
        }
        let ids: Vec<u64> = d
            .repos
            .iter()
            .filter(|r| r.access.contains_key(&uid))
            .map(|r| r.installation)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let items: Vec<Value> = page_of(&ids, &q).into_iter().map(|id| json!({"id": id, "app_id": 424242})).collect();
        Json(json!({"total_count": ids.len(), "installations": items})).into_response()
    }

    async fn gh_installation_repos(
        State(gh): State<Arc<MockGh>>,
        Path(installation): Path<u64>,
        Query(q): Query<HashMap<String, String>>,
        uri: Uri,
        headers: HeaderMap,
    ) -> Response {
        let token = record(&gh, &uri, &headers);
        let d = gh.data.lock().unwrap();
        let Some(uid) = user_token(&token) else { return unauthorized() };
        if d.list_status != 200 || d.failing_installations.contains(&installation) {
            return StatusCode::from_u16(if d.list_status != 200 { d.list_status } else { 403 }).unwrap().into_response();
        }
        let repos: Vec<(u64, String, &str)> = d
            .repos
            .iter()
            .filter(|r| r.installation == installation)
            .filter_map(|r| r.access.get(&uid).map(|l| (r.id, r.full_name.clone(), *l)))
            .collect();
        let items: Vec<Value> = page_of(&repos, &q)
            .into_iter()
            .map(|(id, name, level)| json!({"id": id, "full_name": name, "permissions": permissions_of(level)}))
            .collect();
        Json(json!({"total_count": repos.len(), "repository_selection": "selected", "repositories": items}))
            .into_response()
    }

    fn check_jwt(gh: &MockGh, jwt: &str) -> Result<(), String> {
        let parts: Vec<&str> = jwt.split('.').collect();
        if parts.len() != 3 {
            return Err("not three parts".into());
        }
        let decode = |s: &str| -> Result<Value, String> {
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
        };
        if decode(parts[0])? != json!({"alg": "RS256", "typ": "JWT"}) {
            return Err("header".into());
        }
        let claims = decode(parts[1])?;
        let (iat, exp) = (claims["iat"].as_i64().ok_or("iat")?, claims["exp"].as_i64().ok_or("exp")?);
        let now = now_secs();
        if claims["iss"] != APP_ID {
            return Err("iss".into());
        }
        if !(now - 62..=now - 58).contains(&iat) {
            return Err(format!("iat {iat} vs now {now}"));
        }
        if !(now + 538..=now + 542).contains(&exp) {
            return Err(format!("exp {exp} vs now {now}"));
        }
        let signature = URL_SAFE_NO_PAD.decode(parts[2]).map_err(|e| e.to_string())?;
        UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, &gh.public_key)
            .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
            .map_err(|_| "signature".to_string())
    }

    async fn gh_access_token(
        State(gh): State<Arc<MockGh>>,
        Path(installation): Path<u64>,
        uri: Uri,
        headers: HeaderMap,
        Json(request): Json<Value>,
    ) -> Response {
        let jwt = record(&gh, &uri, &headers);
        if let Err(why) = check_jwt(&gh, &jwt) {
            gh.jwt_failures.lock().unwrap().push(why);
            return unauthorized();
        }
        gh.jwts_ok.fetch_add(1, Ordering::SeqCst);
        let mut d = gh.data.lock().unwrap();
        d.token_requests.push(request.clone());
        if d.gone.contains(&installation) {
            return (StatusCode::NOT_FOUND, Json(json!({"message": "Not Found"}))).into_response();
        }
        if d.suspended.contains(&installation) {
            return (StatusCode::FORBIDDEN, Json(json!({"message": "This installation has been suspended"}))).into_response();
        }
        let scope: Vec<u64> = request["repository_ids"]
            .as_array()
            .map(|ids| ids.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        if scope.iter().any(|id| !d.repos.iter().any(|r| r.id == *id && r.installation == installation)) {
            return (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({"message": "repository not accessible"}))).into_response();
        }
        let n = d.mints.entry(installation).or_insert(0);
        *n += 1;
        let token = format!("itok-{installation}-{n}");
        d.scopes.insert(token.clone(), scope);
        let expires = iso(now_secs() + d.token_ttl_secs);
        (StatusCode::CREATED, Json(json!({"token": token, "expires_at": expires}))).into_response()
    }

    async fn gh_permission(
        State(gh): State<Arc<MockGh>>,
        Path((repo_id, login)): Path<(u64, String)>,
        uri: Uri,
        headers: HeaderMap,
    ) -> Response {
        let token = record(&gh, &uri, &headers);
        gh.permission_calls.fetch_add(1, Ordering::SeqCst);
        let d = gh.data.lock().unwrap();
        let Some(installation) = installation_of(&token).filter(|i| !d.gone.contains(i)) else {
            return unauthorized();
        };
        if let Some((status, throttled)) = d.permission_override {
            let mut res = (StatusCode::from_u16(status).unwrap(), Json(json!({"message": "nope"}))).into_response();
            if throttled {
                res.headers_mut().insert("x-ratelimit-remaining", "0".parse().unwrap());
            }
            return res;
        }
        let in_scope = d.scopes.get(&token).is_none_or(|ids| ids.is_empty() || ids.contains(&repo_id));
        let Some(repo) = d.repos.iter().find(|r| r.id == repo_id && r.installation == installation).filter(|_| in_scope)
        else {
            return (StatusCode::NOT_FOUND, Json(json!({"message": "Not Found"}))).into_response();
        };
        let Some((uid, _)) = d.users.iter().find(|(_, l)| **l == login) else {
            return (StatusCode::NOT_FOUND, Json(json!({"message": "Not Found"}))).into_response();
        };
        let (permission, role) = match repo.access.get(uid).copied() {
            Some("admin") => ("admin", "admin"),
            Some("maintain") => ("write", "maintain"),
            Some("write") => ("write", "write"),
            Some("triage") => ("read", "triage"),
            Some("read") => ("read", "read"),
            _ => ("none", "none"),
        };
        Json(json!({"permission": permission, "role_name": role, "user": {"id": uid, "login": login}}))
            .into_response()
    }

    struct App {
        srv: TestServer,
        gh: Arc<MockGh>,
    }

    async fn start_app_with(configure: impl FnOnce(&mut ServerConfig), setup: impl FnOnce(&mut Data)) -> App {
        start_app_full(configure, setup, |_| {}).await
    }

    async fn start_app_full(
        configure: impl FnOnce(&mut ServerConfig),
        setup: impl FnOnce(&mut Data),
        tweak: impl FnOnce(&mut AppState),
    ) -> App {
        let mut data = default_data();
        setup(&mut data);
        let public_key = parse_private_key(APP_KEY_PEM).unwrap().public_key_der().to_vec();
        let gh = Arc::new(MockGh {
            data: Mutex::new(data),
            permission_calls: AtomicUsize::new(0),
            id_lookups: AtomicUsize::new(0),
            public_key,
            jwt_failures: Mutex::new(Vec::new()),
            jwts_ok: AtomicUsize::new(0),
            calls: Mutex::new(Vec::new()),
        });
        let router = Router::new()
            .route("/login/oauth/access_token", post(gh_token))
            .route("/user", get(gh_me))
            .route("/user/{id}", get(gh_user_by_id))
            .route("/user/installations", get(gh_user_installations))
            .route("/user/installations/{id}/repositories", get(gh_installation_repos))
            .route("/app/installations/{id}/access_tokens", post(gh_access_token))
            .route("/repositories/{id}/collaborators/{login}/permission", get(gh_permission))
            .with_state(gh.clone());
        let base = format!("http://{}", serve(router).await);
        let srv = start_custom(
            |c| {
                c.github_client_id = Some("client-id".into());
                c.github_client_secret = Some("client-secret".into());
                c.github_app = Some(GithubAppConfig::new(APP_ID, "coordinate-test", APP_KEY_PEM).unwrap());
                configure(c);
            },
            |state| {
                state.github_web_base = base.clone();
                state.github_api_base = base.clone();
                tweak(state);
            },
        )
        .await;
        App { srv, gh }
    }

    async fn start_app() -> App {
        start_app_with(|_| {}, |_| {}).await
    }

    // ---- helpers

    async fn login_gh(app: &App, uid: u64) -> (Browser, Value) {
        let b = Browser::new(&app.srv);
        let (_, state) = begin_login(&b, &app.srv, "github").await;
        let res = callback(&b, &app.srv, "github", &state, &format!("code-{uid}")).await;
        assert_eq!(res.status(), 302, "login as {uid}");
        assert_eq!(location(&res), "/");
        let me = b.get_json(&app.srv, "/auth/me").await;
        assert_eq!(me["user"]["id"], format!("github:{uid}"), "{me}");
        (b, me)
    }

    async fn mint(app: &App, b: &Browser, workspace: &str) -> reqwest::Response {
        let url = app.srv.url(&format!("/api/workspaces/{workspace}/peers"));
        b.send(b.post(&url).json(&json!({"displayName": "agent"}))).await
    }

    async fn mint_ok(app: &App, b: &Browser, workspace: &str) -> Value {
        let res = mint(app, b, workspace).await;
        assert_eq!(res.status(), 201, "mint on {workspace}");
        res.json().await.unwrap()
    }

    fn workspace_ids(me: &Value) -> Vec<String> {
        me["workspaces"].as_array().unwrap().iter().map(|w| w["workspaceId"].as_str().unwrap().to_string()).collect()
    }

    fn age_member(app: &App, workspace: &str, user: &str, minutes: i64) {
        let n = app
            .srv
            .state
            .store
            .lock()
            .execute(
                "UPDATE workspace_members SET checked_at = ?3 WHERE workspace_id = ?1 AND user_id = ?2",
                rusqlite::params![workspace, user, coordinate_server::store::now_ms() - minutes * MIN],
            )
            .unwrap();
        assert_eq!(n, 1, "{workspace} {user}");
    }

    fn checked_at(app: &App, workspace: &str, user: &str) -> i64 {
        app.srv.state.store.get_member(workspace, user).unwrap().unwrap().checked_at
    }

    fn peer_is_live(app: &App, secret: &str) -> bool {
        app.srv.state.store.find_peer_by_secret_hash(&hash_secret(secret)).unwrap().is_some()
    }

    fn hello_frame() -> Value {
        json!({"type": "hello", "protocolVersion": 1, "clientVersion": "e2e", "projectId": "proj", "branch": "main"})
    }

    /// Connects and says hello; `Ok(welcome)` or `Err(error frame)`.
    async fn try_hello(app: &App, secret: &str) -> Result<Peer, Value> {
        let mut peer = Peer::connect(app.srv.addr, secret).await;
        peer.send(hello_frame()).await;
        let frame = peer.recv().await;
        if frame["type"] == "welcome" {
            Ok(peer)
        } else {
            assert!(peer.recv_opt(Duration::from_secs(3)).await.is_none(), "socket closes after the error");
            Err(frame)
        }
    }

    async fn expect_kicked(peer: &mut Peer) {
        let frame = peer.recv().await;
        assert_eq!((frame["type"].as_str(), frame["code"].as_str()), (Some("error"), Some("ACCESS_REVOKED")), "{frame}");
        assert!(peer.recv_opt(Duration::from_secs(3)).await.is_none(), "socket closes");
    }

    // ---- tests

    #[tokio::test]
    async fn login_syncs_repositories_into_workspaces_and_memberships() {
        let app = start_app().await;
        let (alice, me) = login_gh(&app, 1).await;
        assert_eq!(
            me["githubApp"],
            json!({"enabled": true, "installUrl": "https://github.com/apps/coordinate-test/installations/new"})
        );
        assert_eq!(me["providers"], json!([{"id": "github", "name": "GitHub"}]));
        let ws = me["workspaces"].as_array().unwrap();
        assert_eq!(ws.len(), 2);
        assert_eq!(
            (ws[0]["workspaceId"].as_str(), ws[0]["name"].as_str(), ws[0]["fullName"].as_str(), ws[0]["permission"].as_str(), ws[0]["github"].as_bool()),
            (Some("gh_100"), Some("acme/api"), Some("acme/api"), Some("admin"), Some(true))
        );
        assert_eq!((ws[1]["workspaceId"].as_str(), ws[1]["permission"].as_str()), (Some("gh_101"), Some("pull")));

        let store = &app.srv.state.store;
        let w = store.get_workspace("gh_100").unwrap().unwrap();
        assert_eq!(
            (w.github_repo_id, w.github_installation_id, w.github_full_name.as_deref(), w.owner_discord_id.as_deref()),
            (Some(100), Some(10), Some("acme/api"), None)
        );
        assert_eq!(store.get_member("gh_100", "github:1").unwrap().unwrap().permission, "admin");
        assert!(store.get_member("gh_200", "github:1").unwrap().is_none());

        // The sync used the user's token on the user endpoints only, and the token is stored nowhere.
        {
            let calls = app.gh.calls.lock().unwrap();
            let paths: Vec<&str> = calls.iter().map(|(p, _)| p.as_str()).collect();
            assert_eq!(paths, ["/user", "/user/installations", "/user/installations/10/repositories"]);
            assert!(calls.iter().all(|(_, t)| t == "utok-1"));
        }
        let leaked: i64 = store
            .lock()
            .query_row(
                "SELECT (SELECT COUNT(*) FROM audit WHERE detail LIKE '%utok%')
                      + (SELECT COUNT(*) FROM oauth_sessions WHERE username LIKE '%utok%' OR session_token_hash LIKE '%utok%')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(leaked, 0);
        // No installation token was needed for the login.
        assert_eq!(app.gh.mints(10), 0);

        // Different users see different repositories, never each other's.
        let (bob, bob_me) = login_gh(&app, 2).await;
        assert_eq!(workspace_ids(&bob_me), ["gh_100", "gh_101", "gh_200"]);
        let (carol, carol_me) = login_gh(&app, 3).await;
        assert_eq!(carol_me["workspaces"], json!([]));
        assert_eq!(workspace_ids(&alice.get_json(&app.srv, "/auth/me").await), ["gh_100", "gh_101"]);
        assert_eq!(bob_me["workspaces"][0]["permission"], "push");
        assert_eq!(bob_me["workspaces"][2]["fullName"], "bob/tool");
        let _ = (bob, carol);
    }
    #[tokio::test]
    async fn only_members_mint_and_workspaces_cannot_be_created_or_joined() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let (carol, _) = login_gh(&app, 3).await;

        // Any permission may mint, as the numeric-id identity.
        let minted = mint_ok(&app, &alice, "gh_100").await;
        assert_eq!(minted["workspaceId"], "gh_100");
        assert_eq!(minted["name"], "acme/api");
        let peer = app.srv.state.store.get_peer(minted["instanceId"].as_str().unwrap()).unwrap().unwrap();
        assert_eq!((peer.owner_discord_id.as_str(), peer.workspace_id.as_str()), ("github:1", "gh_100"));
        mint_ok(&app, &alice, "gh_101").await; // read-only
        mint_ok(&app, &bob, "gh_100").await;

        // Non-members, strangers' repositories and unknown workspaces are 403; no session is 401.
        for (who, ws) in [(&alice, "gh_200"), (&carol, "gh_100"), (&bob, "gh_999"), (&carol, "ws_nope")] {
            assert_eq!(mint(&app, who, ws).await.status(), 403, "{ws}");
        }
        let anon = Browser::new(&app.srv);
        assert_eq!(mint(&app, &anon, "gh_100").await.status(), 401);
        // Cross-origin cookie posts are refused.
        let res = alice
            .send(
                alice
                    .client
                    .post(app.srv.url("/api/workspaces/gh_100/peers"))
                    .header("cookie", alice.cookie_header().unwrap())
                    .header("origin", "https://evil.example")
                    .json(&json!({"displayName": "x"})),
            )
            .await;
        assert_eq!(res.status(), 403);

        // The secret works for a fresh membership without asking GitHub.
        let secret = minted["peerSecret"].as_str().unwrap();
        let mut socket = try_hello(&app, secret).await.expect("member connects");
        assert!(socket.ok("status", json!({})).await.is_object());
        assert_eq!(app.gh.permission_calls(), 0);

        // No anonymous workspaces and no invite codes: 410 for everyone.
        for who in [&alice, &anon] {
            let res = who
                .send(who.post(&app.srv.url("/api/workspaces")).json(&json!({"name": "x", "displayName": "y"})))
                .await;
            assert_eq!(res.status(), 410);
            assert_eq!(res.json::<Value>().await.unwrap(), json!({"error": "Workspaces come from GitHub repositories"}));
            let res = who
                .send(who.post(&app.srv.url("/api/workspaces/join")).json(&json!({"inviteCode": "join_x", "displayName": "y"})))
                .await;
            assert_eq!(res.status(), 410);
            assert_eq!(res.json::<Value>().await.unwrap(), json!({"error": "Workspaces come from GitHub repositories"}));
        }
        assert_eq!(app.srv.state.store.list_peers().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn only_github_is_offered_in_app_mode() {
        let app = start_app_with(
            |c| {
                c.discord_client_id = Some("d".into());
                c.discord_client_secret = Some("s".into());
                c.google_client_id = Some("g".into());
                c.google_client_secret = Some("s".into());
            },
            |_| {},
        )
        .await;
        let only_github = json!({"providers": [{"id": "github", "name": "GitHub"}]});
        assert_eq!(http().get(app.srv.url("/auth/providers")).send().await.unwrap().json::<Value>().await.unwrap(), only_github);
        let me: Value = http().get(app.srv.url("/auth/me")).send().await.unwrap().json().await.unwrap();
        assert_eq!(me, json!({"authenticated": false, "providers": only_github["providers"]}));
        let health: Value = http().get(app.srv.url("/health")).send().await.unwrap().json().await.unwrap();
        assert_eq!(health["oauthEnabled"], true);

        // Without the App, nothing GitHub-specific shows up.
        let (plain, _, _) = start_oauth(&["github"], |_| {}).await;
        let b = seed_session(&plain, "github:1", "github");
        let me = b.get_json(&plain, "/auth/me").await;
        assert!(me.get("githubApp").is_none(), "{me}");
    }

    #[tokio::test]
    async fn legacy_workspaces_stay_with_their_owner() {
        let app = start_app().await;
        let legacy = seed_session(&app.srv, "1234567890", "discord");
        app.srv.state.store.create_workspace("ws_legacy", "Legacy", "hash", Some("1234567890")).unwrap();
        let me = legacy.get_json(&app.srv, "/auth/me").await;
        assert_eq!(me["workspaces"][0]["workspaceId"], "ws_legacy");
        assert_eq!(me["workspaces"][0]["github"], false);
        mint_ok(&app, &legacy, "ws_legacy").await;
        let (alice, _) = login_gh(&app, 1).await;
        assert_eq!(mint(&app, &alice, "ws_legacy").await.status(), 403);
        let res = legacy
            .send(legacy.post(&app.srv.url("/api/workspaces")).json(&json!({"name": "x", "displayName": "y"})))
            .await;
        assert_eq!(res.status(), 410);
        // GitHub members cannot reach a legacy workspace and legacy owners cannot reach a repository.
        assert_eq!(mint(&app, &legacy, "gh_100").await.status(), 403);
    }

    #[tokio::test]
    async fn next_sync_removes_lost_repositories_and_revokes_their_peers() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let a_web = mint_ok(&app, &alice, "gh_101").await;
        let a_api = mint_ok(&app, &alice, "gh_100").await;
        let b_web = mint_ok(&app, &bob, "gh_101").await;
        let (a_web_secret, a_api_secret, b_web_secret) = (
            a_web["peerSecret"].as_str().unwrap(),
            a_api["peerSecret"].as_str().unwrap(),
            b_web["peerSecret"].as_str().unwrap(),
        );
        let mut live = try_hello(&app, a_web_secret).await.unwrap();
        let mut other_repo = try_hello(&app, a_api_secret).await.unwrap();
        let mut bobs = try_hello(&app, b_web_secret).await.unwrap();

        app.gh.set_access(101, 1, None);
        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(workspace_ids(&me), ["gh_100"]);
        assert!(app.srv.state.store.get_member("gh_101", "github:1").unwrap().is_none());
        assert!(!peer_is_live(&app, a_web_secret), "peer on the lost repository is revoked");
        expect_kicked(&mut live).await;
        assert!(Peer::try_connect(app.srv.addr, a_web_secret).await.is_err(), "revoked secret cannot reconnect");
        assert_eq!(mint(&app, &alice, "gh_101").await.status(), 403);

        // Everything else is untouched.
        assert!(peer_is_live(&app, a_api_secret) && peer_is_live(&app, b_web_secret));
        assert!(other_repo.ok("status", json!({})).await.is_object());
        assert!(bobs.ok("status", json!({})).await.is_object());
        assert!(app.srv.state.store.get_member("gh_101", "github:2").unwrap().is_some());
        let actions: Vec<String> = app.srv.state.store.list_audit(100).unwrap().into_iter().map(|r| r.action).collect();
        assert!(actions.contains(&"github:member-removed".to_string()), "{actions:?}");
    }

    #[tokio::test]
    async fn stale_membership_is_reverified_on_hello_and_revoked_when_access_is_lost() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();

        // Fresh: no GitHub traffic.
        drop(try_hello(&app, &secret).await.unwrap());
        assert_eq!(app.gh.permission_calls(), 0);

        // Stale but still a member: one installation token, one lookup of the login by numeric id, one
        // permission check, and the membership is stamped again.
        age_member(&app, "gh_100", "github:1", 20);
        let before = checked_at(&app, "gh_100", "github:1");
        let mut socket = try_hello(&app, &secret).await.unwrap();
        assert!(socket.ok("status", json!({})).await.is_object());
        assert_eq!((app.gh.mints(10), app.gh.permission_calls(), app.gh.id_lookups.load(Ordering::SeqCst)), (1, 1, 1));
        assert!(checked_at(&app, "gh_100", "github:1") > before + 10 * MIN);
        drop(try_hello(&app, &secret).await.unwrap());
        assert_eq!(app.gh.permission_calls(), 1, "fresh again");

        // The permission follows GitHub.
        app.gh.set_access(100, 1, Some("write"));
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.unwrap());
        assert_eq!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().unwrap().permission, "push");

        // Access lost on GitHub: the next stale hello is refused and the peer is gone for good.
        app.gh.set_access(100, 1, None);
        age_member(&app, "gh_100", "github:1", 20);
        let err = try_hello(&app, &secret).await.err().expect("hello refused");
        assert_eq!(err["code"], "ACCESS_REVOKED");
        assert!(!peer_is_live(&app, &secret));
        assert!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().is_none());
        expect_kicked(&mut socket).await;
        assert!(Peer::try_connect(app.srv.addr, &secret).await.is_err());
        assert!(app.gh.jwt_failures.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn mint_reverifies_a_stale_membership() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        age_member(&app, "gh_100", "github:1", 20);
        app.gh.set_access(100, 1, None);
        assert_eq!(mint(&app, &alice, "gh_100").await.status(), 403);
        assert!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().is_none());
    }

    #[tokio::test]
    async fn github_outages_keep_access_for_an_hour_then_fail_closed() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        app.gh.data.lock().unwrap().permission_override = Some((502, false));

        // Within the grace the old answer stands and nothing is stamped.
        age_member(&app, "gh_100", "github:1", 20);
        let stamp = checked_at(&app, "gh_100", "github:1");
        drop(try_hello(&app, &secret).await.expect("kept within the hour"));
        assert_eq!(checked_at(&app, "gh_100", "github:1"), stamp);
        assert!(app.gh.permission_calls() >= 1);

        // Rate limiting (403 with an exhausted quota) says nothing about the user either.
        app.gh.data.lock().unwrap().permission_override = Some((403, true));
        drop(try_hello(&app, &secret).await.expect("rate limits are not revocations"));
        assert!(peer_is_live(&app, &secret));

        // Past the grace: refused, but nothing is deleted, so recovery restores access.
        app.gh.data.lock().unwrap().permission_override = Some((502, false));
        age_member(&app, "gh_100", "github:1", 70);
        let err = try_hello(&app, &secret).await.err().expect("fails closed");
        assert_eq!(err["code"], "ACCESS_REVOKED");
        assert!(peer_is_live(&app, &secret));
        assert!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().is_some());

        app.gh.data.lock().unwrap().permission_override = None;
        drop(try_hello(&app, &secret).await.expect("GitHub is back"));
        assert!(checked_at(&app, "gh_100", "github:1") > coordinate_server::store::now_ms() - MIN);

        // A 403 proves nothing about the user (allow lists, secondary rate limits): it is an outage, not a revocation.
        app.gh.data.lock().unwrap().permission_override = Some((403, false));
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.expect("kept within the grace"));
        assert!(peer_is_live(&app, &secret));

        // Only an explicit "no access" revokes.
        app.gh.data.lock().unwrap().permission_override = None;
        app.gh.set_access(100, 1, None);
        age_member(&app, "gh_100", "github:1", 20);
        assert!(try_hello(&app, &secret).await.is_err());
        assert!(!peer_is_live(&app, &secret));
    }

    #[tokio::test]
    async fn installation_tokens_are_cached_until_shortly_before_expiry() {
        let app = start_app_with(|_| {}, |d| {
            // Installation 11 hands out tokens that are already inside the refresh margin.
            d.repos.push(repo(300, "short/lived", 12, &[(1, "read"), (2, "read")]));
            d.token_ttl_secs = 240;
        })
        .await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let a = mint_ok(&app, &alice, "gh_300").await["peerSecret"].as_str().unwrap().to_string();
        let b = mint_ok(&app, &bob, "gh_300").await["peerSecret"].as_str().unwrap().to_string();
        for _ in 0..2 {
            for (user, secret) in [("github:1", &a), ("github:2", &b)] {
                age_member(&app, "gh_300", user, 20);
                drop(try_hello(&app, secret).await.unwrap());
            }
        }
        assert_eq!(app.gh.mints(12), 4, "a token inside the five-minute margin is never reused");

        // One-hour tokens are reused across users and checks.
        app.gh.data.lock().unwrap().token_ttl_secs = 3600;
        let a = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        let b = mint_ok(&app, &bob, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        for _ in 0..2 {
            for (user, secret) in [("github:1", &a), ("github:2", &b)] {
                age_member(&app, "gh_100", user, 20);
                drop(try_hello(&app, secret).await.unwrap());
            }
        }
        assert_eq!(app.gh.mints(10), 1);
        assert_eq!(app.gh.permission_calls(), 8);
        // Every minted token was requested with a valid RS256 App JWT.
        assert!(app.gh.jwt_failures.lock().unwrap().is_empty(), "{:?}", app.gh.jwt_failures.lock().unwrap());
        assert_eq!(app.gh.jwts_ok.load(Ordering::SeqCst), 5);
    }

    #[tokio::test]
    async fn a_bad_app_jwt_is_never_mistaken_for_a_revocation() {
        // The relay is configured with a different key than the one GitHub knows.
        let other = include_str!("fixtures/throwaway-other-key.pem");
        let app = start_app_with(
            |c| c.github_app = Some(GithubAppConfig::new(APP_ID, "coordinate-test", other).unwrap()),
            |_| {},
        )
        .await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.expect("signature failure is a GitHub-side error: grace applies"));
        assert_eq!(app.gh.jwt_failures.lock().unwrap().as_slice(), ["signature"]);
        assert!(peer_is_live(&app, &secret));
    }

    #[tokio::test]
    async fn renaming_a_repository_keeps_its_workspace() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        app.gh.data.lock().unwrap().repos[0].full_name = "acme/api-v2".into();

        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(workspace_ids(&me), ["gh_100", "gh_101"]);
        let renamed = me["workspaces"].as_array().unwrap().iter().find(|w| w["workspaceId"] == "gh_100").unwrap().clone();
        assert_eq!((renamed["name"].as_str(), renamed["fullName"].as_str()), (Some("acme/api-v2"), Some("acme/api-v2")));
        let rows: i64 = app.srv.state.store.lock().query_row("SELECT COUNT(*) FROM workspaces WHERE github_repo_id = 100", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 1);
        // The existing peer keeps working and later checks use the new name.
        assert!(peer_is_live(&app, &secret));
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.unwrap());
        assert_eq!(app.gh.permission_calls(), 1);
    }


    #[tokio::test]
    async fn a_vanished_installation_is_refused_but_revoked_only_when_gone_twice() {
        let app = start_app_with(|_| {}, |d| d.repos.push(repo(300, "gone/repo", 12, &[(1, "read"), (2, "write")]))).await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let a = mint_ok(&app, &alice, "gh_300").await["peerSecret"].as_str().unwrap().to_string();
        let b = mint_ok(&app, &bob, "gh_300").await["peerSecret"].as_str().unwrap().to_string();
        let keep = mint_ok(&app, &bob, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        let mut bobs_socket = try_hello(&app, &b).await.unwrap();

        // First sighting: alice is refused, nothing is revoked or deleted, bob is not disturbed.
        app.gh.data.lock().unwrap().gone.insert(12);
        age_member(&app, "gh_300", "github:1", 20);
        assert_eq!(try_hello(&app, &a).await.err().expect("refused")["code"], "ACCESS_REVOKED");
        assert!(peer_is_live(&app, &a) && peer_is_live(&app, &b));
        assert!(app.srv.state.store.get_member("gh_300", "github:1").unwrap().is_some());
        assert!(bobs_socket.ok("status", json!({})).await.is_object());
        // Seen again within five minutes: still only refused.
        assert!(try_hello(&app, &a).await.is_err());
        assert!(peer_is_live(&app, &a));

        // It comes back (suspension lifted): access is restored with the same secret.
        app.gh.data.lock().unwrap().gone.remove(&12);
        drop(try_hello(&app, &a).await.expect("restored"));
        assert!(app.srv.state.store.get_member("gh_300", "github:1").unwrap().is_some());
        assert!(app.srv.state.github.gone_since.lock().unwrap().is_empty(), "recovery forgets the sighting");

        // Gone again, and still gone five minutes after the first sighting: now it is permanent for everyone.
        app.gh.data.lock().unwrap().gone.insert(12);
        age_member(&app, "gh_300", "github:1", 20);
        assert!(try_hello(&app, &a).await.is_err());
        assert!(peer_is_live(&app, &a));
        let long_ago = coordinate_server::store::now_ms() - 6 * MIN;
        *app.srv.state.github.gone_since.lock().unwrap().get_mut("gh_300").unwrap() = long_ago;
        assert!(try_hello(&app, &a).await.is_err());
        assert!(!peer_is_live(&app, &a) && !peer_is_live(&app, &b));
        expect_kicked(&mut bobs_socket).await;
        assert!(app.srv.state.store.get_member("gh_300", "github:2").unwrap().is_none());
        assert!(peer_is_live(&app, &keep), "other repositories are unaffected");
    }

    #[tokio::test]
    async fn a_suspended_installation_and_a_reinstall_are_recoverable() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();

        // Suspended (403 on the token endpoint): refused, nothing revoked.
        app.gh.data.lock().unwrap().suspended.insert(10);
        age_member(&app, "gh_100", "github:1", 20);
        assert!(try_hello(&app, &secret).await.is_err());
        assert!(peer_is_live(&app, &secret));
        assert!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().is_some());

        // Uninstalled and reinstalled under a new installation id: the next login moves the workspaces
        // to it and the old secret works again without minting a new one.
        {
            let mut d = app.gh.data.lock().unwrap();
            d.suspended.clear();
            d.gone.insert(10);
            for r in d.repos.iter_mut().filter(|r| r.installation == 10) {
                r.installation = 13;
            }
        }
        assert!(try_hello(&app, &secret).await.is_err(), "the old installation id is gone");
        assert!(peer_is_live(&app, &secret));
        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(workspace_ids(&me), ["gh_100", "gh_101"]);
        assert_eq!(app.srv.state.store.get_workspace("gh_100").unwrap().unwrap().github_installation_id, Some(13));
        drop(try_hello(&app, &secret).await.expect("restored by the sync"));
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.expect("verified through the new installation"));
        assert_eq!(app.gh.mints(13), 1);
    }

    #[tokio::test]
    async fn a_repository_missing_from_the_installation_is_revoked_only_when_gone_twice() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let a = mint_ok(&app, &alice, "gh_101").await["peerSecret"].as_str().unwrap().to_string();
        let b = mint_ok(&app, &bob, "gh_101").await["peerSecret"].as_str().unwrap().to_string();
        app.gh.data.lock().unwrap().repos.retain(|r| r.id != 101);
        age_member(&app, "gh_101", "github:1", 20);
        // The scoped token request itself is refused (422): refused now, kept.
        assert!(try_hello(&app, &a).await.is_err());
        assert!(peer_is_live(&app, &a) && peer_is_live(&app, &b));
        *app.srv.state.github.gone_since.lock().unwrap().get_mut("gh_101").unwrap() = coordinate_server::store::now_ms() - 6 * MIN;
        assert!(try_hello(&app, &a).await.is_err());
        assert!(!peer_is_live(&app, &a) && !peer_is_live(&app, &b));
    }

    #[tokio::test]
    async fn the_sweep_reverifies_stale_members_with_live_peers_and_drops_their_sockets() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let (_carol, _) = login_gh(&app, 3).await;
        let a = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        let b = mint_ok(&app, &bob, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        let mut alice_socket = try_hello(&app, &a).await.unwrap();
        let mut bob_socket = try_hello(&app, &b).await.unwrap();

        // Fresh members are left alone.
        assert_eq!(sweep_once(&app.srv.state).await, 0);
        assert_eq!(app.gh.permission_calls(), 0);

        // Between the sweep threshold (10 min) and the hello threshold (15 min): the sweep catches
        // alice's loss without waiting for her next hello; bob is confirmed and stamped.
        app.gh.set_access(100, 1, None);
        age_member(&app, "gh_100", "github:1", 12);
        age_member(&app, "gh_100", "github:2", 12);
        assert_eq!(sweep_once(&app.srv.state).await, 1);
        expect_kicked(&mut alice_socket).await;
        assert!(!peer_is_live(&app, &a) && peer_is_live(&app, &b));
        assert!(bob_socket.ok("status", json!({})).await.is_object());
        assert!(checked_at(&app, "gh_100", "github:2") > coordinate_server::store::now_ms() - MIN);
        // Members without live peers cost nothing: carol (stale, no peers) was never looked up.
        app.srv.state.store.lock().execute("UPDATE workspace_members SET checked_at = 1", []).unwrap();
        let calls = app.gh.permission_calls();
        assert_eq!(sweep_once(&app.srv.state).await, 0);
        assert_eq!(app.gh.permission_calls(), calls + 1, "only bob");
    }

    #[tokio::test]
    async fn a_failed_sync_changes_nothing_and_does_not_block_login() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        app.gh.data.lock().unwrap().list_status = 500;
        let (b, me) = login_gh(&app, 1).await;
        assert_eq!(workspace_ids(&me), ["gh_100", "gh_101"]);
        assert!(peer_is_live(&app, &secret));
        assert_eq!(mint(&app, &b, "gh_100").await.status(), 201);
        app.gh.data.lock().unwrap().list_status = 200;
    }

    #[tokio::test]
    async fn large_listings_are_paged_and_capped_without_revoking() {
        let many = |from: u64, n: u64| (from..from + n).map(|i| repo(i, &format!("big/r{i}"), 20, &[(1, "read")])).collect::<Vec<_>>();
        let app = start_app_with(|_| {}, |d| {
            d.repos = many(1000, 150);
        })
        .await;
        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(me["workspaces"].as_array().unwrap().len(), 150, "two pages");

        let app = start_app_with(|_| {}, |d| {
            d.repos = many(1000, 250);
        })
        .await;
        app.srv
            .state
            .store
            .sync_github_memberships(
                "github:1",
                &[coordinate_server::store::RepoGrant { repo_id: 7, installation_id: 20, full_name: "old/kept".into(), permission: "pull".into() }],
                true,
            )
            .unwrap();
        let (_, me) = login_gh(&app, 1).await;
        // 200 workspaces per account and sync; the listing is partial, so the earlier membership survives.
        assert_eq!(me["workspaces"].as_array().unwrap().len(), 201);
        assert!(app.srv.state.store.get_member("gh_7", "github:1").unwrap().is_some());
    }

    #[tokio::test]
    async fn app_install_return_restarts_the_login() {
        let app = start_app().await;
        // GitHub's "request user authorization during installation" lands on the callback without our state.
        let res = http().get(app.srv.url("/auth/github/callback?code=abc&installation_id=5&setup_action=install")).send().await.unwrap();
        assert_eq!(res.status(), 302);
        assert_eq!(res.headers()["location"], "/auth/github");
        let res = http().get(app.srv.url("/auth/github/callback?code=abc")).send().await.unwrap();
        assert_eq!(res.status(), 400);
        // The restarted login is the ordinary consent redirect.
        let res = http().get(app.srv.url("/auth/github")).send().await.unwrap();
        assert_eq!(res.status(), 302);
        assert!(location(&res).contains("/login/oauth/authorize?"));
    }

    #[tokio::test]
    async fn github_workspaces_fail_closed_without_the_app() {
        let (srv, _, _) = start_oauth(&["github"], |_| {}).await;
        srv.state
            .store
            .sync_github_memberships(
                "github:1",
                &[coordinate_server::store::RepoGrant { repo_id: 5, installation_id: 1, full_name: "o/r".into(), permission: "admin".into() }],
                true,
            )
            .unwrap();
        let b = seed_session(&srv, "github:1", "github");
        let mint = srv.url("/api/workspaces/gh_5/peers");
        assert_eq!(b.send(b.post(&mint).json(&json!({"displayName": "x"}))).await.status(), 403);
        // A peer that exists anyway cannot connect: nothing can vouch for the repository.
        srv.state.store.issue_peer("inst_x", "github:1", "X", &hash_secret("s3cret"), "gh_5").unwrap();
        let mut p = Peer::connect(srv.addr, "s3cret").await;
        p.send(hello_frame()).await;
        assert_eq!(p.recv().await["code"], "ACCESS_REVOKED");
    }

    #[tokio::test]
    async fn landing_page_has_the_github_app_flow() {
        let app = start_app().await;
        let html = http().get(app.srv.url("/")).send().await.unwrap().text().await.unwrap();
        for needle in ["Connect agent", "Add repository", "Refresh", "installation_id", "githubApp", "/auth/github"] {
            assert!(html.contains(needle), "relay.html lacks {needle:?}");
        }
        for sink in ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write"] {
            assert!(!html.contains(sink), "relay.html must not use {sink}");
        }
    }
    #[tokio::test]
    async fn github_workspace_audit_follows_repo_access() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let minted = mint_ok(&app, &alice, "gh_100").await;
        let inst = minted["instanceId"].as_str().unwrap();

        // A repository member sees the workspace audit and their own peers.
        let audit_url = app.srv.url("/api/workspaces/gh_100/audit");
        let audit: Value = alice.send(alice.get(&audit_url)).await.json().await.unwrap();
        let text: Vec<String> = audit["events"].as_array().unwrap().iter()
            .map(|e| format!("{} {}", e["action"], e["detail"])).collect();
        assert!(text.iter().any(|t| t.contains("peer:minted") && t.contains(inst)), "{text:?}");

        // A user without repository access is refused, exactly like mint_peer.
        let (mallory, _) = login_gh(&app, 3).await;
        assert_eq!(mallory.send(mallory.get(&audit_url)).await.status(), 403);
        assert_eq!(mint(&app, &mallory, "gh_100").await.status(), 403);
    }

    #[tokio::test]
    async fn verification_is_by_repository_id_with_least_privilege_tokens() {
        let app = start_app_with(|_| {}, |d| {
            // After the rename, another repository takes over the old name; alice cannot see it.
            d.repos.push(repo(999, "acme/api", 10, &[(2, "admin")]));
            d.repos[0].full_name = "acme/api-renamed".into();
        })
        .await;
        let (alice, _) = login_gh(&app, 1).await;
        // The stored name is stale: it still says acme/api, which is now someone else's repository.
        app.srv
            .state
            .store
            .lock()
            .execute("UPDATE workspaces SET github_full_name = 'acme/api', name = 'acme/api' WHERE workspace_id = 'gh_100'", [])
            .unwrap();
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.expect("verified by id, not by the stale name"));
        assert_eq!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().unwrap().permission, "admin");

        let paths: Vec<String> = app.gh.calls.lock().unwrap().iter().map(|(p, _)| p.clone()).collect();
        assert!(paths.contains(&"/repositories/100/collaborators/alice/permission".to_string()), "{paths:?}");
        assert!(paths.iter().all(|p| !p.starts_with("/repos/")), "no name-based endpoint: {paths:?}");

        // Tokens are minted with metadata:read only, scoped to the one repository, and cached per repository.
        assert_eq!(
            app.gh.data.lock().unwrap().token_requests,
            [json!({"permissions": {"metadata": "read"}, "repository_ids": [100]})]
        );
        let other = mint_ok(&app, &alice, "gh_101").await["peerSecret"].as_str().unwrap().to_string();
        age_member(&app, "gh_101", "github:1", 20);
        drop(try_hello(&app, &other).await.unwrap());
        assert_eq!(app.gh.mints(10), 2);
        assert_eq!(app.gh.data.lock().unwrap().token_requests[1]["repository_ids"], json!([101]));
        // The sync refreshes the display name.
        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(me["workspaces"][0]["fullName"], "acme/api-renamed");
    }

    #[tokio::test]
    async fn enterprise_managed_user_logins_with_underscores_verify() {
        let app = start_app_with(|_| {}, |d| d.repos.push(repo(500, "emu/repo", 10, &[(4, "read")]))).await;
        let (emu, _) = login_gh(&app, 4).await;
        let secret = mint_ok(&app, &emu, "gh_500").await["peerSecret"].as_str().unwrap().to_string();
        age_member(&app, "gh_500", "github:4", 20);
        drop(try_hello(&app, &secret).await.expect("octocat_acme verifies"));
        assert_eq!(app.gh.permission_calls(), 1);
        assert!(app.gh.calls.lock().unwrap().iter().any(|(p, _)| p == "/repositories/500/collaborators/octocat_acme/permission"));
    }

    #[tokio::test]
    async fn members_stuck_on_errors_back_off_instead_of_starving_the_sweep() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        let a = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        let _ = mint_ok(&app, &bob, "gh_100").await;
        age_member(&app, "gh_100", "github:1", 12);
        age_member(&app, "gh_100", "github:2", 12);

        app.gh.data.lock().unwrap().permission_override = Some((502, false));
        assert_eq!(sweep_once(&app.srv.state).await, 0);
        assert_eq!(app.gh.permission_calls(), 2);
        // Within the backoff nobody is retried, so the same members do not keep eating the batch.
        assert_eq!(sweep_once(&app.srv.state).await, 0);
        assert_eq!(app.gh.permission_calls(), 2);
        // A hello still tries (and a recovered GitHub clears the backoff).
        app.gh.data.lock().unwrap().permission_override = None;
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &a).await.unwrap());
        assert_eq!(app.gh.permission_calls(), 3);
        // After the backoff the sweep tries again.
        app.srv
            .state
            .store
            .lock()
            .execute("UPDATE workspace_members SET last_attempt = ?1", [coordinate_server::store::now_ms() - 11 * MIN])
            .unwrap();
        assert_eq!(sweep_once(&app.srv.state).await, 0);
        assert_eq!(app.gh.permission_calls(), 4, "bob only: alice was just confirmed");
    }

    #[tokio::test]
    async fn the_sweep_drains_a_large_backlog_within_its_budget() {
        let app = start_app_with(|_| {}, |d| {
            let mut access = HashMap::new();
            for id in 1000..1250u64 {
                d.users.insert(id, format!("user{id}"));
                access.insert(id, "read");
            }
            d.repos.push(Repo { id: 600, full_name: "bulk/repo".into(), installation: 10, access });
        })
        .await;
        let store = &app.srv.state.store;
        for id in 1000..1250u64 {
            let user = format!("github:{id}");
            let grant = coordinate_server::store::RepoGrant { repo_id: 600, installation_id: 10, full_name: "bulk/repo".into(), permission: "pull".into() };
            store.sync_github_memberships(&user, &[grant], true).unwrap();
            store.issue_peer(&format!("inst_{id}"), &user, "n", &hash_secret(&format!("s{id}")), "gh_600").unwrap();
        }
        store.lock().execute("UPDATE workspace_members SET checked_at = ?1", [coordinate_server::store::now_ms() - 12 * MIN]).unwrap();

        // No budget, no work.
        assert_eq!(coordinate_server::github_app::sweep_with_budget(&app.srv.state, Duration::ZERO).await, 0);
        assert_eq!(app.gh.permission_calls(), 0);
        // More members than the old 200-per-tick cap are all re-verified in one tick.
        assert_eq!(sweep_once(&app.srv.state).await, 0);
        assert_eq!(app.gh.permission_calls(), 250);
        assert!(store.list_stale_members(coordinate_server::store::now_ms() - 10 * MIN, 0, 10).unwrap().is_empty());
        // One scoped token serves the backlog; only the first concurrent wave (4) can race to mint it.
        assert!((1..=4).contains(&app.gh.mints(10)), "{}", app.gh.mints(10));
    }

    #[tokio::test]
    async fn me_does_not_list_repositories_the_user_lost() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        age_member(&app, "gh_101", "github:1", 20);
        age_member(&app, "gh_100", "github:1", 20);
        app.gh.set_access(101, 1, None);
        let me = alice.get_json(&app.srv, "/auth/me").await;
        assert_eq!(workspace_ids(&me), ["gh_100"]);
        assert!(app.srv.state.store.get_member("gh_101", "github:1").unwrap().is_none());
        // GitHub down: stale rows are kept within the grace window.
        age_member(&app, "gh_100", "github:1", 20);
        app.gh.data.lock().unwrap().permission_override = Some((502, false));
        assert_eq!(workspace_ids(&alice.get_json(&app.srv, "/auth/me").await), ["gh_100"]);
    }

    #[tokio::test]
    async fn me_rechecks_a_bounded_number_of_stale_rows_but_never_hides_them_inside_the_grace_window() {
        let app = start_app_with(|_| {}, |d| {
            d.repos = (1000..1012u64).map(|i| repo(i, &format!("big/r{i}"), 20, &[(1, "read")])).collect();
        })
        .await;
        let (alice, me) = login_gh(&app, 1).await;
        assert_eq!(me["workspaces"].as_array().unwrap().len(), 12);
        app.srv.state.store.lock().execute("UPDATE workspace_members SET checked_at = ?1", [coordinate_server::store::now_ms() - 20 * MIN]).unwrap();
        // Only 10 are re-checked per call, but all 12 stay listed: the relay still honours them.
        let me = alice.get_json(&app.srv, "/auth/me").await;
        assert_eq!(me["workspaces"].as_array().unwrap().len(), 12);
        assert_eq!(app.gh.permission_calls(), 10);
        let me = alice.get_json(&app.srv, "/auth/me").await;
        assert_eq!(me["workspaces"].as_array().unwrap().len(), 12);
        assert_eq!(app.gh.permission_calls(), 12, "the remaining two were the oldest left");

        // Past the grace window nothing vouches for a row that was not re-checked, so it drops out.
        app.srv.state.store.lock().execute("UPDATE workspace_members SET checked_at = ?1", [coordinate_server::store::now_ms() - 2 * 60 * MIN]).unwrap();
        let me = alice.get_json(&app.srv, "/auth/me").await;
        assert_eq!(me["workspaces"].as_array().unwrap().len(), 10);
    }

    #[tokio::test]
    async fn one_failing_installation_does_not_abort_the_login_sync() {
        let app = start_app_with(|_| {}, |d| d.repos.push(repo(400, "alice/own", 11, &[(1, "admin")]))).await;
        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(workspace_ids(&me), ["gh_100", "gh_101", "gh_400"]);

        // Installation 11 starts failing; alice meanwhile lost acme/web. The healthy installation is
        // synced, nothing is removed from an incomplete listing.
        {
            let mut d = app.gh.data.lock().unwrap();
            d.failing_installations.insert(11);
        }
        app.gh.set_access(101, 1, None);
        app.gh.set_access(100, 1, Some("write"));
        let (_, me) = login_gh(&app, 1).await;
        assert!(workspace_ids(&me).contains(&"gh_400".to_string()), "kept: its listing failed");
        assert!(workspace_ids(&me).contains(&"gh_101".to_string()), "not removed from an incomplete listing");
        assert_eq!(app.srv.state.store.get_member("gh_100", "github:1").unwrap().unwrap().permission, "push", "the healthy installation was applied");

        // Once the installation answers again the stale membership goes.
        app.gh.data.lock().unwrap().failing_installations.clear();
        let (_, me) = login_gh(&app, 1).await;
        assert_eq!(workspace_ids(&me), ["gh_100", "gh_400"]);
    }

    #[tokio::test]
    async fn minting_is_rate_limited_per_user() {
        let app = start_app().await;
        let (alice, _) = login_gh(&app, 1).await;
        let (bob, _) = login_gh(&app, 2).await;
        for _ in 0..20 {
            assert_eq!(mint(&app, &alice, "gh_100").await.status(), 201);
        }
        assert_eq!(mint(&app, &alice, "gh_100").await.status(), 429);
        assert_eq!(mint(&app, &alice, "gh_101").await.status(), 429, "per user, not per workspace");
        assert_eq!(mint(&app, &bob, "gh_100").await.status(), 201, "other users are unaffected");
        assert_eq!(app.srv.state.store.list_peers().unwrap().len(), 21);
    }

    #[tokio::test]
    async fn waiting_too_long_for_a_verification_slot_counts_as_an_outage() {
        let app = start_app_full(|_| {}, |_| {}, |state| state.github.check_wait = Duration::from_millis(100)).await;
        let (alice, _) = login_gh(&app, 1).await;
        let secret = mint_ok(&app, &alice, "gh_100").await["peerSecret"].as_str().unwrap().to_string();
        // Every slot taken (the relay has 8).
        let slots = app.srv.state.github.checks.acquire_many(8).await.unwrap();
        age_member(&app, "gh_100", "github:1", 20);
        drop(try_hello(&app, &secret).await.expect("grace applies instead of hanging"));
        assert_eq!(app.gh.permission_calls(), 0);
        age_member(&app, "gh_100", "github:1", 70);
        assert!(try_hello(&app, &secret).await.is_err());
        assert!(peer_is_live(&app, &secret), "a timeout never revokes");
        drop(slots);
        drop(try_hello(&app, &secret).await.expect("slots free again"));
    }
}
