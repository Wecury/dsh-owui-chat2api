# -*- coding: utf-8 -*-
"""Wire-format translation for the two extra entry points.

Why a middle layer at all: the upstream speaks exactly one dialect
(`/api/chat/completions`, OpenAI-shaped). Accepting `/v1/messages` and
`/v1/responses` by copying the streaming code would have duplicated the honesty
rules three times - lazy headers, cut detection, usage accounting - and those are
precisely the rules that break silently when they drift. So every inbound format
is translated into one OpenAI-shaped request, the proxy runs it through its single
streaming path, and the answer is translated back by a renderer that knows only
how to turn IR events into that format's events.

The IR is deliberately small: an upstream chunk becomes a flat list of events,
and nothing downstream needs to know which format asked.
"""

import json
import uuid

# ---------------------------------------------------------------- IR events
#
# Every event is a plain dict so it can be logged, compared in a test and built
# by hand. `kind` is the only required key.

EV_TEXT = "text"          # {"text": str}                assistant prose
EV_THINKING = "thinking"  # {"text": str}                reasoning, already reported apart
EV_TOOL = "tool"          # {"index", "id", "name", "args"} one fragment of a call
EV_USAGE = "usage"        # {"usage": {...openai usage...}}
EV_FINISH = "finish"      # {"reason": str}              upstream's finish_reason


class IrError(Exception):
    """A request we refuse to translate. `code` is the HTTP status to answer."""

    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _text_of(content) -> str:
    """Flatten an Anthropic/OpenAI content field into plain text.

    Both formats allow a string or a list of typed parts; only text parts carry
    anything we can forward, and dropping the rest is better than sending
    `[object Object]` upstream.
    """
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for part in content:
            if isinstance(part, str):
                out.append(part)
            elif isinstance(part, dict):
                if isinstance(part.get("text"), str):
                    out.append(part["text"])
                elif part.get("type") == "image_url":
                    # The upstream takes images only as data/URL parts, and
                    # silently rewriting one into text would change the request's
                    # meaning. Say so instead.
                    raise IrError(400, "image content is not supported on this endpoint")
        return "".join(out)
    return str(content)


# ---------------------------------------------------------------- upstream -> IR

def openai_chunk_to_events(chunk: dict) -> list:
    """Turn one OpenAI-shaped stream chunk into IR events.

    Reasoning arrives as `reasoning_content` (vLLM) or `reasoning` (some
    gateways); both are treated as thinking so a renderer never has to guess.
    """
    if not isinstance(chunk, dict):
        return []
    events = []
    usage = chunk.get("usage")
    if isinstance(usage, dict):
        events.append({"kind": EV_USAGE, "usage": usage})
    choices = chunk.get("choices")
    if not isinstance(choices, list):
        return events
    for choice in choices:
        if not isinstance(choice, dict):
            continue
        delta = choice.get("delta")
        if not isinstance(delta, dict):
            delta = {}
        text = delta.get("content")
        if isinstance(text, str) and text:
            events.append({"kind": EV_TEXT, "text": text})
        think = delta.get("reasoning_content")
        if not isinstance(think, str) or not think:
            think = delta.get("reasoning")
        if isinstance(think, str) and think:
            events.append({"kind": EV_THINKING, "text": think})
        calls = delta.get("tool_calls")
        if isinstance(calls, list):
            for pos, call in enumerate(calls):
                if not isinstance(call, dict):
                    continue
                fn = call.get("function")
                if not isinstance(fn, dict):
                    fn = {}
                try:
                    index = int(call.get("index", pos))
                except (TypeError, ValueError):
                    index = pos
                events.append({
                    "kind": EV_TOOL,
                    "index": index,
                    "id": call.get("id") or "",
                    "name": fn.get("name") or "",
                    "args": fn.get("arguments") or "",
                })
        reason = choice.get("finish_reason")
        if reason:
            events.append({"kind": EV_FINISH, "reason": str(reason)})
    return events


def _finish_from_payload(payload: dict):
    try:
        return (payload.get("choices") or [{}])[0].get("finish_reason") or ""
    except Exception:
        return ""


def _tool_calls_from_message(msg: dict) -> list:
    calls = msg.get("tool_calls")
    return calls if isinstance(calls, list) else []


# ---------------------------------------------------------------- IR -> Anthropic

ANTHROPIC_STOP = {
    "stop": "end_turn",
    "length": "max_tokens",
    "tool_calls": "tool_use",
    "function_call": "tool_use",
    "content_filter": "end_turn",
}


