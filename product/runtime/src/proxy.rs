use std::{convert::Infallible, sync::Arc, time::Duration};

use base64::{engine::general_purpose::STANDARD, Engine};
use http::{
    header::{
        ALLOW, CACHE_CONTROL, CONNECTION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_LOCATION,
        CONTENT_TYPE, COOKIE, HOST, LOCATION, ORIGIN, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_KEY,
        SEC_WEBSOCKET_VERSION, SET_COOKIE, TRANSFER_ENCODING, UPGRADE,
    },
    uri::Authority,
    HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Version,
};
use hyper::{body::Incoming, server::conn::http1, service::service_fn, upgrade};
use hyper_util::rt::{TokioIo, TokioTimer};
use percent_encoding::percent_decode_str;
use serde::Serialize;
use sha1::{Digest, Sha1};
use tokio::{io::copy_bidirectional, net::TcpListener};

use crate::{
    config::Config,
    stock::{full, streaming, Body, Stock, VERSION},
};

const AUTH: HeaderName = HeaderName::from_static("x-t3-boat-runtime");
const READY: &str = "/_t3/ready";
type Reply = Response<Body>;

pub(crate) struct Runtime {
    pub(crate) config: Config,
    pub(crate) stock: Stock,
    pub(crate) pin: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Ready {
    ok: bool,
    environment_id: String,
    version: &'static str,
}

impl Runtime {
    pub(crate) async fn serve(self: Arc<Self>, listener: TcpListener) -> std::io::Result<()> {
        loop {
            let (socket, _) = match listener.accept().await {
                Ok(pair) => pair,
                Err(error) => {
                    if !matches!(
                        error.kind(),
                        std::io::ErrorKind::ConnectionAborted
                            | std::io::ErrorKind::ConnectionReset
                            | std::io::ErrorKind::Interrupted
                            | std::io::ErrorKind::WouldBlock
                    ) {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    continue;
                }
            };
            let runtime = self.clone();
            tokio::spawn(async move {
                let service = service_fn(move |request| {
                    let runtime = runtime.clone();
                    async move {
                        let reply = runtime.handle(request).await.unwrap_or_else(failure);
                        Ok::<_, Infallible>(reply)
                    }
                });
                let _ = http1::Builder::new()
                    .timer(TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(10))
                    .serve_connection(TokioIo::new(socket), service)
                    .with_upgrades()
                    .await;
            });
        }
    }

    async fn handle(&self, mut request: Request<Incoming>) -> Result<Reply, StatusCode> {
        use StatusCode as S;

        let uri = request.uri();
        if uri.scheme().is_some()
            || uri.authority().is_some()
            || !uri.path().starts_with('/')
            || uri.path().starts_with("//")
            || matches!(*request.method(), Method::CONNECT | Method::TRACE)
        {
            return Err(S::BAD_REQUEST);
        }
        let headers = request.headers();
        let host = one(headers, &HOST)?
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.contains('@'));
        if !host.is_some_and(|value| value.parse::<Authority>().is_ok()) {
            return Err(S::BAD_REQUEST);
        }
        if !one(headers, &AUTH)?.is_some_and(|value| self.config.authenticates(value)) {
            return Err(S::UNAUTHORIZED);
        }
        let origin = one(headers, &ORIGIN)?;
        if origin.is_some_and(|value| !self.config.accepts_origin(value)) {
            return Err(S::FORBIDDEN);
        }

        let nominated = connection_headers(headers).map_err(|_| S::BAD_REQUEST)?;
        if nominated
            .iter()
            .any(|name| name == AUTH || name == HOST || name == ORIGIN)
        {
            return Err(S::BAD_REQUEST);
        }
        let websocket = websocket_request(&request, &nominated)?;
        if reserved(uri.path())? {
            if uri.path() != READY || uri.query().is_some() {
                return Err(S::NOT_FOUND);
            }
            if *request.method() != Method::GET {
                let mut reply = failure(S::METHOD_NOT_ALLOWED);
                reply
                    .headers_mut()
                    .insert(ALLOW, HeaderValue::from_static("GET"));
                return Ok(reply);
            }
            if websocket.is_some() || !empty_request(headers) {
                return Err(S::BAD_REQUEST);
            }
            return self.ready().await;
        }

        let path = uri.path_and_query().ok_or(S::BAD_REQUEST)?.clone();
        let supplied_origin = origin.is_some();
        let downstream_upgrade = websocket.as_ref().map(|_| upgrade::on(&mut request));
        let (mut parts, body) = request.into_parts();
        parts.uri = http::Uri::builder()
            .scheme("http")
            .authority(self.stock.address.to_string())
            .path_and_query(path.clone())
            .build()
            .map_err(|_| S::BAD_REQUEST)?;
        parts.version = Version::HTTP_11;
        strip_headers(&mut parts.headers, &nominated);
        strip_request_cookies(&mut parts.headers)?;
        parts.headers.insert(HOST, self.config.public_host.clone());
        parts
            .headers
            .insert("x-forwarded-host", self.config.public_host.clone());
        parts
            .headers
            .insert("x-forwarded-proto", HeaderValue::from_static("https"));
        if supplied_origin {
            parts
                .headers
                .insert(ORIGIN, self.config.public_origin.clone());
        }
        if websocket.is_some() {
            set_upgrade(&mut parts.headers);
        }
        let request = Request::from_parts(parts, streaming(body));

        let mut response = self
            .stock
            .request(request)
            .await
            .map_err(|_| S::BAD_GATEWAY)?;
        let nominated = connection_headers(response.headers()).map_err(|_| S::BAD_GATEWAY)?;
        if response.status() == S::SWITCHING_PROTOCOLS {
            let (Some(key), Some(downstream)) = (websocket, downstream_upgrade) else {
                return Err(S::BAD_GATEWAY);
            };
            validate_ws_response(response.headers(), &nominated, &key)?;
            let upstream = upgrade::on(&mut response);
            let (mut parts, _) = response.into_parts();
            strip_headers(&mut parts.headers, &nominated);
            self.response_headers(&mut parts.headers, path.as_str())?;
            parts.headers.remove(CONTENT_LENGTH);
            set_upgrade(&mut parts.headers);
            tokio::spawn(async move {
                if let Ok((downstream, upstream)) = tokio::try_join!(downstream, upstream) {
                    let _ = copy_bidirectional(
                        &mut TokioIo::new(downstream),
                        &mut TokioIo::new(upstream),
                    )
                    .await;
                }
            });
            return Ok(Response::from_parts(parts, full("")));
        }

        let redirect_body = response.status().is_redirection()
            && (response.headers().contains_key(LOCATION)
                || response.headers().contains_key("refresh"));
        let (mut parts, body) = response.into_parts();
        strip_headers(&mut parts.headers, &nominated);
        self.response_headers(&mut parts.headers, path.as_str())?;
        let body = if redirect_body {
            for name in [CONTENT_LENGTH, CONTENT_TYPE, CONTENT_ENCODING] {
                parts.headers.remove(name);
            }
            full("")
        } else {
            streaming(body)
        };
        Ok(Response::from_parts(parts, body))
    }

