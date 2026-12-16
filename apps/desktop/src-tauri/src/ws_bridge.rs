use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, oneshot};
use tokio_tungstenite::accept_hdr_async_with_config;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

pub const DEFAULT_WS_HOST: &str = "127.0.0.1";
pub const DEFAULT_WS_PORT: u16 = 47831;
pub const MAX_WS_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsBridgeStatus {
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub url: String,
    pub connected_clients: usize,
    pub allowed_origins: Vec<String>,
}

/// Strict WebSocket `Origin` header allowlist for the localhost `:47831` canvas bridge.
///
/// Allowed:
/// - `None` (no `Origin` header — non-browser CLI / MCP clients)
/// - `http://localhost` or `http://localhost:<1..=65535>`
/// - `http://127.0.0.1` or `http://127.0.0.1:<1..=65535>`
/// - `tauri://localhost`
/// - `https://tauri.localhost`
///
/// Everything else (including `null`, `http://localhost.evil.com`, `https://evil.example`,
/// paths, userinfo, control chars, or invalid ports) is strictly rejected.
pub fn is_allowed_origin(origin: Option<&str>) -> bool {
    let raw = match origin {
        None => return true,
        Some(v) => v,
    };

    if raw.is_empty()
        || raw.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace())
        || raw.contains('@')
        || raw.contains('?')
        || raw.contains('#')
    {
        return false;
    }

    let lower = raw.to_ascii_lowercase();
    if lower == "tauri://localhost" || lower == "https://tauri.localhost" {
        return true;
    }

    let rest = match lower.strip_prefix("http://") {
        Some(r) => r,
        None => return false,
    };

    // Reject any path component or trailing slash.
    if rest.contains('/') {
        return false;
    }

    let (host, port_opt) = match rest.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (rest, None),
    };

    if host != "localhost" && host != "127.0.0.1" {
        return false;
    }

    match port_opt {
        None => true,
        Some(port_str) => {
            if port_str.is_empty()
                || port_str.starts_with('0')
                || !port_str.bytes().all(|b| b.is_ascii_digit())
            {
                return false;
            }
            match port_str.parse::<u16>() {
                Ok(port) => port >= 1,
                Err(_) => false,
            }
        }
    }
}

