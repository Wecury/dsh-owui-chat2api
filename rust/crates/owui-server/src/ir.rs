//! Wire-format translation, ported from the legacy `chat2api/owui_ir.py`.
//!
//! Every inbound dialect is translated into one OpenAI-shaped request, and the
//! upstream answer is turned into flat IR events which a dialect-specific
//! renderer turns back into SSE. This keeps the honesty rules (no fabricated
//! completion on a cut stream) in one place.

use std::collections::{BTreeMap, HashMap};

use serde_json::{json, Map, Value};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Text(String),
    Thinking(String),
    Tool {
        index: usize,
        id: String,
        name: String,
        args: String,
    },
    Usage(Value),
    Finish(String),
}

#[derive(Debug, Clone)]
pub struct IrError {
    pub code: u16,
    pub message: String,
}

impl IrError {
    pub fn new(code: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub type IrResult<T> = Result<T, IrError>;

fn short_id(prefix: &str) -> String {
    let hex = Uuid::new_v4().simple().to_string();
    format!("{prefix}{}", &hex[..24])
}

fn sse(event: &str, payload: &Value) -> String {
    format!(
        "event: {}\ndata: {}\n\n",
        event,
        serde_json::to_string(payload).unwrap_or_else(|_| "{}".into())
    )
}

fn truthful(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|v| v != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

fn py_repr(value: &Value) -> String {
    match value {
        Value::Null => "None".into(),
        Value::Bool(b) => if *b { "True" } else { "False" }.into(),
        Value::String(s) => format!("'{s}'"),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}

fn lenient_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64)),
        Value::String(s) => s.trim().parse::<i64>().ok().or_else(|| {
            s.trim()
                .parse::<f64>()
                .ok()
                .filter(|f| f.is_finite())
                .map(|f| f as i64)
        }),
        Value::Bool(b) => Some(if *b { 1 } else { 0 }),
        _ => None,
    }
}

/// Flatten an Anthropic/OpenAI content field into plain text. Image pieces are
/// explicitly refused rather than silently rewritten into text.
pub fn text_of(content: &Value) -> IrResult<String> {
    match content {
        Value::Null => Ok(String::new()),
        Value::String(s) => Ok(s.clone()),
        Value::Array(parts) => {
            let mut out = String::new();
            for part in parts {
                match part {
                    Value::String(s) => out.push_str(s),
                    Value::Object(part) => {
                        if let Some(text) = part.get("text").and_then(Value::as_str) {
                            out.push_str(text);
                        } else if part.get("type").and_then(Value::as_str) == Some("image_url") {
                            return Err(IrError::new(
                                400,
                                "image content is not supported on this endpoint",
                            ));
                        }
                    }
                    _ => {}
                }
            }
            Ok(out)
        }
        other => Ok(other.to_string()),
    }
}

/// One OpenAI-shaped stream chunk -> IR events.
pub fn openai_chunk_to_events(chunk: &Value) -> Vec<Event> {
    let mut events = Vec::new();
    let Some(object) = chunk.as_object() else {
        return events;
    };
    if let Some(usage) = object.get("usage").filter(|u| u.is_object()) {
        events.push(Event::Usage(usage.clone()));
    }
    let Some(choices) = object.get("choices").and_then(Value::as_array) else {
        return events;
    };
    for choice in choices {
        let Some(choice) = choice.as_object() else {
            continue;
        };
        let empty = Map::new();
        let delta = choice
            .get("delta")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        if let Some(text) = delta.get("content").and_then(Value::as_str) {
            if !text.is_empty() {
                events.push(Event::Text(text.to_string()));
            }
        }
        let think = delta
            .get("reasoning_content")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| delta.get("reasoning").and_then(Value::as_str));
        if let Some(think) = think.filter(|s| !s.is_empty()) {
            events.push(Event::Thinking(think.to_string()));
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for (pos, call) in calls.iter().enumerate() {
                let Some(call) = call.as_object() else {
                    continue;
                };
                let empty_fn = Map::new();
                let function = call
                    .get("function")
                    .and_then(Value::as_object)
                    .unwrap_or(&empty_fn);
                let index = call
                    .get("index")
                    .and_then(lenient_i64)
                    .and_then(|v| usize::try_from(v).ok())
                    .unwrap_or(pos);
                events.push(Event::Tool {
                    index,
                    id: call
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    name: function
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    args: function
                        .get("arguments")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                });
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            if !reason.is_empty() {
                events.push(Event::Finish(reason.to_string()));
            }
        }
    }
    events
}

#[derive(Debug, Clone, Default)]
pub struct ParsedUsage {
    pub present: bool,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    // Kept for wire parity with upstream usage objects (and asserted in tests).
    #[allow(dead_code)]
    pub total_tokens: i64,
    pub cached_tokens: i64,
    pub cache_reported: bool,
    pub reasoning_tokens: i64,
    pub reasoning_reported: bool,
}

