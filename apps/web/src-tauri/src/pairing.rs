//! Pairing through Better Auth's device authorization (RFC 8628), then one key exchange.
//!
//! check `/api/health` -> request a device code -> show the user code and link -> poll the
//! token endpoint until approved, denied or expired -> exchange the device session for the
//! device's API key -> key into the Secret Service, URL and client id pinned.
//!
//! Wire shapes: packages/contract/src/learning/desktop.ts ("Pairing").
//!
//! Restart-proof: every in-flight step is saved (`pairing-progress.json`, mode 600; the
//! approved session's token in the Secret Service) before the call that depends on it, and
//! the token is kept until the confirm. The exchange is repeatable until then (each call
//! revokes the device's other keys), so a kill at any instant finishes on restart with one
//! live key and no second approval: no key stored -> exchange again; key stored -> confirm
//! again (a 401 there means an earlier confirm got through, and the stored key stands).
//! Only a 401 on the exchange (session confirmed or expired) needs a new code.

use crate::channel::{is_candidate, service};
use crate::platform::KEY_STORE;
use crate::rpc::{self, Kind};
use crate::store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

pub const PROGRESS: &str = "pairing-progress.json";
pub const PIN: &str = "pairing.json";
pub const ENDPOINTS: &str = "pairing-endpoints.json";
/// Secret Service attribute `service` (the Keychain service on macOS); `username` is the client id.
/// The release candidate's two end in `-rc` (channel.rs).
pub const SECRET_SERVICE: &str = "learner-server";
/// Where the approved pairing session waits for the exchange (same `username`).
const TOKEN_SERVICE: &str = "learner-server-pairing";
const DEVICE_CODE_PATH: &str = "/api/auth/device/code";
const DEVICE_TOKEN_PATH: &str = "/api/auth/device/token";
const GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const EXCHANGE_RPC: &str = "exchangeDeviceSession";
const CONFIRM_RPC: &str = "confirmDeviceKey";

/// The pinned server and device (pairing.json).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pin {
    pub api_url: String,
    pub client_id: String,
}

/// A pairing in flight.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "step", rename_all = "camelCase")]
pub enum Progress {
    #[serde(rename_all = "camelCase")]
    Waiting {
        api_url: String,
        client_id: String,
        device_code: String,
        user_code: String,
        verification_uri: String,
        verification_uri_complete: Option<String>,
        /// Unix seconds.
        expires_at: i64,
        /// Seconds between polls (raised by `slow_down`).
        interval: u64,
    },
    /// Approved: the token is the device session, good only for the key exchange. It is kept
    /// in the Secret Service (`token_set`), never in this file.
    #[serde(rename_all = "camelCase")]
    Exchanging {
        api_url: String,
        client_id: String,
        #[serde(skip, default)]
        access_token: String,
    },
    /// The key is stored and pinned; the session (token still in the Secret Service) is
    /// confirmed next, which ends it.
    #[serde(rename_all = "camelCase")]
    Confirming {
        api_url: String,
        client_id: String,
        #[serde(skip, default)]
        access_token: String,
    },
}

impl Progress {
    pub fn target(&self) -> (&str, &str) {
        match self {
            Progress::Waiting { api_url, client_id, .. }
            | Progress::Exchanging { api_url, client_id, .. }
            | Progress::Confirming { api_url, client_id, .. } => (api_url, client_id),
        }
    }

    /// The session token of an approved pairing ("" once read back from the file).
    pub fn token(&self) -> &str {
        match self {
            Progress::Exchanging { access_token, .. } | Progress::Confirming { access_token, .. } => access_token,
            Progress::Waiting { .. } => "",
        }
    }

    /// The same step with the token filled in (from the Secret Service after a restart).
    pub fn with_token(&self, token: String) -> Progress {
        let (api_url, client_id) = (self.target().0.to_string(), self.target().1.to_string());
        match self {
            Progress::Confirming { .. } => Progress::Confirming { api_url, client_id, access_token: token },
            _ => Progress::Exchanging { api_url, client_id, access_token: token },
        }
    }

