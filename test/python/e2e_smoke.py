"""End-to-end smoke test against the REAL Open WebUI backend.

Runs the repo's chat2api.py on a spare port with the user's existing token, then
drives one small streaming request through it and one oversized body, to confirm the
new behaviour holds outside the fake-upstream unit tests.

Read-only with respect to the live proxy: it uses a different port, a throwaway usage
DB, and never touches the control file.
"""

import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
CHAT2API = os.path.join(REPO, "chat2api", "chat2api.py")
TOKEN_FILE = os.path.join(os.path.expanduser("~"), ".dsh", "dsh-owui-chat2api-token.json")
BASE_URL = "https://chat.genai.um.edu.mo"
PORT = 8011


def wait_ready(timeout=90):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/health", timeout=2) as r:
                return json.loads(r.read())
        except Exception:
            time.sleep(0.5)
    return None


def post(path, body, headers=None, timeout=120):
    req = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}",
        data=body,
        headers={"Content-Type": "application/json", **(headers or {})},
        method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def main():
    tmp = tempfile.mkdtemp(prefix="owui-e2e-")
    env = dict(os.environ)
    env["DSH_OWUI_TOKEN_FILE"] = TOKEN_FILE
    env["DSH_OWUI_USAGE_DB"] = os.path.join(tmp, "usage.db")
    env["PYTHONIOENCODING"] = "utf-8"

    proc = subprocess.Popen(
        [sys.executable, CHAT2API, "--base-url", BASE_URL,
         "--host", "127.0.0.1", "--port", str(PORT)],
        cwd=os.path.join(REPO, "chat2api"), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        health = wait_ready()
        if health is None:
            out = proc.stdout.read(4000) if proc.stdout else ""
            print("FAIL: proxy never became ready")
            print(out[-3000:])
            return 1
        print("health:", json.dumps(health)[:200])

        # 1) oversized body must be refused by the header alone
        status, body = post("/v1/chat/completions", b"",
                            headers={"Content-Length": str(9 * 1024 * 1024)})
        print(f"oversized -> {status} {body[:160].decode('utf-8', 'replace')}")

        # 2) malformed JSON
        status, body = post("/v1/chat/completions", b"{not json")
        print(f"malformed  -> {status} {body[:160].decode('utf-8', 'replace')}")

        # 3) a real small streaming completion
        payload = json.dumps({
            "model": "DeepSeek-V4.1-Flash-1017",
            "stream": True,
            "messages": [{"role": "user", "content": "Reply with the single word: ok"}],
        }).encode()
        started = time.time()
        status, raw = post("/v1/chat/completions", payload)
        text = raw.decode("utf-8", "replace")
        elapsed = time.time() - started
        print(f"stream     -> {status} in {elapsed:.1f}s, {len(text)} bytes")
        print("  has [DONE]:", "data: [DONE]" in text)
        print("  has error frame:", "upstream_stream_interrupted" in text)
        print("  has finish_reason:", '"finish_reason"' in text)
        print("  first 200 chars:", text[:200].replace("\n", "\\n"))
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()


if __name__ == "__main__":
    sys.exit(main())