/// Usage shape for accounting. Prefers the OpenAI spellings but tolerates the
/// Anthropic/Responses aliases some Open WebUI builds emit.
pub fn parse_usage(usage: &Value) -> ParsedUsage {
    let Some(object) = usage.as_object() else {
        return ParsedUsage::default();
    };
    let prompt = object
        .get("prompt_tokens")
        .and_then(lenient_i64)
        .or_else(|| object.get("input_tokens").and_then(lenient_i64))
        .unwrap_or(0)
        .max(0);
    let completion = object
        .get("completion_tokens")
        .and_then(lenient_i64)
        .or_else(|| object.get("output_tokens").and_then(lenient_i64))
        .unwrap_or(0)
        .max(0);
    let total = object
        .get("total_tokens")
        .and_then(lenient_i64)
        .unwrap_or(prompt + completion)
        .max(0);

    let mut cached_tokens = 0;
    let mut cache_reported = false;
    for details_key in ["prompt_tokens_details", "input_tokens_details"] {
        if let Some(details) = object.get(details_key).and_then(Value::as_object) {
            if let Some(v) = details.get("cached_tokens") {
                cache_reported = true;
                cached_tokens = lenient_i64(v).unwrap_or(0).max(0);
                break;
            }
        }
    }
    let mut reasoning_tokens = 0;
    let mut reasoning_reported = false;
    for details_key in ["completion_tokens_details", "output_tokens_details"] {
        if let Some(details) = object.get(details_key).and_then(Value::as_object) {
            if let Some(v) = details.get("reasoning_tokens") {
                reasoning_reported = true;
                reasoning_tokens = lenient_i64(v).unwrap_or(0).max(0);
                break;
            }
        }
    }
    ParsedUsage {
        present: true,
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        cached_tokens,
        cache_reported,
        reasoning_tokens,
        reasoning_reported,
    }
}

// ------------------------------------------------------------------ Anthropic

fn anthropic_stop_reason(reason: &str) -> &'static str {
    match reason {
        "stop" => "end_turn",
        "length" => "max_tokens",
        "tool_calls" | "function_call" => "tool_use",
        "content_filter" => "end_turn",
        _ => "end_turn",
    }
}

struct AnthropicToolBlock {
    id: String,
    name: String,
    opened: bool,
    held_args: String,
}

pub struct AnthropicRenderer {
    model: String,
    message_id: String,
    block_index: i64,
    open_kind: Option<&'static str>,
    open_tool: i64,
    tool_blocks: HashMap<usize, AnthropicToolBlock>,
    finish_reason: String,
    usage: Option<Value>,
    closed: bool,
}

impl AnthropicRenderer {
    pub fn new(model: &str) -> Self {
        Self {
            model: model.to_string(),
            message_id: short_id("msg_"),
            block_index: -1,
            open_kind: None,
            open_tool: -1,
            tool_blocks: HashMap::new(),
            finish_reason: String::new(),
            usage: None,
            closed: false,
        }
    }

    fn close_block(&mut self) -> Vec<String> {
        let Some(_) = self.open_kind else {
            return Vec::new();
        };
        let out = vec![sse(
            "content_block_stop",
            &json!({
                "type": "content_block_stop",
                "index": self.block_index,
            }),
        )];
        self.open_kind = None;
        self.open_tool = -1;
        out
    }

    fn open(&mut self, kind: &'static str, block: Value) -> Vec<String> {
        let mut out = self.close_block();
        self.block_index += 1;
        self.open_kind = Some(kind);
        out.push(sse(
            "content_block_start",
            &json!({
                "type": "content_block_start",
                "index": self.block_index,
                "content_block": block,
            }),
        ));
        out
    }

    pub fn start(&self) -> Vec<String> {
        vec![sse(
            "message_start",
            &json!({
                "type": "message_start",
                "message": {
                    "id": self.message_id,
                    "type": "message",
                    "role": "assistant",
                    "model": self.model,
                    "content": [],
                    "stop_reason": Value::Null,
                    "stop_sequence": Value::Null,
                    "usage": {"input_tokens": 0, "output_tokens": 0},
                },
            }),
        )]
    }