def _sse(event: str, payload: dict) -> str:
    return ("event: " + event + "\ndata: " +
            json.dumps(payload, ensure_ascii=False) + "\n\n")


class AnthropicRenderer:
    """Turns IR events into Anthropic Messages SSE.

    Stateful because Anthropic streams typed content blocks: a block must be
    opened before its deltas and closed before the next one, and the terminal
    `message_delta` is where the final usage and stop_reason live.
    """

    def __init__(self, model: str):
        self.model = model
        self.message_id = "msg_" + uuid.uuid4().hex[:24]
        self.block_index = -1
        self.open_kind = None      # "text" | "thinking" | "tool"
        self.open_tool = -1        # tool index of the open tool block
        self.tool_blocks = {}      # tool index -> {"id", "name", "opened"}
        self.finish_reason = ""
        self.usage = None
        self.closed = False

    # ---- block bookkeeping
    def _open(self, kind: str, block) -> list:
        self._close_block()
        self.block_index += 1
        self.open_kind = kind
        return [_sse("content_block_start", {
            "type": "content_block_start",
            "index": self.block_index,
            "content_block": block,
        })]

    def _close_block(self) -> list:
        if self.open_kind is None:
            return []
        out = [_sse("content_block_stop", {
            "type": "content_block_stop",
            "index": self.block_index,
        })]
        self.open_kind = None
        self.open_tool = -1
        return out

    # ---- lifecycle
    def start(self) -> list:
        return [_sse("message_start", {
            "type": "message_start",
            "message": {
                "id": self.message_id,
                "type": "message",
                "role": "assistant",
                "model": self.model,
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 0, "output_tokens": 0},
            },
        })]

    def feed(self, ev: dict) -> list:
        kind = ev.get("kind")
        if kind == EV_USAGE:
            self.usage = ev.get("usage") or self.usage
            return []
        if kind == EV_FINISH:
            self.finish_reason = ev.get("reason") or self.finish_reason
            return []
        if kind == EV_TEXT:
            out = []
            if self.open_kind != "text":
                out += self._open("text", {"type": "text", "text": ""})
            out.append(_sse("content_block_delta", {
                "type": "content_block_delta",
                "index": self.block_index,
                "delta": {"type": "text_delta", "text": ev.get("text") or ""},
            }))
            return out
        if kind == EV_THINKING:
            out = []
            if self.open_kind != "thinking":
                out += self._open("thinking", {"type": "thinking", "thinking": ""})
            out.append(_sse("content_block_delta", {
                "type": "content_block_delta",
                "index": self.block_index,
                "delta": {"type": "thinking_delta", "thinking": ev.get("text") or ""},
            }))
            return out
        if kind == EV_TOOL:
            return self._feed_tool(ev)
        return []

    def _feed_tool(self, ev: dict) -> list:
        index = ev.get("index")
        if not isinstance(index, int):
            index = 0
        entry = self.tool_blocks.get(index)
        if entry is None:
            entry = {"id": "", "name": "", "opened": False}
            self.tool_blocks[index] = entry
        if ev.get("id"):
            entry["id"] = ev["id"]
        if ev.get("name"):
            entry["name"] = ev["name"]
        out = []
        if not entry["opened"]:
            # Anthropic needs the block's name up front, so the block cannot open
            # until the upstream has named the call. Arguments that arrived first
            # are held and flushed as the first delta.
            if not entry["name"]:
                entry["args"] = entry.get("args", "") + (ev.get("args") or "")
                return []
            if self.open_kind != "tool" or self.open_tool != index:
                out += self._open("tool", {
                    "type": "tool_use",
                    "id": entry["id"] or ("toolu_" + uuid.uuid4().hex[:24]),
                    "name": entry["name"],
                    "input": {},
                })
                self.open_tool = index
            entry["opened"] = True
            held = entry.pop("args", "")
            if held:
                out.append(_sse("content_block_delta", {
                    "type": "content_block_delta",
                    "index": self.block_index,
                    "delta": {"type": "input_json_delta", "partial_json": held},
                }))
            if not ev.get("args"):
                return out
        if ev.get("args"):
            out.append(_sse("content_block_delta", {
                "type": "content_block_delta",
                "index": self.block_index,
                "delta": {"type": "input_json_delta", "partial_json": ev["args"]},
            }))
        return out

    def finish(self, *, complete: bool, error: str = "") -> list:
        if self.closed:
            return []
        self.closed = True
        if not complete:
            # An interrupted answer is an error event, never a message_stop: the
            # client has to be able to tell "this ended" from "this was cut".
            return [_sse("error", {
                "type": "error",
                "error": {
                    "type": "api_error",
                    "message": "Upstream stream was interrupted before it finished",
                    "detail": error or "no [DONE] from upstream",
                },
            })]
        out = self._close_block()
        usage = self.usage or {}
        out.append(_sse("message_delta", {
            "type": "message_delta",
            "delta": {
                "stop_reason": ANTHROPIC_STOP.get(self.finish_reason, "end_turn"),
                "stop_sequence": None,
            },
            "usage": {
                "input_tokens": int(usage.get("prompt_tokens") or 0),
                "output_tokens": int(usage.get("completion_tokens") or 0),
            },
        }))
        out.append(_sse("message_stop", {"type": "message_stop"}))
        return out


