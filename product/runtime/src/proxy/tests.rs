use std::{
    net::SocketAddr,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc,
    },
};

use http_body_util::BodyExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    task::JoinHandle,
    time::{sleep, timeout},
};

use super::*;

const TOKEN: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PUBLIC: &str = "https://t3.example.test";
const BOAT: &str = "https://test-8787.on.boat.dev";
const ID: &str = "e1b5b69d-8375-43ef-85d6-4d588dcc455c";
const OTHER: &str = "c5529799-fb1d-43e4-9cac-aa63ffced92a";
const KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";
const ACCEPT: &str = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";

fn configuration() -> Config {
    Config::parse(
        format!(r#"{{"publicOrigin":"{PUBLIC}","boatOrigin":"{BOAT}","runtimeToken":"{TOKEN}"}}"#)
            .as_bytes(),
    )
    .expect("synthetic configuration")
}

struct Fixture {
    address: SocketAddr,
    stock_address: SocketAddr,
    mode: Arc<AtomicU8>,
    stock_task: JoinHandle<()>,
    runtime_task: JoinHandle<()>,
}

impl Fixture {
    async fn start() -> Self {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let stock_address = upstream.local_addr().unwrap();
        let mode = Arc::new(AtomicU8::new(0));
        let fixture_mode = mode.clone();
        let stock_task = tokio::spawn(async move {
            loop {
                let (socket, _) = upstream.accept().await.unwrap();
                let mode = fixture_mode.clone();
                tokio::spawn(async move {
                    let service = service_fn(|request| {
                        let mode = mode.load(Ordering::Relaxed);
                        async move {
                            Ok::<_, Infallible>(stock_response(request, stock_address, mode).await)
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .with_upgrades()
                        .await;
                });
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let runtime = Arc::new(Runtime {
            config: configuration(),
            stock: Stock::new(stock_address),
            pin: ID.into(),
        });
        let runtime_task = tokio::spawn(async move {
            runtime.serve(listener).await.unwrap();
        });
        Self {
            address,
            stock_address,
            mode,
            stock_task,
            runtime_task,
        }
    }

    async fn send(&self, method: &str, path: &str, headers: &str) -> String {
        let mut socket = TcpStream::connect(self.address).await.unwrap();
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: test-8787.on.boat.dev\r\nConnection: close\r\n{headers}\r\n"
        );
        socket.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        timeout(Duration::from_secs(5), socket.read_to_end(&mut response))
            .await
            .unwrap()
            .unwrap();
        String::from_utf8(response).unwrap()
    }

    async fn get(&self, path: &str) -> String {
        self.send("GET", path, &auth()).await
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.stock_task.abort();
        self.runtime_task.abort();
    }
}

fn auth() -> String {
    format!("X-T3-Boat-Runtime: {TOKEN}\r\n")
}

fn descriptor(id: &str, version: &str) -> String {
    format!(
        r#"{{"environmentId":"{id}","serverVersion":"{version}","label":"Synthetic","platform":{{"os":"linux","arch":"x64"}},"capabilities":{{"connectionProbe":true}}}}"#
    )
}

async fn stock_response(mut request: Request<Incoming>, address: SocketAddr, mode: u8) -> Reply {
    let path = request.uri().path();
    let headers = request.headers();
    assert_eq!(headers[HOST], "t3.example.test");
    assert_eq!(headers["x-forwarded-host"], "t3.example.test");
    assert_eq!(headers["x-forwarded-proto"], "https");
    if let Some(origin) = headers.get(ORIGIN) {
        assert_eq!(origin, PUBLIC);
    }
    for name in [
        "x-t3-boat-runtime",
        "x-hop",
        "proxy-authorization",
        "proxy-connection",
        "cf-access-jwt-assertion",
        "x-forwarded-for",
        "forwarded",
        "te",
        "trailer",
    ] {
        assert!(!headers.contains_key(name), "{name} reached stock");
    }
    if let Some(cookie) = headers.get(COOKIE) {
        assert_eq!(cookie, "t3_session=fixture; other=value");
    }
    match path {
        crate::stock::DESCRIPTOR => {
            assert!(!headers.contains_key(ORIGIN));
            assert!(!headers.contains_key(COOKIE));
            assert!(!headers.contains_key("authorization"));
            let mut response = Response::builder()
                .header(CONTENT_TYPE, "application/json")
                .header(CONNECTION, "close");
            let body = match mode {
                1 => descriptor(OTHER, VERSION),
                2 => descriptor(ID, "0.1.19"),
                3 => "<html>private error</html>".into(),
                4 => r#"{"ok":true,"environmentId":"e1b5b69d-8375-43ef-85d6-4d588dcc455c","version":"0.1.18"}"#.into(),
                5 => {
                    response = response.status(302).header(LOCATION, format!("http://{address}/private"));
                    descriptor(ID, VERSION)
                }
                6 => "x".repeat(17 * 1024),
                7 => {
                    sleep(Duration::from_secs(10)).await;
                    descriptor(ID, VERSION)
                }
                _ => descriptor(ID, VERSION),
            };
            response.body(full(body)).unwrap()
        }
        "/echo" => {
            assert_eq!(request.uri().path_and_query().unwrap(), "/echo?a=%2F&b=+");
            assert_eq!(request.method(), Method::POST);
            assert_eq!(headers[ORIGIN], PUBLIC);
            assert_eq!(headers["authorization"], "Bearer stock-fixture");
            assert_eq!(headers[COOKIE], "t3_session=fixture; other=value");
            let body = request
                .into_body()
                .map_frame(|frame| {
                    assert!(frame.is_data(), "request trailers reached stock");
                    frame
                })
                .boxed_unsync();
            Response::builder()
                .status(201)
                .header(CONNECTION, "x-response-hop")
                .header("x-response-hop", "strip me")
                .header("x-t3-boat-runtime", "strip me")
                .header(SET_COOKIE, "t3_session=new; Secure; HttpOnly")
                .header(SET_COOKIE, "second=kept; Path=/")
                .header(SET_COOKIE, "_port_auth=private")
                .header(SET_COOKIE, "CF_Authorization=private")
                .header(SET_COOKIE, "third=filtered; Domain=test-8787.on.boat.dev")
                .body(body)
                .unwrap()
        }
        "/no-origin" => {
            assert!(!headers.contains_key(ORIGIN));
            Response::new(full("no origin"))
        }
        "/socket" | "/bad-socket" => {
            assert_eq!(headers[CONNECTION], "upgrade");
            assert_eq!(headers[UPGRADE], "websocket");
            assert_eq!(headers[ORIGIN], PUBLIC);
            assert_eq!(headers[SEC_WEBSOCKET_KEY], KEY);
            assert_eq!(headers["sec-websocket-protocol"], "t3-fixture");
            let accept = if path == "/socket" { ACCEPT } else { "wrong" };
            let on_upgrade = upgrade::on(&mut request);
            if accept == ACCEPT {
                tokio::spawn(async move {
                    let mut socket = TokioIo::new(on_upgrade.await.unwrap());
                    let mut masked = [0; 11];
                    socket.read_exact(&mut masked).await.unwrap();
                    assert_eq!(&masked[..2], &[0x81, 0x85]);
                    let message: Vec<_> =
                        (0..5).map(|i| masked[6 + i] ^ masked[2 + i % 4]).collect();
                    assert_eq!(&message, b"hello");
                    socket.write_all(b"\x81\x05world").await.unwrap();
                });
            }
            Response::builder()
                .status(101)
                .header(CONNECTION, "Upgrade, x-response-hop")
                .header(UPGRADE, "WebSocket")
                .header("x-response-hop", "private")
                .header(SEC_WEBSOCKET_ACCEPT, accept)
                .header("sec-websocket-protocol", "t3-fixture")
                .body(full(""))
                .unwrap()
        }
        "/expired" => Response::builder()
            .status(401)
            .body(full("expired T3 session"))
            .unwrap(),
        path if path.starts_with("/redirect/") => {
            let location = match path {
                "/redirect/relative" => "../pair?step=1#bookmark".into(),
                "/redirect/boat" => format!("{BOAT}/pair?step=1#bookmark"),
                "/redirect/loopback" => format!("http://{address}/pair?step=1#bookmark"),
                "/redirect/public" => format!("{PUBLIC}/pair?step=1#bookmark"),
                "/redirect/private" => "http://192.168.10.8:3773/private".into(),
                "/redirect/external" => "//external.example.test/private".into(),
                "/redirect/blob" => format!("blob:{PUBLIC}/private"),
                "/redirect/ambiguous" => "https:\\\\external.example.test/private".into(),
                "/redirect/userinfo" => "https://t3.example.test@external.example.test/".into(),
                "/redirect/hop" | "/redirect/duplicate" => format!("{BOAT}/private"),
                _ => panic!("unexpected redirect fixture"),
            };
            let mut response = Response::builder()
                .status(307)
                .header(LOCATION, &location)
                .header(CONTENT_LOCATION, &location)
                .header("refresh", format!("0;url={location}"));
            if path == "/redirect/hop" {
                response = response.header(CONNECTION, "Location");
            }
            if path == "/redirect/duplicate" {
                response = response.header(LOCATION, &location);
            }
            response
                .body(full(format!("Raw upstream redirect to {location}")))
                .unwrap()
        }
        _ => Response::builder()
            .status(418)
            .body(full("unexpected upstream route"))
            .unwrap(),
    }
}

async fn through(socket: &mut TcpStream, delimiter: &[u8]) -> String {
    let bytes = timeout(Duration::from_secs(5), async {
        let mut bytes = Vec::new();
        while !bytes.ends_with(delimiter) {
            bytes.push(socket.read_u8().await.unwrap());
            assert!(bytes.len() < 10_000);
        }
        bytes
    })
    .await
    .unwrap();
    String::from_utf8(bytes).unwrap()
}

#[tokio::test]
async fn streams_upload_and_download_before_either_finishes() {
    let fixture = Fixture::start().await;
    let mut socket = TcpStream::connect(fixture.address).await.unwrap();
    let head = format!(
        "POST /echo?a=%2F&b=+ HTTP/1.1\r\nHost: test-8787.on.boat.dev\r\nConnection: close, x-hop\r\n{}Origin: {BOAT}\r\nX-Hop: private\r\nForwarded: host=private\r\nX-Forwarded-For: private\r\nProxy-Authorization: Basic private\r\nProxy-Connection: x-hop\r\nCF-Access-Jwt-Assertion: private\r\nAuthorization: Bearer stock-fixture\r\nCookie: _port_auth=private; t3_session=fixture\r\nCookie: CF_Authorization=private; other=value\r\nTransfer-Encoding: chunked\r\nTrailer: x-private-trailer\r\nTE: trailers\r\n\r\n",
        auth()
    );
    socket.write_all(head.as_bytes()).await.unwrap();
    socket.write_all(b"5\r\nfirst\r\n").await.unwrap();
    let response_header = through(&mut socket, b"\r\n\r\n").await;
    assert!(response_header.starts_with("HTTP/1.1 201"));
    assert!(response_header.contains("set-cookie: t3_session=new; Secure; HttpOnly"));
    assert!(response_header.contains("set-cookie: second=kept; Path=/"));
    assert!(!response_header.contains("private"));
    assert!(!response_header.contains("x-response-hop"));
    assert!(!response_header.contains("x-t3-boat-runtime"));
    assert!(!response_header.contains("third=filtered"));
    assert_eq!(through(&mut socket, b"first\r\n").await, "5\r\nfirst\r\n");
    socket
        .write_all(b"6\r\nsecond\r\n0\r\nx-private-trailer: secret\r\n\r\n")
        .await
        .unwrap();
    assert_eq!(
        through(&mut socket, b"0\r\n\r\n").await,
        "6\r\nsecond\r\n0\r\n\r\n"
    );
}

#[tokio::test]
async fn authenticates_the_boundary_and_reserves_control_targets() {
    let fixture = Fixture::start().await;
    for (path, extra, status) in [
        ("/no-origin", String::new(), "401"),
        (
            "/no-origin",
            format!("X-T3-Boat-Runtime: {}\r\n", "B".repeat(42) + "A"),
            "401",
        ),
        ("/no-origin", auth() + &auth(), "400"),
        (
            "/no-origin",
            auth() + &format!("Origin: {PUBLIC}\r\n"),
            "403",
        ),
        ("/no-origin", auth() + "Origin: null\r\n", "403"),
        (
            "/no-origin",
            auth() + &format!("Origin: {BOAT}\r\nOrigin: {BOAT}\r\n"),
            "400",
        ),
        (
            "/no-origin",
            auth() + "Connection: x-t3-boat-runtime\r\n",
            "400",
        ),
        (
            "/no-origin",
            auth() + "Connection: nope / invalid\r\n",
            "400",
        ),
        ("http://test-8787.on.boat.dev/no-origin", auth(), "400"),
        ("//external.example.test/no-origin", auth(), "400"),
        ("/_t3", auth(), "404"),
        ("/_t3/stop", auth(), "404"),
        ("/_t3/ready?alias=1", auth(), "404"),
        ("/%5Ft3%2Fready", auth(), "404"),
        ("/else/%2e%2e/_t3/ready", auth(), "404"),
        ("/no-origin", auth(), "200"),
    ] {
        let response = fixture.send("GET", path, &extra).await;
        assert!(
            response.starts_with(&format!("HTTP/1.1 {status} ")),
            "{path}: {response}"
        );
    }
    let post = fixture.send("POST", READY, &auth()).await;
    assert!(post.starts_with("HTTP/1.1 405 "));
    assert!(post.contains("allow: GET"));
    assert!(fixture
        .send("GET", READY, &(auth() + "Content-Length: 1\r\n"))
        .await
        .starts_with("HTTP/1.1 400 "));
}

#[tokio::test]
async fn readiness_checks_live_stock_identity_version_and_response_shape() {
    let mut fixture = Fixture::start().await;
    assert!(fixture
        .send("GET", READY, "")
        .await
        .starts_with("HTTP/1.1 401 "));
    let probe = fixture.get(READY).await;
    assert!(probe.starts_with("HTTP/1.1 200 "));
    assert!(probe.contains("cache-control: no-store"));
    assert!(probe.ends_with(&format!(
        r#"{{"ok":true,"environmentId":"{ID}","version":"{VERSION}"}}"#
    )));

    let stock = Stock::new(fixture.stock_address);
    fixture.mode.store(1, Ordering::Relaxed);
    assert_eq!(stock.probe(&configuration(), None).await, Ok(OTHER.into()));
    assert_eq!(
        stock.probe(&configuration(), Some(ID)).await,
        Err(crate::stock::ProbeError::Identity)
    );
    fixture.mode.store(2, Ordering::Relaxed);
    assert_eq!(
        stock.probe(&configuration(), None).await,
        Err(crate::stock::ProbeError::Version)
    );
    for mode in 1..=7 {
        fixture.mode.store(mode, Ordering::Relaxed);
        let probe = fixture.get(READY).await;
        assert!(probe.starts_with("HTTP/1.1 503 "), "mode {mode}: {probe}");
        assert!(probe.ends_with("\r\n\r\n"));
        assert!(!probe.contains("private"));
    }
    fixture.mode.store(0, Ordering::Relaxed);
    assert!(fixture.get(READY).await.starts_with("HTTP/1.1 200 "));

    fixture.stock_task.abort();
    let _ = (&mut fixture.stock_task).await;
    assert!(fixture.get(READY).await.starts_with("HTTP/1.1 503 "));
    assert!(fixture.get("/no-origin").await.starts_with("HTTP/1.1 502 "));
}

fn ws_headers() -> String {
    format!(
        "{}Origin: {BOAT}\r\nConnection: Upgrade, x-hop\r\nX-Hop: private\r\nUpgrade: websocket\r\nSec-WebSocket-Key: {KEY}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: t3-fixture\r\n",
        auth()
    )
}

#[tokio::test]
async fn websocket_tunnels_frames_and_checks_both_handshakes() {
    let fixture = Fixture::start().await;
    let mut socket = TcpStream::connect(fixture.address).await.unwrap();
    socket
        .write_all(
            format!(
                "GET /socket HTTP/1.1\r\nHost: test-8787.on.boat.dev\r\n{}\r\n",
                ws_headers()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let headers = through(&mut socket, b"\r\n\r\n").await;
    assert!(headers.starts_with("HTTP/1.1 101 "));
    assert!(headers.contains(&format!("sec-websocket-accept: {ACCEPT}")));
    assert!(headers.contains("sec-websocket-protocol: t3-fixture"));
    assert!(!headers.contains("x-response-hop"));
    let mask = [1_u8, 2, 3, 4];
    let mut frame = vec![0x81, 0x85, 1, 2, 3, 4];
    frame.extend(b"hello".iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    socket.write_all(&frame).await.unwrap();
    let mut reply = [0; 7];
    timeout(Duration::from_secs(5), socket.read_exact(&mut reply))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&reply, b"\x81\x05world");

    let bad = fixture.send("GET", "/bad-socket", &ws_headers()).await;
    assert!(bad.starts_with("HTTP/1.1 502 "));
    assert!(!bad.contains("sec-websocket-accept"));
    assert!(fixture
        .send("POST", "/socket", &ws_headers())
        .await
        .starts_with("HTTP/1.1 400 "));
    let expired = fixture.send("GET", "/expired", &ws_headers()).await;
    assert!(expired.starts_with("HTTP/1.1 401 "));
    assert!(expired.ends_with("expired T3 session"));
    assert!(!expired.contains("upgrade:"));
}

#[tokio::test]
async fn redirects_stay_on_the_public_bookmark() {
    let fixture = Fixture::start().await;
    for target in ["relative", "boat", "loopback", "public"] {
        let response = fixture.get(&format!("/redirect/{target}")).await;
        assert!(response.starts_with("HTTP/1.1 307 "));
        assert!(response.contains(&format!("location: {PUBLIC}/pair?step=1#bookmark")));
        assert!(!response.contains("content-location:"));
        assert!(!response.contains("refresh:"));
        assert!(!response.contains("boat.dev"));
        assert!(!response.contains("127.0.0.1"));
        assert!(response.ends_with("\r\n\r\n"));
    }
    let response = fixture.get("/redirect/hop").await;
    assert!(response.starts_with("HTTP/1.1 307 "));
    assert!(!response.contains("location:"));
    assert!(!response.contains("private"));
    assert!(response.ends_with("\r\n\r\n"));
    for target in [
        "private",
        "external",
        "ambiguous",
        "userinfo",
        "blob",
        "duplicate",
    ] {
        let response = fixture.get(&format!("/redirect/{target}")).await;
        assert!(response.starts_with("HTTP/1.1 502 "));
        assert!(!response.contains("location:"));
        assert!(!response.contains("private"));
        assert!(response.ends_with("\r\n\r\n"));
    }
}

#[test]
fn rejects_noncanonical_origins_and_runtime_tokens() {
    for (public, boat, token) in [
        ("http://t3.example.test", BOAT, TOKEN),
        ("https://t3.example.test/", BOAT, TOKEN),
        ("https://t3.example.test:443", BOAT, TOKEN),
        ("https://localhost", BOAT, TOKEN),
        (BOAT, BOAT, TOKEN),
        (PUBLIC, "https://test.on.boat.dev", TOKEN),
        (PUBLIC, "https://test-8787.on.boat.dev.attacker.test", TOKEN),
        (PUBLIC, "https://test-8787.on.boat.dev:9443", TOKEN),
        (PUBLIC, BOAT, "short"),
        (PUBLIC, BOAT, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB"),
    ] {
        let raw = format!(
            r#"{{"publicOrigin":"{public}","boatOrigin":"{boat}","runtimeToken":"{token}"}}"#
        );
        assert!(Config::parse(raw.as_bytes()).is_err());
    }
}