    pub fn feed(&mut self, event: &Event) -> Vec<String> {
        match event {
            Event::Usage(usage) => {
                self.usage = Some(usage.clone());
                Vec::new()
            }
            Event::Finish(reason) => {
                if !reason.is_empty() {
                    self.finish_reason = reason.clone();
                }
                Vec::new()
            }
            Event::Text(text) => {
                let mut out = Vec::new();
                if self.open_kind != Some("text") {
                    out.extend(self.open("text", json!({"type": "text", "text": ""})));
                }
                out.push(sse(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": self.block_index,
                        "delta": {"type": "text_delta", "text": text},
                    }),
                ));
                out
            }
            Event::Thinking(text) => {
                let mut out = Vec::new();
                if self.open_kind != Some("thinking") {
                    out.extend(self.open(
                        "thinking",
                        json!({"type": "thinking", "thinking": ""}),
                    ));
                }
                out.push(sse(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": self.block_index,
                        "delta": {"type": "thinking_delta", "thinking": text},
                    }),
                ));
                out
            }
            Event::Tool {
                index,
                id,
                name,
                args,
            } => self.feed_tool(*index, id, name, args),
        }
    }

    fn feed_tool(&mut self, index: usize, id: &str, name: &str, args: &str) -> Vec<String> {
        let tool = self.tool_blocks.entry(index).or_insert_with(|| AnthropicToolBlock {
            id: String::new(),
            name: String::new(),
            opened: false,
            held_args: String::new(),
        });
        if !id.is_empty() {
            tool.id = id.to_string();
        }
        if !name.is_empty() {
            tool.name = name.to_string();
        }
        let mut out = Vec::new();
        if !tool.opened {
            if tool.name.is_empty() {
                tool.held_args.push_str(args);
                return Vec::new();
            }
            if self.open_kind != Some("tool") || self.open_tool != index as i64 {
                let tool_id = if tool.id.is_empty() {
                    short_id("toolu_")
                } else {
                    tool.id.clone()
                };
                let tool_name = tool.name.clone();
                out.extend(self.open(
                    "tool",
                    json!({
                        "type": "tool_use",
                        "id": tool_id,
                        "name": tool_name,
                        "input": {},
                    }),
                ));
                self.open_tool = index as i64;
                if let Some(tool) = self.tool_blocks.get_mut(&index) {
                    if tool.id.is_empty() {
                        tool.id = tool_id;
                    }
                }
            }
            let held = {
                let tool = self.tool_blocks.get_mut(&index).expect("tool exists");
                tool.opened = true;
                std::mem::take(&mut tool.held_args)
            };
            if !held.is_empty() {
                out.push(sse(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": self.block_index,
                        "delta": {"type": "input_json_delta", "partial_json": held},
                    }),
                ));
            }
            if args.is_empty() {
                return out;
            }
        }
        if !args.is_empty() {
            out.push(sse(
                "content_block_delta",
                &json!({
                    "type": "content_block_delta",
                    "index": self.block_index,
                    "delta": {"type": "input_json_delta", "partial_json": args},
                }),
            ));
        }
        out
    }

    pub fn finish(&mut self, complete: bool, error: &str) -> Vec<String> {
        if self.closed {
            return Vec::new();
        }
        self.closed = true;
        if !complete {
            return vec![sse(
                "error",
                &json!({
                    "type": "error",
                    "error": {
                        "type": "api_error",
                        "message": "Upstream stream was interrupted before it finished",
                        "detail": if error.is_empty() { "no [DONE] from upstream" } else { error },
                    },
                }),
            )];
        }
        let mut out = self.close_block();
        let usage = self.usage.as_ref();
        let (input, output) = usage
            .map(|u| {
                (
                    u.get("prompt_tokens").and_then(lenient_i64).unwrap_or(0),
                    u.get("completion_tokens").and_then(lenient_i64).unwrap_or(0),
                )
            })
            .unwrap_or((0, 0));
        out.push(sse(
            "message_delta",
            &json!({
                "type": "message_delta",
                "delta": {
                    "stop_reason": anthropic_stop_reason(&self.finish_reason),
                    "stop_sequence": Value::Null,
                },
                "usage": {"input_tokens": input, "output_tokens": output},
            }),
        ));
        out.push(sse("message_stop", &json!({"type": "message_stop"})));
        out
    }
}