    /// Exchanging -> Confirming, once the key is stored.
    pub fn confirming(&self) -> Progress {
        let p = self.with_token(self.token().to_string());
        let Progress::Exchanging { api_url, client_id, access_token } = p else { return p };
        Progress::Confirming { api_url, client_id, access_token }
    }
}

/// What one poll of the token endpoint said.
#[derive(Debug, PartialEq)]
pub enum Poll {
    Pending,
    SlowDown,
    Approved(String),
    Denied,
    Expired,
    /// No answer or a server error: poll again.
    Retry(String),
    /// Anything else: the flow cannot go on.
    Failed(String),
}

pub fn classify_token(status: u16, body: &Value) -> Poll {
    if status == 200 {
        return match body.get("access_token").and_then(Value::as_str) {
            Some(t) if !t.is_empty() => Poll::Approved(t.to_string()),
            _ => Poll::Failed("the token endpoint answered without a token".into()),
        };
    }
    match body.get("error").and_then(Value::as_str) {
        Some("authorization_pending") => Poll::Pending,
        Some("slow_down") => Poll::SlowDown,
        Some("access_denied") => Poll::Denied,
        Some("expired_token") => Poll::Expired,
        _ if rpc::classify(status) == Kind::Transient => Poll::Retry(format!("token endpoint: HTTP {status}")),
        Some(e) => Poll::Failed(body.get("error_description").and_then(Value::as_str).unwrap_or(e).to_string()),
        None => Poll::Failed(format!("token endpoint: HTTP {status}")),
    }
}

/// What the flow does after a poll.
#[derive(Debug, PartialEq)]
pub enum Next {
    /// Poll again after this many seconds (the progress may carry a raised interval).
    Wait(Progress, u64),
    Exchange(Progress),
    Denied,
    Expired,
    Failed(String),
    /// The saved approval is gone (no token to exchange): request a new code.
    Restart,
}

/// The state machine's one transition (pure): the progress, a poll result and the clock.
pub fn after_poll(p: Progress, poll: Poll, now: i64) -> Next {
    let Progress::Waiting { ref api_url, ref client_id, expires_at, interval, .. } = p else {
        return Next::Exchange(p);
    };
    if now >= expires_at && !matches!(poll, Poll::Approved(_)) {
        return Next::Expired;
    }
    match poll {
        Poll::Approved(token) => {
            Next::Exchange(Progress::Exchanging { api_url: api_url.clone(), client_id: client_id.clone(), access_token: token })
        }
        Poll::Pending | Poll::Retry(_) => Next::Wait(p, interval),
        Poll::SlowDown => {
            let mut p = p;
            if let Progress::Waiting { ref mut interval, .. } = p {
                *interval += 5;
            }
            let i = interval + 5;
            Next::Wait(p, i)
        }
        Poll::Denied => Next::Denied,
        Poll::Expired => Next::Expired,
        Poll::Failed(why) => Next::Failed(why),
    }
}

/// The contract's DesktopClientId.
pub fn valid_client_id(id: &str) -> bool {
    regex::Regex::new(r"^[a-z0-9][a-z0-9-]{0,62}$").unwrap().is_match(id)
}

/// The contract's PairingUrl: absolute http(s), no credentials, query or fragment.
pub fn valid_url(url: &str) -> bool {
    regex::Regex::new(r"^https?://[^/@?#\s]+(/[^?#\s]*)?$").unwrap().is_match(url.trim())
}

// ---------------------------------------------------------------------------------------
// The calls. None of them sends the device key: there is none yet.

