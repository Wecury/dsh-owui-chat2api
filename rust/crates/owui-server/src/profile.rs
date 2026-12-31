//! Surgical editing of the DSH profile patch's `chat2api` provider models.
//!
//! The profile is a hand-maintained, commented YAML document with many
//! unrelated providers. Re-serializing it would reformat all of that, so this
//! module locates the provider with a localhost base URL, parses its `models:`
//! block just enough to mirror ids and reasoning levels, and rewrites only that
//! block. Comments and every other provider stay byte-for-byte intact.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
};

use chrono::Local;

#[derive(Debug, Clone, Default)]
pub struct SyncOutcome {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub updated: Vec<String>,
    pub changed: bool,
}

#[derive(Debug, Clone)]
struct ModelEntry {
    id: String,
    name: Option<String>,
    context_window: Option<String>,
    max_tokens: Option<String>,
    levels: Vec<String>,
}

#[derive(Debug, Clone)]
struct ModelsRange {
    models_idx: Option<usize>,
    insertion: usize,
    models_indent: usize,
    list_end: usize,
    item_indent: usize,
    provider_indent: usize,
    provider_line: usize,
    block_end: usize,
}

/// Parse the ids currently declared for the chat2api provider.
pub fn declared_models(text: &str) -> Vec<String> {
    let lines: Vec<String> = text.lines().map(ToString::to_string).collect();
    let Some(range) = find_chat2api_range(&lines) else {
        return Vec::new();
    };
    let Some(models_idx) = range.models_idx else {
        return Vec::new();
    };
    parse_entries(&lines, models_idx + 1, range.list_end, range.item_indent)
        .into_iter()
        .map(|e| e.id)
        .collect()
}

/// Rewrite the provider's models block to mirror `model_ids`, using the probed
/// reasoning levels for each model. Returns what changed and whether the file
/// was touched.
pub fn sync_profile_models(
    profile_patch: Option<&Path>,
    model_ids: &[String],
    levels: &BTreeMap<String, Vec<String>>,
) -> Result<SyncOutcome, String> {
    let Some(path) = profile_patch else {
        return Err("No DSH profile patch is available to sync".into());
    };
    let text = fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let (new_text, outcome) = patch_profile(&text, model_ids, levels);
    if outcome.changed {
        let backup = path.with_extension(format!(
            "yml.bak-owui-{}",
            Local::now().format("%Y%m%d-%H%M%S")
        ));
        let _ = fs::copy(path, &backup);
        fs::write(path, new_text).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    }
    Ok(outcome)
}

/// Keep the DSH provider's Authorization header in step with the plugin's
/// inbound API key. Without a key the local proxy accepts loopback callers, so
/// there is nothing to change.
pub fn sync_profile_auth(profile_patch: Option<&Path>, api_key: &str) -> Result<(), String> {
    let Some(path) = profile_patch else {
        return Ok(());
    };
    let key = api_key.trim();
    if key.is_empty() {
        return Ok(());
    }
    let text = fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let lines: Vec<String> = text.lines().map(ToString::to_string).collect();
    let Some(range) = find_chat2api_range(&lines) else {
        return Ok(());
    };
    let headers_idx = (range.provider_line + 1..range.block_end).find(|&k| {
        let t = lines[k].trim();
        t.starts_with("headers:")
    });
    let value = yaml_scalar(&format!("Bearer {key}"));
    let mut result = lines.clone();
    match headers_idx {
        Some(headers) => {
            let headers_indent = indent_of(&lines[headers]);
            let auth_idx = (headers + 1..range.block_end)
                .take_while(|&k| {
                    let t = lines[k].trim();
                    t.is_empty() || t.starts_with('#') || indent_of(&lines[k]) > headers_indent
                })
                .find(|&k| {
                    lines[k]
                        .trim()
                        .strip_prefix("Authorization:")
                        .is_some()
                });
            match auth_idx {
                Some(idx) => {
                    let pad = " ".repeat(indent_of(&lines[idx]));
                    result[idx] = format!("{pad}Authorization: {value}");
                }
                None => {
                    let pad = " ".repeat(headers_indent + 2);
                    result.insert(headers + 1, format!("{pad}Authorization: {value}"));
                }
            }
        }
        None => {
            let pad = " ".repeat(range.provider_indent + 2);
            result.insert(range.provider_line + 1, format!("{pad}headers:"));
            result.insert(
                range.provider_line + 2,
                format!("{}Authorization: {value}", " ".repeat(range.provider_indent + 4)),
            );
        }
    }
    let mut joined = result.join("\n");
    if text.ends_with('\n') {
        joined.push('\n');
    }
    if joined != text {
        let backup = path.with_extension(format!(
            "yml.bak-owui-{}",
            Local::now().format("%Y%m%d-%H%M%S")
        ));
        let _ = fs::copy(path, &backup);
        fs::write(path, joined).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    }
    Ok(())
}