fn finish_from_payload(payload: &Value) -> String {
    payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("finish_reason"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn tool_calls_from_message(message: &Value) -> Vec<Value> {
    message
        .get("tool_calls")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn message_from_payload(payload: &Value) -> Value {
    payload
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|c| c.first())
        .and_then(|c| c.get("message"))
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// Whole-answer translation (stream=false).
pub fn openai_to_anthropic_message(payload: &Value, model: &str) -> Value {
    let message = message_from_payload(payload);
    let mut blocks: Vec<Value> = Vec::new();
    let think = message
        .get("reasoning_content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| message.get("reasoning").and_then(Value::as_str));
    if let Some(think) = think.filter(|s| !s.is_empty()) {
        blocks.push(json!({"type": "thinking", "thinking": think}));
    }
    if let Some(text) = message.get("content").and_then(Value::as_str) {
        if !text.is_empty() {
            blocks.push(json!({"type": "text", "text": text}));
        }
    }
    for call in tool_calls_from_message(&message) {
        let function = call.get("function").cloned().unwrap_or_else(|| json!({}));
        let raw = function.get("arguments");
        let parsed = raw
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({}));
        blocks.push(json!({
            "type": "tool_use",
            "id": call.get("id").and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| short_id("toolu_")),
            "name": function.get("name").and_then(Value::as_str).unwrap_or(""),
            "input": parsed,
        }));
    }
    if blocks.is_empty() {
        blocks.push(json!({"type": "text", "text": ""}));
    }
    let usage = payload.get("usage").filter(|u| u.is_object());
    let (input, output) = usage
        .map(|u| {
            (
                u.get("prompt_tokens").and_then(lenient_i64).unwrap_or(0),
                u.get("completion_tokens").and_then(lenient_i64).unwrap_or(0),
            )
        })
        .unwrap_or((0, 0));
    json!({
        "id": short_id("msg_"),
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": blocks,
        "stop_reason": anthropic_stop_reason(&finish_from_payload(payload)),
        "stop_sequence": Value::Null,
        "usage": {"input_tokens": input, "output_tokens": output},
    })
}

// ------------------------------------------------------------------ Responses

fn responses_status(reason: &str) -> &'static str {
    match reason {
        "length" | "content_filter" => "incomplete",
        _ => "completed",
    }
}

fn responses_usage(usage: Option<&Value>) -> Option<Value> {
    let usage = usage.filter(|u| u.as_object().map(|o| !o.is_empty()).unwrap_or(false))?;
    let cached = usage
        .get("prompt_tokens_details")
        .and_then(Value::as_object)
        .and_then(|d| d.get("cached_tokens"))
        .and_then(lenient_i64)
        .unwrap_or(0);
    let reasoning = usage
        .get("completion_tokens_details")
        .and_then(Value::as_object)
        .and_then(|d| d.get("reasoning_tokens"))
        .and_then(lenient_i64)
        .unwrap_or(0);
    Some(json!({
        "input_tokens": usage.get("prompt_tokens").and_then(lenient_i64).unwrap_or(0),
        "input_tokens_details": {"cached_tokens": cached},
        "output_tokens": usage.get("completion_tokens").and_then(lenient_i64).unwrap_or(0),
        "output_tokens_details": {"reasoning_tokens": reasoning},
        "total_tokens": usage.get("total_tokens").and_then(lenient_i64).unwrap_or(0),
    }))
}

#[derive(Default)]
struct ResponsesTool {
    id: String,
    name: String,
    args: String,
    item_id: String,
}

pub struct ResponsesRenderer {
    model: String,
    response_id: String,
    item_id: String,
    item_open: bool,
    text: String,
    tools: BTreeMap<usize, ResponsesTool>,
    finish_reason: String,
    usage: Option<Value>,
    closed: bool,
}

impl ResponsesRenderer {
    pub fn new(model: &str) -> Self {
        Self {
            model: model.to_string(),
            response_id: short_id("resp_"),
            item_id: short_id("msg_"),
            item_open: false,
            text: String::new(),
            tools: BTreeMap::new(),
            finish_reason: String::new(),
            usage: None,
            closed: false,
        }
    }

    fn output_items(&self) -> Vec<Value> {
        let mut items = Vec::new();
        if !self.text.is_empty() || self.tools.is_empty() {
            items.push(json!({
                "id": self.item_id,
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": self.text}],
            }));
        }
        for entry in self.tools.values() {
            items.push(json!({
                "id": entry.item_id,
                "type": "function_call",
                "call_id": if entry.id.is_empty() { entry.item_id.clone() } else { entry.id.clone() },
                "name": entry.name,
                "arguments": entry.args,
            }));
        }
        items
    }

    fn response_object(&self, status: &str, error: Option<Value>) -> Value {
        let mut object = json!({
            "id": self.response_id,
            "object": "response",
            "created_at": 0,
            "model": self.model,
            "status": status,
            "output": self.output_items(),
        });
        if let Some(usage) = responses_usage(self.usage.as_ref()) {
            object["usage"] = usage;
        }
        if let Some(error) = error {
            object["error"] = error;
        }
        object
    }

    pub fn start(&self) -> Vec<String> {
        vec![sse(
            "response.created",
            &json!({
                "type": "response.created",
                "response": self.response_object("in_progress", None),
            }),
        )]
    }

    fn open_item(&mut self) -> Vec<String> {
        if self.item_open {
            return Vec::new();
        }
        self.item_open = true;
        vec![
            sse(
                "response.output_item.added",
                &json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": {"id": self.item_id, "type": "message", "role": "assistant", "content": []},
                }),
            ),
            sse(
                "response.content_part.added",
                &json!({
                    "type": "response.content_part.added",
                    "item_id": self.item_id,
                    "output_index": 0,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": ""},
                }),
            ),
        ]
    }

    pub fn feed(&mut self, event: &Event) -> Vec<String> {
        match event {
            Event::Usage(usage) => {
                self.usage = Some(usage.clone());
                Vec::new()
            }
            Event::Finish(reason) => {
                if !reason.is_empty() {
                    self.finish_reason = reason.clone();
                }
                Vec::new()
            }
            Event::Text(text) => {
                let mut out = self.open_item();
                self.text.push_str(text);
                out.push(sse(
                    "response.output_text.delta",
                    &json!({
                        "type": "response.output_text.delta",
                        "item_id": self.item_id,
                        "output_index": 0,
                        "content_index": 0,
                        "delta": text,
                    }),
                ));
                out
            }
            Event::Thinking(_) => Vec::new(),
            Event::Tool {
                index,
                id,
                name,
                args,
            } => self.feed_tool(*index, id, name, args),
        }
    }

    fn feed_tool(&mut self, index: usize, id: &str, name: &str, args: &str) -> Vec<String> {
        let mut out = Vec::new();
        if !self.tools.contains_key(&index) {
            let entry = ResponsesTool {
                id: id.to_string(),
                name: name.to_string(),
                args: String::new(),
                item_id: short_id("fc_"),
            };
            out.push(sse(
                "response.output_item.added",
                &json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": {
                        "id": entry.item_id,
                        "type": "function_call",
                        "call_id": if entry.id.is_empty() { entry.item_id.clone() } else { entry.id.clone() },
                        "name": entry.name,
                        "arguments": "",
                    },
                }),
            ));
            self.tools.insert(index, entry);
        } else if let Some(entry) = self.tools.get_mut(&index) {
            if !id.is_empty() && entry.id.is_empty() {
                entry.id = id.to_string();
            }
            if !name.is_empty() && entry.name.is_empty() {
                entry.name = name.to_string();
            }
        }
        if !args.is_empty() {
            let item_id = {
                let entry = self.tools.get_mut(&index).expect("tool exists");
                entry.args.push_str(args);
                entry.item_id.clone()
            };
            out.push(sse(
                "response.function_call_arguments.delta",
                &json!({
                    "type": "response.function_call_arguments.delta",
                    "item_id": item_id,
                    "output_index": 0,
                    "delta": args,
                }),
            ));
        }
        out
    }

    pub fn finish(&mut self, complete: bool, _error: &str) -> Vec<String> {
        if self.closed {
            return Vec::new();
        }
        self.closed = true;
        if !complete {
            return vec![sse(
                "response.failed",
                &json!({
                    "type": "response.failed",
                    "response": self.response_object("failed", Some(json!({
                        "code": "upstream_stream_interrupted",
                        "message": "Upstream stream was interrupted before it finished",
                    }))),
                }),
            )];
        }
        let mut out = Vec::new();
        if self.item_open {
            out.push(sse(
                "response.output_text.done",
                &json!({
                    "type": "response.output_text.done",
                    "item_id": self.item_id,
                    "output_index": 0,
                    "content_index": 0,
                    "text": self.text,
                }),
            ));
            out.push(sse(
                "response.content_part.done",
                &json!({
                    "type": "response.content_part.done",
                    "item_id": self.item_id,
                    "output_index": 0,
                    "content_index": 0,
                    "part": {"type": "output_text", "text": self.text},
                }),
            ));
            out.push(sse(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "id": self.item_id,
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": self.text}],
                    },
                }),
            ));
        }
        for entry in self.tools.values() {
            out.push(sse(
                "response.function_call_arguments.done",
                &json!({
                    "type": "response.function_call_arguments.done",
                    "item_id": entry.item_id,
                    "output_index": 0,
                    "arguments": entry.args,
                }),
            ));
            out.push(sse(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "id": entry.item_id,
                        "type": "function_call",
                        "call_id": if entry.id.is_empty() { entry.item_id.clone() } else { entry.id.clone() },
                        "name": entry.name,
                        "arguments": entry.args,
                    },
                }),
            ));
        }
        out.push(sse(
            "response.completed",
            &json!({
                "type": "response.completed",
                "response": self.response_object(responses_status(&self.finish_reason), None),
            }),
        ));
        out
    }
}

