"""The inbound gate: what it refuses, and what it must keep letting through.

These are unit tests against the pure functions plus a few live-socket cases that
prove the gate is actually wired into the handler. The live cases matter: the pure
functions being right says nothing about whether do_GET/do_POST call them.
"""

import os
import socket
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
# The chat2api DIRECTORY goes on the path before anything else is imported, so that
# `import chat2api` resolves to chat2api.py rather than to the package of the same
# name one level up. test_protocols.py does the same, and for the same reason.
sys.path.insert(0, os.path.join(ROOT, "chat2api"))

try:
    from test.python.test_proxy_http import (FakeProxy, raw_request, start_server,
                                             stop_server)
except ImportError:  # running this file directly, not through discover
    sys.path.insert(0, HERE)
    from test_proxy_http import (FakeProxy, raw_request, start_server, stop_server)

import owui_guard as G  # noqa: E402


OWN = {"http://127.0.0.1:8000"}


class OriginGateTests(unittest.TestCase):
    def test_a_same_origin_page_is_allowed(self):
        ok, reason = G.check_origin({"Origin": "http://127.0.0.1:8000"}, OWN)
        self.assertTrue(ok)
        self.assertEqual(reason, "")

    def test_another_site_is_refused(self):
        ok, reason = G.check_origin({"Origin": "http://evil.example"}, OWN)
        self.assertFalse(ok)
        self.assertIn("evil.example", reason)

    def test_the_same_host_on_another_port_is_a_different_origin(self):
        ok, _ = G.check_origin({"Origin": "http://127.0.0.1:9000"}, OWN)
        self.assertFalse(ok)

    def test_origin_null_is_refused_not_ignored(self):
        # A sandboxed iframe and a file:// document both send this. It names no host,
        # so it can never match ours - treating it as "absent" would let them in.
        ok, reason = G.check_origin({"Origin": "null"}, OWN)
        self.assertFalse(ok)
        self.assertIn("unusable Origin", reason)

    def test_cross_site_marker_is_refused_even_without_an_origin(self):
        ok, reason = G.check_origin({"Sec-Fetch-Site": "cross-site"}, OWN)
        self.assertFalse(ok)
        self.assertIn("cross-site", reason)

    def test_same_origin_marker_is_allowed(self):
        ok, _ = G.check_origin({"Sec-Fetch-Site": "same-origin",
                                "Origin": "http://127.0.0.1:8000"}, OWN)
        self.assertTrue(ok)

    def test_a_foreign_referer_is_refused(self):
        ok, reason = G.check_origin({"Referer": "http://evil.example/x"}, OWN)
        self.assertFalse(ok)
        self.assertIn("evil.example", reason)

    def test_our_own_referer_is_allowed(self):
        ok, _ = G.check_origin({"Referer": "http://127.0.0.1:8000/dashboard"}, OWN)
        self.assertTrue(ok)

    def test_a_request_with_no_browser_headers_is_allowed(self):
        # curl, the DSH plugin's own calls and these tests look like this. None of
        # them can be made to carry a user's credentials, so there is nothing to
        # protect against by refusing them.
        ok, reason = G.check_origin({}, OWN)
        self.assertTrue(ok)
        self.assertEqual(reason, "")


class AuthGateTests(unittest.TestCase):
    def test_no_key_configured_allows_everything(self):
        ok, _ = G.check_auth({}, "")
        self.assertTrue(ok)

    def test_a_configured_key_is_required(self):
        ok, reason = G.check_auth({}, "secret")
        self.assertFalse(ok)
        self.assertIn("missing", reason)

    def test_the_right_key_is_accepted_with_a_bearer_prefix(self):
        ok, _ = G.check_auth({"Authorization": "Bearer secret"}, "secret")
        self.assertTrue(ok)

    def test_the_key_works_without_the_prefix_too(self):
        ok, _ = G.check_auth({"Authorization": "secret"}, "secret")
        self.assertTrue(ok)

    def test_the_wrong_key_is_refused(self):
        ok, reason = G.check_auth({"Authorization": "Bearer wrong"}, "secret")
        self.assertFalse(ok)
        self.assertIn("wrong", reason)


