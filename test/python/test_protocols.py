"""Wire-level tests for the two extra entry points (/v1/messages, /v1/responses).

The point of these tests is not that the JSON looks plausible - it is that the
honesty rules already pinned for /v1/chat/completions survive the translation:
a cut stream must still be an error in the client's own vocabulary, a failure
before the first chunk must still be a plain JSON error in that vocabulary, and
usage must still be recorded once with the right status.

Run: python -m unittest discover -s test/python -t .
"""

import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(PKG_ROOT, "chat2api"))

# The shared fakes and the raw-socket helpers live in the sibling test module.
# Import it under the name `discover` already gave it: importing the file a second
# time under a different name would re-run its module body, which points
# DSH_OWUI_USAGE_DB at a *second* empty temp dir while the already-imported
# owui_usage keeps writing to the first - and every read then fails with
# "no such table: usage".
try:
    from test.python.test_proxy_http import (FakeProxy, FakeUpstream,  # noqa: E402
                                             latest_rowid, raw_request,
                                             sse_chunk, start_server,
                                             stop_server, wait_usage_row)
except ImportError:  # running this file directly, not through discover
    sys.path.insert(0, HERE)
    from test_proxy_http import (FakeProxy, FakeUpstream, latest_rowid,  # noqa: E402
                                 raw_request, sse_chunk, start_server,
                                 stop_server, wait_usage_row)

import owui_ir  # noqa: E402


MESSAGES_BODY = json.dumps({
    "model": "test-model",
    "max_tokens": 64,
    "stream": True,
    "messages": [{"role": "user", "content": "hi"}],
}).encode()

RESPONSES_BODY = json.dumps({
    "model": "test-model",
    "stream": True,
    "input": "hi",
}).encode()


def _events(body):
    """Parse an SSE body into [(event_name, data_dict_or_None), ...]."""
    out = []
    for block in body.split("\n\n"):
        block = block.strip()
        if not block:
            continue
        name = None
        data = None
        for line in block.split("\n"):
            if line.startswith("event:"):
                name = line[len("event:"):].strip()
            elif line.startswith("data:"):
                raw = line[len("data:"):].strip()
                try:
                    data = json.loads(raw)
                except Exception:
                    data = raw
        out.append((name, data))
    return out