/// Whole-answer translation (stream=false).
pub fn openai_to_responses_object(payload: &Value, model: &str) -> Value {
    let message = message_from_payload(payload);
    let mut output: Vec<Value> = Vec::new();
    if let Some(text) = message
        .get("content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        output.push(json!({
            "id": short_id("msg_"),
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": text}],
        }));
    }
    for call in tool_calls_from_message(&message) {
        let function = call.get("function").cloned().unwrap_or_else(|| json!({}));
        output.push(json!({
            "id": short_id("fc_"),
            "type": "function_call",
            "call_id": call.get("id").and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| short_id("call_")),
            "name": function.get("name").and_then(Value::as_str).unwrap_or(""),
            "arguments": function.get("arguments").and_then(Value::as_str).unwrap_or(""),
        }));
    }
    let usage = payload.get("usage").filter(|u| u.is_object());
    let mut out = json!({
        "id": short_id("resp_"),
        "object": "response",
        "created_at": 0,
        "model": model,
        "status": responses_status(&finish_from_payload(payload)),
        "output": output,
    });
    if let Some(usage) = responses_usage(usage) {
        out["usage"] = usage;
    }
    out
}

// ----------------------------------------------------------- request translation

fn anthropic_tools(tools: Option<&Value>) -> Vec<Value> {
    let Some(tools) = tools.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for tool in tools {
        let Some(tool) = tool.as_object() else {
            continue;
        };
        let Some(name) = tool.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let parameters = tool
            .get("input_schema")
            .filter(|v| truthful(v))
            .cloned()
            .unwrap_or_else(|| json!({"type": "object"}));
        out.push(json!({
            "type": "function",
            "function": {
                "name": name,
                "description": tool.get("description").cloned()
                    .filter(|v| truthful(v)).unwrap_or_else(|| json!("")),
                "parameters": parameters,
            },
        }));
    }
    out
}

fn anthropic_tool_choice(choice: Option<&Value>) -> Option<Value> {
    let choice = choice?.as_object()?;
    match choice.get("type").and_then(Value::as_str) {
        Some("auto") => Some(json!("auto")),
        Some("any") => Some(json!("required")),
        Some("none") => Some(json!("none")),
        Some("tool") => choice
            .get("name")
            .filter(|v| truthful(v))
            .map(|name| json!({"type": "function", "function": {"name": name}})),
        _ => None,
    }
}

fn insert_optional(target: &mut Map<String, Value>, source: &Map<String, Value>, src: &str, dst: &str) {
    if let Some(value) = source.get(src) {
        if !value.is_null() {
            target.insert(dst.to_string(), value.clone());
        }
    }
}