    async fn ready(&self) -> Result<Reply, StatusCode> {
        let environment_id = self
            .stock
            .probe(&self.config, Some(&self.pin))
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let json = serde_json::to_vec(&Ready {
            ok: true,
            environment_id,
            version: VERSION,
        })
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        Ok(Response::builder()
            .header(CACHE_CONTROL, "no-store")
            .header(CONTENT_TYPE, "application/json")
            .body(full(json))
            .expect("fixed readiness response"))
    }

    fn response_headers(&self, headers: &mut HeaderMap, path: &str) -> Result<(), StatusCode> {
        if let Some(location) = one(headers, &LOCATION).map_err(|_| StatusCode::BAD_GATEWAY)? {
            let location = self
                .public_location(location, path)
                .ok_or(StatusCode::BAD_GATEWAY)?;
            headers.insert(LOCATION, location);
        }
        headers.remove(CONTENT_LOCATION);
        headers.remove("refresh");
        headers.remove("alt-svc");

        let cookies: Vec<_> = headers
            .get_all(SET_COOKIE)
            .iter()
            .filter(|value| {
                value.to_str().is_ok_and(|value| {
                    let mut parts = value.split(';');
                    parts.next().is_some_and(|cookie| !private_cookie(cookie))
                        && parts.all(|attr| {
                            !attr
                                .split('=')
                                .next()
                                .unwrap_or("")
                                .trim()
                                .eq_ignore_ascii_case("domain")
                        })
                })
            })
            .cloned()
            .collect();
        headers.remove(SET_COOKIE);
        for cookie in cookies {
            headers.append(SET_COOKIE, cookie);
        }
        Ok(())
    }