pub fn allowed_origin_patterns() -> Vec<String> {
    vec![
        "http://localhost:*".to_string(),
        "http://127.0.0.1:*".to_string(),
        "tauri://localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ]
}

#[derive(Debug, Clone)]
struct BroadcastEnvelope {
    sender_id: Option<u64>,
    payload: String,
}

pub struct WsBridgeHandle {
    addr: SocketAddr,
    running: Arc<AtomicBool>,
    connected_clients: Arc<AtomicUsize>,
    broadcast_tx: broadcast::Sender<BroadcastEnvelope>,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl WsBridgeHandle {
    /// Starts the localhost-only WebSocket bridge server bound strictly to `127.0.0.1:<port>`.
    /// Pass `port = 0` to bind an OS-assigned ephemeral port (useful in tests).
    pub async fn start(port: u16) -> Result<Self, std::io::Error> {
        let bind_addr = format!("{DEFAULT_WS_HOST}:{port}");
        let listener = TcpListener::bind(&bind_addr).await?;
        let local_addr = listener.local_addr()?;

        let running = Arc::new(AtomicBool::new(true));
        let connected_clients = Arc::new(AtomicUsize::new(0));
        let next_client_id = Arc::new(AtomicU64::new(1));
        let (broadcast_tx, _) = broadcast::channel::<BroadcastEnvelope>(256);
        let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

        let running_bg = Arc::clone(&running);
        let clients_bg = Arc::clone(&connected_clients);
        let next_id_bg = Arc::clone(&next_client_id);
        let tx_bg = broadcast_tx.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => {
                        break;
                    }
                    accepted = listener.accept() => {
                        let (stream, _peer) = match accepted {
                            Ok(pair) => pair,
                            Err(_) => continue,
                        };
                        let client_id = next_id_bg.fetch_add(1, Ordering::SeqCst);
                        let clients = Arc::clone(&clients_bg);
                        let tx = tx_bg.clone();
                        tokio::spawn(async move {
                            handle_connection(client_id, stream, clients, tx).await;
                        });
                    }
                }
            }
            running_bg.store(false, Ordering::SeqCst);
        });

        Ok(Self {
            addr: local_addr,
            running,
            connected_clients,
            broadcast_tx,
            shutdown_tx: Some(shutdown_tx),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn broadcast(&self, payload: String) {
        let _ = self.broadcast_tx.send(BroadcastEnvelope {
            sender_id: None,
            payload,
        });
    }

    pub fn status(&self) -> WsBridgeStatus {
        WsBridgeStatus {
            running: self.running.load(Ordering::SeqCst),
            host: self.addr.ip().to_string(),
            port: self.addr.port(),
            url: format!("ws://{}:{}", self.addr.ip(), self.addr.port()),
            connected_clients: self.connected_clients.load(Ordering::SeqCst),
            allowed_origins: allowed_origin_patterns(),
        }
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        self.running.store(false, Ordering::SeqCst);
    }
}

impl Drop for WsBridgeHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

async fn handle_connection(
    client_id: u64,
    stream: tokio::net::TcpStream,
    connected_clients: Arc<AtomicUsize>,
    broadcast_tx: broadcast::Sender<BroadcastEnvelope>,
) {
    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_WS_PAYLOAD_BYTES);
    ws_config.max_frame_size = Some(MAX_WS_PAYLOAD_BYTES);

    let handshake = accept_hdr_async_with_config(
        stream,
        |req: &Request, response: Response| -> Result<Response, ErrorResponse> {
            let mut origin_iter = req.headers().get_all("origin").iter();
            let first = origin_iter.next();
            if origin_iter.next().is_some() {
                // Reject ambiguous requests carrying multiple Origin headers.
                let resp = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden Origin".to_string()))
                    .unwrap();
                return Err(resp);
            }

            let origin_hdr = match first {
                None => None,
                Some(val) => match val.to_str() {
                    Ok(s) => Some(s),
                    Err(_) => {
                        let resp = Response::builder()
                            .status(StatusCode::FORBIDDEN)
                            .body(Some("Forbidden Origin".to_string()))
                            .unwrap();
                        return Err(resp);
                    }
                },
            };

            if !is_allowed_origin(origin_hdr) {
                let resp = Response::builder()
                    .status(StatusCode::FORBIDDEN)
                    .body(Some("Forbidden Origin".to_string()))
                    .unwrap();
                return Err(resp);
            }

            Ok(response)
        },
        Some(ws_config),
    )
    .await;

    let ws_stream = match handshake {
        Ok(s) => s,
        Err(_) => return,
    };

    connected_clients.fetch_add(1, Ordering::SeqCst);
    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let mut rx = broadcast_tx.subscribe();

    loop {
        tokio::select! {
            incoming = ws_source.next() => {
                match incoming {
                    Some(Ok(Message::Text(txt))) => {
                        if txt.len() <= MAX_WS_PAYLOAD_BYTES {
                            let raw = txt.to_string();
                            match serde_json::from_str::<serde_json::Value>(&raw) {
                                Ok(parsed) => {
                                    let event_type = parsed
                                        .get("type")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("unknown");
                                    let msg_id = parsed.get("id").and_then(|v| v.as_str());

                                    if event_type != "ping" {
                                        let _ = broadcast_tx.send(BroadcastEnvelope {
                                            sender_id: Some(client_id),
                                            payload: raw,
                                        });
                                    }

                                    let mut ack = serde_json::json!({
                                        "type": "ack",
                                        "event": event_type,
                                        "status": "ok"
                                    });
                                    if let Some(id_val) = msg_id {
                                        ack["id"] = serde_json::Value::String(id_val.to_string());
                                    }
                                    if ws_sink
                                        .send(Message::Text(ack.to_string().into()))
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                }
                                Err(_) => {
                                    let err_msg = serde_json::json!({
                                        "type": "error",
                                        "status": "error",
                                        "payload": { "message": "Invalid JSON bridge message" }
                                    });
                                    if ws_sink
                                        .send(Message::Text(err_msg.to_string().into()))
                                        .await
                                        .is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if ws_sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
            outbound = rx.recv() => {
                match outbound {
                    Ok(env) => {
                        // Exclude sender so clients never receive their own broadcasts echoed back.
                        if env.sender_id == Some(client_id) {
                            continue;
                        }
                        if ws_sink.send(Message::Text(env.payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }

    connected_clients.fetch_sub(1, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    use tokio_tungstenite::tungstenite::http::HeaderValue;

    #[test]
    fn allows_valid_localhost_tauri_and_missing_origins() {
        assert!(is_allowed_origin(None));
        assert!(is_allowed_origin(Some("http://localhost")));
        assert!(is_allowed_origin(Some("http://localhost:5173")));
        assert!(is_allowed_origin(Some("http://localhost:47831")));
        assert!(is_allowed_origin(Some("http://127.0.0.1")));
        assert!(is_allowed_origin(Some("http://127.0.0.1:5173")));
        assert!(is_allowed_origin(Some("tauri://localhost")));
        assert!(is_allowed_origin(Some("https://tauri.localhost")));
        assert!(is_allowed_origin(Some("HTTP://LOCALHOST:3000")));
    }

    #[test]
    fn rejects_spoofed_malicious_and_malformed_origins() {
        let rejected = [
            "",
            "null",
            "   ",
            "http://localhost.evil.com",
            "http://localhost.evil.com:5173",
            "http://127.0.0.1.evil.com:5173",
            "http://evil.localhost:5173",
            "https://evil.example",
            "https://evil.com",
            "https://localhost:5173",
            "http://tauri.localhost",
            "tauri://localhost.evil.com",
            "https://tauri.localhost.evil.com",
            "http://localhost@evil.com",
            "http://localhost:5173/extra",
            "http://localhost:0",
            "http://localhost:99999",
            "http://localhost:abc",
            "http://0.0.0.0:5173",
            "ws://localhost:47831",
            "file://",
            "http://localhost:5173\r\nX-Injected: 1",
        ];

        for origin in rejected {
            assert!(
                !is_allowed_origin(Some(origin)),
                "Origin '{origin}' MUST be rejected"
            );
        }
    }

    #[tokio::test]
    async fn live_ws_bridge_rejects_spoofed_origin_and_broadcasts_valid_clients() {
        let mut bridge = WsBridgeHandle::start(0).await.unwrap();
        let url = bridge.status().url;

        // 1. Spoofed origin must be rejected with HTTP 403.
        let mut evil_req = url.as_str().into_client_request().unwrap();
        evil_req.headers_mut().insert(
            "Origin",
            HeaderValue::from_static("http://localhost.evil.com"),
        );
        let evil_res = connect_async(evil_req).await;
        assert!(evil_res.is_err(), "spoofed origin handshake must fail");

        let mut evil_https_req = url.as_str().into_client_request().unwrap();
        evil_https_req
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("https://evil.com"));
        assert!(connect_async(evil_https_req).await.is_err());

        // 2. Valid localhost browser origin and CLI (no Origin) connect and exchange events.
        let mut browser_req = url.as_str().into_client_request().unwrap();
        browser_req
            .headers_mut()
            .insert("Origin", HeaderValue::from_static("http://localhost:5173"));
        let (mut browser_ws, _) = connect_async(browser_req).await.unwrap();

        let cli_req = url.as_str().into_client_request().unwrap();
        let (mut cli_ws, _) = connect_async(cli_req).await.unwrap();

        let payload = r#"{"type":"gate:propose","gateId":"cd3_pos"}"#;
        cli_ws
            .send(Message::Text(payload.into()))
            .await
            .unwrap();

        let received = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            browser_ws.next(),
        )
        .await
        .expect("timed out waiting for broadcast")
        .expect("stream closed")
        .expect("ws error");

        assert_eq!(received.into_text().unwrap().as_str(), payload);

        // 3. Sender receives structured `ack` and NEVER receives its own broadcast echoed back.
        let ack_msg = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            cli_ws.next(),
        )
        .await
        .expect("timed out waiting for ack")
        .expect("cli stream closed")
        .expect("cli ws error");
        let ack_json: serde_json::Value =
            serde_json::from_str(ack_msg.into_text().unwrap().as_str()).unwrap();
        assert_eq!(ack_json["type"], "ack");
        assert_eq!(ack_json["event"], "gate:propose");
        assert_eq!(ack_json["status"], "ok");

        // Ensure no echo arrives on sender after the ack.
        let echo_check = tokio::time::timeout(
            std::time::Duration::from_millis(150),
            cli_ws.next(),
        )
        .await;
        assert!(echo_check.is_err(), "sender must NOT receive its own broadcast echoed back");

        bridge.shutdown();
    }
}