class WriteMarkerTests(unittest.TestCase):
    def test_a_get_needs_no_marker(self):
        ok, code, _ = G.check_request("GET", "/v1/usage", {}, own_hosts=OWN)
        self.assertTrue(ok)
        self.assertEqual(code, 200)

    def test_a_browser_post_without_the_marker_is_refused(self):
        # Origin is what a page always sends on a write; the marker is the second
        # door that a cross-origin "simple" request cannot open.
        ok, code, reason = G.check_request("POST", "/v1/chat/completions",
                                           {"Origin": "http://127.0.0.1:8000"},
                                           own_hosts=OWN)
        self.assertFalse(ok)
        self.assertEqual(code, 403)
        self.assertIn("X-Requested-With", reason)

    def test_a_browser_post_with_the_marker_is_allowed(self):
        ok, _, _ = G.check_request("POST", "/v1/chat/completions",
                                   {"Origin": "http://127.0.0.1:8000",
                                    "X-Requested-With": "chat2api"}, own_hosts=OWN)
        self.assertTrue(ok)

    def test_a_referer_alone_marks_the_request_as_a_browser(self):
        ok, code, _ = G.check_request("POST", "/v1/chat/completions",
                                      {"Referer": "http://127.0.0.1:8000/dashboard"},
                                      own_hosts=OWN)
        self.assertFalse(ok)
        self.assertEqual(code, 403)

    def test_a_non_browser_post_needs_no_marker(self):
        # curl, the DSH plugin's server-side calls and ordinary OpenAI-compatible
        # clients look like this. They are the documented callers, no page can make
        # one send a write on its behalf, and requiring a browser-only header of
        # them would break every real client for no gain.
        ok, code, _ = G.check_request("POST", "/v1/chat/completions", {},
                                      own_hosts=OWN)
        self.assertTrue(ok)
        self.assertEqual(code, 200)

    def test_fetch_metadata_alone_is_not_browser_provenance(self):
        # An application that embeds a browser engine - the DSH host does - sends
        # Sec-Fetch-* without being a page, and without an Origin. Requiring the
        # marker of it locked the host out of its own proxy.
        ok, code, _ = G.check_request("POST", "/v1/chat/completions",
                                      {"Sec-Fetch-Site": "same-origin",
                                       "Sec-Fetch-Mode": "cors"},
                                      own_hosts=OWN)
        self.assertTrue(ok)
        self.assertEqual(code, 200)

    def test_origin_is_checked_before_the_key(self):
        # Answering "wrong key" to a request that should never have arrived would tell
        # a hostile page that a key exists.
        ok, code, _ = G.check_request("POST", "/v1/chat/completions",
                                      {"Origin": "http://evil.example"},
                                      own_hosts=OWN, api_key="secret")
        self.assertFalse(ok)
        self.assertEqual(code, 403)

    def test_a_wrong_key_is_401_not_403(self):
        ok, code, _ = G.check_request("GET", "/v1/usage", {"Authorization": "Bearer nope"},
                                      own_hosts=OWN, api_key="secret")
        self.assertFalse(ok)
        self.assertEqual(code, 401)


class OriginSetTests(unittest.TestCase):
    def test_a_loopback_bind_covers_the_usual_names(self):
        got = G.origins_for_request("127.0.0.1", 8000)
        self.assertIn("http://127.0.0.1:8000", got)
        self.assertIn("http://localhost:8000", got)
        self.assertIn("http://[::1]:8000", got)
        self.assertNotIn("http://evil.example", got)

    def test_a_wildcard_bind_still_compares_against_loopback_names(self):
        # No browser sends "http://0.0.0.0" as an Origin, so the set must not be
        # built from the bind address literally or every same-origin call would fail.
        got = G.origins_for_request("0.0.0.0", 8000)
        self.assertIn("http://127.0.0.1:8000", got)
        self.assertIn("http://localhost:8000", got)

    def test_the_origin_set_ignores_dns_rebinding(self):
        # The attack: a page on rebind.example points its name at 127.0.0.1 and dials
        # the proxy with `Host: rebind.example:8000` and a matching Origin. If the
        # Host header counted as evidence, its own origin would be allow-listed and
        # the page would read past the gate. The bind address is the only input the
        # caller cannot choose, so the set must not contain the rebound name.
        got = G.origins_for_request("127.0.0.1", 8000)
        self.assertNotIn("http://rebind.example:8000", got)
        self.assertNotIn("http://evil.example:8000", got)

    def test_the_whole_127_block_is_loopback(self):
        self.assertTrue(G.is_loopback("127.0.0.2"))
        self.assertTrue(G.is_loopback("127.1.2.3"))
        self.assertTrue(G.is_loopback("localhost"))
        self.assertTrue(G.is_loopback("::1"))
        self.assertFalse(G.is_loopback("192.168.0.10"))
        self.assertFalse(G.is_loopback("0.0.0.0"))
        self.assertFalse(G.is_loopback("example.com"))


