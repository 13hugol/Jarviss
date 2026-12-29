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
    let basic = s
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&ndash;", "-")
        .replace("&mdash;", "—")
        .replace("&hellip;", "...")
        .replace("&lsquo;", "'")
        .replace("&rsquo;", "'")
        .replace("&ldquo;", "\"")
        .replace("&rdquo;", "\"");
    // Decode common numeric HTML entities (e.g. &#8217; or &#x2019;)
    if !basic.contains("&#") {
        return basic;
    }
    let mut out = String::with_capacity(basic.len());
    let mut rest = basic.as_str();
    while let Some(pos) = rest.find("&#") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + 2..];
        if let Some(semi) = after.find(';').filter(|&i| i > 0 && i <= 8) {
            let num = &after[..semi];
            let parsed = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                u32::from_str_radix(hex, 16).ok()
            } else {
                num.parse::<u32>().ok()
            };
            if let Some(ch) = parsed.and_then(char::from_u32) {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push_str("&#");
        rest = after;
    }
    out.push_str(rest);
    out
}

/// Resolves a relative href against a page's base HTTP/HTTPS URL, returning None for non-web schemes.
pub fn resolve_url(base: &str, raw_href: &str) -> Option<String> {
    let href = decode_entities(raw_href.trim());
    if href.is_empty() || href.starts_with('#') {
        return None;
    }
    let low = href.to_lowercase();
    if low.starts_with("javascript:") || low.starts_with("mailto:") || low.starts_with("tel:") || low.starts_with("data:") {
        return None;
    }
    if low.starts_with("http://") || low.starts_with("https://") {
        return Some(href);
    }
    let scheme_end = base.find("://")?;
    let scheme = &base[..scheme_end];
    if href.starts_with("//") {
        return Some(format!("{scheme}:{href}"));
    }
    let after_scheme = &base[scheme_end + 3..];
    let origin_len = after_scheme.find(['/', '?', '#']).unwrap_or(after_scheme.len());
    let origin = &base[..scheme_end + 3 + origin_len];
    if href.starts_with('/') {
        return Some(format!("{origin}{href}"));
    }
    let path_part = &after_scheme[origin_len..];
    let path_no_q = path_part.split(['?', '#']).next().unwrap_or("/");
    let dir = match path_no_q.rfind('/') {
        Some(idx) => &path_no_q[..=idx],
        None => "/",
    };
    Some(format!("{origin}{dir}{href}"))
}

fn extract_attr(tag: &str, name: &str) -> Option<String> {
    let low = tag.to_lowercase();
    let needle = format!("{name}=");
    let mut pos = 0;
    while let Some(rel) = low[pos..].find(&needle) {
        let start = pos + rel;
        let boundary_ok = start == 0 || tag.as_bytes()[start - 1].is_ascii_whitespace();
        let val_start = start + needle.len();
        if boundary_ok && val_start < tag.len() {
            let first = tag.as_bytes()[val_start];
            if first == b'"' || first == b'\'' {
                let q = first as char;
                let inner = &tag[val_start + 1..];
                return inner.find(q).map(|e| inner[..e].to_string());
            } else {
                let inner = &tag[val_start..];
                let end = inner.find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/').unwrap_or(inner.len());
                return Some(inner[..end].to_string());
            }
        }
        pos = val_start;
    }
    None
}

/// Converts HTML into readable Markdown-like text preserving title, headings, paragraphs, list items,
/// inline `[text](url)` links, plus a deduplicated list of discovered public links.
pub fn html_to_markdown(html: &str, base_url: &str) -> (String, String, Vec<(String, String)>) {
    let mut out = String::with_capacity(html.len().min(32_000));
    let mut title = String::new();
    let mut in_title = false;
    let mut skip_tag: Option<&'static str> = None;
    let mut active_href: Option<String> = None;
    let mut link_label = String::new();
    let mut links: Vec<(String, String)> = Vec::new();
    let mut seen_urls = std::collections::HashSet::<String>::new();

    let mut i = 0;
    let len = html.len();
    while i < len {
        if let Some(tag_end) = skip_tag {
            let rem = &html[i..];
            if let Some(rel) = rem.find('<') {
                let tag_pos = i + rel;
                let after = &html[tag_pos..];
                if let Some(gt) = after.find('>') {
                    let close_low = after[1..gt].trim().to_lowercase();
                    if close_low == format!("/{tag_end}") || close_low.starts_with(&format!("/{tag_end} ")) {
                        skip_tag = None;
                    }
                    i = tag_pos + gt + 1;
                    continue;
                }
            }
            break;
        }
        if html.as_bytes()[i] == b'<' {
            let Some(rel_gt) = html[i..].find('>') else { break };
            let raw_tag = &html[i + 1..i + rel_gt];
            let trimmed = raw_tag.trim();
            let is_close = trimmed.starts_with('/');
            let name_src = if is_close { trimmed[1..].trim() } else { trimmed };
            let tag_name = name_src
                .split(|c: char| c.is_ascii_whitespace() || c == '/')
                .next()
                .unwrap_or("")
                .to_lowercase();
            let self_closing = trimmed.ends_with('/');

            if !is_close && !self_closing {
                match tag_name.as_str() {
                    "script" => { skip_tag = Some("script"); i += rel_gt + 1; continue; }
                    "style" => { skip_tag = Some("style"); i += rel_gt + 1; continue; }
                    "noscript" => { skip_tag = Some("noscript"); i += rel_gt + 1; continue; }
                    "svg" => { skip_tag = Some("svg"); i += rel_gt + 1; continue; }
                    "title" => { in_title = true; }
                    "h1" | "h2" | "h3" | "h4" => { out.push_str("\n\n## "); }
                    "p" | "div" | "section" | "article" | "main" | "header" | "footer" | "tr" | "blockquote" => { out.push('\n'); }
                    "br" => { out.push('\n'); }
                    "li" => { out.push_str("\n- "); }
                    "a" => {
                        if let Some(href) = extract_attr(raw_tag, "href").and_then(|h| resolve_url(base_url, &h)) {
                            if is_safe_public_url(&href).is_ok() {
                                active_href = Some(href);
                                link_label.clear();
                            }
                        }
                    }
                    _ => {}
                }
            } else if is_close {
                match tag_name.as_str() {
                    "title" => { in_title = false; }
                    "h1" | "h2" | "h3" | "h4" | "p" | "blockquote" => { out.push('\n'); }
                    "a" => {
                        if let Some(href) = active_href.take() {
                            let lbl = decode_entities(&link_label).split_whitespace().collect::<Vec<_>>().join(" ");
                            if !lbl.is_empty() {
                                let short_lbl: String = lbl.chars().take(80).collect();
                                out.push_str(&format!("[{short_lbl}]({href}) "));
                                if links.len() < 40 && seen_urls.insert(href.clone()) {
                                    links.push((short_lbl, href));
                                }
                            } else if links.len() < 40 && seen_urls.insert(href.clone()) {
                                links.push((href.clone(), href));
                            }
                            link_label.clear();
                        }
                    }
                    _ => {}
                }
            }
            i += rel_gt + 1;
            continue;
        }
        let next_lt = html[i..].find('<').map(|rel| i + rel).unwrap_or(len);
        let chunk = &html[i..next_lt];
        if in_title {
            title.push_str(chunk);
        } else if active_href.is_some() {
            link_label.push_str(chunk);
        } else {
            out.push_str(chunk);
        }
        i = next_lt;
    }

    let clean_title = decode_entities(&title).split_whitespace().collect::<Vec<_>>().join(" ");
    let mut lines = Vec::new();
    let mut last_blank = true;
    for raw_line in decode_entities(&out).lines() {
        let l = raw_line.split_whitespace().collect::<Vec<_>>().join(" ");
        if l.is_empty() {
            if !last_blank {
                lines.push(String::new());
                last_blank = true;
            }
        } else {
            lines.push(l);
            last_blank = false;
        }
    }
    (clean_title, lines.join("\n").trim().to_string(), links)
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
    web_fetch_paged(raw_url, 0, 8000, true).await
}