/// Checks the server and asks for a device code. The progress is saved before it returns.
pub fn start(store: &Store, api_url: &str, client_id: &str, now: i64) -> Result<Progress, String> {
    let api_url = rpc::normalized(api_url);
    if !valid_url(&api_url) {
        return Err("the server URL must be an http(s) URL without credentials, query or fragment".into());
    }
    if !valid_client_id(client_id) {
        return Err("the device id must be lowercase letters, digits and dashes".into());
    }
    rpc::check_server(&api_url)?;
    let (status, body) = rpc::post(
        &format!("{api_url}{DEVICE_CODE_PATH}"),
        &[],
        &json!({ "client_id": client_id }),
        Duration::from_secs(15),
    );
    if status != 200 {
        return Err(format!("the server refused a device code (HTTP {status}{})", error_text(&body)));
    }
    let s = |k: &str| body.get(k).and_then(Value::as_str).map(str::to_string);
    let (Some(device_code), Some(user_code), Some(verification_uri)) = (s("device_code"), s("user_code"), s("verification_uri")) else {
        return Err("the device code answer is missing a field".into());
    };
    let p = Progress::Waiting {
        api_url,
        client_id: client_id.to_string(),
        device_code,
        user_code,
        verification_uri,
        verification_uri_complete: s("verification_uri_complete"),
        expires_at: now + body.get("expires_in").and_then(Value::as_i64).unwrap_or(900),
        interval: body.get("interval").and_then(Value::as_u64).unwrap_or(5).max(1),
    };
    store.write(PROGRESS, &p).map_err(|e| format!("could not save the pairing: {e}"))?;
    Ok(p)
}

pub fn poll(p: &Progress) -> Poll {
    let Progress::Waiting { api_url, client_id, device_code, .. } = p else { return Poll::Pending };
    let (status, body) = rpc::post(
        &format!("{api_url}{DEVICE_TOKEN_PATH}"),
        &[],
        &json!({ "grant_type": GRANT, "device_code": device_code, "client_id": client_id }),
        Duration::from_secs(15),
    );
    if status == 0 {
        return Poll::Retry("the server does not answer".into());
    }
    classify_token(status, &body)
}

/// One call with the pairing session (Bearer) instead of a key: the exchange or the confirm.
fn session_call(p: &Progress, name: &str) -> Result<Value, (Kind, String)> {
    let (api_url, client_id) = p.target();
    let bearer = format!("Bearer {}", p.token());
    let (status, body) = rpc::post(
        &format!("{api_url}/rpc/{name}"),
        &[("authorization", &bearer)],
        &json!({ "data": { "clientId": client_id } }),
        Duration::from_secs(20),
    );
    let kind = rpc::classify(status);
    if kind != Kind::Ok {
        return Err((kind, format!("{name}: HTTP {status}{}", error_text(&body))));
    }
    Ok(body.get("data").cloned().unwrap_or(body))
}

/// The key exchange: the session for a new device key. Repeatable until confirmed: each
/// call revokes the device's other keys, so the last key returned is the one live key.
pub fn exchange(p: &Progress) -> Result<String, (Kind, String)> {
    let data = session_call(p, EXCHANGE_RPC)?;
    match data.get("apiKey").and_then(Value::as_str) {
        Some(k) if k.len() >= 16 => Ok(k.to_string()),
        _ => Err((Kind::Rejected, "key exchange answered without a key".into())),
    }
}

/// After the key is stored: ends the pairing session. A 401 means an earlier confirm got
/// through (a restart after it), so the stored key stands: both are Ok.
pub fn confirm(p: &Progress) -> Result<(), (Kind, String)> {
    match session_call(p, CONFIRM_RPC) {
        Ok(_) | Err((Kind::Auth, _)) => Ok(()),
        Err(e) => Err(e),
    }
}

fn error_text(body: &Value) -> String {
    ["error_description", "message", "error"]
        .iter()
        .find_map(|k| body.get(*k).and_then(Value::as_str))
        .map(|m| format!(": {m}"))
        .unwrap_or_default()
}