    fn public_location(&self, raw: &HeaderValue, path: &str) -> Option<HeaderValue> {
        let raw = raw.to_str().ok()?;
        if raw.is_empty()
            || raw.trim() != raw
            || raw.contains('\\')
            || raw.chars().any(char::is_control)
        {
            return None;
        }
        let base = self.config.public.join(path).ok()?;
        let mut location = base.join(raw).ok()?;
        if !matches!(location.scheme(), "http" | "https")
            || !location.username().is_empty()
            || location.password().is_some()
        {
            return None;
        }
        if location.origin() != self.config.public.origin() {
            let loopback = location.scheme() == "http"
                && location.port() == Some(self.stock.address.port())
                && matches!(
                    location.host_str(),
                    Some("127.0.0.1" | "localhost" | "[::1]")
                );
            if location.origin() != self.config.boat.origin() && !loopback {
                return None;
            }
            location.set_scheme("https").ok()?;
            location.set_host(self.config.public.host_str()).ok()?;
            location.set_port(self.config.public.port()).ok()?;
        }
        HeaderValue::from_str(location.as_str()).ok()
    }
}

fn one<'a>(
    headers: &'a HeaderMap,
    name: &HeaderName,
) -> Result<Option<&'a HeaderValue>, StatusCode> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    let value = values.next();
    if values.next().is_some() {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(value)
}

fn reserved(path: &str) -> Result<bool, StatusCode> {
    let decoded = percent_decode_str(path)
        .decode_utf8()
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let mut depth = 0_u32;
    for segment in decoded.split(['/', '\\']) {
        match segment {
            "" | "." => {}
            ".." => depth = depth.saturating_sub(1),
            name if depth == 0 && name.eq_ignore_ascii_case("_t3") => return Ok(true),
            _ => depth += 1,
        }
    }
    Ok(false)
}

fn connection_headers(headers: &HeaderMap) -> Result<Vec<HeaderName>, ()> {
    let mut names = Vec::new();
    for field in [CONNECTION, HeaderName::from_static("proxy-connection")] {
        for value in headers.get_all(field) {
            for name in value
                .to_str()
                .map_err(|_| ())?
                .split(',')
                .map(str::trim)
                .filter(|name| !name.is_empty())
            {
                names.push(name.parse().map_err(|_| ())?);
            }
        }
    }
    Ok(names)
}

fn strip_headers(headers: &mut HeaderMap, nominated: &[HeaderName]) {
    for name in nominated {
        headers.remove(name);
    }
    let names: Vec<_> = headers
        .keys()
        .filter(|name| {
            let name = name.as_str();
            matches!(
                name,
                "connection"
                    | "keep-alive"
                    | "proxy-connection"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "forwarded"
                    | "x-real-ip"
                    | "x-t3-boat-runtime"
            ) || name.starts_with("x-forwarded-")
                || name.starts_with("x-original-")
                || name.starts_with("cf-access-")
        })
        .cloned()
        .collect();
    for name in names {
        headers.remove(name);
    }
}