pub async fn web_fetch_paged(raw_url: &str, offset: usize, max_chars: usize, include_links: bool) -> Result<String, String> {
    let url = is_safe_public_url(raw_url)?;
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("Too many redirects");
        }
        match is_safe_public_url(attempt.url().as_str()) {
            Ok(_) => attempt.follow(),
            Err(e) => attempt.error(e),
        }
    });
    let client = Client::builder()
        .user_agent(UA)
        .redirect(policy)
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("Fetch failed: {e}"))?;
    let final_url = resp.url().to_string();
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status} fetching {final_url}"));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    let body = resp.text().await.map_err(|e| format!("Read error: {e}"))?;
    if looks_challenged(&body) {
        return Err(format!("Page is gated by a bot check/CAPTCHA ({final_url})."));
    }
    let (title, full_text, links) = if content_type.contains("json") || content_type.contains("text/plain") || content_type.contains("xml") {
        (String::new(), body.trim().to_string(), Vec::new())
    } else {
        html_to_markdown(&body, &final_url)
    };
    let chars: Vec<char> = full_text.chars().collect();
    let total = chars.len();
    let cap = max_chars.clamp(500, 16_000);
    let start = offset.min(total);
    let end = (start + cap).min(total);
    let page: String = chars[start..end].iter().collect();

    let mut out = String::new();
    if !title.is_empty() {
        out.push_str(&format!("# {title}\n"));
    }
    out.push_str(&format!("URL: {final_url}\n"));
    out.push_str(&format!("Chars: {start}..{end} of {total}"));
    if end < total {
        out.push_str(&format!(" (call web_search with url=\"{final_url}\" offset={end} to read further)"));
    }
    out.push_str("\n\n");
    if total < 120 && !content_type.contains("json") {
        out.push_str("[Note: page returned very little static text — it may rely on JavaScript rendering.]\n");
    }
    out.push_str(&page);
    if include_links && !links.is_empty() && start == 0 {
        out.push_str("\n\nLinks on page:\n");
        for (idx, (lbl, href)) in links.iter().take(25).enumerate() {
            out.push_str(&format!("{}. {} -> {}\n", idx + 1, lbl, href));
        }
    }
    Ok(out.trim().to_string())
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

    #[test]
    fn html_to_markdown_keeps_headings_links_and_resolves_relative_urls() {
        let html = r#"<html><head><title>Test &#8217; Page</title><script>var bad=1;</script></head><body><h1>Hello</h1><p>Read <a href="/docs/guide">the Guide</a> or <a href="https://example.org/x">Ext</a>.</p><a href="javascript:void(0)">Skip</a></body></html>"#;
        let (title, md, links) = html_to_markdown(html, "https://example.com/blog/post.html");
        assert_eq!(title, "Test ’ Page");
        assert!(md.contains("## Hello"));
        assert!(md.contains("[the Guide](https://example.com/docs/guide)"));
        assert!(md.contains("[Ext](https://example.org/x)"));
        assert!(!md.contains("var bad"));
        assert!(!md.contains("javascript:"));
        assert_eq!(links.len(), 2);
        assert_eq!(resolve_url("https://example.com/a/b", "c.html").as_deref(), Some("https://example.com/a/c.html"));
        assert_eq!(resolve_url("https://example.com/a/b", "//cdn.example.com/x").as_deref(), Some("https://cdn.example.com/x"));
    }
}