def openai_to_anthropic_message(payload: dict, model: str) -> dict:
    """Whole-answer translation for stream=false."""
    msg = {}
    try:
        msg = (payload.get("choices") or [{}])[0].get("message") or {}
    except Exception:
        msg = {}
    blocks = []
    think = msg.get("reasoning_content") or msg.get("reasoning")
    if isinstance(think, str) and think:
        blocks.append({"type": "thinking", "thinking": think})
    text = msg.get("content")
    if isinstance(text, str) and text:
        blocks.append({"type": "text", "text": text})
    for call in _tool_calls_from_message(msg):
        fn = call.get("function") or {}
        raw = fn.get("arguments")
        try:
            parsed = json.loads(raw) if isinstance(raw, str) and raw.strip() else {}
        except Exception:
            parsed = {}
        blocks.append({
            "type": "tool_use",
            "id": call.get("id") or ("toolu_" + uuid.uuid4().hex[:24]),
            "name": fn.get("name") or "",
            "input": parsed if isinstance(parsed, dict) else {},
        })
    if not blocks:
        # An empty content list is legal but reads as a broken message in most
        # clients; an empty text block says "it answered with nothing".
        blocks = [{"type": "text", "text": ""}]
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    return {
        "id": "msg_" + uuid.uuid4().hex[:24],
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": blocks,
        "stop_reason": ANTHROPIC_STOP.get(_finish_from_payload(payload), "end_turn"),
        "stop_sequence": None,
        "usage": {
            "input_tokens": int(usage.get("prompt_tokens") or 0),
            "output_tokens": int(usage.get("completion_tokens") or 0),
        },
    }


# ---------------------------------------------------------------- IR -> Responses

RESPONSES_STOP = {
    "stop": "completed",
    "length": "incomplete",
    "tool_calls": "completed",
    "function_call": "completed",
    "content_filter": "incomplete",
}


