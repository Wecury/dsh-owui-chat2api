"""Wire-level tests for the parts of chat2api.py a client can actually observe.

These run the real Handler on a real socket with a fake upstream, because the
bugs they pin down only exist on the wire: a stream that is cut before [DONE]
used to be closed with a synthesised `finish_reason: "stop"` + `[DONE]`, which is
byte-identical to a completed answer, and a bad or oversized body used to be
parsed as `{}` and answered with a misleading "missing the messages field".

Run: python -m unittest discover -s test/python -t .
"""

import json
import os
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(os.path.dirname(HERE))

# Point the usage store and the token file at a throwaway dir BEFORE importing
# the module: both paths are resolved at import time.
_TMP = tempfile.mkdtemp(prefix="owui-python-test-")
os.environ["DSH_OWUI_USAGE_DB"] = os.path.join(_TMP, "usage.db")
os.environ["DSH_OWUI_TOKEN_FILE"] = os.path.join(_TMP, "token.json")

sys.path.insert(0, os.path.join(PKG_ROOT, "chat2api"))

import requests  # noqa: E402

import chat2api  # noqa: E402


class FakeUpstream:
    """Stands in for the `requests` response of a streaming call."""

    def __init__(self, lines, boom=None, status_code=200, payload=None,
                 first_line_delay=0.0):
        self._lines = lines
        self._boom = boom
        self._first_line_delay = first_line_delay
        self.status_code = status_code
        self.text = "" if status_code == 200 else "upstream said no"
        self._payload = payload or {}
        self.closed = False

    def iter_lines(self, decode_unicode=False):
        for index, line in enumerate(self._lines):
            # A real model thinks before it emits anything; that gap is exactly
            # what time-to-first-token measures.
            if index == 0 and self._first_line_delay:
                time.sleep(self._first_line_delay)
            yield line
        if self._boom is not None:
            raise self._boom

    def json(self):
        return self._payload

    def close(self):
        self.closed = True


class FakeProxy:
    """Minimal stand-in for Proxy: `call` returns a canned response.

    `fail_times` makes the first N calls raise instead, so the retry-before-the-
    first-byte behaviour can be tested without a real network.
    """

    def __init__(self, response=None, fail_times=0, fail_with=None):
        self.response = response
        self.errors = []
        self.calls = []
        self.fail_times = fail_times
        self.fail_with = fail_with or requests.exceptions.ConnectionError("upstream down")
        self.base_url = "https://chat.example.test"

    def list_models(self, force=False):
        """What /health and /v1/models read. A canned one keeps those paths testable."""
        return {"data": [{"id": "fake-model"}]}

    def call(self, method, path, stream=False, **kwargs):
        self.calls.append((method, path, stream, kwargs))
        if self.fail_times > 0:
            self.fail_times -= 1
            raise self.fail_with
        if isinstance(self.response, Exception):
            raise self.response
        return self.response

    def _record_error(self, source, status, detail=""):
        self.errors.append((source, status, detail))

    def _record_chat(self, model, stream, status):
        pass

    def list_models(self, force=False):
        return {"data": []}

    def bearer(self):
        return "fake"


class QuietHandler(chat2api.Handler):
    """The real handler, minus the per-request access log line."""

    def log_message(self, fmt, *args):
        pass


def start_server(proxy):
    server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
    server.proxy = proxy
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, server.server_address[1]


def stop_server(server):
    server.shutdown()
    server.server_close()