pub fn messages_request_to_openai(body: &Value) -> IrResult<Value> {
    let body = body.as_object().ok_or_else(|| IrError::new(400, "Request body must be a JSON object"))?;
    if body.get("max_tokens").map(|v| v.is_null() || v.as_str() == Some("")).unwrap_or(true) {
        return Err(IrError::new(400, "Request body is missing the max_tokens field"));
    }
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| IrError::new(400, "Request body is missing the messages field"))?;
    let mut out: Vec<Value> = Vec::new();
    if let Some(system) = body.get("system").filter(|v| truthful(v)) {
        let text = text_of(system)?;
        if !text.is_empty() {
            out.push(json!({"role": "system", "content": text}));
        }
    }
    for message in messages {
        let message = message
            .as_object()
            .ok_or_else(|| IrError::new(400, "Each message must be a JSON object"))?;
        let role = message.get("role");
        let content = message.get("content").cloned().unwrap_or(Value::Null);
        if role.and_then(Value::as_str) == Some("assistant") {
            let blocks = content.as_array().cloned().unwrap_or_default();
            let mut text = if content.is_array() {
                String::new()
            } else {
                text_of(&content)?
            };
            let mut calls = Vec::new();
            for block in &blocks {
                let Some(block) = block.as_object() else {
                    continue;
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(t) = block.get("text") {
                            if let Some(s) = t.as_str() {
                                text.push_str(s);
                            } else if truthful(t) {
                                text.push_str(&t.to_string());
                            }
                        }
                    }
                    Some("tool_use") => {
                        let input = block
                            .get("input")
                            .filter(|v| truthful(v))
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        calls.push(json!({
                            "id": block.get("id").and_then(Value::as_str).unwrap_or(""),
                            "type": "function",
                            "function": {
                                "name": block.get("name").and_then(Value::as_str).unwrap_or(""),
                                "arguments": serde_json::to_string(&input).unwrap_or_else(|_| "{}".into()),
                            },
                        }));
                    }
                    _ => {}
                }
            }
            let mut entry = Map::new();
            entry.insert("role".into(), json!("assistant"));
            entry.insert("content".into(), json!(text));
            if !calls.is_empty() {
                entry.insert("tool_calls".into(), Value::Array(calls));
            }
            out.push(Value::Object(entry));
        } else if role.and_then(Value::as_str) == Some("user") {
            let Some(blocks) = content.as_array() else {
                out.push(json!({"role": "user", "content": text_of(&content)?}));
                continue;
            };
            let mut text_parts: Vec<String> = Vec::new();
            for block in blocks {
                let Some(block) = block.as_object() else {
                    continue;
                };
                match block.get("type").and_then(Value::as_str) {
                    Some("tool_result") => {
                        if !text_parts.is_empty() {
                            out.push(json!({"role": "user", "content": text_parts.join("")}));
                            text_parts.clear();
                        }
                        out.push(json!({
                            "role": "tool",
                            "tool_call_id": block.get("tool_use_id").and_then(Value::as_str).unwrap_or(""),
                            "content": text_of(block.get("content").unwrap_or(&Value::Null))?,
                        }));
                    }
                    Some("text") => {
                        let text = block.get("text").filter(|v| truthful(v));
                        text_parts.push(match text {
                            Some(Value::String(s)) => s.clone(),
                            Some(v) => v.to_string(),
                            None => String::new(),
                        });
                    }
                    Some("image") => {
                        return Err(IrError::new(
                            400,
                            "image content is not supported on this endpoint",
                        ));
                    }
                    _ => {}
                }
            }
            if !text_parts.is_empty() {
                out.push(json!({"role": "user", "content": text_parts.join("")}));
            }
        } else {
            return Err(IrError::new(
                400,
                format!(
                    "Unsupported message role: {}",
                    py_repr(role.unwrap_or(&Value::Null))
                ),
            ));
        }
    }
    if out.is_empty() {
        return Err(IrError::new(400, "Request body is missing the messages field"));
    }
    let mut openai = Map::new();
    openai.insert("messages".into(), Value::Array(out));
    insert_optional(&mut openai, body, "temperature", "temperature");
    insert_optional(&mut openai, body, "top_p", "top_p");
    insert_optional(&mut openai, body, "stop_sequences", "stop");
    openai.insert("max_tokens".into(), body.get("max_tokens").cloned().unwrap_or(Value::Null));
    let tools = anthropic_tools(body.get("tools"));
    if !tools.is_empty() {
        openai.insert("tools".into(), Value::Array(tools));
        if let Some(choice) = anthropic_tool_choice(body.get("tool_choice")) {
            openai.insert("tool_choice".into(), choice);
        }
    }
    Ok(Value::Object(openai))
}

fn responses_input_to_messages(body: &Map<String, Value>) -> IrResult<Vec<Value>> {
    let mut out: Vec<Value> = Vec::new();
    if let Some(instructions) = body.get("instructions").filter(|v| truthful(v)) {
        let text = text_of(instructions)?;
        if !text.is_empty() {
            out.push(json!({"role": "system", "content": text}));
        }
    }
    match body.get("input") {
        Some(Value::String(raw)) => {
            if !raw.is_empty() {
                out.push(json!({"role": "user", "content": raw}));
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                if let Value::String(text) = item {
                    out.push(json!({"role": "user", "content": text}));
                    continue;
                }
                let item = item
                    .as_object()
                    .ok_or_else(|| IrError::new(400, "Each input item must be a JSON object"))?;
                if item.get("type").and_then(Value::as_str) == Some("function_call_output") {
                    out.push(json!({
                        "role": "tool",
                        "tool_call_id": item.get("call_id").and_then(Value::as_str).unwrap_or(""),
                        "content": text_of(item.get("output").unwrap_or(&Value::Null))?,
                    }));
                    continue;
                }
                let role = item.get("role").cloned().unwrap_or(Value::Null);
                let role_str = match &role {
                    Value::String(s) => s.as_str(),
                    _ => "",
                };
                if !matches!(role_str, "user" | "assistant" | "system" | "developer") {
                    return Err(IrError::new(
                        400,
                        format!("Unsupported input role: {}", py_repr(&role)),
                    ));
                }
                let target_role = if role_str == "developer" { "system" } else { role_str };
                let content = item.get("content").cloned().unwrap_or(Value::Null);
                let text = text_of(&content)?;
                let mut entry = Map::new();
                entry.insert("role".into(), json!(target_role));
                entry.insert("content".into(), json!(text));
                if let Some(calls) = item.get("tool_calls").and_then(Value::as_array) {
                    if !calls.is_empty() {
                        entry.insert("tool_calls".into(), Value::Array(calls.clone()));
                    }
                }
                out.push(Value::Object(entry));
            }
        }
        _ => {}
    }
    Ok(out)
}

