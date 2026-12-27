//! learner-server over HTTP: `POST ${apiUrl}/rpc/<name>` with body `{"data": input}` and the
//! device key in `x-api-key` (packages/contract/src/learning/desktop.ts), as the Swift app's LearnerRPC.

use serde_json::{json, Value};
use std::time::Duration;

/// What a reply means for the caller (LearnerRPC.Kind in the Swift app).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Ok,
    /// 400 / 422: the payload itself is refused; resending it unchanged never helps.
    Rejected,
    /// 401 / 403: the key is missing or refused.
    Auth,
    TooLarge,
    /// 408 / 429 / 5xx / no answer: try again later.
    Transient,
    /// Any other status (404, 405 ...): a server or URL problem.
    Unexpected,
}

pub fn classify(status: u16) -> Kind {
    match status {
        200..=299 => Kind::Ok,
        400 | 422 => Kind::Rejected,
        401 | 403 => Kind::Auth,
        413 => Kind::TooLarge,
        0 | 408 | 429 | 500..=599 => Kind::Transient,
        _ => Kind::Unexpected,
    }
}

#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub kind: Kind,
    /// The unwrapped `data` of a 2xx reply, or the error body.
    pub body: Value,
}

impl Reply {
    pub fn ok(&self) -> bool {
        self.kind == Kind::Ok
    }
    /// For logs and the tray: the status and the server's message, never payload text.
    pub fn describe(&self) -> String {
        let msg = self.body.get("message").and_then(Value::as_str).map(|m| format!(" ({m})")).unwrap_or_default();
        if self.status == 0 {
            format!("no answer{msg}")
        } else {
            format!("HTTP {}{msg}", self.status)
        }
    }
}

pub fn normalized(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(timeout).redirects(0).build()
}

/// One POST with JSON; never panics, never throws: status 0 means no answer.
pub fn post(url: &str, headers: &[(&str, &str)], body: &Value, timeout: Duration) -> (u16, Value) {
    let mut req = agent(timeout).post(url).set("accept", "application/json");
    for (k, v) in headers {
        req = req.set(k, v);
    }
    read(req.send_json(body))
}

pub fn get(url: &str, timeout: Duration) -> (u16, Value) {
    read(agent(timeout).get(url).set("accept", "application/json").call())
}

fn read(r: Result<ureq::Response, ureq::Error>) -> (u16, Value) {
    let resp = match r {
        Ok(resp) => resp,
        Err(ureq::Error::Status(_, resp)) => resp,
        Err(e) => return (0, json!({ "message": e.kind().to_string() })),
    };
    let status = resp.status();
    let text = resp.into_string().unwrap_or_default();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

/// The client bound to the pinned URL: the device key never goes anywhere else.
#[derive(Clone)]
pub struct Rpc {
    pub base: String,
    pub client_id: String,
    pub key: String,
}

impl Rpc {
    pub fn call(&self, name: &str, input: Value) -> Reply {
        self.call_with(name, input, Duration::from_secs(20))
    }

    pub fn call_with(&self, name: &str, input: Value, timeout: Duration) -> Reply {
        let url = format!("{}/rpc/{name}", self.base);
        let (status, body) = post(&url, &[("x-api-key", &self.key)], &json!({ "data": input }), timeout);
        let kind = classify(status);
        let body = if kind == Kind::Ok { body.get("data").cloned().unwrap_or(body) } else { body };
        Reply { status, kind, body }
    }
}

/// `GET <url>/api/health` answers `product: learner-server, contract: 1` (no key sent).
pub fn check_server(url: &str) -> Result<(), String> {
    let (status, body) = get(&format!("{}/api/health", normalized(url)), Duration::from_secs(8));
    health_verdict(status, &body)
}

pub fn health_verdict(status: u16, body: &Value) -> Result<(), String> {
    if status != 200 {
        return Err(if status == 0 { "the server does not answer".into() } else { format!("health HTTP {status}") });
    }
    if body.get("product").and_then(Value::as_str) != Some("learner-server") {
        return Err("not a learner-server".into());
    }
    match body.get("contract").and_then(Value::as_i64) {
        Some(1) => Ok(()),
        other => Err(format!("pairing contract {}, this app speaks 1", other.map(|c| c.to_string()).unwrap_or("?".into()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_like_the_swift_app() {
        assert_eq!(classify(200), Kind::Ok);
        assert_eq!(classify(422), Kind::Rejected);
        assert_eq!(classify(401), Kind::Auth);
        assert_eq!(classify(0), Kind::Transient);
        assert_eq!(classify(503), Kind::Transient);
        assert_eq!(classify(404), Kind::Unexpected);
    }

    #[test]
    fn health_must_name_the_product_and_contract() {
        assert!(health_verdict(200, &json!({"product": "learner-server", "contract": 1})).is_ok());
        assert!(health_verdict(200, &json!({"product": "other", "contract": 1})).is_err());
        assert!(health_verdict(200, &json!({"product": "learner-server", "contract": 2})).is_err());
        assert!(health_verdict(502, &Value::Null).is_err());
    }
}