class ResponsesRenderer:
    """Turns IR events into OpenAI Responses API SSE.

    Simpler than the Anthropic one: the Responses stream is a flat sequence of
    `response.*` events keyed by output item, with the whole final object carried
    by `response.completed`.
    """

    def __init__(self, model: str):
        self.model = model
        self.response_id = "resp_" + uuid.uuid4().hex[:24]
        self.item_id = "msg_" + uuid.uuid4().hex[:24]
        self.item_open = False
        self.text = []
        self.thinking = []
        self.tools = {}        # tool index -> {"id", "name", "args", "item_id"}
        self.finish_reason = ""
        self.usage = None
        self.closed = False

    def _response(self, status: str, error=None) -> dict:
        usage = self.usage or {}
        out = {
            "id": self.response_id,
            "object": "response",
            "created_at": 0,
            "model": self.model,
            "status": status,
            "output": self._output(),
        }
        if usage:
            cached = 0
            details = usage.get("prompt_tokens_details")
            if isinstance(details, dict):
                try:
                    cached = int(details.get("cached_tokens") or 0)
                except (TypeError, ValueError):
                    cached = 0
            reasoning = 0
            cdetails = usage.get("completion_tokens_details")
            if isinstance(cdetails, dict):
                try:
                    reasoning = int(cdetails.get("reasoning_tokens") or 0)
                except (TypeError, ValueError):
                    reasoning = 0
            out["usage"] = {
                "input_tokens": int(usage.get("prompt_tokens") or 0),
                "input_tokens_details": {"cached_tokens": cached},
                "output_tokens": int(usage.get("completion_tokens") or 0),
                "output_tokens_details": {"reasoning_tokens": reasoning},
                "total_tokens": int(usage.get("total_tokens") or 0),
            }
        if error is not None:
            out["error"] = error
        return out

    def _output(self) -> list:
        items = []
        if self.text or not self.tools:
            items.append({
                "id": self.item_id,
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "".join(self.text)}],
            })
        for index in sorted(self.tools):
            entry = self.tools[index]
            items.append({
                "id": entry["item_id"],
                "type": "function_call",
                "call_id": entry["id"] or entry["item_id"],
                "name": entry["name"],
                "arguments": entry["args"],
            })
        return items

    def start(self) -> list:
        return [_sse("response.created", {
            "type": "response.created",
            "response": self._response("in_progress"),
        })]

    def _open_item(self) -> list:
        if self.item_open:
            return []
        self.item_open = True
        return [
            _sse("response.output_item.added", {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {"id": self.item_id, "type": "message", "role": "assistant",
                         "content": []},
            }),
            _sse("response.content_part.added", {
                "type": "response.content_part.added",
                "item_id": self.item_id,
                "output_index": 0,
                "content_index": 0,
                "part": {"type": "output_text", "text": ""},
            }),
        ]

    def feed(self, ev: dict) -> list:
        kind = ev.get("kind")
        if kind == EV_USAGE:
            self.usage = ev.get("usage") or self.usage
            return []
        if kind == EV_FINISH:
            self.finish_reason = ev.get("reason") or self.finish_reason
            return []
        if kind == EV_TEXT:
            out = self._open_item()
            chunk = ev.get("text") or ""
            self.text.append(chunk)
            out.append(_sse("response.output_text.delta", {
                "type": "response.output_text.delta",
                "item_id": self.item_id,
                "output_index": 0,
                "content_index": 0,
                "delta": chunk,
            }))
            return out
        if kind == EV_THINKING:
            # Reasoning is not an output_text part, so it stays out of the visible
            # message; it is kept for the final object's own record.
            self.thinking.append(ev.get("text") or "")
            return []
        if kind == EV_TOOL:
            return self._feed_tool(ev)
        return []

    def _feed_tool(self, ev: dict) -> list:
        index = ev.get("index")
        if not isinstance(index, int):
            index = 0
        entry = self.tools.get(index)
        out = []
        if entry is None:
            entry = {"id": "", "name": "", "args": "",
                     "item_id": "fc_" + uuid.uuid4().hex[:24]}
            self.tools[index] = entry
            if ev.get("id"):
                entry["id"] = ev["id"]
            if ev.get("name"):
                entry["name"] = ev["name"]
            out.append(_sse("response.output_item.added", {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {
                    "id": entry["item_id"],
                    "type": "function_call",
                    "call_id": entry["id"] or entry["item_id"],
                    "name": entry["name"],
                    "arguments": "",
                },
            }))
        else:
            if ev.get("id") and not entry["id"]:
                entry["id"] = ev["id"]
            if ev.get("name") and not entry["name"]:
                entry["name"] = ev["name"]
        args = ev.get("args") or ""
        if args:
            entry["args"] += args
            out.append(_sse("response.function_call_arguments.delta", {
                "type": "response.function_call_arguments.delta",
                "item_id": entry["item_id"],
                "output_index": 0,
                "delta": args,
            }))
        return out

    def finish(self, *, complete: bool, error: str = "") -> list:
        if self.closed:
            return []
        self.closed = True
        if not complete:
            # `response.failed` is the protocol's own way to say the answer never
            # finished, so a cut is never dressed up as `response.completed`.
            return [_sse("response.failed", {
                "type": "response.failed",
                "response": self._response("failed", error={
                    "code": "upstream_stream_interrupted",
                    "message": "Upstream stream was interrupted before it finished",
                }),
            })]
        out = []
        if self.item_open:
            out.append(_sse("response.output_text.done", {
                "type": "response.output_text.done",
                "item_id": self.item_id,
                "output_index": 0,
                "content_index": 0,
                "text": "".join(self.text),
            }))
            out.append(_sse("response.content_part.done", {
                "type": "response.content_part.done",
                "item_id": self.item_id,
                "output_index": 0,
                "content_index": 0,
                "part": {"type": "output_text", "text": "".join(self.text)},
            }))
            out.append(_sse("response.output_item.done", {
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "id": self.item_id,
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "".join(self.text)}],
                },
            }))
        for index in sorted(self.tools):
            entry = self.tools[index]
            out.append(_sse("response.function_call_arguments.done", {
                "type": "response.function_call_arguments.done",
                "item_id": entry["item_id"],
                "output_index": 0,
                "arguments": entry["args"],
            }))
            out.append(_sse("response.output_item.done", {
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "id": entry["item_id"],
                    "type": "function_call",
                    "call_id": entry["id"] or entry["item_id"],
                    "name": entry["name"],
                    "arguments": entry["args"],
                },
            }))
        status = RESPONSES_STOP.get(self.finish_reason, "completed")
        out.append(_sse("response.completed", {
            "type": "response.completed",
            "response": self._response(status),
        }))
        return out


