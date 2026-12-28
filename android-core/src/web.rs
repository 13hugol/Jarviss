use reqwest::Client;
use serde_json::Value;
use std::net::IpAddr;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 (Linux; Android 15; SM-S921E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else if b == b' ' {
            out.push('+');
        } else {
            out.push('%');
            out.push_str(&format!("{b:02X}"));
        }
    }
    out
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

pub fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

pub fn strip_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut skip_block = false;
    let low = html.to_lowercase();
    let bytes = html.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !in_tag && !skip_block && low[i..].starts_with("<script") {
            skip_block = true;
        } else if !in_tag && !skip_block && low[i..].starts_with("<style") {
            skip_block = true;
        } else if skip_block && (low[i..].starts_with("</script>") || low[i..].starts_with("</style>")) {
            if let Some(end) = html[i..].find('>') {
                i += end + 1;
                skip_block = false;
                continue;
            }
        }
        if skip_block {
            i += 1;
            continue;
        }
        let ch = html[i..].chars().next().unwrap_or(' ');
        if ch == '<' {
            in_tag = true;
        } else if ch == '>' {
            in_tag = false;
            out.push(' ');
        } else if !in_tag {
            out.push(ch);
        }
        i += ch.len_utf8();
    }
    let decoded = decode_entities(&out);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn unwrap_ddg_url(href: &str) -> String {
    let clean = decode_entities(href.trim());
    if let Some(pos) = clean.find("uddg=") {
        let rest = &clean[pos + 5..];
        let enc = rest.split('&').next().unwrap_or(rest);
        let decoded = percent_decode(enc);
        if decoded.starts_with("http://") || decoded.starts_with("https://") {
            return decoded;
        }
    }
    if clean.starts_with("//") {
        format!("https:{clean}")
    } else {
        clean
    }
}

pub fn is_safe_public_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else {
        return Err("Only http:// and https:// URLs are allowed.".into());
    };
    let host_port = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = if let Some(stripped) = host_port.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let host_low = host.trim().to_lowercase();
    if host_low.is_empty()
        || host_low == "localhost"
        || host_low.ends_with(".local")
        || host_low.ends_with(".internal")
    {
        return Err("Blocked private/local URL.".into());
    }
    if let Ok(ip) = host_low.parse::<IpAddr>() {
        let private = match ip {
            IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local() || v4.is_unspecified(),
            IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
        };
        if private {
            return Err("Blocked private IP URL.".into());
        }
    }
    Ok(trimmed.to_string())
}

pub fn parse_ddg_html(html: &str, limit: usize) -> Vec<(String, String, String)> {
    let mut results = Vec::new();
    let mut cursor = 0;
    while results.len() < limit {
        let Some(rel_a) = html[cursor..].find("result__a") else { break };
        let marker = cursor + rel_a;
        let tag_start = html[..marker].rfind('<').unwrap_or(marker);
        let Some(rel_end) = html[tag_start..].find("</a>") else { break };
        let a_slice = &html[tag_start..tag_start + rel_end];
        let href = a_slice
            .find("href=\"")
            .and_then(|p| {
                let s = &a_slice[p + 6..];
                s.find('"').map(|e| &s[..e])
            })
            .map(unwrap_ddg_url)
            .unwrap_or_default();
        let title = a_slice
            .find('>')
            .map(|p| strip_tags(&a_slice[p + 1..]))
            .unwrap_or_default();
        let next_pos = tag_start + rel_end + 4;
        let snippet_window = &html[next_pos..html.len().min(next_pos + 1800)];
        let snippet = snippet_window
            .find("result__snippet")
            .and_then(|sp| {
                let s = &snippet_window[sp..];
                let gt = s.find('>')?;
                let inner = &s[gt + 1..];
                let end = inner.find("</a>").or_else(|| inner.find("</div>")).unwrap_or(inner.len());
                Some(strip_tags(&inner[..end]))
            })
            .unwrap_or_default();
        if !title.is_empty() && (href.starts_with("http://") || href.starts_with("https://")) {
            results.push((title, href, snippet));
        }
        cursor = next_pos;
    }
    results
}

fn looks_challenged(body: &str) -> bool {
    let low = body.to_lowercase();
    low.contains("anomaly-modal") || low.contains("captcha") || low.contains("are you a robot")
}