fn responses_tools(tools: Option<&Value>) -> Vec<Value> {
    let Some(tools) = tools.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for tool in tools {
        let Some(tool) = tool.as_object() else {
            continue;
        };
        let Some(name) = tool.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let parameters = tool
            .get("parameters")
            .filter(|v| truthful(v))
            .cloned()
            .unwrap_or_else(|| json!({"type": "object"}));
        out.push(json!({
            "type": "function",
            "function": {
                "name": name,
                "description": tool.get("description").cloned()
                    .filter(|v| truthful(v)).unwrap_or_else(|| json!("")),
                "parameters": parameters,
            },
        }));
    }
    out
}

pub fn responses_request_to_openai(body: &Value) -> IrResult<Value> {
    let body = body.as_object().ok_or_else(|| IrError::new(400, "Request body must be a JSON object"))?;
    let messages = responses_input_to_messages(body)?;
    if messages.is_empty() {
        return Err(IrError::new(400, "Request body is missing the input field"));
    }
    let mut openai = Map::new();
    openai.insert("messages".into(), Value::Array(messages));
    if let Some(max) = body.get("max_output_tokens").filter(|v| !v.is_null()) {
        openai.insert("max_tokens".into(), max.clone());
    }
    insert_optional(&mut openai, body, "temperature", "temperature");
    insert_optional(&mut openai, body, "top_p", "top_p");
    let tools = responses_tools(body.get("tools"));
    if !tools.is_empty() {
        openai.insert("tools".into(), Value::Array(tools));
        match body.get("tool_choice") {
            Some(Value::String(choice)) => {
                openai.insert("tool_choice".into(), json!(choice));
            }
            Some(Value::Object(choice)) => {
                if let Some(name) = choice.get("name").filter(|v| truthful(v)) {
                    openai.insert(
                        "tool_choice".into(),
                        json!({"type": "function", "function": {"name": name}}),
                    );
                }
            }
            _ => {}
        }
    }
    Ok(Value::Object(openai))
}

pub enum Renderer {
    Anthropic(AnthropicRenderer),
    Responses(ResponsesRenderer),
}

impl Renderer {
    pub fn new(kind: &str, model: &str) -> Option<Self> {
        match kind {
            "anthropic" => Some(Self::Anthropic(AnthropicRenderer::new(model))),
            "responses" => Some(Self::Responses(ResponsesRenderer::new(model))),
            _ => None,
        }
    }

    pub fn start(&self) -> Vec<String> {
        match self {
            Self::Anthropic(r) => r.start(),
            Self::Responses(r) => r.start(),
        }
    }

    pub fn feed(&mut self, event: &Event) -> Vec<String> {
        match self {
            Self::Anthropic(r) => r.feed(event),
            Self::Responses(r) => r.feed(event),
        }
    }

