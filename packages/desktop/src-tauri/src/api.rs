//! Requests to a nightmill instance with the personal token. The token stays
//! here and in the Keychain: the panel's page never sees it.

use crate::store::api_path;
use reqwest::{Client, Method};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const KEYCHAIN_SERVICE: &str = "io.nightmill.app";

#[derive(Clone, Debug, Serialize)]
pub struct Answer {
    pub status: u16,
    pub body: Value,
}

impl Answer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// What nightmill said went wrong, as its API puts it in `error`.
    pub fn error(&self) -> String {
        match self.body.get("error").and_then(Value::as_str) {
            Some(error) => error.to_string(),
            None => format!("nightmill answered {}", self.status),
        }
    }
}

pub fn client(version: &str) -> Client {
    Client::builder()
        .user_agent(format!("nightmill-app/{version}"))
        .timeout(Duration::from_secs(20))
        // The token never follows a redirect to another address.
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("an HTTP client")
}

fn entry(url: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, url).map_err(|e| format!("the Keychain: {e}"))
}

pub fn token(url: &str) -> Result<String, String> {
    entry(url)?
        .get_password()
        .map_err(|_| format!("there is no token for {url} in the Keychain: sign in again"))
}

pub fn save_token(url: &str, token: &str) -> Result<(), String> {
    entry(url)?
        .set_password(token)
        .map_err(|e| format!("cannot keep the token in the Keychain: {e}"))
}

pub fn forget_token(url: &str) {
    if let Ok(entry) = entry(url) {
        let _ = entry.delete_credential();
    }
}

pub async fn request(
    client: &Client,
    base: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Answer, String> {
    let method = match method {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "DELETE" => Method::DELETE,
        other => return Err(format!("not a method the app uses: {other}")),
    };
    let mut request = client.request(method, format!("{base}/api/v1{}", api_path(path)?));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("cannot reach {base}: {}", without_url(&e)))?;
    let status = response.status().as_u16();
    let text = response.text().await.map_err(|e| without_url(&e))?;
    let body = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    Ok(Answer { status, body })
}

/// The error, without the address it went to: the base is said anyway.
fn without_url(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "no answer in time".into();
    }
    if error.is_connect() {
        return "no connection".into();
    }
    let text = error.to_string();
    match error.url() {
        Some(url) => text.replace(&format!(" for url ({url})"), ""),
        None => text,
    }
}