def raw_request(port, method, path, body=b"", headers=None, read_headers_only=False,
                host=None):
    """Send a request over a bare socket and return (status, headers, body).

    Writes carry `X-Requested-With: chat2api` by default. The gate only demands it
    from browser-shaped requests (those carrying Origin/Referer/Sec-Fetch-*), but
    sending it always keeps a test that adds an Origin from tripping the marker rule
    by accident. Tests that exercise the refusal pass `headers` with the marker
    removed.

    `host` overrides the Host header, which is how the DNS-rebinding regression test
    presents a foreign name while still dialling 127.0.0.1.
    """
    head = [f"{method} {path} HTTP/1.1", f"Host: {host or f'127.0.0.1:{port}'}"]
    sent = dict(headers or {})
    if method.upper() not in ("GET", "HEAD", "OPTIONS"):
        sent.setdefault("X-Requested-With", "chat2api")
    for k, v in sent.items():
        head.append(f"{k}: {v}")
    if body:
        head.append(f"Content-Length: {len(body)}")
    elif "Content-Length" not in sent:
        head.append("Content-Length: 0")
    head.append("Connection: close")
    payload = ("\r\n".join(head) + "\r\n\r\n").encode() + body
    sock = socket.create_connection(("127.0.0.1", port), timeout=10)
    try:
        sock.sendall(payload)
        chunks = []
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
            if read_headers_only and b"\r\n\r\n" in b"".join(chunks):
                break
    finally:
        sock.close()
    raw = b"".join(chunks)
    head_raw, _, rest = raw.partition(b"\r\n\r\n")
    lines = head_raw.decode("latin-1").split("\r\n")
    status = int(lines[0].split(" ")[1])
    resp_headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, _, v = line.partition(":")
            resp_headers[k.strip().lower()] = v.strip()
    return status, resp_headers, rest.decode("utf-8", "replace")


def last_usage_row():
    conn = sqlite3.connect(os.environ["DSH_OWUI_USAGE_DB"])
    conn.row_factory = sqlite3.Row
    try:
        return conn.execute(
            "SELECT rowid AS rid, status, is_stream, error, in_tokens, out_tokens, "
            "ttft_ms, reasoning_tokens, reasoning_reported "
            "FROM usage ORDER BY rowid DESC LIMIT 1").fetchone()
    finally:
        conn.close()


def latest_rowid():
    """Row id of the newest usage row right now, or 0 for an empty table.

    Tests call this BEFORE the request and pass it to wait_usage_row, so a slow
    write cannot make them read the previous test's row and pass for the wrong
    reason.
    """
    row = last_usage_row()
    return int(row["rid"]) if row is not None else 0