    pub fn finish(&mut self, complete: bool, error: &str) -> Vec<String> {
        match self {
            Self::Anthropic(r) => r.finish(complete, error),
            Self::Responses(r) => r.finish(complete, error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_events_cover_text_reasoning_tools_usage_finish() {
        let chunk = json!({
            "choices": [{
                "delta": {
                    "content": "hi",
                    "reasoning_content": "think",
                    "tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "f", "arguments": "{\"a\":"}}]
                },
                "finish_reason": "tool_calls"
            }],
            "usage": {"prompt_tokens": 3, "completion_tokens": 4}
        });
        let ev = openai_chunk_to_events(&chunk);
        assert_eq!(ev[0], Event::Usage(json!({"prompt_tokens": 3, "completion_tokens": 4})));
        assert_eq!(ev[1], Event::Text("hi".into()));
        assert_eq!(ev[2], Event::Thinking("think".into()));
        assert_eq!(
            ev[3],
            Event::Tool { index: 0, id: "call_1".into(), name: "f".into(), args: "{\"a\":".into() }
        );
        assert_eq!(ev[4], Event::Finish("tool_calls".into()));
    }

    #[test]
    fn anthropic_renderer_holds_early_tool_args() {
        let mut r = AnthropicRenderer::new("m");
        assert!(r.start()[0].contains("message_start"));
        assert!(r.feed(&Event::Text("hello".into()))[1].contains("text_delta"));
        let blocked = r.feed(&Event::Tool {
            index: 0,
            id: "toolu_1".into(),
            name: String::new(),
            args: "{\"x\":".into(),
        });
        assert!(blocked.is_empty());
        let frames = r.feed(&Event::Tool {
            index: 0,
            id: String::new(),
            name: "lookup".into(),
            args: "1}".into(),
        });
        let joined = frames.join("");
        assert!(joined.contains("content_block_stop"));
        assert!(joined.contains("tool_use"));
        assert!(joined.contains("input_json_delta"));
        assert!(joined.contains("{\\\"x\\\":"));
        // OpenAI puts the stop reason in the final chunk's finish_reason. The
        // renderer maps that event to Anthropic's `stop_reason: tool_use`.
        assert!(r.feed(&Event::Finish("tool_calls".into())).is_empty());
        let finish = r.finish(true, "").join("");
        assert!(finish.contains("message_delta"));
        assert!(finish.contains("tool_use"));
        assert!(finish.contains("message_stop"));
    }

    #[test]
    fn anthropic_renderer_never_fabricates_stop_on_cut() {
        let mut r = AnthropicRenderer::new("m");
        let frames = r.finish(false, "transport error").join("");
        assert!(frames.contains("event: error"));
        assert!(frames.contains("transport error"));
        assert!(!frames.contains("message_stop"));
    }

    #[test]
    fn responses_renderer_reports_failure_on_cut() {
        let mut r = ResponsesRenderer::new("m");
        let _ = r.feed(&Event::Text("partial".into()));
        let frames = r.finish(false, "").join("");
        assert!(frames.contains("response.failed"));
        assert!(!frames.contains("response.completed"));
    }

    #[test]
    fn responses_renderer_emits_events_and_completed() {
        let mut r = ResponsesRenderer::new("m");
        assert!(r.start()[0].contains("response.created"));
        let frames = r.feed(&Event::Text("hello".into()));
        assert!(frames.iter().any(|f| f.contains("response.output_item.added")));
        assert!(frames.iter().any(|f| f.contains("response.output_text.delta")));
        let done = r.finish(true, "").join("");
        assert!(done.contains("response.completed"));
        assert!(done.contains("output_text"));
    }

    #[test]
    fn anthropic_request_translation_validates_and_maps_tools() {
        let body = json!({
            "max_tokens": 100,
            "system": "be brief",
            "messages": [{"role": "user", "content": [{"type": "text", "text": "hi"}]}],
            "tools": [{"name": "lookup", "description": "d", "input_schema": {"type": "object"}}],
            "tool_choice": {"type": "any"}
        });
        let out = messages_request_to_openai(&body).unwrap();
        assert_eq!(out["messages"][0]["role"], "system");
        assert_eq!(out["messages"][1]["content"], "hi");
        assert_eq!(out["tools"][0]["function"]["name"], "lookup");
        assert_eq!(out["tool_choice"], "required");
        let missing = json!({"messages": [{"role": "user", "content": "x"}]});
        assert_eq!(messages_request_to_openai(&missing).unwrap_err().message, "Request body is missing the max_tokens field");
    }

    #[test]
    fn anthropic_request_orders_tool_results() {
        let body = json!({
            "max_tokens": 10,
            "messages": [
                {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "f", "input": {"q": 1}}]},
                {"role": "user", "content": [
                    {"type": "text", "text": "a"},
                    {"type": "tool_result", "tool_use_id": "t1", "content": [{"type": "text", "text": "ok"}]},
                    {"type": "text", "text": "b"}
                ]}
            ]
        });
        let out = messages_request_to_openai(&body).unwrap();
        let roles: Vec<&str> = out["messages"].as_array().unwrap().iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["assistant", "user", "tool", "user"]);
        assert_eq!(out["messages"][0]["tool_calls"][0]["function"]["arguments"], "{\"q\":1}");
    }

    #[test]
    fn responses_request_translation_handles_function_output() {
        let body = json!({
            "instructions": "sys",
            "input": [
                {"role": "user", "content": "hi"},
                {"type": "function_call_output", "call_id": "c1", "output": "done"},
                {"role": "developer", "content": "dev"}
            ],
            "max_output_tokens": 50,
            "tools": [{"name": "lookup", "parameters": {"type": "object"}}],
            "tool_choice": {"name": "lookup"}
        });
        let out = responses_request_to_openai(&body).unwrap();
        let roles: Vec<&str> = out["messages"].as_array().unwrap().iter().map(|m| m["role"].as_str().unwrap()).collect();
        assert_eq!(roles, vec!["system", "user", "tool", "system"]);
        assert_eq!(out["max_tokens"], 50);
        assert_eq!(out["tool_choice"]["function"]["name"], "lookup");
        let missing = json!({});
        assert_eq!(responses_request_to_openai(&missing).unwrap_err().message, "Request body is missing the input field");
    }

    #[test]
    fn non_stream_translations_preserve_content() {
        let payload = json!({
            "choices": [{"finish_reason": "tool_calls", "message": {
                "content": "hi",
                "reasoning_content": "r",
                "tool_calls": [{"id": "c1", "function": {"name": "f", "arguments": "{\"a\":1}"}}]
            }}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 7}
        });
        let anthropic = openai_to_anthropic_message(&payload, "m");
        assert_eq!(anthropic["stop_reason"], "tool_use");
        assert_eq!(anthropic["content"].as_array().unwrap().len(), 3);
        assert_eq!(anthropic["usage"]["input_tokens"], 5);
        let responses = openai_to_responses_object(&payload, "m");
        assert_eq!(responses["output"].as_array().unwrap().len(), 2);
        assert_eq!(responses["status"], "completed");
    }

    #[test]
    fn parse_usage_handles_aliases_and_reported_flags() {
        let usage = json!({
            "input_tokens": 10,
            "output_tokens": 4,
            "input_tokens_details": {"cached_tokens": 3},
            "output_tokens_details": {"reasoning_tokens": 2}
        });
        let parsed = parse_usage(&usage);
        assert_eq!(parsed.prompt_tokens, 10);
        assert_eq!(parsed.completion_tokens, 4);
        assert_eq!(parsed.total_tokens, 14);
        assert!(parsed.cache_reported);
        assert_eq!(parsed.cached_tokens, 3);
        assert!(parsed.reasoning_reported);
        let no_details = parse_usage(&json!({"prompt_tokens": 1}));
        assert!(!no_details.cache_reported);
    }
}