/// Key into the Secret Service, then the pin (in that order). The progress and the session
/// token stay until the confirm (`done`).
pub fn store_key(store: &Store, p: &Progress, key: &str) -> Result<Pin, String> {
    let (api_url, client_id) = p.target();
    secret_set(client_id, key)?;
    let previous: Option<Pin> = store.read(PIN);
    let pin = Pin { api_url: api_url.to_string(), client_id: client_id.to_string() };
    store.write(PIN, &pin).map_err(|e| format!("could not pin the server: {e}"))?;
    if let Some(old) = previous {
        if old.client_id != pin.client_id {
            secret_delete(&old.client_id);
        }
        if old.api_url != pin.api_url {
            store.remove(ENDPOINTS);
        }
    }
    Ok(pin)
}

/// Confirmed: the pairing is over.
pub fn done(store: &Store, client_id: &str) {
    store.remove(PROGRESS);
    token_delete(client_id);
}

// ---------------------------------------------------------------------------------------
// The key store: the login Keychain on macOS, the Secret Service on Linux.

fn entry(client_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(&service(SECRET_SERVICE, is_candidate()), client_id).map_err(|e| format!("{KEY_STORE}: {e}"))
}

fn token_entry(client_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(&service(TOKEN_SERVICE, is_candidate()), client_id).map_err(|e| format!("{KEY_STORE}: {e}"))
}

pub fn token_set(client_id: &str, token: &str) -> Result<(), String> {
    token_entry(client_id)?.set_password(token).map_err(|e| format!("could not keep the pairing session in the {KEY_STORE}: {e}"))
}

pub fn token_get(client_id: &str) -> Option<String> {
    token_entry(client_id).ok()?.get_password().ok()
}

pub fn token_delete(client_id: &str) {
    if let Ok(e) = token_entry(client_id) {
        let _ = e.delete_credential();
    }
}

pub fn secret_get(client_id: &str) -> Result<String, String> {
    entry(client_id)?.get_password().map_err(|e| format!("no device key in the {KEY_STORE} ({e})"))
}

fn secret_set(client_id: &str, key: &str) -> Result<(), String> {
    entry(client_id)?.set_password(key).map_err(|e| format!("could not store the key in the {KEY_STORE}: {e}"))
}

