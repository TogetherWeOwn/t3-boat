use std::{net::SocketAddr, time::Duration};

use bytes::{Bytes, BytesMut};
use http::{
    header::{ACCEPT, ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_TYPE},
    Request, Response, StatusCode,
};
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full};
use hyper::body::{Frame, Incoming};
use hyper_util::{
    client::legacy::{connect::HttpConnector, Client},
    rt::TokioExecutor,
};
use serde::Deserialize;
use tokio::time::{sleep, timeout, Instant};

use crate::config::{valid_id, Config};

pub(crate) const VERSION: &str = "0.1.18";
pub(crate) const DESCRIPTOR: &str = "/.well-known/t3/environment";
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_DESCRIPTOR: usize = 16 * 1024;

pub(crate) type Body = UnsyncBoxBody<Bytes, hyper::Error>;

pub(crate) fn full(bytes: impl Into<Bytes>) -> Body {
    Full::new(bytes.into())
        .map_err(|never| match never {})
        .boxed_unsync()
}

pub(crate) fn streaming(body: Incoming) -> Body {
    body.map_frame(|frame| match frame.into_data() {
        Ok(data) => Frame::data(data),
        Err(_) => Frame::data(Bytes::new()),
    })
    .boxed_unsync()
}

#[derive(Clone)]
pub(crate) struct Stock {
    pub(crate) address: SocketAddr,
    client: Client<HttpConnector, Body>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ProbeError {
    Unavailable,
    Version,
    Identity,
}

impl ProbeError {
    fn message(&self) -> &'static str {
        match self {
            Self::Unavailable => "stock T3 descriptor is unavailable or invalid",
            Self::Version => "stock T3 server version differs from 0.1.18",
            Self::Identity => "stock T3 environment ID differs from the pin",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Descriptor {
    environment_id: String,
    server_version: String,
    label: String,
    platform: Platform,
    capabilities: Capabilities,
}

#[derive(Deserialize)]
struct Platform {
    os: String,
    arch: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    connection_probe: bool,
}

impl Stock {
    pub(crate) fn new(address: SocketAddr) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_connect_timeout(Some(PROBE_TIMEOUT));
        let client = Client::builder(TokioExecutor::new())
            .retry_canceled_requests(false)
            .build(connector);
        Self { address, client }
    }

    pub(crate) async fn request(
        &self,
        request: Request<Body>,
    ) -> Result<Response<Incoming>, hyper_util::client::legacy::Error> {
        self.client.request(request).await
    }

    pub(crate) async fn probe(
        &self,
        config: &Config,
        pin: Option<&str>,
    ) -> Result<String, ProbeError> {
        timeout(PROBE_TIMEOUT, self.descriptor(config, pin))
            .await
            .unwrap_or(Err(ProbeError::Unavailable))
    }

    pub(crate) async fn wait(
        &self,
        config: &Config,
        pin: Option<&str>,
    ) -> Result<String, &'static str> {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            match self.probe(config, pin).await {
                Err(ProbeError::Unavailable) if Instant::now() < deadline => {
                    sleep(Duration::from_secs(1)).await;
                }
                result => return result.map_err(|error| error.message()),
            }
        }
    }

    async fn descriptor(&self, config: &Config, pin: Option<&str>) -> Result<String, ProbeError> {
        let request = Request::get(format!("http://{}{DESCRIPTOR}", self.address))
            .header(http::header::HOST, &config.public_host)
            .header("x-forwarded-host", &config.public_host)
            .header("x-forwarded-proto", "https")
            .header(ACCEPT, "application/json")
            .header(ACCEPT_ENCODING, "identity")
            .body(full(""))
            .expect("fixed descriptor request");
        let mut response = self
            .request(request)
            .await
            .map_err(|_| ProbeError::Unavailable)?;
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next());
        if response.status() != StatusCode::OK
            || content_type != Some("application/json")
            || response.headers().contains_key(CONTENT_ENCODING)
        {
            return Err(ProbeError::Unavailable);
        }
        let mut bytes = BytesMut::new();
        while let Some(frame) = response.body_mut().frame().await {
            if let Ok(data) = frame.map_err(|_| ProbeError::Unavailable)?.into_data() {
                if data.len() > MAX_DESCRIPTOR - bytes.len() {
                    return Err(ProbeError::Unavailable);
                }
                bytes.extend_from_slice(&data);
            }
        }
        let descriptor: Descriptor =
            serde_json::from_slice(&bytes).map_err(|_| ProbeError::Unavailable)?;
        if descriptor.server_version != VERSION {
            return Err(ProbeError::Version);
        }
        if !valid_id(&descriptor.environment_id)
            || descriptor.label.trim().is_empty()
            || descriptor.platform.os != "linux"
            || descriptor.platform.arch != "x64"
            || !descriptor.capabilities.connection_probe
        {
            return Err(ProbeError::Unavailable);
        }
        if pin.is_some_and(|id| id != descriptor.environment_id) {
            return Err(ProbeError::Identity);
        }
        Ok(descriptor.environment_id)
    }
}
