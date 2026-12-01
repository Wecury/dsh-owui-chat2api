import importlib
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
CHAT2API = os.path.join(REPO, "chat2api")


def load_fresh(db_path):
    """Import owui_usage against a specific DB, isolated from other test modules."""
    os.environ["DSH_OWUI_USAGE_DB"] = db_path
    sys.modules.pop("owui_usage", None)
    if CHAT2API not in sys.path:
        sys.path.insert(0, CHAT2API)
    return importlib.import_module("owui_usage")


def row(ts, model="m", in_tok=100, out_tok=10, ttft=0, reasoning=0, status=200):
    return {
        "ts": ts, "model": model, "in_tokens": in_tok, "out_tokens": out_tok,
        "cached_tokens": 0, "latency_ms": 5, "status": status, "is_stream": True,
        "estimated": False, "error": "", "cache_reported": 0,
        "ttft_ms": ttft, "reasoning_tokens": reasoning, "reasoning_reported": 0,
    }


class DailyRollupTests(unittest.TestCase):
    """usage_daily is a cache of `usage`, and the whole point of these tests is that it
    can never silently disagree with the table it summarises."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db = os.path.join(self.tmp, "u.db")
        self.saved_env = os.environ.get("DSH_OWUI_USAGE_DB")
        self.mod = load_fresh(self.db)

    def tearDown(self):
        os.environ.pop("DSH_OWUI_USAGE_DB", None)
        if self.saved_env is not None:
            os.environ["DSH_OWUI_USAGE_DB"] = self.saved_env
        sys.modules.pop("owui_usage", None)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def daily(self, range_kind="cumulative"):
        return self.mod.usage_query(range_kind)["daily"]

    def test_first_run_creates_an_empty_rollup(self):
        self.assertEqual(self.daily(), [])

    def test_one_insert_lands_in_its_day(self):
        self.mod.usage_insert(row(time.time(), in_tok=100, out_tok=10))
        d = self.daily()
        self.assertEqual(len(d), 1)
        self.assertEqual(d[0]["calls"], 1)
        self.assertEqual(d[0]["in_tokens"], 100)
        self.assertEqual(d[0]["out_tokens"], 10)
        # The day must be the LOCAL calendar day, the same one the ranges use.
        self.assertEqual(d[0]["day"], time.strftime("%Y-%m-%d", time.localtime()))

    def test_same_day_inserts_add_up_instead_of_duplicating(self):
        now = time.time()
        for i in range(5):
            self.mod.usage_insert(row(now, in_tok=10, out_tok=1, ttft=100 if i == 0 else 0))
        d = self.daily()
        self.assertEqual(len(d), 1, "five calls on one day must be one rollup row")
        self.assertEqual(d[0]["calls"], 5)
        self.assertEqual(d[0]["in_tokens"], 50)
        # Only one of the five was timed, so the average divisor is 1, not 5.
        self.assertEqual(d[0]["ttft_calls"], 1)
        self.assertEqual(d[0]["ttft_ms"], 100)

    def test_old_days_are_separate_rows(self):
        now = time.time()
        self.mod.usage_insert(row(now))
        self.mod.usage_insert(row(now - 3 * 86400))
        days = [d["day"] for d in self.daily()]
        self.assertEqual(len(days), 2)
        self.assertEqual(days, sorted(days))

    def test_rows_written_without_the_rollup_are_noticed_and_rebuilt(self):
        # Simulate a proxy too old to maintain the rollup: rows in `usage` only.
        conn = sqlite3.connect(self.db)
        conn.execute(
            "INSERT INTO usage (ts, model, in_tokens, out_tokens, cached_tokens, "
            "latency_ms, status, is_stream, estimated, error, cache_reported, "
            "ttft_ms, reasoning_tokens, reasoning_reported) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (time.time(), "ghost", 7, 3, 0, 1, 200, 0, 0, "", 0, 0, 0, 0),
        )
        conn.commit()
        conn.close()
        d = self.daily()
        self.assertEqual(len(d), 1)
        self.assertEqual(d[0]["calls"], 1, "the un-rolled-up row must appear after a rebuild")
        self.assertEqual(d[0]["in_tokens"], 7)

    def test_a_deleted_row_is_noticed_and_rebuilt(self):
        self.mod.usage_insert(row(time.time(), in_tok=10))
        self.mod.usage_insert(row(time.time(), in_tok=20))
        conn = sqlite3.connect(self.db)
        conn.execute("DELETE FROM usage WHERE in_tokens = 20")
        conn.commit()
        conn.close()
        # The rollup still claims 2 calls; the count check must catch it.
        d = self.daily()
        self.assertEqual(d[0]["calls"], 1)
        self.assertEqual(d[0]["in_tokens"], 10)

    def test_a_timezone_change_rebuckets_every_row(self):
        # The stored day strings were computed in the old zone; after a move they are
        # wrong for every row, so the rollup must be rebuilt rather than trusted.
        self.mod.usage_insert(row(time.time()))
        conn = sqlite3.connect(self.db)
        conn.execute("UPDATE usage_meta SET value = '+0000' WHERE key = 'tz'")
        conn.commit()
        conn.close()
        d = self.daily()
        self.assertEqual(len(d), 1)
        self.assertEqual(d[0]["day"], time.strftime("%Y-%m-%d", time.localtime()))

    def test_retention_pruning_does_not_leave_stale_days(self):
        # A row far outside the retention window is deleted by the pruning branch; the
        # rollup must not keep counting a day that no longer exists.
        old = time.time() - 400 * 86400
        self.mod.usage_insert(row(old))
        self.assertEqual(len(self.daily()), 1)
        os.environ["DSH_OWUI_USAGE_RETENTION_DAYS"] = "1"
        try:
            # The prune runs every 100 inserts.
            for _ in range(100):
                self.mod.usage_insert(row(time.time()))
        finally:
            os.environ.pop("DSH_OWUI_USAGE_RETENTION_DAYS", None)
        d = self.daily()
        self.assertEqual(len(d), 1, "the pruned day must be gone from the rollup too")
        self.assertEqual(d[0]["day"], time.strftime("%Y-%m-%d", time.localtime()))

    def test_a_zero_window_keeps_everything(self):
        # 0 is the "keep everything" answer, and it has to be special-cased: taken
        # literally, `now - 0 days` would delete the entire history on the first prune.
        old = time.time() - 400 * 86400
        self.mod.usage_insert(row(old))
        os.environ["DSH_OWUI_USAGE_RETENTION_DAYS"] = "0"
        try:
            for _ in range(100):
                self.mod.usage_insert(row(time.time()))
        finally:
            os.environ.pop("DSH_OWUI_USAGE_RETENTION_DAYS", None)
        self.assertEqual(len(self.daily()), 2, "a zero window must not prune the old day")

    def test_a_non_numeric_window_falls_back_instead_of_crashing(self):
        # The value travels from a config file, so it can arrive as anything. A crash
        # here would be inside usage_insert - i.e. it would lose the call it was
        # recording, not just the prune.
        self.mod.usage_insert(row(time.time()))
        os.environ["DSH_OWUI_USAGE_RETENTION_DAYS"] = "not-a-number"
        try:
            for _ in range(100):
                self.mod.usage_insert(row(time.time()))
        finally:
            os.environ.pop("DSH_OWUI_USAGE_RETENTION_DAYS", None)
        self.assertEqual(self.daily()[0]["calls"], 101)

    def test_range_windows_are_pushed_down_to_the_rollup(self):
        now = time.time()
        self.mod.usage_insert(row(now))
        self.mod.usage_insert(row(now - 3 * 86400))
        self.mod.usage_insert(row(now - 40 * 86400))
        self.assertEqual(len(self.daily("today")), 1)
        self.assertEqual(len(self.daily("cumulative")), 3)
        # How many of the three days fall inside the current month depends on today's
        # date (on the 1st, "3 days ago" is last month), so compare against the same
        # boundary the query uses rather than hard-coding a count.
        month_start = time.strftime("%Y-%m-01", time.localtime(now))
        expected = len({time.strftime("%Y-%m-%d", time.localtime(t))
                        for t in (now, now - 3 * 86400, now - 40 * 86400)
                        if time.strftime("%Y-%m-%d", time.localtime(t)) >= month_start})
        self.assertEqual(len(self.daily("month")), expected)

    def test_yesterday_excludes_today(self):
        now = time.time()
        self.mod.usage_insert(row(now))
        self.mod.usage_insert(row(now - 86400))
        d = self.daily("yesterday")
        self.assertEqual(len(d), 1)
        self.assertEqual(d[0]["day"], time.strftime("%Y-%m-%d", time.localtime(now - 86400)))


if __name__ == "__main__":
    unittest.main()