class AnthropicStreamTests(unittest.TestCase):
    def setUp(self):
        self.rid = latest_rowid()

    def _run(self, lines, boom=None, body=MESSAGES_BODY):
        proxy = FakeProxy(FakeUpstream(lines, boom=boom))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, text = raw_request(port, "POST", "/v1/messages", body)
        return proxy, status, headers, text

    def test_a_complete_answer_opens_and_closes_one_text_block(self):
        lines = [sse_chunk("hel"), sse_chunk("lo"),
                 sse_chunk(finish_reason="stop",
                           usage={"prompt_tokens": 11, "completion_tokens": 2}),
                 "data: [DONE]"]
        proxy, status, headers, text = self._run(lines)
        self.assertEqual(status, 200)
        self.assertIn("text/event-stream", headers.get("content-type", ""))
        events = _events(text)
        names = [n for n, _ in events]
        self.assertEqual(names[0], "message_start")
        self.assertEqual(names[-1], "message_stop")
        self.assertIn("content_block_start", names)
        self.assertIn("content_block_stop", names)
        # Exactly one text block, opened once and closed once.
        self.assertEqual(names.count("content_block_start"), 1)
        self.assertEqual(names.count("content_block_stop"), 1)
        # The upstream's own dialect must never reach the client.
        self.assertNotIn("data: [DONE]", text)
        self.assertNotIn('"object": "chat.completion.chunk"', text)
        deltas = [d for n, d in events if n == "content_block_delta"]
        self.assertEqual([d["delta"]["text"] for d in deltas], ["hel", "lo"])
        stop = [d for n, d in events if n == "message_delta"][0]
        self.assertEqual(stop["delta"]["stop_reason"], "end_turn")
        self.assertEqual(stop["usage"], {"input_tokens": 11, "output_tokens": 2})
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 200)
        self.assertEqual(row["in_tokens"], 11)

    def test_a_cut_stream_is_an_error_event_not_a_message_stop(self):
        # The same bug as the OpenAI path, in Anthropic's vocabulary: a cut must
        # not end with message_stop, because that is what a finished answer looks
        # like and the client would show a truncated reply as complete.
        lines = [sse_chunk("half")]
        proxy, status, headers, text = self._run(
            lines, boom=RuntimeError("upstream died"))
        self.assertEqual(status, 200)
        events = _events(text)
        names = [n for n, _ in events]
        self.assertIn("error", names)
        self.assertNotIn("message_stop", names)
        self.assertNotIn("message_delta", names)
        err = [d for n, d in events if n == "error"][0]
        self.assertEqual(err["type"], "error")
        self.assertIn("interrupted", err["error"]["message"])
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 0)
        self.assertNotEqual(row["error"], "")

    def test_a_failure_before_the_first_chunk_is_a_json_error(self):
        # Nothing was written, so the client can still get a real status code -
        # and it must be Anthropic's envelope, or the SDK reports a parse error
        # instead of the reason.
        proxy, status, headers, text = self._run(
            [], boom=RuntimeError("connect refused"))
        self.assertEqual(status, 502)
        payload = json.loads(text)
        self.assertEqual(payload["type"], "error")
        self.assertIn("error", payload)
        self.assertEqual(payload["error"]["type"], "api_error")

    def test_thinking_arrives_as_its_own_block(self):
        reasoning = json.dumps({
            "choices": [{"index": 0, "delta": {"reasoning_content": "hmm"},
                         "finish_reason": None}],
        })
        lines = ["data: " + reasoning, sse_chunk("done", finish_reason="stop"),
                 "data: [DONE]"]
        proxy, status, headers, text = self._run(lines)
        events = _events(text)
        starts = [d for n, d in events if n == "content_block_start"]
        kinds = [s["content_block"]["type"] for s in starts]
        self.assertEqual(kinds, ["thinking", "text"])
        thinking = [d for n, d in events
                    if n == "content_block_delta"
                    and d["delta"]["type"] == "thinking_delta"]
        self.assertEqual([d["delta"]["thinking"] for d in thinking], ["hmm"])

    def test_missing_max_tokens_is_refused_in_the_anthropic_envelope(self):
        body = json.dumps({"model": "test-model", "messages": [
            {"role": "user", "content": "hi"}]}).encode()
        proxy = FakeProxy(FakeUpstream([]))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, text = raw_request(port, "POST", "/v1/messages", body)
        self.assertEqual(status, 400)
        payload = json.loads(text)
        self.assertEqual(payload["type"], "error")
        self.assertIn("max_tokens", payload["error"]["message"])
        self.assertEqual(proxy.calls, [])

    def test_a_non_streamed_answer_is_a_message_object(self):
        payload = {
            "id": "chatcmpl-1",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "hello"}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 1},
        }
        body = json.dumps({"model": "test-model", "max_tokens": 64,
                           "messages": [{"role": "user", "content": "hi"}]}).encode()
        proxy = FakeProxy(FakeUpstream([], payload=payload))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, text = raw_request(port, "POST", "/v1/messages", body)
        self.assertEqual(status, 200)
        obj = json.loads(text)
        self.assertEqual(obj["type"], "message")
        self.assertEqual(obj["role"], "assistant")
        self.assertEqual(obj["content"][0]["text"], "hello")
        self.assertEqual(obj["stop_reason"], "end_turn")
        self.assertEqual(obj["usage"], {"input_tokens": 5, "output_tokens": 1})


