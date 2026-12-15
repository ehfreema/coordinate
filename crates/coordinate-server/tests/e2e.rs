//! End-to-end tests: a real Axum server on `127.0.0.1:0`, real HTTP and WebSocket clients,
//! and (for OAuth) a local mock Discord server.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{Form, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use coordinate_server::board::BoardService;
use coordinate_server::config::ServerConfig;
use coordinate_server::http::{build_router, AppState};
use coordinate_server::store::Store;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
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

async fn start_with(configure: impl FnOnce(&mut ServerConfig), discord_api_base: Option<String>) -> TestServer {
    let mut config = ServerConfig::for_tests();
    config.public_relay = true;
    configure(&mut config);
    let store = Arc::new(Store::open_in_memory().unwrap());
    let board = Arc::new(BoardService::new(config.clone(), store.clone()));
    let mut state = AppState::new(config, store, board);
    if let Some(base) = discord_api_base {
        state.discord_api_base = base;
    }
    let state = Arc::new(state);
    let addr = serve(build_router(state.clone())).await;
    TestServer { addr, state }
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
    assert!(html.contains("Coordinate relay"), "landing diagram relay label missing");
    assert!(html.contains("Discord · optional"), "landing diagram Discord label missing");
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
    let srv = start().await;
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
    assert_eq!(held["status"], "held");
    assert_eq!(held["instanceId"], created["instanceId"]);
    assert_eq!(a.ok("release", json!({"resource": "src/lexer.rs"})).await["released"], true);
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
    let srv = start_with(|c| c.auth_rate_limit_max = 3, None).await;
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

#[derive(Default)]
struct MockDiscord {
    token_forms: Mutex<Vec<HashMap<String, String>>>,
}

async fn mock_token(
    State(mock): State<Arc<MockDiscord>>,
    Form(form): Form<HashMap<String, String>>,
) -> (StatusCode, Json<Value>) {
    let valid = form.get("code").map(String::as_str) == Some("mock-code")
        && form.get("client_secret").map(String::as_str) == Some("client-secret")
        && form.get("grant_type").map(String::as_str) == Some("authorization_code");
    mock.token_forms.lock().unwrap().push(form);
    if valid {
        (StatusCode::OK, Json(json!({"access_token": "mock-access", "token_type": "Bearer"})))
    } else {
        (StatusCode::BAD_REQUEST, Json(json!({"error": "invalid_grant"})))
    }
}

async fn mock_me(headers: HeaderMap) -> (StatusCode, Json<Value>) {
    if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some("Bearer mock-access") {
        return (StatusCode::UNAUTHORIZED, Json(json!({"message": "401: Unauthorized"})));
    }
    (
        StatusCode::OK,
        Json(json!({"id": "1234567890", "username": "alice", "global_name": "Alice", "avatar": "abc123"})),
    )
}

async fn start_mock_discord() -> (String, Arc<MockDiscord>) {
    let mock = Arc::new(MockDiscord::default());
    let app = Router::new()
        .route("/api/v10/oauth2/token", post(mock_token))
        .route("/api/v10/users/@me", get(mock_me))
        .with_state(mock.clone());
    let addr = serve(app).await;
    (format!("http://{addr}"), mock)
}

fn location(res: &reqwest::Response) -> String {
    res.headers()["location"].to_str().unwrap().to_string()
}

fn query_param(url: &str, key: &str) -> Option<String> {
    url::Url::parse(url).unwrap().query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

#[tokio::test]
async fn oauth_disabled_returns_503() {
    let srv = start().await;
    let res = http().get(srv.url("/auth/discord")).send().await.unwrap();
    assert_eq!(res.status(), 503);
    assert_eq!(res.json::<Value>().await.unwrap()["error"], "Discord OAuth is not configured");
    assert_eq!(http().get(srv.url("/auth/discord/bot?workspaceId=x")).send().await.unwrap().status(), 503);

    let me: Value = http().get(srv.url("/auth/me")).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["authenticated"], false);
    assert_eq!(me["oauthEnabled"], false);
}

#[tokio::test]
async fn discord_oauth_end_to_end() {
    let (discord, mock) = start_mock_discord().await;
    let srv = start_with(
        |c| {
            c.discord_client_id = Some("client-id".into());
            c.discord_client_secret = Some("client-secret".into());
        },
        Some(discord.clone()),
    )
    .await;
    let client = http();

    let health: Value = client.get(srv.url("/health")).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["oauthEnabled"], true);

    let me: Value = client.get(srv.url("/auth/me")).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["authenticated"], false);
    assert_eq!(me["oauthEnabled"], true);

    // 1. /auth/discord redirects to Discord's authorize URL.
    let res = client.get(srv.url("/auth/discord")).send().await.unwrap();
    assert_eq!(res.status(), 302);
    let authorize = location(&res);
    assert!(authorize.starts_with(&format!("{discord}/oauth2/authorize?")), "{authorize}");
    assert_eq!(query_param(&authorize, "client_id").as_deref(), Some("client-id"));
    assert_eq!(query_param(&authorize, "response_type").as_deref(), Some("code"));
    assert_eq!(query_param(&authorize, "scope").as_deref(), Some("identify"));
    assert_eq!(
        query_param(&authorize, "redirect_uri").unwrap(),
        format!("http://{}/auth/discord/callback", srv.addr)
    );
    let state = query_param(&authorize, "state").unwrap();
    assert!(state.len() >= 32);

    // Bad / unknown state is rejected.
    let res = client.get(srv.url("/auth/discord/callback?code=mock-code&state=bogus")).send().await.unwrap();
    assert_eq!(res.status(), 400);

    // A failed token exchange does not create a session.
    let res = client.get(srv.url(&format!("/auth/discord/callback?code=wrong&state={state}"))).send().await.unwrap();
    assert_eq!(res.status(), 502);
    assert!(res.headers().get("set-cookie").is_none());

    // 2. Callback: exchanges the code, sets an HttpOnly session cookie.
    let state = {
        let res = client.get(srv.url("/auth/discord")).send().await.unwrap();
        query_param(&location(&res), "state").unwrap()
    };
    let res = client.get(srv.url(&format!("/auth/discord/callback?code=mock-code&state={state}"))).send().await.unwrap();
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");
    let set_cookie = res.headers()["set-cookie"].to_str().unwrap().to_string();
    assert!(set_cookie.starts_with("coordinate_session="), "{set_cookie}");
    assert!(set_cookie.contains("HttpOnly"));
    assert!(set_cookie.contains("SameSite=Lax"));
    assert!(set_cookie.contains("Path=/"));
    assert!(set_cookie.contains("Max-Age=2592000"));
    assert!(!set_cookie.contains("Secure"));
    let cookie = set_cookie.split(';').next().unwrap().to_string();
    {
        let forms = mock.token_forms.lock().unwrap();
        let form = forms.last().unwrap();
        assert_eq!(form["client_id"], "client-id");
        assert_eq!(form["redirect_uri"], format!("http://{}/auth/discord/callback", srv.addr));
    }

    // The session token is stored hashed only.
    let token = cookie.trim_start_matches("coordinate_session=");
    assert!(srv.state.store.get_oauth_session(token, 0).unwrap().is_none());

    // State is single-use.
    let res = client.get(srv.url(&format!("/auth/discord/callback?code=mock-code&state={state}"))).send().await.unwrap();
    assert_eq!(res.status(), 400);

    // 3. /auth/me returns the user.
    let me: Value =
        client.get(srv.url("/auth/me")).header("cookie", &cookie).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["authenticated"], true);
    assert_eq!(me["oauthEnabled"], true);
    assert_eq!(me["user"]["id"], "1234567890");
    assert_eq!(me["user"]["username"], "alice");
    assert_eq!(me["user"]["displayName"], "Alice");
    assert_eq!(me["workspaces"], json!([]));

    // 4. Creating a workspace while signed in binds ownership to the Discord user.
    let res = client
        .post(srv.url("/api/workspaces"))
        .header("cookie", &cookie)
        .json(&json!({"name": "Acme", "displayName": "Alice's agent"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);
    let created: Value = res.json().await.unwrap();
    let workspace_id = created["workspaceId"].as_str().unwrap().to_string();
    let ws_row = srv.state.store.get_workspace(&workspace_id).unwrap().unwrap();
    assert_eq!(ws_row.owner_discord_id.as_deref(), Some("1234567890"));
    let founder = srv.state.store.get_peer(created["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(founder.owner_discord_id, "1234567890");

    let me: Value =
        client.get(srv.url("/auth/me")).header("cookie", &cookie).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(me["workspaces"][0]["workspaceId"], workspace_id.as_str());
    assert_eq!(me["workspaces"][0]["name"], "Acme");
    assert!(me["workspaces"][0]["discordGuildId"].is_null());

    // An anonymous workspace is not owned by anyone who signs in.
    let anonymous = create_workspace(&srv, "Anon", "Someone").await;
    let anon_row = srv.state.store.get_workspace(anonymous["workspaceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(anon_row.owner_discord_id, None);
    let anon_peer = srv.state.store.get_peer(anonymous["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert!(anon_peer.owner_discord_id.starts_with("owner_"));

    // Joining while signed in attributes the new peer to the Discord user.
    let join = client
        .post(srv.url("/api/workspaces/join"))
        .header("cookie", &cookie)
        .json(&json!({"inviteCode": anonymous["inviteCode"], "displayName": "Alice again"}))
        .send()
        .await
        .unwrap();
    assert_eq!(join.status(), 201);
    let joined: Value = join.json().await.unwrap();
    let joined_peer = srv.state.store.get_peer(joined["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(joined_peer.owner_discord_id, "1234567890");

    // 5. Mint an agent secret for the owned workspace.
    let mint_url = srv.url(&format!("/api/workspaces/{workspace_id}/peers"));
    let res = client.post(&mint_url).json(&json!({"displayName": "CI agent"})).send().await.unwrap();
    assert_eq!(res.status(), 401);
    let res = client
        .post(srv.url(&format!("/api/workspaces/{}/peers", anonymous["workspaceId"].as_str().unwrap())))
        .header("cookie", &cookie)
        .json(&json!({"displayName": "CI agent"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let res = client
        .post(srv.url("/api/workspaces/ws_missing/peers"))
        .header("cookie", &cookie)
        .json(&json!({"displayName": "CI agent"}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let res = client.post(&mint_url).header("cookie", &cookie).json(&json!({"displayName": ""})).send().await.unwrap();
    assert_eq!(res.status(), 400);
    let res =
        client.post(&mint_url).header("cookie", &cookie).json(&json!({"displayName": "CI agent"})).send().await.unwrap();
    assert_eq!(res.status(), 201);
    assert_eq!(res.headers()["cache-control"], "no-store");
    let minted: Value = res.json().await.unwrap();
    assert_eq!(minted["workspaceId"], workspace_id.as_str());
    assert_eq!(minted["name"], "Acme");
    assert!(minted["instanceId"].as_str().unwrap().starts_with("inst_"));
    assert_eq!(minted["serverUrl"], format!("ws://{}/link", srv.addr));
    let minted_peer = srv.state.store.get_peer(minted["instanceId"].as_str().unwrap()).unwrap().unwrap();
    assert_eq!(minted_peer.owner_discord_id, "1234567890");
    assert_eq!(minted_peer.workspace_id, workspace_id);

    // The minted secret is a working credential in that workspace.
    let mut agent = Peer::connect(srv.addr, minted["peerSecret"].as_str().unwrap()).await;
    let welcome = agent.hello("proj", &[]).await;
    assert_eq!(welcome["instanceId"], minted["instanceId"]);
    assert_eq!(agent.ok("register", json!({"projectId": "proj"})).await["workspaceId"], workspace_id.as_str());

    // 6. Bot install: needs sign-in + ownership, then binds the guild on callback.
    let bot_url = srv.url(&format!("/auth/discord/bot?workspaceId={workspace_id}"));
    assert_eq!(client.get(&bot_url).send().await.unwrap().status(), 401);
    let not_mine = srv.url(&format!("/auth/discord/bot?workspaceId={}", anonymous["workspaceId"].as_str().unwrap()));
    assert_eq!(client.get(&not_mine).header("cookie", &cookie).send().await.unwrap().status(), 403);

    let res = client.get(&bot_url).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(res.status(), 302);
    let install = location(&res);
    assert!(install.starts_with(&format!("{discord}/oauth2/authorize?")), "{install}");
    assert!(install.contains("scope=bot%20applications.commands"), "{install}");
    assert!(install.contains("permissions=536995920"), "{install}");
    assert_eq!(query_param(&install, "client_id").as_deref(), Some("client-id"));
    let bot_state = query_param(&install, "state").unwrap();

    // Without the owner's session the callback refuses to bind.
    let callback = srv.url(&format!("/auth/discord/callback?code=x&state={bot_state}&guild_id=9876543210"));
    let res = client.get(&callback).send().await.unwrap();
    assert_eq!(res.status(), 401);
    assert!(srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().discord_guild_id.is_none());

    // (the refused attempt consumed the state; start over)
    let res = client.get(&bot_url).header("cookie", &cookie).send().await.unwrap();
    let bot_state = query_param(&location(&res), "state").unwrap();
    let callback = srv.url(&format!("/auth/discord/callback?code=x&state={bot_state}&guild_id=9876543210"));
    let res = client.get(&callback).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(res.status(), 302);
    assert_eq!(location(&res), "/");
    assert_eq!(
        srv.state.store.get_workspace(&workspace_id).unwrap().unwrap().discord_guild_id.as_deref(),
        Some("9876543210")
    );
    let me: Value =
        client.get(srv.url("/auth/me")).header("cookie", &cookie).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["workspaces"][0]["discordGuildId"], "9876543210");
    let actions: Vec<String> = srv.state.store.list_audit(100).unwrap().into_iter().map(|r| r.action).collect();
    for expected in ["auth:discord-login", "workspace:discord-connected"] {
        assert!(actions.iter().any(|a| a == expected), "missing audit {expected}: {actions:?}");
    }

    // 7. Logout clears the session.
    let res = client.post(srv.url("/auth/logout")).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let cleared = res.headers()["set-cookie"].to_str().unwrap().to_string();
    assert!(cleared.starts_with("coordinate_session=;"), "{cleared}");
    assert!(cleared.contains("Max-Age=0"));
    assert!(cleared.contains("HttpOnly"));
    assert_eq!(res.json::<Value>().await.unwrap(), json!({"ok": true}));
    let me: Value =
        client.get(srv.url("/auth/me")).header("cookie", &cookie).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["authenticated"], false);
    let res = client.post(&mint_url).header("cookie", &cookie).json(&json!({"displayName": "late"})).send().await.unwrap();
    assert_eq!(res.status(), 401);
}

#[tokio::test]
async fn oauth_cookie_is_secure_behind_https() {
    let (discord, _mock) = start_mock_discord().await;
    let srv = start_with(
        |c| {
            c.discord_client_id = Some("client-id".into());
            c.discord_client_secret = Some("client-secret".into());
            c.public_url = Some("https://relay.example.com".into());
        },
        Some(discord),
    )
    .await;
    let client = http();
    let res = client.get(srv.url("/auth/discord")).send().await.unwrap();
    let authorize = location(&res);
    assert_eq!(query_param(&authorize, "redirect_uri").unwrap(), "https://relay.example.com/auth/discord/callback");
    let state = query_param(&authorize, "state").unwrap();
    let res = client.get(srv.url(&format!("/auth/discord/callback?code=mock-code&state={state}"))).send().await.unwrap();
    assert_eq!(res.status(), 302);
    assert!(res.headers()["set-cookie"].to_str().unwrap().ends_with("; Secure"));

    // serverUrl is derived from PUBLIC_URL.
    let created = create_workspace(&srv, "Acme", "Alice").await;
    assert_eq!(created["serverUrl"], "wss://relay.example.com/link");
}
