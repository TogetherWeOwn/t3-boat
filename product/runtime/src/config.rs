use std::{
    fs,
    io::{self, Read},
    path::Path,
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use http::HeaderValue;
use serde::Deserialize;
use subtle::ConstantTimeEq;
use url::{Host, Url};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Settings {
    public_origin: String,
    boat_origin: String,
    runtime_token: String,
}

pub(crate) struct Config {
    pub(crate) public: Url,
    pub(crate) public_origin: HeaderValue,
    pub(crate) public_host: HeaderValue,
    pub(crate) boat: Url,
    boat_origin: HeaderValue,
    token: [u8; 43],
}

impl Config {
    pub(crate) fn read(path: &Path) -> Result<Self, &'static str> {
        let data = if path == Path::new("-") {
            let mut data = Vec::new();
            io::stdin().read_to_end(&mut data).map(|_| data)
        } else {
            fs::read(path)
        };
        Self::parse(&data.map_err(|_| "cannot read runtime configuration")?)
    }

    pub(crate) fn parse(data: &[u8]) -> Result<Self, &'static str> {
        let settings: Settings =
            serde_json::from_slice(data).map_err(|_| "invalid runtime configuration JSON")?;
        let public = https_origin(&settings.public_origin).ok_or("invalid publicOrigin")?;
        let boat = https_origin(&settings.boat_origin).ok_or("invalid boatOrigin")?;
        let boat_label = boat
            .host_str()
            .and_then(|host| host.strip_suffix("-8787.on.boat.dev"))
            .ok_or("invalid boatOrigin")?;
        if boat.port().is_some() || boat_label.is_empty() || boat_label.contains('.') {
            return Err("invalid boatOrigin");
        }
        let public_dns = public.host_str().ok_or("invalid publicOrigin")?;
        if public_dns == "on.boat.dev"
            || public_dns.ends_with(".on.boat.dev")
            || public_dns == "localhost"
            || public_dns.ends_with(".localhost")
            || !public_dns.contains('.')
        {
            return Err("invalid publicOrigin");
        }
        let mut token_bytes = [0; 32];
        let token = settings.runtime_token.as_bytes();
        if URL_SAFE_NO_PAD.decode_slice(token, &mut token_bytes) != Ok(32) {
            return Err("invalid runtimeToken");
        }
        Ok(Self {
            public_host: HeaderValue::from_str(&settings.public_origin["https://".len()..])
                .map_err(|_| "invalid publicOrigin")?,
            public_origin: HeaderValue::from_str(&settings.public_origin)
                .map_err(|_| "invalid publicOrigin")?,
            public,
            boat_origin: HeaderValue::from_str(&settings.boat_origin)
                .map_err(|_| "invalid boatOrigin")?,
            boat,
            token: token.try_into().map_err(|_| "invalid runtimeToken")?,
        })
    }

    pub(crate) fn authenticates(&self, value: &HeaderValue) -> bool {
        self.token.as_slice().ct_eq(value.as_bytes()).into()
    }

    pub(crate) fn accepts_origin(&self, value: &HeaderValue) -> bool {
        value == self.boat_origin
    }
}

fn https_origin(input: &str) -> Option<Url> {
    let url = Url::parse(input).ok()?;
    let Host::Domain(host) = url.host()? else {
        return None;
    };
    (url.scheme() == "https"
        && url.origin().ascii_serialization() == input
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }))
    .then_some(url)
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
        && id != "00000000-0000-0000-0000-000000000000"
}

pub(crate) fn read_pin(path: &Path) -> Result<String, &'static str> {
    let pin = fs::read_to_string(path).map_err(|_| "cannot read environment ID pin")?;
    let id = pin.strip_suffix('\n').unwrap_or(&pin);
    if !valid_id(id) {
        return Err("invalid environment ID pin");
    }
    Ok(id.to_owned())
}