class ResponsesStreamTests(unittest.TestCase):
    def setUp(self):
        self.rid = latest_rowid()

    def _run(self, lines, boom=None, body=RESPONSES_BODY):
        proxy = FakeProxy(FakeUpstream(lines, boom=boom))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, text = raw_request(port, "POST", "/v1/responses", body)
        return proxy, status, headers, text

    def test_a_complete_answer_ends_with_response_completed(self):
        lines = [sse_chunk("hi"),
                 sse_chunk(finish_reason="stop",
                           usage={"prompt_tokens": 7, "completion_tokens": 1}),
                 "data: [DONE]"]
        proxy, status, headers, text = self._run(lines)
        self.assertEqual(status, 200)
        events = _events(text)
        names = [n for n, _ in events]
        self.assertEqual(names[0], "response.created")
        self.assertEqual(names[-1], "response.completed")
        self.assertNotIn("data: [DONE]", text)
        deltas = [d for n, d in events if n == "response.output_text.delta"]
        self.assertEqual([d["delta"] for d in deltas], ["hi"])
        final = [d for n, d in events if n == "response.completed"][0]
        self.assertEqual(final["response"]["status"], "completed")
        self.assertEqual(final["response"]["usage"]["input_tokens"], 7)
        self.assertEqual(
            final["response"]["output"][0]["content"][0]["text"], "hi")

    def test_a_cut_stream_is_response_failed_not_completed(self):
        lines = [sse_chunk("half")]
        proxy, status, headers, text = self._run(
            lines, boom=RuntimeError("upstream died"))
        events = _events(text)
        names = [n for n, _ in events]
        self.assertIn("response.failed", names)
        self.assertNotIn("response.completed", names)
        failed = [d for n, d in events if n == "response.failed"][0]
        self.assertEqual(failed["response"]["status"], "failed")
        self.assertEqual(failed["response"]["error"]["code"],
                         "upstream_stream_interrupted")
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 0)

    def test_a_failure_before_the_first_chunk_is_a_json_error(self):
        proxy, status, headers, text = self._run([], boom=RuntimeError("nope"))
        self.assertEqual(status, 502)
        payload = json.loads(text)
        self.assertEqual(payload["error"]["code"], "chat2api_error")

    def test_missing_input_is_refused(self):
        body = json.dumps({"model": "test-model", "stream": True}).encode()
        proxy = FakeProxy(FakeUpstream([]))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, text = raw_request(port, "POST", "/v1/responses", body)
        self.assertEqual(status, 400)
        self.assertIn("input", json.loads(text)["error"]["message"])
        self.assertEqual(proxy.calls, [])

    def test_a_non_streamed_answer_is_a_response_object(self):
        payload = {
            "id": "chatcmpl-1",
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "hello"}}],
            "usage": {"prompt_tokens": 5, "completion_tokens": 1},
        }
        body = json.dumps({"model": "test-model", "input": "hi"}).encode()
        proxy = FakeProxy(FakeUpstream([], payload=payload))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, text = raw_request(port, "POST", "/v1/responses", body)
        self.assertEqual(status, 200)
        obj = json.loads(text)
        self.assertEqual(obj["object"], "response")
        self.assertEqual(obj["status"], "completed")
        self.assertEqual(obj["output"][0]["content"][0]["text"], "hello")