fn private_cookie(cookie: &str) -> bool {
    cookie.split_once('=').is_some_and(|(name, _)| {
        matches!(
            name.trim().to_ascii_lowercase().as_str(),
            "_port_auth" | "cf_authorization"
        )
    })
}

fn strip_request_cookies(headers: &mut HeaderMap) -> Result<(), StatusCode> {
    let mut cookies = Vec::new();
    for value in headers.get_all(COOKIE) {
        let value = value.to_str().map_err(|_| StatusCode::BAD_REQUEST)?;
        cookies.extend(
            value
                .split(';')
                .map(str::trim)
                .filter(|cookie| !cookie.is_empty() && !private_cookie(cookie)),
        );
    }
    let cookies = cookies.join("; ");
    headers.remove(COOKIE);
    if !cookies.is_empty() {
        let mut value = HeaderValue::from_str(&cookies).map_err(|_| StatusCode::BAD_REQUEST)?;
        value.set_sensitive(true);
        headers.insert(COOKIE, value);
    }
    Ok(())
}

fn empty_request(headers: &HeaderMap) -> bool {
    !headers.contains_key(TRANSFER_ENCODING)
        && one(headers, &CONTENT_LENGTH).is_ok_and(|value| value.is_none_or(|value| value == "0"))
}

fn websocket_request(
    request: &Request<Incoming>,
    nominated: &[HeaderName],
) -> Result<Option<HeaderValue>, StatusCode> {
    let headers = request.headers();
    let upgrade = one(headers, &UPGRADE)?;
    let connection = has_connection_upgrade(headers);
    if upgrade.is_none() && !connection {
        return Ok(None);
    }
    let key = one(headers, &SEC_WEBSOCKET_KEY)?;
    let mut decoded_key = [0; 16];
    if *request.method() != Method::GET
        || request.version() != Version::HTTP_11
        || !connection
        || !upgrade.is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"))
        || !key.is_some_and(|value| {
            STANDARD.decode_slice(value.as_bytes(), &mut decoded_key) == Ok(16)
        })
        || one(headers, &SEC_WEBSOCKET_VERSION)?.is_none_or(|value| value != "13")
        || nominated
            .iter()
            .any(|name| name.as_str().starts_with("sec-websocket-"))
        || !empty_request(headers)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok(key.cloned())
}

fn has_connection_upgrade(headers: &HeaderMap) -> bool {
    headers.get_all(CONNECTION).iter().any(|value| {
        value.to_str().is_ok_and(|value| {
            value
                .split(',')
                .any(|name| name.trim().eq_ignore_ascii_case("upgrade"))
        })
    })
}

fn validate_ws_response(
    headers: &HeaderMap,
    nominated: &[HeaderName],
    key: &HeaderValue,
) -> Result<(), StatusCode> {
    let error = StatusCode::BAD_GATEWAY;
    let mut hash = Sha1::new();
    hash.update(key.as_bytes());
    hash.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    let accept = STANDARD.encode(hash.finalize());
    if !has_connection_upgrade(headers)
        || !one(headers, &UPGRADE)
            .map_err(|_| error)?
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(b"websocket"))
        || one(headers, &SEC_WEBSOCKET_ACCEPT)
            .map_err(|_| error)?
            .is_none_or(|value| value != accept.as_str())
        || nominated
            .iter()
            .any(|name| name.as_str().starts_with("sec-websocket-"))
    {
        return Err(error);
    }
    Ok(())
}

fn set_upgrade(headers: &mut HeaderMap) {
    headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
    headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
}

fn failure(status: StatusCode) -> Reply {
    Response::builder()
        .status(status)
        .header(CACHE_CONTROL, "no-store")
        .body(full(""))
        .expect("fixed failure response")
}

#[cfg(test)]
mod tests;
