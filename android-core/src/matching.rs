const NOISE_IDS: [&str; 32] = [
    "content", "container", "root", "layout", "wrapper", "frame", "parent", "view",
    "group", "list", "recycler", "scroll", "scrollview", "body", "main", "inner",
    "outer", "holder", "item", "row", "col", "column", "header", "footer", "bar",
    "toolbar", "text", "text1", "text2", "label", "title", "button",
];

pub fn normalize_for_match(raw: &str) -> String {
    let folded = raw
        .to_lowercase()
        .replace('-', "")
        .replace('_', " ")
        .replace('\'', "")
        .replace('\u{2019}', "");
    let mut out = String::with_capacity(folded.len());
    let mut prev_space = true;
    for ch in folded.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

pub fn clean_view_id_label(view_id: &str) -> Option<String> {
    let tail = view_id
        .split_once(":id/")
        .map(|(_, t)| t)
        .unwrap_or_else(|| view_id.rsplit('/').next().unwrap_or(view_id))
        .trim();
    if tail.len() < 3 || tail.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let low = tail.to_lowercase();
    if NOISE_IDS.contains(&low.as_str()) {
        return None;
    }
    let mut spaced = String::with_capacity(tail.len() + 4);
    let chars: Vec<char> = tail.chars().collect();
    for (i, &c) in chars.iter().enumerate() {
        if i > 0 && c.is_ascii_uppercase() && chars[i - 1].is_ascii_lowercase() {
            spaced.push(' ');
        }
        if matches!(c, '_' | '-' | '.') {
            spaced.push(' ');
        } else {
            spaced.push(c.to_ascii_lowercase());
        }
    }
    let cleaned = normalize_for_match(&spaced);
    if cleaned.len() < 3 || NOISE_IDS.contains(&cleaned.as_str()) {
        None
    } else {
        Some(cleaned)
    }
}

fn field_score(query_raw: &str, q_norm: &str, q_compact: &str, q_tokens: &[&str], raw: &str, weight: i32) -> i32 {
    if raw.trim().is_empty() {
        return 0;
    }
    let r_raw = raw.trim().to_lowercase();
    let r_norm = normalize_for_match(raw);
    if r_norm.is_empty() {
        return 0;
    }
    let r_compact = r_norm.replace(' ', "");
    let mut s = if r_raw == query_raw {
        100
    } else if r_norm == q_norm {
        95
    } else if r_compact == q_compact && q_compact.len() >= 2 {
        90
    } else if r_norm.starts_with(&format!("{q_norm} ")) {
        80
    } else if r_norm.starts_with(q_norm) {
        74
    } else if format!(" {r_norm} ").contains(&format!(" {q_norm} ")) {
        70
    } else if r_norm.contains(q_norm) {
        60
    } else if r_compact.contains(q_compact) && q_compact.len() >= 3 {
        55
    } else if q_tokens.len() >= 2 && q_tokens.iter().all(|t| r_norm.contains(t)) {
        let ratio = (q_norm.len() as f32) / (r_norm.len().max(1) as f32);
        (40 + (ratio * 15.0).round() as i32).min(54)
    } else if q_tokens.len() >= 2 {
        let hits = q_tokens.iter().filter(|t| t.len() >= 2 && r_norm.contains(**t)).count();
        if hits > 0 && hits * 2 >= q_tokens.len() && hits == q_tokens.len() - 1 {
            25
        } else {
            0
        }
    } else {
        0
    };
    if s == 0 {
        return 0;
    }
    let len_pen = ((r_norm.len().saturating_sub(q_norm.len())) / 25).min(10) as i32;
    s = (s - len_pen).max(10);
    (s * weight) / 100
}

pub fn match_score(query: &str, label: &str, hint: &str, view_id: &str, role: &str, wanted_role: &str) -> i32 {
    let q_raw = query.trim().to_lowercase();
    let q_norm = normalize_for_match(query);
    if q_norm.is_empty() {
        return 0;
    }
    let q_tokens: Vec<&str> = q_norm.split(' ').filter(|s| !s.is_empty()).collect();
    let q_compact = q_norm.replace(' ', "");
    let id_label = clean_view_id_label(view_id).unwrap_or_default();
    let best = field_score(&q_raw, &q_norm, &q_compact, &q_tokens, label, 100)
        .max(field_score(&q_raw, &q_norm, &q_compact, &q_tokens, hint, 92))
        .max(field_score(&q_raw, &q_norm, &q_compact, &q_tokens, &id_label, 78));
    if best == 0 {
        return 0;
    }
    let bonus = if !wanted_role.is_empty() && role.eq_ignore_ascii_case(wanted_role) {
        20
    } else if !wanted_role.is_empty() {
        -12
    } else if matches!(role, "button" | "toggle" | "field") {
        5
    } else {
        0
    };
    (best + bonus).max(1)
}

pub fn screen_signature(labels: &[&str]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for s in labels.iter().take(80) {
        for b in s.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0x0a;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_matching_ranks_exact_and_folded_correctly() {
        assert!(match_score("Send", "Send", "", "", "button", "") > match_score("Send", "Send feedback later", "", "", "button", ""));
        assert!(match_score("wifi", "Wi-Fi", "", "", "toggle", "") >= 85);
        assert!(match_score("send", "", "", "com.whatsapp:id/send_btn", "button", "") >= 40);
        assert_eq!(clean_view_id_label("android:id/content"), None);
        assert_eq!(match_score("bluetooth", "Airplane", "", "", "toggle", ""), 0);
        assert_ne!(screen_signature(&["A", "B"]), screen_signature(&["A", "C"]));
    }
}