class RequestTranslationTests(unittest.TestCase):
    """The request half: what actually gets sent upstream."""

    def test_anthropic_messages_become_openai_messages(self):
        out = owui_ir.messages_request_to_openai({
            "model": "m",
            "max_tokens": 32,
            "system": "be brief",
            "temperature": 0.2,
            "messages": [{"role": "user", "content": "hi"}],
        })
        self.assertEqual(out["messages"][0],
                         {"role": "system", "content": "be brief"})
        self.assertEqual(out["messages"][1], {"role": "user", "content": "hi"})
        self.assertEqual(out["max_tokens"], 32)
        self.assertEqual(out["temperature"], 0.2)

    def test_a_tool_result_becomes_its_own_tool_message_in_order(self):
        out = owui_ir.messages_request_to_openai({
            "model": "m",
            "max_tokens": 32,
            "messages": [
                {"role": "user", "content": "weather?"},
                {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "t1", "name": "get_weather",
                     "input": {"city": "X"}}]},
                {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "t1",
                     "content": "sunny"}]},
            ],
        })
        roles = [m["role"] for m in out["messages"]]
        self.assertEqual(roles, ["user", "assistant", "tool"])
        self.assertEqual(out["messages"][1]["tool_calls"][0]["id"], "t1")
        self.assertEqual(out["messages"][1]["tool_calls"][0]["function"]["name"],
                         "get_weather")
        self.assertEqual(out["messages"][2]["tool_call_id"], "t1")
        self.assertEqual(out["messages"][2]["content"], "sunny")

    def test_anthropic_tools_are_renamed_to_the_openai_shape(self):
        out = owui_ir.messages_request_to_openai({
            "model": "m",
            "max_tokens": 32,
            "messages": [{"role": "user", "content": "hi"}],
            "tools": [{"name": "get_weather", "description": "d",
                       "input_schema": {"type": "object"}}],
            "tool_choice": {"type": "any"},
        })
        self.assertEqual(out["tools"][0]["function"]["name"], "get_weather")
        self.assertEqual(out["tools"][0]["function"]["parameters"],
                         {"type": "object"})
        self.assertEqual(out["tool_choice"], "required")

    def test_images_are_refused_rather_than_silently_dropped(self):
        with self.assertRaises(owui_ir.IrError) as ctx:
            owui_ir.messages_request_to_openai({
                "model": "m",
                "max_tokens": 32,
                "messages": [{"role": "user", "content": [
                    {"type": "image", "source": {}}]}],
            })
        self.assertEqual(ctx.exception.code, 400)
        self.assertIn("image", ctx.exception.message)

    def test_responses_input_string_becomes_one_user_message(self):
        out = owui_ir.responses_request_to_openai(
            {"model": "m", "input": "hi", "instructions": "be brief"})
        self.assertEqual(out["messages"],
                         [{"role": "system", "content": "be brief"},
                          {"role": "user", "content": "hi"}])

    def test_responses_function_call_output_becomes_a_tool_message(self):
        out = owui_ir.responses_request_to_openai({
            "model": "m",
            "input": [
                {"type": "function_call_output", "call_id": "c1", "output": "42"},
            ],
        })
        self.assertEqual(out["messages"][0]["role"], "tool")
        self.assertEqual(out["messages"][0]["tool_call_id"], "c1")
        self.assertEqual(out["messages"][0]["content"], "42")

    def test_responses_tools_are_nested_for_the_upstream(self):
        out = owui_ir.responses_request_to_openai({
            "model": "m",
            "input": "hi",
            "tools": [{"type": "function", "name": "f", "description": "d",
                       "parameters": {"type": "object"}}],
        })
        self.assertEqual(out["tools"][0]["function"]["name"], "f")


class OpenAiPassthroughStillWorksTests(unittest.TestCase):
    """The refactor must not have changed the original endpoint's bytes."""

    def test_the_openai_stream_is_still_verbatim(self):
        lines = [sse_chunk("hi"), sse_chunk(finish_reason="stop"), "data: [DONE]"]
        proxy = FakeProxy(FakeUpstream(lines))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        body = json.dumps({"model": "test-model", "stream": True, "messages": [
            {"role": "user", "content": "hi"}]}).encode()
        status, headers, text = raw_request(port, "POST", "/v1/chat/completions",
                                            body)
        self.assertEqual(status, 200)
        # Verbatim means the upstream's own chunk JSON is in the answer.
        self.assertIn('"chat.completion.chunk"', text)
        self.assertIn("data: [DONE]", text)


if __name__ == "__main__":
    unittest.main()