fn patch_profile(
    text: &str,
    model_ids: &[String],
    levels: &BTreeMap<String, Vec<String>>,
) -> (String, SyncOutcome) {
    let lines: Vec<String> = text.lines().map(ToString::to_string).collect();
    let mut outcome = SyncOutcome::default();
    let Some(range) = find_chat2api_range(&lines) else {
        return (text.to_string(), outcome);
    };
    let existing_entries = range
        .models_idx
        .map(|idx| parse_entries(&lines, idx + 1, range.list_end, range.item_indent))
        .unwrap_or_default();
    let existing: HashMap<String, ModelEntry> = existing_entries
        .iter()
        .cloned()
        .map(|e| (e.id.clone(), e))
        .collect();
    let target_set: Vec<String> = dedupe(model_ids);

    for old in existing_entries.iter() {
        if !target_set.iter().any(|id| id == &old.id) {
            outcome.removed.push(old.id.clone());
        }
    }
    for id in &target_set {
        let desired = levels.get(id).cloned().unwrap_or_default();
        match existing.get(id) {
            None => outcome.added.push(id.clone()),
            Some(old) => {
                if old.levels != desired {
                    outcome.updated.push(id.clone());
                }
            }
        }
    }

    let mut generated: Vec<String> = Vec::new();
    if range.models_idx.is_none() {
        generated.push(format!("{}models:", " ".repeat(range.models_indent)));
    }
    for id in &target_set {
        let old = existing.get(id);
        let name = old
            .and_then(|e| e.name.clone())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| id.clone());
        let pad = " ".repeat(range.item_indent);
        generated.push(format!("{}- id: {}", pad, yaml_scalar(id)));
        generated.push(format!("{}  reasoningEfforts:", pad));
        generated.push(format!("{}    off: null", pad));
        for level in levels.get(id).cloned().unwrap_or_default() {
            let key = yaml_scalar(&level);
            let value = yaml_scalar(&level);
            generated.push(format!("{}    {}: {}", pad, key, value));
        }
        generated.push(format!("{}  name: {}", pad, yaml_scalar(&name)));
        if let Some(context) = old.and_then(|e| e.context_window.clone()) {
            generated.push(format!("{}  contextWindow: {}", pad, context));
        }
        if let Some(max) = old.and_then(|e| e.max_tokens.clone()) {
            generated.push(format!("{}  maxTokens: {}", pad, max));
        }
    }

    let mut result: Vec<String> = Vec::new();
    result.extend(lines[..range.insertion].iter().cloned());
    result.extend(generated);
    result.extend(lines[range.list_end..].iter().cloned());
    let mut joined = result.join("\n");
    if text.ends_with('\n') {
        joined.push('\n');
    }
    outcome.changed = joined != text;
    (joined, outcome)
}

fn dedupe(ids: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for id in ids {
        let id = id.trim();
        if id.is_empty() || out.iter().any(|x: &String| x == id) {
            continue;
        }
        out.push(id.to_string());
    }
    out
}