def openai_to_responses_object(payload: dict, model: str) -> dict:
    """Whole-answer translation for stream=false."""
    msg = {}
    try:
        msg = (payload.get("choices") or [{}])[0].get("message") or {}
    except Exception:
        msg = {}
    output = []
    text = msg.get("content")
    if isinstance(text, str) and text:
        output.append({
            "id": "msg_" + uuid.uuid4().hex[:24],
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": text}],
        })
    for call in _tool_calls_from_message(msg):
        fn = call.get("function") or {}
        output.append({
            "id": "fc_" + uuid.uuid4().hex[:24],
            "type": "function_call",
            "call_id": call.get("id") or ("call_" + uuid.uuid4().hex[:24]),
            "name": fn.get("name") or "",
            "arguments": fn.get("arguments") if isinstance(fn.get("arguments"), str) else "",
        })
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    out = {
        "id": "resp_" + uuid.uuid4().hex[:24],
        "object": "response",
        "created_at": 0,
        "model": model,
        "status": RESPONSES_STOP.get(_finish_from_payload(payload), "completed"),
        "output": output,
    }
    if usage:
        cached = 0
        details = usage.get("prompt_tokens_details")
        if isinstance(details, dict):
            try:
                cached = int(details.get("cached_tokens") or 0)
            except (TypeError, ValueError):
                cached = 0
        reasoning = 0
        cdetails = usage.get("completion_tokens_details")
        if isinstance(cdetails, dict):
            try:
                reasoning = int(cdetails.get("reasoning_tokens") or 0)
            except (TypeError, ValueError):
                reasoning = 0
        out["usage"] = {
            "input_tokens": int(usage.get("prompt_tokens") or 0),
            "input_tokens_details": {"cached_tokens": cached},
            "output_tokens": int(usage.get("completion_tokens") or 0),
            "output_tokens_details": {"reasoning_tokens": reasoning},
            "total_tokens": int(usage.get("total_tokens") or 0),
        }
    return out


# ---------------------------------------------------------------- request -> OpenAI

def _anthropic_tools(tools) -> list:
    if not isinstance(tools, list):
        return []
    out = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        name = tool.get("name")
        if not isinstance(name, str) or not name:
            continue
        out.append({
            "type": "function",
            "function": {
                "name": name,
                "description": tool.get("description") or "",
                "parameters": tool.get("input_schema") or {"type": "object"},
            },
        })
    return out


def _anthropic_tool_choice(choice):
    if not isinstance(choice, dict):
        return None
    kind = choice.get("type")
    if kind == "auto":
        return "auto"
    if kind == "any":
        return "required"
    if kind == "none":
        return "none"
    if kind == "tool" and choice.get("name"):
        return {"type": "function", "function": {"name": choice["name"]}}
    return None