class LiveGateTests(unittest.TestCase):
    """The gate must be wired into the handler, not merely available to it."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self._env = {}
        for key, name in (("DSH_OWUI_USAGE_DB", "usage.db"),
                          ("DSH_OWUI_TOKEN_FILE", "token.json")):
            self._env[key] = os.environ.get(key)
            os.environ[key] = os.path.join(self.tmp, name)
        self.proxy = FakeProxy()
        self.server, self.port = start_server(self.proxy)

    def tearDown(self):
        stop_server(self.server)
        for key, value in self._env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def test_a_cross_origin_read_never_reaches_the_proxy(self):
        status, _, body = raw_request(self.port, "GET", "/v1/usage?range=today",
                                     headers={"Origin": "http://evil.example"})
        self.assertEqual(status, 403)
        self.assertIn("refused", body.lower())
        self.assertEqual(self.proxy.calls, [])

    def test_a_cross_origin_chat_never_reaches_the_proxy(self):
        status, _, _ = raw_request(self.port, "POST", "/v1/chat/completions",
                                   body=b'{"messages":[]}',
                                   headers={"Origin": "http://evil.example"})
        self.assertEqual(status, 403)
        self.assertEqual(self.proxy.calls, [])

    def test_a_browser_post_without_the_marker_is_refused(self):
        status, _, _ = raw_request(self.port, "POST", "/v1/chat/completions",
                                   body=b'{"messages":[]}',
                                   headers={"Origin": f"http://127.0.0.1:{self.port}",
                                            "X-Requested-With": ""})
        self.assertEqual(status, 403)
        self.assertEqual(self.proxy.calls, [])

    def test_a_plain_client_post_is_served(self):
        # The DSH provider's shape: Authorization only, no browser headers. It must
        # get past the gate or every chat turn dies there; FakeProxy has no canned
        # reply, so what is asserted is that the request reached it.
        status, _, _ = raw_request(self.port, "POST", "/v1/chat/completions",
                                   body=b'{"model":"fake-model",'
                                        b'"messages":[{"role":"user","content":"hi"}]}')
        self.assertNotEqual(status, 403)
        self.assertEqual(len(self.proxy.calls), 1)

    def test_a_refused_write_leaves_the_connection_usable(self):
        # The refusal used to be written before the request body was read, so the
        # body stayed in the socket and the next request on the same keep-alive
        # connection began in the middle of the JSON. The server then answered
        # `400 Bad request syntax`, which looks like a broken client and hides the
        # real refusal. Send the refused write and a valid read back to back.
        body = b'{"model":"m","messages":[{"role":"user","content":"hi"}]}'
        origin = f"http://127.0.0.1:{self.port}"
        first = (f"POST /v1/chat/completions HTTP/1.1\r\n"
                 f"Host: 127.0.0.1:{self.port}\r\n"
                 f"Origin: {origin}\r\nX-Requested-With: \r\n"
                 f"Content-Type: application/json\r\n"
                 f"Content-Length: {len(body)}\r\n\r\n").encode() + body
        second = (f"GET /health HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                  f"Connection: close\r\n\r\n").encode()
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        try:
            sock.sendall(first + second)
            chunks = []
            while True:
                data = sock.recv(65536)
                if not data:
                    break
                chunks.append(data)
        finally:
            sock.close()
        raw = b"".join(chunks)
        self.assertIn(b"HTTP/1.1 403", raw)
        self.assertIn(b"HTTP/1.1 200", raw)
        self.assertNotIn(b"400 Bad request syntax", raw)
        self.assertEqual(self.proxy.calls, [])

    def test_a_same_origin_page_is_still_served(self):
        status, headers, _ = raw_request(
            self.port, "GET", "/v1/usage?range=today",
            headers={"Origin": f"http://127.0.0.1:{self.port}"})
        self.assertEqual(status, 200)
        # The response echoes our origin rather than granting `*`, so a foreign page
        # cannot read the body even if it somehow got a response.
        self.assertEqual(headers.get("access-control-allow-origin"),
                         f"http://127.0.0.1:{self.port}")

    def test_a_foreign_page_gets_no_cors_grant(self):
        status, headers, _ = raw_request(
            self.port, "GET", "/health", headers={"Origin": "http://evil.example"})
        self.assertEqual(status, 403)
        self.assertIsNone(headers.get("access-control-allow-origin"))

    def test_a_rebound_host_cannot_open_the_gate(self):
        # End to end: same request the DNS-rebinding page would send. The Host header
        # names the attacker's domain and the Origin matches it, so only a gate that
        # ignores Host survives this.
        status, _, body = raw_request(
            self.port, "GET", "/v1/usage?range=today",
            headers={"Origin": f"http://rebind.example:{self.port}"},
            host=f"rebind.example:{self.port}")
        self.assertEqual(status, 403)
        self.assertIn("refused", body.lower())

    def test_a_plain_client_is_still_served(self):
        status, _, _ = raw_request(self.port, "GET", "/health")
        self.assertEqual(status, 200)

    def test_a_preflight_from_another_site_is_not_granted(self):
        status, headers, _ = raw_request(
            self.port, "OPTIONS", "/v1/chat/completions",
            headers={"Origin": "http://evil.example",
                     "Access-Control-Request-Method": "POST"})
        self.assertEqual(status, 204)
        self.assertIsNone(headers.get("access-control-allow-origin"))


if __name__ == "__main__":
    unittest.main()