fn find_chat2api_range(lines: &[String]) -> Option<ModelsRange> {
    for i in 0..lines.len() {
        let line = &lines[i];
        let trimmed = line.trim();
        if !trimmed.to_lowercase().starts_with("baseurl:") {
            continue;
        }
        let value = trimmed.split_once(':').map(|(_, v)| v.trim()).unwrap_or("");
        let value_lower = value.to_lowercase();
        if !(value_lower.contains("127.0.0.1")
            || value_lower.contains("localhost")
            || value_lower.contains("[::1]"))
        {
            continue;
        }
        let base_indent = indent_of(line);
        // Find the enclosing provider key: nearest shallower non-empty line.
        let mut provider_line = None;
        let mut p = i;
        while p > 0 {
            p -= 1;
            let t = lines[p].trim();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            let ind = indent_of(&lines[p]);
            if ind < base_indent {
                provider_line = Some(p);
                break;
            }
        }
        let Some(provider_line) = provider_line else {
            continue;
        };
        let header = lines[provider_line].trim();
        let Some(key) = header.strip_suffix(':').map(str::trim) else {
            continue;
        };
        if key != "chat2api" {
            continue;
        }
        let provider_indent = indent_of(&lines[provider_line]);
        let mut block_end = lines.len();
        for k in provider_line + 1..lines.len() {
            let t = lines[k].trim();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            if indent_of(&lines[k]) <= provider_indent {
                block_end = k;
                break;
            }
        }
        let mut models_idx = None;
        let mut models_indent = provider_indent + 2;
        for k in provider_line + 1..block_end {
            let t = lines[k].trim();
            if t.starts_with("models:") {
                models_idx = Some(k);
                models_indent = indent_of(&lines[k]);
                break;
            }
        }
        return match models_idx {
            Some(idx) => {
                let mut list_end = block_end;
                for k in idx + 1..block_end {
                    let t = lines[k].trim();
                    if t.is_empty() || t.starts_with('#') {
                        continue;
                    }
                    if indent_of(&lines[k]) <= models_indent {
                        list_end = k;
                        break;
                    }
                }
                let item_indent = (idx + 1..list_end)
                    .filter(|k| {
                        let t = lines[*k].trim();
                        !t.is_empty() && !t.starts_with('#') && t.starts_with('-')
                    })
                    .map(|k| indent_of(&lines[k]))
                    .next()
                    .unwrap_or(models_indent + 2);
                Some(ModelsRange {
                    models_idx: Some(idx),
                    // Keep the `models:` line itself; `generated` only holds the
                    // list entries and the old range below skips both the line
                    // and its old entries (idx + 1..list_end).
                    insertion: idx + 1,
                    models_indent,
                    list_end,
                    item_indent,
                    provider_indent,
                    provider_line,
                    block_end,
                })
            }
            None => Some(ModelsRange {
                models_idx: None,
                insertion: block_end,
                models_indent,
                list_end: block_end,
                item_indent: models_indent + 2,
                provider_indent,
                provider_line,
                block_end,
            }),
        };
    }
    None
}

fn parse_entries(lines: &[String], start: usize, end: usize, item_indent: usize) -> Vec<ModelEntry> {
    let mut starts: Vec<usize> = Vec::new();
    for k in start..end {
        let t = lines[k].trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if indent_of(&lines[k]) == item_indent && t.starts_with('-') {
            starts.push(k);
        }
    }
    let mut out = Vec::new();
    for (n, &item_start) in starts.iter().enumerate() {
        let item_end = starts.get(n + 1).copied().unwrap_or(end);
        let block = &lines[item_start..item_end];
        let mut id = String::new();
        let mut name = None;
        let mut context_window = None;
        let mut max_tokens = None;
        let mut levels = Vec::new();
        if let Some(first) = block.first() {
            let content = first.trim_start().trim_start_matches('-').trim();
            if let Some((key, value)) = content.split_once(':') {
                if key.trim() == "id" {
                    id = unquote(value.trim());
                }
            }
        }
        if id.is_empty() {
            continue;
        }
        let mut in_efforts = false;
        let mut efforts_indent = 0usize;
        for (_idx, line) in block.iter().enumerate().skip(1) {
            let t = line.trim();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            let ind = indent_of(line);
            if in_efforts {
                if ind <= efforts_indent {
                    in_efforts = false;
                } else if let Some((key, _)) = t.split_once(':') {
                    let key = unquote(key.trim());
                    if key != "off" && !levels.contains(&key) {
                        levels.push(key);
                    }
                    continue;
                }
            }
            if ind != item_indent + 2 {
                continue;
            }
            let Some((key, value)) = t.split_once(':') else {
                continue;
            };
            match key.trim() {
                "name" => name = Some(unquote(value.trim())),
                "contextWindow" => context_window = Some(value.trim().to_string()),
                "maxTokens" => max_tokens = Some(value.trim().to_string()),
                "reasoningEfforts" => {
                    in_efforts = true;
                    efforts_indent = ind;
                }
                _ => {}
            }
        }
        out.push(ModelEntry {
            id,
            name,
            context_window,
            max_tokens,
            levels,
        });
    }
    out
}