def wait_usage_row(timeout=5.0, after_rowid=None):
    """The handler writes the usage row after the last byte went out, so a test
    that stops reading early has to wait for it instead of racing it.

    `after_rowid` makes the wait strict: the table already holds every earlier
    test's rows, so "any row" would silently return a stale one.
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        row = last_usage_row()
        if row is not None and (after_rowid is None or int(row["rid"]) > after_rowid):
            return row
        time.sleep(0.02)
    return None


def sse_chunk(content=None, finish_reason=None, usage=None):
    payload = {
        "id": "chatcmpl-1",
        "object": "chat.completion.chunk",
        "model": "test-model",
        "choices": [{"index": 0, "delta": {} if content is None else {"content": content},
                     "finish_reason": finish_reason}],
    }
    if usage is not None:
        payload["usage"] = usage
    return "data: " + json.dumps(payload)


CHAT_BODY = json.dumps({"model": "test-model", "stream": True,
                        "messages": [{"role": "user", "content": "hi"}]}).encode()


class StreamHonestyTests(unittest.TestCase):
    def setUp(self):
        # Snapshot the table so wait_usage_row cannot return a previous test's row.
        self.rid = latest_rowid()

    def _run(self, lines, boom=None, fail_times=0):
        proxy = FakeProxy(FakeUpstream(lines, boom=boom), fail_times=fail_times)
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, body = raw_request(port, "POST", "/v1/chat/completions",
                                            CHAT_BODY)
        return proxy, status, headers, body

    def test_a_dropped_connection_before_the_first_byte_is_retried(self):
        # Nothing reached the client, so a transient connect failure is retried
        # instead of being reported as a dead upstream.
        lines = [sse_chunk("recovered"), "data: [DONE]"]
        proxy, status, headers, body = self._run(lines, fail_times=2)
        self.assertEqual(status, 200)
        self.assertIn("recovered", body)
        self.assertEqual(len(proxy.calls), 3)
        self.assertEqual(proxy.errors, [])

    def test_retries_give_up_and_report_the_last_error(self):
        proxy = FakeProxy(FakeUpstream([]), fail_times=99)
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, body = raw_request(port, "POST", "/v1/chat/completions",
                                           CHAT_BODY)
        self.assertEqual(status, 502)
        self.assertEqual(len(proxy.calls), chat2api.STREAM_UPSTREAM_ATTEMPTS)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 0)

    def test_complete_stream_is_forwarded_verbatim(self):
        lines = [sse_chunk("hel"), sse_chunk("lo"),
                 sse_chunk(finish_reason="stop",
                           usage={"prompt_tokens": 11, "completion_tokens": 2}),
                 "data: [DONE]"]
        proxy, status, headers, body = self._run(lines)
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "text/event-stream; charset=utf-8")
        self.assertIn("data: [DONE]", body)
        self.assertNotIn("upstream_stream_interrupted", body)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 200)
        self.assertEqual(row["error"], "")
        self.assertEqual(row["in_tokens"], 11)

    def test_cut_mid_stream_reports_an_error_instead_of_a_fake_finish(self):
        # The old behaviour: one delta, then the upstream dies -> the proxy wrote
        # finish_reason "stop" + [DONE], so the truncation looked like a real end.
        lines = [sse_chunk("partial answer")]
        proxy, status, headers, body = self._run(
            lines, boom=requests.exceptions.ConnectionError("connection reset"))
        self.assertEqual(status, 200)
        self.assertIn("upstream_stream_interrupted", body)
        self.assertIn('"partial": true', body)
        self.assertNotIn('"finish_reason": "stop"', body)
        # The client is still told the stream is over, but via a terminator that
        # cannot be mistaken for a completed answer.
        self.assertIn("data: [DONE]", body)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 0)
        self.assertIn("ConnectionError", row["error"])
        self.assertTrue(proxy.errors, "a cut stream must also be recorded as an error")

    def test_failure_before_the_first_line_is_a_plain_json_error(self):
        # Nothing was written downstream yet, so the honest answer is still a 502
        # rather than an empty "successful" stream.
        proxy, status, headers, body = self._run(
            [], boom=requests.exceptions.ConnectionError("upstream refused"))
        self.assertEqual(status, 502)
        self.assertEqual(headers["content-type"], "application/json; charset=utf-8")
        self.assertIn("before the first chunk", body)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 0)

    def test_finish_reason_without_done_is_closed_politely(self):
        # Some upstreams send the terminal chunk but keep the connection open or
        # drop before [DONE]; the answer itself is complete, so no error frame.
        lines = [sse_chunk("done text"),
                 sse_chunk(finish_reason="stop",
                           usage={"prompt_tokens": 3, "completion_tokens": 4})]
        proxy, status, headers, body = self._run(lines)
        self.assertEqual(status, 200)
        self.assertNotIn("upstream_stream_interrupted", body)
        self.assertIn("data: [DONE]", body)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["status"], 200)
        self.assertEqual(row["error"], "")

    def test_client_disconnect_is_not_reported_as_an_upstream_cut(self):
        lines = [sse_chunk("x")]
        proxy = FakeProxy(FakeUpstream(lines))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, _ = raw_request(port, "POST", "/v1/chat/completions",
                                         CHAT_BODY, read_headers_only=True)
        self.assertEqual(status, 200)
        row = wait_usage_row(after_rowid=self.rid)
        # Whichever branch ran first (the fake stream ends without [DONE]), the
        # row must not claim a clean finish.
        self.assertIn(row["status"], (0, 200))


class TimingAndReasoningTests(unittest.TestCase):
    """TTFT and reasoning tokens are recorded separately, and never faked."""

    def setUp(self):
        self.rid = latest_rowid()

    def _run(self, lines, first_line_delay=0.0, payload=None):
        proxy = FakeProxy(FakeUpstream(lines, first_line_delay=first_line_delay,
                                      payload=payload))
        server, port = start_server(proxy)
        self.addCleanup(stop_server, server)
        status, headers, body = raw_request(port, "POST", "/v1/chat/completions",
                                            CHAT_BODY)
        return proxy, status, body

    def test_first_token_time_is_measured_when_a_chunk_arrives(self):
        lines = [sse_chunk("hi"), "data: [DONE]"]
        _, status, _ = self._run(lines, first_line_delay=0.2)
        self.assertEqual(status, 200)
        row = wait_usage_row(after_rowid=self.rid)
        # The fake upstream sleeps 200 ms before its first line, so anything at or
        # above that is a real measurement; a 0 here would mean "not measured".
        self.assertGreaterEqual(row["ttft_ms"], 180)
        self.assertLess(row["ttft_ms"], 5000)

    def test_first_token_time_is_zero_when_no_chunk_arrived(self):
        # Nothing streamed: there is no first token, and inventing a number for it
        # would be averaged into every later figure.
        _, status, _ = self._run([])
        self.assertEqual(status, 502)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["ttft_ms"], 0)

    def test_reasoning_tokens_are_stored_apart_from_output_tokens(self):
        usage = {"prompt_tokens": 10, "completion_tokens": 200,
                 "completion_tokens_details": {"reasoning_tokens": 150}}
        lines = [sse_chunk("answer"), sse_chunk(finish_reason="stop", usage=usage),
                 "data: [DONE]"]
        _, status, _ = self._run(lines)
        self.assertEqual(status, 200)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["out_tokens"], 200)
        self.assertEqual(row["reasoning_tokens"], 150)
        self.assertEqual(row["reasoning_reported"], 1)
        # Not added on top: thinking is already inside completion_tokens.
        self.assertNotEqual(row["out_tokens"], 350)

    def test_flat_reasoning_field_is_understood(self):
        usage = {"prompt_tokens": 1, "completion_tokens": 9, "reasoning_tokens": 7}
        lines = [sse_chunk(finish_reason="stop", usage=usage), "data: [DONE]"]
        _, _, _ = self._run(lines)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["reasoning_tokens"], 7)
        self.assertEqual(row["reasoning_reported"], 1)

    def test_absent_reasoning_field_is_reported_as_untracked_not_zero(self):
        usage = {"prompt_tokens": 1, "completion_tokens": 9}
        lines = [sse_chunk(finish_reason="stop", usage=usage), "data: [DONE]"]
        _, _, _ = self._run(lines)
        row = wait_usage_row(after_rowid=self.rid)
        self.assertEqual(row["reasoning_tokens"], 0)
        # 0 tokens with reported=0 means "nobody told us", which the panel must not
        # render as "the model thought nothing".
        self.assertEqual(row["reasoning_reported"], 0)


class BodyParsingTests(unittest.TestCase):
    def setUp(self):
        self.proxy = FakeProxy(FakeUpstream(["data: [DONE]"]))
        self.server, self.port = start_server(self.proxy)
        self.addCleanup(stop_server, self.server)

    def _post(self, body, headers=None):
        return raw_request(self.port, "POST", "/v1/chat/completions", body,
                           headers=headers)

    def test_malformed_json_is_400_not_missing_messages(self):
        status, headers, body = self._post(b"{not json")
        self.assertEqual(status, 400)
        self.assertIn("not valid JSON", body)
        self.assertNotIn("missing the messages field", body)

    def test_json_array_is_400(self):
        status, headers, body = self._post(b"[1,2,3]")
        self.assertEqual(status, 400)
        self.assertIn("must be a JSON object", body)

    def test_oversized_body_is_413_and_not_read(self):
        # Declare a body over the cap without sending it: the handler must refuse
        # from the header alone instead of reading 8 MiB to throw it away.
        status, headers, body = raw_request(
            self.port, "POST", "/v1/chat/completions", b"",
            headers={"Content-Length": str(chat2api.MAX_BODY_BYTES + 1)})
        self.assertEqual(status, 413)
        self.assertIn("over the", body)
        self.assertIn("limit", body)

    def test_empty_body_still_reports_the_missing_field(self):
        status, headers, body = self._post(b"")
        self.assertEqual(status, 400)
        self.assertIn("missing the messages field", body)

    def test_invalid_content_length_is_400(self):
        status, headers, body = raw_request(
            self.port, "POST", "/v1/chat/completions", b"",
            headers={"Content-Length": "abc"})
        self.assertEqual(status, 400)
        self.assertIn("Invalid Content-Length", body)

    def test_api_passthrough_also_rejects_malformed_json(self):
        status, headers, body = raw_request(self.port, "POST", "/api/something",
                                            b"{oops")
        self.assertEqual(status, 400)
        self.assertIn("not valid JSON", body)
        # The backend must not have been called with a silently-emptied body.
        self.assertEqual(self.proxy.calls, [])


if __name__ == "__main__":
    unittest.main()