fn secret_delete(client_id: &str) {
    if let Ok(e) = entry(client_id) {
        let _ = e.delete_credential();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Linux needs a session bus for this: `e2e:desktop` covers it there.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_keychain_keeps_replaces_and_forgets_a_key() {
        let id = format!("cargo-test-{}", std::process::id());
        secret_set(&id, "one").unwrap();
        secret_set(&id, "two").unwrap();
        token_set(&id, "token").unwrap();
        assert_eq!(secret_get(&id).unwrap(), "two");
        assert_eq!(token_get(&id).as_deref(), Some("token"));
        secret_delete(&id);
        token_delete(&id);
        assert!(secret_get(&id).is_err());
        assert!(token_get(&id).is_none());
    }

    fn waiting(expires_at: i64) -> Progress {
        Progress::Waiting {
            api_url: "http://127.0.0.1:3019".into(),
            client_id: "ci-linux".into(),
            device_code: "dc".into(),
            user_code: "ABCD-EFGH".into(),
            verification_uri: "http://127.0.0.1:3019/device".into(),
            verification_uri_complete: None,
            expires_at,
            interval: 5,
        }
    }

    #[test]
    fn token_replies_map_to_polls() {
        assert_eq!(classify_token(400, &json!({"error": "authorization_pending"})), Poll::Pending);
        assert_eq!(classify_token(400, &json!({"error": "slow_down"})), Poll::SlowDown);
        assert_eq!(classify_token(400, &json!({"error": "access_denied"})), Poll::Denied);
        assert_eq!(classify_token(400, &json!({"error": "expired_token"})), Poll::Expired);
        assert_eq!(classify_token(200, &json!({"access_token": "t"})), Poll::Approved("t".into()));
        assert!(matches!(classify_token(503, &Value::Null), Poll::Retry(_)));
        assert!(matches!(classify_token(400, &json!({"error": "invalid_grant"})), Poll::Failed(_)));
    }

    #[test]
    fn the_flow_waits_slows_down_and_ends() {
        let p = waiting(1000);
        assert_eq!(after_poll(p.clone(), Poll::Pending, 10), Next::Wait(p.clone(), 5));
        match after_poll(p.clone(), Poll::SlowDown, 10) {
            Next::Wait(Progress::Waiting { interval, .. }, wait) => assert_eq!((interval, wait), (10, 10)),
            other => panic!("{other:?}"),
        }
        assert_eq!(after_poll(p.clone(), Poll::Denied, 10), Next::Denied);
        assert_eq!(after_poll(p.clone(), Poll::Expired, 10), Next::Expired);
        assert_eq!(after_poll(p.clone(), Poll::Pending, 1000), Next::Expired, "the clock expires a code the server has not");
        match after_poll(p, Poll::Approved("tok".into()), 2000) {
            Next::Exchange(Progress::Exchanging { access_token, client_id, .. }) => assert_eq!((access_token.as_str(), client_id.as_str()), ("tok", "ci-linux")),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn progress_survives_a_restart_as_saved() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::at(dir.path().to_path_buf());
        let p = Progress::Exchanging { api_url: "http://x".into(), client_id: "c".into(), access_token: "t".into() };
        store.write(PROGRESS, &p).unwrap();
        assert!(!std::fs::read_to_string(store.path(PROGRESS)).unwrap().contains("\"t\""), "the token stays out of the file");
        assert_eq!(store.read::<Progress>(PROGRESS), Some(Progress::Exchanging { api_url: "http://x".into(), client_id: "c".into(), access_token: String::new() }));
        let c = Progress::Exchanging { api_url: "http://x".into(), client_id: "c".into(), access_token: "t".into() }.confirming();
        assert_eq!(c.token(), "t");
        store.write(PROGRESS, &c).unwrap();
        let back: Progress = store.read(PROGRESS).unwrap();
        assert!(matches!(back, Progress::Confirming { .. }) && back.token().is_empty(), "a restart confirms, never exchanges again");
        assert_eq!(back.with_token("t".into()), c);
        let w = waiting(5);
        store.write(PROGRESS, &w).unwrap();
        assert_eq!(store.read::<Progress>(PROGRESS), Some(w));
    }

    /// The calls this app makes exist in the pinned contract, with the device-flow paths.
    #[test]
    fn the_pinned_contract_has_every_call() {
        let c: Value = serde_json::from_str(include_str!("../../../../packages/contract/contract.json")).unwrap();
        for name in [EXCHANGE_RPC, CONFIRM_RPC, "getPairingEndpoints", "recordAppHeartbeat", "getMasteryNotifications", "getBaselineStatus",
                     "recordNotificationFeedback", "archiveConversationDocuments"] {
            assert_eq!(c["rpc"][name]["client"], "desktop", "{name}");
        }
        assert_eq!(c["deviceAuth"]["paths"]["code"], DEVICE_CODE_PATH);
        assert_eq!(c["deviceAuth"]["paths"]["token"], DEVICE_TOKEN_PATH);
        assert_eq!(c["deviceAuth"]["grantType"], GRANT);
    }

    #[test]
    fn ids_and_urls_follow_the_contract() {
        assert!(valid_client_id("ci-linux-1"));
        assert!(!valid_client_id("Bad_Id"));
        assert!(valid_url("https://host.example/learner-api"));
        assert!(valid_url("http://127.0.0.1:3019"));
        assert!(!valid_url("https://user:pw@host"));
        assert!(!valid_url("https://host/?q=1"));
        assert!(!valid_url("ftp://host"));
    }
}