fn yaml_scalar(value: &str) -> String {
    let simple = !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '@' | '+'))
        && !value.starts_with('-')
        && !value.starts_with('.');
    if simple {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "''"))
    }
}

fn unquote(value: &str) -> String {
    let value = value.trim();
    if value.len() >= 2 && value.starts_with('\'') && value.ends_with('\'') {
        value[1..value.len() - 1].replace("''", "'")
    } else if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        serde_json::from_str::<String>(value).unwrap_or_else(|_| value[1..value.len() - 1].to_string())
    } else {
        value.to_string()
    }
}

fn indent_of(line: &str) -> usize {
    line.chars().take_while(|c| *c == ' ').count()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"providers:
    other:
      api: openai
      baseURL: https://example.org/v1
      models:
        - id: Other
          name: Other
    chat2api:
      api: openai-completions
      baseURL: http://127.0.0.1:8000/v1
      headers:
        Authorization: Bearer chat2api-local
      models:
        - id: Alpha
          reasoningEfforts:
            off: null
            low: low
          name: Alpha
          contextWindow: 128000
        - id: Old
          name: Old
plugins:
  - id: unrelated
"#;

    #[test]
    fn declares_only_chat2api_models() {
        assert_eq!(declared_models(SAMPLE), vec!["Alpha".to_string(), "Old".to_string()]);
    }

    #[test]
    fn sync_preserves_other_providers_and_updates_levels() {
        let mut levels = BTreeMap::new();
        levels.insert("Alpha".to_string(), vec!["low".to_string(), "high".to_string()]);
        levels.insert("New".to_string(), vec![]);
        let (text, outcome) = patch_profile(SAMPLE, &["Alpha".into(), "New".into()], &levels);
        assert!(outcome.changed);
        assert_eq!(outcome.added, vec!["New".to_string()]);
        assert_eq!(outcome.removed, vec!["Old".to_string()]);
        assert_eq!(outcome.updated, vec!["Alpha".to_string()]);
        assert!(text.contains("baseURL: https://example.org/v1"));
        assert!(text.contains("id: Other"));
        assert!(text.contains("Authorization: Bearer chat2api-local"));
        assert!(text.contains("- id: Alpha"));
        assert!(text.contains("contextWindow: 128000"));
        assert!(text.contains("high: high"));
        assert!(text.contains("- id: New"));
        assert!(!text.contains("- id: Old"));
        let second = patch_profile(&text, &["Alpha".into(), "New".into()], &levels);
        assert!(!second.1.changed);
        assert_eq!(second.0, text);
    }

    #[test]
    fn inserts_models_when_missing() {
        let text = "providers:\n    chat2api:\n      baseURL: http://127.0.0.1:8000/v1\n    tail: {}\n";
        let mut levels = BTreeMap::new();
        levels.insert("M".to_string(), vec!["high".to_string()]);
        let (out, outcome) = patch_profile(text, &["M".into()], &levels);
        assert_eq!(outcome.added, vec!["M".to_string()]);
        assert!(out.contains("      models:\n        - id: M\n"));
        assert!(out.contains("    tail: {}"));
    }

    #[test]
    fn quotes_unsafe_values() {
        assert_eq!(yaml_scalar("Alpha"), "Alpha");
        assert_eq!(yaml_scalar("has space"), "'has space'");
        assert_eq!(yaml_scalar("o'clock"), "'o''clock'");
    }
}