pub async fn web_search(query: &str, limit: usize) -> Result<String, String> {
    let q = query.trim();
    if q.is_empty() {
        return Err("Provide a search query.".into());
    }
    let cap = limit.clamp(1, 8);
    let client = Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    // 1. DuckDuckGo HTML (keyless, fast, real web snippets)
    let ddg_url = format!("https://html.duckduckgo.com/html/?q={}", percent_encode(q));
    if let Ok(resp) = client.get(&ddg_url).send().await {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                if !looks_challenged(&html) {
                    let hits = parse_ddg_html(&html, cap);
                    if !hits.is_empty() {
                        let lines: Vec<String> = hits
                            .iter()
                            .enumerate()
                            .map(|(i, (t, u, s))| {
                                if s.is_empty() {
                                    format!("{}. {t}\n   {u}", i + 1)
                                } else {
                                    format!("{}. {t}\n   {s}\n   {u}", i + 1)
                                }
                            })
                            .collect();
                        return Ok(format!("Web results for \"{q}\":\n{}", lines.join("\n")));
                    }
                }
            }
        }
    }

    // 2. Fallback: DuckDuckGo Instant Answer JSON
    let ia_url = format!(
        "https://api.duckduckgo.com/?q={}&format=json&no_html=1&skip_disambig=1",
        percent_encode(q)
    );
    if let Ok(resp) = client.get(&ia_url).send().await {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                let abs = v.get("AbstractText").and_then(Value::as_str).unwrap_or("").trim();
                let abs_url = v.get("AbstractURL").and_then(Value::as_str).unwrap_or("").trim();
                if !abs.is_empty() {
                    return Ok(format!("Summary for \"{q}\":\n{abs}\n{abs_url}"));
                }
                if let Some(topics) = v.get("RelatedTopics").and_then(Value::as_array) {
                    let lines: Vec<String> = topics
                        .iter()
                        .filter_map(|t| {
                            let txt = t.get("Text").and_then(Value::as_str)?;
                            let url = t.get("FirstURL").and_then(Value::as_str).unwrap_or("");
                            Some(format!("- {txt} ({url})"))
                        })
                        .take(cap)
                        .collect();
                    if !lines.is_empty() {
                        return Ok(format!("Instant results for \"{q}\":\n{}", lines.join("\n")));
                    }
                }
            }
        }
    }

    // 3. Fallback: Wikipedia OpenSearch API
    let wp_url = format!(
        "https://en.wikipedia.org/w/api.php?action=opensearch&search={}&limit={cap}&namespace=0&format=json",
        percent_encode(q)
    );
    if let Ok(resp) = client.get(&wp_url).send().await {
        if resp.status().is_success() {
            if let Ok(arr) = resp.json::<Value>().await {
                let titles = arr.get(1).and_then(Value::as_array);
                let descs = arr.get(2).and_then(Value::as_array);
                let urls = arr.get(3).and_then(Value::as_array);
                if let (Some(ts), Some(us)) = (titles, urls) {
                    let mut lines = Vec::new();
                    for i in 0..ts.len().min(cap) {
                        let t = ts[i].as_str().unwrap_or("");
                        let d = descs.and_then(|x| x.get(i)).and_then(Value::as_str).unwrap_or("");
                        let u = us.get(i).and_then(Value::as_str).unwrap_or("");
                        if !t.is_empty() {
                            lines.push(if d.is_empty() {
                                format!("{}. {t}\n   {u}", i + 1)
                            } else {
                                format!("{}. {t}\n   {d}\n   {u}", i + 1)
                            });
                        }
                    }
                    if !lines.is_empty() {
                        return Ok(format!("Wikipedia results for \"{q}\":\n{}", lines.join("\n")));
                    }
                }
            }
        }
    }

    Err(format!(
        "web_search returned no usable results for \"{q}\" (providers blocked, timed out, or empty). Do not answer from memory as though search succeeded."
    ))
}

pub async fn web_fetch(raw_url: &str) -> Result<String, String> {
    let url = is_safe_public_url(raw_url)?;
    let client = Client::builder()
        .user_agent(UA)
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Fetch failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status} fetching {url}"));
    }
    let body = resp.text().await.map_err(|e| format!("Read error: {e}"))?;
    if looks_challenged(&body) {
        return Err(format!("Page is gated by a bot check/CAPTCHA ({url})."));
    }
    let text = strip_tags(&body);
    Ok(text.chars().take(4500).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ddg_html_and_blocks_private_urls() {
        let sample = r#"<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fnews&amp;rut=1">Example &amp; News</a><a class="result__snippet">Latest <b>update</b> today.</a></div>"#;
        let hits = parse_ddg_html(sample, 5);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, "Example & News");
        assert_eq!(hits[0].1, "https://example.com/news");
        assert_eq!(hits[0].2, "Latest update today.");
        assert!(is_safe_public_url("https://example.com/page").is_ok());
        assert!(is_safe_public_url("http://127.0.0.1:4747/status").is_err());
        assert!(is_safe_public_url("http://192.168.1.1").is_err());
        assert!(is_safe_public_url("file:///etc/passwd").is_err());
    }
}
