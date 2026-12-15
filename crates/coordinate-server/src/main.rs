//! Coordinate server binary.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use coordinate_server::board::BoardService;
use coordinate_server::config::ServerConfig;
use coordinate_server::http::{build_router, AppState};
use coordinate_server::store::Store;
use tracing_subscriber::EnvFilter;

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("[coordinate] shutting down");
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("coordinate_server=info")))
        .init();

    if let Err(e) = run().await {
        eprintln!("[coordinate] fatal: {e}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let config = ServerConfig::from_env()?;
    if config.public_url.is_none() {
        for p in config.providers().into_iter().filter(|p| config.provider_redirect_override(*p).is_none()) {
            tracing::warn!(
                "[coordinate] {} sign-in derives its callback URL from the request Host; set PUBLIC_URL",
                p.as_str()
            );
        }
    }
    let store = Arc::new(Store::open(&config.db_path)?);
    let board = Arc::new(BoardService::new(config.clone(), store.clone()));
    let state = Arc::new(AppState::new(config.clone(), store, board));
    if let Some(app) = config.github_app.as_ref().filter(|_| config.app_mode()) {
        tracing::info!("[coordinate] GitHub App mode (app {}): workspaces are repositories", app.app_id);
        coordinate_server::github_app::spawn_sweeper(state.clone());
    }
    let app = build_router(state);

    let listener = tokio::net::TcpListener::bind((config.host.as_str(), config.port)).await?;
    tracing::info!(
        "[coordinate] rust server listening on http://{}:{} (publicRelay={}, oauth={})",
        config.host,
        config.port,
        config.public_relay,
        config.oauth_enabled()
    );

    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            let _ = done_tx.send(());
        });

    // Graceful shutdown can wait on idle keep-alive connections; cap it.
    tokio::select! {
        result = server => result?,
        _ = async {
            let _ = done_rx.await;
            tokio::time::sleep(Duration::from_secs(5)).await;
        } => {}
    }
    Ok(())
}
