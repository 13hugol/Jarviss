use reqwest::Client;
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Clone)]
pub struct BridgeClient {
    http: Client,
}

impl BridgeClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(26))
            .build()
            .unwrap_or_default();
        Self { http }
    }

    fn clean_base(base: &str) -> Result<String, String> {
        let b = base.trim().trim_end_matches('/').to_string();
        if b.is_empty() {
            return Err("Set PC Bridge URL in Abilities first.".into());
        }
        if !b.starts_with("http://") && !b.starts_with("https://") {
            return Err("PC Bridge URL must start with http:// or https://".into());
        }
        Ok(b)
    }

    pub async fn get_json(&self, base: &str, token: &str, path: &str) -> Result<Value, String> {
        let url = format!("{}{}", Self::clean_base(base)?, path);
        let tok = token.trim();
        if tok.is_empty() {
            return Err("Set PC Bridge token in Abilities first.".into());
        }
        let res = self
            .http
            .get(&url)
            .bearer_auth(tok)
            .send()
            .await
            .map_err(|e| format!("PC bridge network error: {e}"))?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = body.get("error").and_then(Value::as_str).unwrap_or("request failed");
            return Err(format!("PC Bridge HTTP {status}: {msg}"));
        }
        Ok(body)
    }

    pub async fn post_json(&self, base: &str, token: &str, path: &str, payload: &Value) -> Result<Value, String> {
        let url = format!("{}{}", Self::clean_base(base)?, path);
        let tok = token.trim();
        if tok.is_empty() {
            return Err("Set PC Bridge token in Abilities first.".into());
        }
        let res = self
            .http
            .post(&url)
            .bearer_auth(tok)
            .json(payload)
            .send()
            .await
            .map_err(|e| format!("PC bridge network error: {e}"))?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or_else(|_| json!({}));
        if !status.is_success() {
            let msg = body.get("error").and_then(Value::as_str).unwrap_or("request failed");
            return Err(format!("PC Bridge HTTP {status}: {msg}"));
        }
        Ok(body)
    }

    pub async fn ask(&self, base: &str, token: &str, text: &str, interrupt: bool) -> Result<String, String> {
        let res = self
            .post_json(base, token, "/ask", &json!({ "text": text, "interrupt": interrupt, "waitMs": 20_000 }))
            .await?;
        if let Some(reply) = res.get("reply").and_then(Value::as_str) {
            return Ok(reply.to_string());
        }
        if res.get("pending").and_then(Value::as_bool) == Some(true) {
            let seq = res.get("seq").and_then(Value::as_i64).unwrap_or(0).saturating_sub(10);
            for _ in 0..6 {
                tokio::time::sleep(Duration::from_millis(2500)).await;
                let poll = self.get_json(base, token, &format!("/messages?since={seq}")).await?;
                if let Some(msgs) = poll.get("messages").and_then(Value::as_array) {
                    if let Some(rep) = msgs.iter().rev().find(|m| m.get("role").and_then(Value::as_str) == Some("jarvis")).and_then(|m| m.get("text").and_then(Value::as_str)) {
                        return Ok(rep.to_string());
                    }
                }
                if poll.get("busy").and_then(Value::as_bool) != Some(true) {
                    break;
                }
            }
        }
        Ok("Task queued on your PC Jarvis.".into())
    }

    pub async fn poll_commands(&self, base: &str, token: &str, wait_ms: u64, battery: Option<i32>) -> Result<Vec<Value>, String> {
        let mut path = format!("/phone/poll?waitMs={}&phone=Android-Rust", wait_ms.min(20_000));
        if let Some(b) = battery {
            path.push_str(&format!("&battery={b}"));
        }
        let body = self.get_json(base, token, &path).await?;
        Ok(body
            .get("commands")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default())
    }

    pub async fn post_result(&self, base: &str, token: &str, id: &str, ok: bool, output: &str) -> Result<(), String> {
        let truncated: String = output.chars().take(8000).collect();
        let _ = self
            .post_json(base, token, "/phone/result", &json!({ "id": id, "ok": ok, "output": truncated }))
            .await?;
        Ok(())
    }
}
