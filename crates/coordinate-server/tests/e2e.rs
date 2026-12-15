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