def messages_request_to_openai(body: dict) -> dict:
    """Translate an Anthropic Messages request into the upstream's dialect.

    Refusals are explicit: `max_tokens` is required by Anthropic's spec and the
    upstream treats a missing one as "use the default", which would silently
    change the caller's answer length. Same for a message shape we cannot map -
    better a 400 naming the field than a request that quietly lost content.
    """
    if body.get("max_tokens") in (None, ""):
        raise IrError(400, "Request body is missing the max_tokens field")
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        raise IrError(400, "Request body is missing the messages field")

    out = []
    system = body.get("system")
    if system:
        text = _text_of(system)
        if text:
            out.append({"role": "system", "content": text})

    for msg in messages:
        if not isinstance(msg, dict):
            raise IrError(400, "Each message must be a JSON object")
        role = msg.get("role")
        content = msg.get("content")
        if role == "assistant":
            blocks = content if isinstance(content, list) else []
            text = _text_of(content) if not isinstance(content, list) else ""
            calls = []
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text":
                    text += block.get("text") or ""
                elif block.get("type") == "tool_use":
                    calls.append({
                        "id": block.get("id") or "",
                        "type": "function",
                        "function": {
                            "name": block.get("name") or "",
                            "arguments": json.dumps(block.get("input") or {},
                                                    ensure_ascii=False),
                        },
                    })
            entry = {"role": "assistant", "content": text}
            if calls:
                entry["tool_calls"] = calls
            out.append(entry)
        elif role == "user":
            blocks = content if isinstance(content, list) else None
            if blocks is None:
                out.append({"role": "user", "content": _text_of(content)})
                continue
            text_parts = []
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                kind = block.get("type")
                if kind == "tool_result":
                    # A tool result is its own role upstream, and it has to be
                    # emitted in order: the model expects the call's answer
                    # before the next user turn.
                    if text_parts:
                        out.append({"role": "user", "content": "".join(text_parts)})
                        text_parts = []
                    out.append({
                        "role": "tool",
                        "tool_call_id": block.get("tool_use_id") or "",
                        "content": _text_of(block.get("content")),
                    })
                elif kind == "text":
                    text_parts.append(block.get("text") or "")
                elif kind == "image":
                    raise IrError(400, "image content is not supported on this endpoint")
            if text_parts:
                out.append({"role": "user", "content": "".join(text_parts)})
        else:
            raise IrError(400, f"Unsupported message role: {role!r}")

    if not out:
        raise IrError(400, "Request body is missing the messages field")

    openai = {"messages": out}
    for src, dst in (("temperature", "temperature"), ("top_p", "top_p"),
                     ("stop_sequences", "stop")):
        if body.get(src) is not None:
            openai[dst] = body[src]
    openai["max_tokens"] = body["max_tokens"]
    tools = _anthropic_tools(body.get("tools"))
    if tools:
        openai["tools"] = tools
        choice = _anthropic_tool_choice(body.get("tool_choice"))
        if choice is not None:
            openai["tool_choice"] = choice
    return openai


def _responses_input_to_messages(body: dict) -> list:
    out = []
    instructions = body.get("instructions")
    if instructions:
        text = _text_of(instructions)
        if text:
            out.append({"role": "system", "content": text})
    raw = body.get("input")
    if isinstance(raw, str):
        if raw:
            out.append({"role": "user", "content": raw})
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, str):
                out.append({"role": "user", "content": item})
                continue
            if not isinstance(item, dict):
                raise IrError(400, "Each input item must be a JSON object")
            kind = item.get("type")
            if kind == "function_call_output":
                out.append({
                    "role": "tool",
                    "tool_call_id": item.get("call_id") or "",
                    "content": _text_of(item.get("output")),
                })
                continue
            role = item.get("role")
            if role not in ("user", "assistant", "system", "developer"):
                raise IrError(400, f"Unsupported input role: {role!r}")
            if role == "developer":
                role = "system"
            content = item.get("content")
            text = _text_of(content)
            entry = {"role": role, "content": text}
            calls = item.get("tool_calls")
            if isinstance(calls, list) and calls:
                entry["tool_calls"] = calls
            out.append(entry)
    return out


def _responses_tools(tools) -> list:
    if not isinstance(tools, list):
        return []
    out = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        # The Responses API puts the function fields at the top level; the
        # upstream wants them nested.
        name = tool.get("name")
        if not isinstance(name, str) or not name:
            continue
        out.append({
            "type": "function",
            "function": {
                "name": name,
                "description": tool.get("description") or "",
                "parameters": tool.get("parameters") or {"type": "object"},
            },
        })
    return out


def responses_request_to_openai(body: dict) -> dict:
    messages = _responses_input_to_messages_checked(body)
    openai = {"messages": messages}
    if body.get("max_output_tokens") is not None:
        openai["max_tokens"] = body["max_output_tokens"]
    for src, dst in (("temperature", "temperature"), ("top_p", "top_p")):
        if body.get(src) is not None:
            openai[dst] = body[src]
    tools = _responses_tools(body.get("tools"))
    if tools:
        openai["tools"] = tools
        choice = body.get("tool_choice")
        if isinstance(choice, str):
            openai["tool_choice"] = choice
        elif isinstance(choice, dict) and choice.get("name"):
            openai["tool_choice"] = {"type": "function",
                                     "function": {"name": choice["name"]}}
    return openai


def _responses_input_to_messages_checked(body: dict) -> list:
    messages = _responses_input_to_messages(body)
    if not messages:
        raise IrError(400, "Request body is missing the input field")
    return messages


def renderer_for(kind: str, model: str):
    if kind == "anthropic":
        return AnthropicRenderer(model)
    if kind == "responses":
        return ResponsesRenderer(model)
    return None
