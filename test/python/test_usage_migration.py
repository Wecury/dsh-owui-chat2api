"""The usage table gains columns over time; an existing database must keep working.

The 0.11 columns (ttft_ms, reasoning_tokens, reasoning_reported) are added by a
PRAGMA-checked ALTER, the same way cache_reported was added in 0.10. These tests
build a database with the OLD schema, point the module at it, and check that:

  - the migration adds the columns instead of failing,
  - the old rows survive and read as "not measured" (0) rather than as measured
    zeros, and
  - new rows written through the migrated table carry the new values.

Run: python -m unittest discover -s test/python -t .
"""

import importlib
import os
import sqlite3
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT = os.path.dirname(os.path.dirname(HERE))

# The module resolves its DB path at import time, so each test points the env var
# at its own throwaway file and imports a fresh copy of the module. Nothing is set
# at import time here: the other test module in this run owns that variable for its
# own database, and both are imported before either test body executes.
_TMP = tempfile.mkdtemp(prefix="owui-migration-test-")

sys.path.insert(0, os.path.join(PKG_ROOT, "chat2api"))

OLD_SCHEMA = """
CREATE TABLE usage (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          REAL       NOT NULL,
    model       TEXT       NOT NULL,
    in_tokens   INTEGER    NOT NULL DEFAULT 0,
    out_tokens  INTEGER    NOT NULL DEFAULT 0,
    cached_tokens INTEGER  NOT NULL DEFAULT 0,
    latency_ms  INTEGER    NOT NULL DEFAULT 0,
    status      INTEGER    NOT NULL,
    is_stream   INTEGER    NOT NULL DEFAULT 0,
    estimated   INTEGER    NOT NULL DEFAULT 0,
    error       TEXT       NOT NULL DEFAULT '',
    cache_reported INTEGER NOT NULL DEFAULT 0
);
"""


class MigrationTests(unittest.TestCase):
    def setUp(self):
        # Fresh DB per test, holding one row written under the old schema.
        #
        # The env var and the imported module are both global state shared with the
        # other test modules in this run, so both are saved here and put back in
        # tearDown: swapping them out from under a neighbour makes its next query
        # hit a database that does not exist yet.
        self._saved_db = os.environ.get("DSH_OWUI_USAGE_DB")
        self._saved_module = sys.modules.get("owui_usage")
        self.db_path = os.path.join(_TMP, "usage-%d.db" % time.time_ns())
        os.environ["DSH_OWUI_USAGE_DB"] = self.db_path
        conn = sqlite3.connect(self.db_path)
        try:
            conn.executescript(OLD_SCHEMA)
            conn.execute(
                "INSERT INTO usage (ts, model, in_tokens, out_tokens, "
                "cached_tokens, latency_ms, status, is_stream, estimated, error, "
                "cache_reported) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (time.time(), "old-model", 100, 50, 10, 900, 200, 1, 0, "", 1),
            )
            conn.commit()
        finally:
            conn.close()

    def tearDown(self):
        if self._saved_db is None:
            os.environ.pop("DSH_OWUI_USAGE_DB", None)
        else:
            os.environ["DSH_OWUI_USAGE_DB"] = self._saved_db
        if self._saved_module is None:
            sys.modules.pop("owui_usage", None)
        else:
            sys.modules["owui_usage"] = self._saved_module

    def _fresh_module(self):
        if "owui_usage" in sys.modules:
            del sys.modules["owui_usage"]
        return importlib.import_module("owui_usage")

    def _columns(self, mod):
        conn = mod._usage_db_connect()
        try:
            return {r["name"] for r in conn.execute("PRAGMA table_info(usage)")}
        finally:
            conn.close()

    def test_migration_adds_the_new_columns(self):
        mod = self._fresh_module()  # importing runs _usage_init()
        names = self._columns(mod)
        self.assertIn("ttft_ms", names)
        self.assertIn("reasoning_tokens", names)
        self.assertIn("reasoning_reported", names)

    def test_old_rows_read_as_not_measured_not_as_zero_measured(self):
        mod = self._fresh_module()
        row = mod.usage_query("recent", 10)["rows"][0]
        self.assertEqual(row["model"], "old-model")
        self.assertEqual(row["in_tokens"], 100)
        # 0 is the honest value for a row written before we ever timed a first
        # token; the aggregates below use ttft_calls to avoid averaging it in.
        self.assertEqual(row["ttft_ms"], 0)
        self.assertEqual(row["reasoning_reported"], 0)

    def test_aggregates_count_only_measured_first_token_samples(self):
        mod = self._fresh_module()
        # One migrated row (ttft unknown) plus one measured row.
        mod.usage_insert(mod.build_usage_row(
            model="new-model", status=200, is_stream=True, latency_ms=1000,
            body={}, upstream_usage={"prompt_tokens": 5, "completion_tokens": 7},
            ttft_ms=250))
        agg = mod.usage_query("cumulative")["summary"]
        self.assertEqual(agg["calls"], 2)
        self.assertEqual(agg["ttft_calls"], 1)      # only the measured one
        self.assertEqual(agg["ttft_ms"], 250)       # and its value, not the average
        self.assertEqual(agg["stream_calls"], 2)

    def test_migration_is_idempotent(self):
        # Importing twice must not fail on already-present columns.
        self._fresh_module()
        mod = self._fresh_module()
        self.assertIn("ttft_ms", self._columns(mod))

    def test_new_row_keeps_reasoning_out_of_output_tokens(self):
        mod = self._fresh_module()
        row = mod.build_usage_row(
            model="m", status=200, is_stream=True, latency_ms=1000, body={},
            upstream_usage={
                "prompt_tokens": 10,
                "completion_tokens": 200,
                "completion_tokens_details": {"reasoning_tokens": 150},
            })
        self.assertEqual(row["out_tokens"], 200)
        self.assertEqual(row["reasoning_tokens"], 150)
        self.assertEqual(row["reasoning_reported"], 1)


if __name__ == "__main__":
    unittest.main()
