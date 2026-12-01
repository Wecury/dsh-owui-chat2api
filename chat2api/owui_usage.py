"""Usage store + token estimation + effort-probe cache for the DSH plugin.

Moved verbatim out of chat2api.py (DSH addition) so the proxy core stays
close to upstream for diffing. Self-contained: SQLite per-call accounting
(usage.db), optional tiktoken estimation, and the effort_probe cache
backing --auto-effort-probe.

The DB location follows the DSH plugin contract: the host passes
DSH_OWUI_USAGE_DB so history lives in <DSH_HOME> and survives plugin
updates and renames; standalone runs (no env var) keep the legacy
in-place usage.db.
"""

import os
import re
import sqlite3
import time

# Optional token estimator. tiktoken is NOT a hard dependency: users without
# it still get real usage when the upstream returns one, and an
# `estimated=true` row of zeros otherwise. Importing lazily means a missing
# tiktoken never blocks the proxy.
_TIKTOKEN = None
try:
    import tiktoken as _tiktoken_mod  # type: ignore
    _TIKTOKEN = _tiktoken_mod
except Exception:
    _TIKTOKEN = None

HERE = os.path.dirname(os.path.abspath(__file__))

# ---------------------------------------------------------------- usage store
# SQLite-backed per-call token accounting. Lives in `usage.db` next to the
# script; chat2api's own private asset, never read by DSH directly (DSH reads
# it through the proxy's `/v1/usage` endpoint). Short-lived connections per
# op keep it thread-safe without an extra lock.

# DSH plugin: the host passes DSH_OWUI_USAGE_DB so history lives in a stable
# location (<DSH_HOME>/dsh-owui-chat2api-usage.db) that survives plugin updates
# and renames. Standalone runs (no env var) keep the legacy in-place path.
USAGE_DB = os.environ.get("DSH_OWUI_USAGE_DB") or os.path.join(HERE, "usage.db")

_USAGE_SCHEMA = """
CREATE TABLE IF NOT EXISTS usage (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          REAL       NOT NULL,            -- unix seconds
    model       TEXT       NOT NULL,
    in_tokens   INTEGER    NOT NULL DEFAULT 0,
    out_tokens  INTEGER    NOT NULL DEFAULT 0,
    cached_tokens INTEGER  NOT NULL DEFAULT 0,
    latency_ms  INTEGER    NOT NULL DEFAULT 0,
    status      INTEGER    NOT NULL,            -- HTTP status (200 on success)
    is_stream   INTEGER    NOT NULL DEFAULT 0,  -- 0/1
    estimated   INTEGER    NOT NULL DEFAULT 0,  -- 1 when usage was not in the
                                                -- upstream response and was
                                                -- zero-filled or estimated
    error       TEXT       NOT NULL DEFAULT '',
    cache_reported INTEGER NOT NULL DEFAULT 0,   -- 1 when the upstream response
                                                -- itself carried a cache-token
                                                -- field (cached_tokens or
                                                -- prompt_tokens_details.*), so
                                                -- a cached_tokens of 0 means
                                                -- "no hits" rather than "not
                                                -- tracked". See
                                                -- _cache_reported_from_usage.
    ttft_ms     INTEGER    NOT NULL DEFAULT 0,   -- time from sending the request
                                                -- to the first streamed chunk,
                                                -- in ms. 0 = not measured
                                                -- (non-streamed call, or the
                                                -- stream never produced a
                                                -- chunk). A measured 0 is
                                                -- impossible, so 0 is a safe
                                                -- "unknown" marker here.
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,  -- thinking tokens, when the
                                                -- upstream reports them
                                                -- separately from
                                                -- completion_tokens. They are
                                                -- NOT added to out_tokens:
                                                -- vLLM/OpenAI already include
                                                -- them there, and summing both
                                                -- would double-count.
    reasoning_reported INTEGER NOT NULL DEFAULT 0 -- 1 when the upstream carried a
                                                -- reasoning-token field, so 0
                                                -- means "thought nothing"
                                                -- rather than "not tracked".
);
CREATE INDEX IF NOT EXISTS usage_ts_idx   ON usage(ts);
CREATE INDEX IF NOT EXISTS usage_model_idx ON usage(model);
-- Per-day rollup. `usage` is one row per call, so a chart of daily totals used to
-- group 31k rows on every poll (~66 ms here). This table holds one row per day and
-- answers the same question in under 1 ms.
--
-- It is a CACHE, not a second source of truth: `usage` stays authoritative, and
-- _daily_sync() rebuilds this from it whenever the two disagree (a proxy too old to
-- write rollups ran, a crash landed between the row and its rollup, retention
-- deleted rows). Being derivable is what makes it safe to drop and rebuild.
CREATE TABLE IF NOT EXISTS usage_daily (
    day        TEXT    PRIMARY KEY,          -- local calendar day, YYYY-MM-DD
    calls      INTEGER NOT NULL DEFAULT 0,
    in_tokens  INTEGER NOT NULL DEFAULT 0,
    out_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    ttft_ms    INTEGER NOT NULL DEFAULT 0,
    ttft_calls INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS usage_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS effort_probe (
    model   TEXT PRIMARY KEY,
    support INTEGER NOT NULL,          -- 1 = backend took at least one level, 0 = rejected every one
    at      REAL    NOT NULL,          -- unix seconds of the probe
    err     TEXT    NOT NULL DEFAULT '',
    levels  TEXT    NOT NULL DEFAULT '' -- comma-separated accepted levels; '' = unknown
);
"""


def _usage_db_connect():
    """Open a per-op connection. `check_same_thread=False` is belt-and-braces
    since we open/close within each call, never share a connection."""
    conn = sqlite3.connect(USAGE_DB, timeout=5, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def _usage_init():
    """Create the schema once on import / first run."""
    conn = _usage_db_connect()
    try:
        conn.executescript(_USAGE_SCHEMA)
        # Lightweight migration for DBs created before 0.10: same table, new
        # cache_reported column (old rows default to 0 = treated as unknown).
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(usage)")}
        if "cache_reported" not in cols:
            conn.execute(
                "ALTER TABLE usage ADD COLUMN cache_reported INTEGER NOT NULL DEFAULT 0"
            )
        # 0.11: TTFT and reasoning tokens get their own columns. Old rows default
        # to 0 and 0-reported, which reads as "not measured" / "not tracked" -
        # the honest answer for a row written before we ever looked. Nothing is
        # back-filled: a latency we never timed cannot be recovered, and making
        # one up would poison every average computed from the table afterwards.
        if "ttft_ms" not in cols:
            conn.execute(
                "ALTER TABLE usage ADD COLUMN ttft_ms INTEGER NOT NULL DEFAULT 0"
            )
        if "reasoning_tokens" not in cols:
            conn.execute(
                "ALTER TABLE usage ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0"
            )
        if "reasoning_reported" not in cols:
            conn.execute(
                "ALTER TABLE usage ADD COLUMN reasoning_reported INTEGER NOT NULL DEFAULT 0"
            )
        # Same treatment for the effort cache: rows written before 0.10.2 recorded
        # only whether the single "high" probe passed, so '' marks their levels as
        # unknown and the next scan re-probes that model level by level.
        ecols = {r["name"] for r in conn.execute("PRAGMA table_info(effort_probe)")}
        if "levels" not in ecols:
            conn.execute(
                "ALTER TABLE effort_probe ADD COLUMN levels TEXT NOT NULL DEFAULT ''"
            )
        conn.commit()
    finally:
        conn.close()


_usage_init()


_USAGE_INSERT_COUNT = 0  # rows written so far; retention pruning stays occasional


# ------------------------------------------------------- daily rollup (usage_daily)
# The chart needs one number per day. `usage` has one row per CALL, so grouping it
# costs a full scan (~66 ms at 31k rows) on every poll; the rollup answers the same
# question in under a millisecond. It is maintained incrementally on insert and
# rebuilt from `usage` whenever the two can disagree - see _daily_sync().

_DAILY_COLS = ("calls", "in_tokens", "out_tokens", "cached_tokens",
               "ttft_ms", "ttft_calls", "reasoning_tokens")


def _day_of(ts: float) -> str:
    """Local calendar day of a unix timestamp. Local, not UTC: the panel's ranges
    (today / yesterday / month) are local days, and a chart that bucketed by UTC
    would show a day that does not match the card above it."""
    return time.strftime("%Y-%m-%d", time.localtime(float(ts)))


def _tz_of(ts: float) -> str:
    return time.strftime("%z", time.localtime(float(ts)))


def _daily_meta_get(conn, key: str) -> str:
    row = conn.execute("SELECT value FROM usage_meta WHERE key = ?", (key,)).fetchone()
    return str(row["value"]) if row is not None else ""


def _daily_meta_set(conn, key: str, value: str):
    conn.execute(
        "INSERT INTO usage_meta (key, value) VALUES (?,?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def _daily_rebuild(conn):
    """Recompute every rollup row from `usage`, then record the state it was built
    from. Called on first run and whenever the two disagree."""
    conn.execute("DELETE FROM usage_daily")
    conn.execute(
        "INSERT INTO usage_daily (day, calls, in_tokens, out_tokens, cached_tokens, "
        "  ttft_ms, ttft_calls, reasoning_tokens) "
        "SELECT date(ts,'unixepoch','localtime') AS day, COUNT(*), "
        "  COALESCE(SUM(in_tokens),0), COALESCE(SUM(out_tokens),0), "
        "  COALESCE(SUM(cached_tokens),0), COALESCE(SUM(ttft_ms),0), "
        "  COALESCE(SUM(ttft_ms > 0),0), COALESCE(SUM(reasoning_tokens),0) "
        "FROM usage GROUP BY day"
    )
    rows = conn.execute("SELECT COUNT(*) AS n FROM usage").fetchone()["n"]
    _daily_meta_set(conn, "usage_rows", str(rows))
    _daily_meta_set(conn, "tz", time.strftime("%z"))


def _daily_sync(conn):
    """Bring the rollup in line with `usage` if anything could have drifted.

    Three things can: a proxy version that predates the rollup wrote rows, a crash
    landed between a row and its rollup, retention deleted old rows, or the machine
    changed timezone (which moves which local day every stored timestamp belongs to).
    All four are detected by comparing the recorded row count and zone offset with the
    live ones, and all four are fixed the same way - rebuild, because the rollup is
    derived data and `usage` is the truth."""
    rows = conn.execute("SELECT COUNT(*) AS n FROM usage").fetchone()["n"]
    if (_daily_meta_get(conn, "usage_rows") == str(rows)
            and _daily_meta_get(conn, "tz") == time.strftime("%z")):
        return
    _daily_rebuild(conn)
    # Commit: this connection is a read path, so without an explicit commit the rebuild
    # is rolled back when the connection closes - and every subsequent read rebuilds
    # again, turning the cache into a full scan per poll (measured: 31 ms instead of
    # 0.8 ms, and an empty rollup for anyone else looking at the file).
    conn.commit()


def _daily_add(conn, row: dict):
    """Fold one freshly written call into its day. Same connection as the INSERT so
    the row and its rollup land in one transaction."""
    day = _day_of(row["ts"])
    conn.execute(
        "INSERT INTO usage_daily (day, calls, in_tokens, out_tokens, cached_tokens, "
        "  ttft_ms, ttft_calls, reasoning_tokens) VALUES (?,?,?,?,?,?,?,?) "
        "ON CONFLICT(day) DO UPDATE SET "
        "  calls = calls + excluded.calls, "
        "  in_tokens = in_tokens + excluded.in_tokens, "
        "  out_tokens = out_tokens + excluded.out_tokens, "
        "  cached_tokens = cached_tokens + excluded.cached_tokens, "
        "  ttft_ms = ttft_ms + excluded.ttft_ms, "
        "  ttft_calls = ttft_calls + excluded.ttft_calls, "
        "  reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens",
        (
            day, 1,
            int(row.get("in_tokens") or 0),
            int(row.get("out_tokens") or 0),
            int(row.get("cached_tokens") or 0),
            int(row.get("ttft_ms") or 0),
            1 if int(row.get("ttft_ms") or 0) > 0 else 0,
            int(row.get("reasoning_tokens") or 0),
        ),
    )
    _daily_meta_set(conn, "usage_rows", str(_daily_meta_int(conn, "usage_rows") + 1))


def _daily_meta_int(conn, key: str) -> int:
    try:
        return int(_daily_meta_get(conn, key) or 0)
    except Exception:
        return 0


def _daily_rows(conn, since_day: str = "") -> list[dict]:
    """The rollup as a list, oldest first. `since_day` is an inclusive YYYY-MM-DD."""
    _daily_sync(conn)
    if since_day:
        rows = conn.execute(
            "SELECT day, " + ", ".join(_DAILY_COLS) + " FROM usage_daily "
            "WHERE day >= ? ORDER BY day", (since_day,)).fetchall()
    else:
        rows = conn.execute(
            "SELECT day, " + ", ".join(_DAILY_COLS) + " FROM usage_daily ORDER BY day"
        ).fetchall()
    return [dict(r) for r in rows]


def usage_insert(row: dict):
    global _USAGE_INSERT_COUNT
    _USAGE_INSERT_COUNT += 1
    conn = _usage_db_connect()
    try:
        conn.execute(
            "INSERT INTO usage "
            "(ts, model, in_tokens, out_tokens, cached_tokens, "
            " latency_ms, status, is_stream, estimated, error, cache_reported, "
            " ttft_ms, reasoning_tokens, reasoning_reported) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                row["ts"],
                row["model"],
                int(row.get("in_tokens") or 0),
                int(row.get("out_tokens") or 0),
                int(row.get("cached_tokens") or 0),
                int(row.get("latency_ms") or 0),
                int(row.get("status") or 0),
                1 if row.get("is_stream") else 0,
                1 if row.get("estimated") else 0,
                str(row.get("error") or "")[:500],
                1 if row.get("cache_reported") else 0,
                int(row.get("ttft_ms") or 0),
                int(row.get("reasoning_tokens") or 0),
                1 if row.get("reasoning_reported") else 0,
            ),
        )
        # Fold this call into its day on the SAME connection, so the row and its
        # rollup commit together: a crash can then only lose both, never leave a
        # rollup that disagrees with the rows it claims to summarise.
        _daily_add(conn, row)
        # Bounded history: occasionally drop rows older than the retention
        # window (env DSH_OWUI_USAGE_RETENTION_DAYS, default 365) so the table
        # cannot grow without bound. Runs every 100 inserts, not per row.
        # 0 or a negative window means "keep everything" - the cutoff is not applied
        # at all, because `now - 0 days` would delete the entire history.
        if _USAGE_INSERT_COUNT % 100 == 0:
            try:
                days = int(os.environ.get("DSH_OWUI_USAGE_RETENTION_DAYS", "365"))
            except ValueError:
                days = 365
            if days > 0:
                conn.execute("DELETE FROM usage WHERE ts < ?", (time.time() - days * 86400,))
                # Pruning changed the row count, so the rollup now overstates history.
                # _daily_sync() notices on the next read and rebuilds; nothing to do here.
        conn.commit()
    finally:
        conn.close()


def effort_cache_get(model: str) -> int | None:
    """Cached --auto-effort-probe result: 1 supported, 0 not, None unknown."""
    conn = _usage_db_connect()
    try:
        row = conn.execute("SELECT support FROM effort_probe WHERE model = ?", (model,)).fetchone()
        return int(row["support"]) if row is not None else None
    except Exception:
        return None
    finally:
        conn.close()


def effort_levels_get(model: str) -> list[str] | None:
    """Cached accepted reasoning levels for one model, or None when unknown.

    [] means "probed, and the backend took no level at all". None means the
    levels were never probed - there is no row, or the row predates 0.10.2 and
    recorded only the single "high" probe - so the caller must probe them.
    """
    conn = _usage_db_connect()
    try:
        row = conn.execute("SELECT levels FROM effort_probe WHERE model = ?", (model,)).fetchone()
    except Exception:
        return None
    finally:
        conn.close()
    if row is None:
        return None
    raw = row["levels"] or ""
    if not raw:
        return None
    return [v for v in raw.split(",") if v]


def effort_levels_all() -> dict:
    """Every cached probe row, keyed by model: {"levels": [...] | None, "at": float}.

    None levels means the row predates the levels column (or was never probed) - the
    caller must say "unknown" instead of "no levels accepted", which is the same
    distinction effort_levels_get() makes for one model.
    """
    conn = _usage_db_connect()
    try:
        rows = conn.execute("SELECT model, levels, at FROM effort_probe").fetchall()
    except Exception:
        return {}
    finally:
        conn.close()
    out = {}
    for row in rows:
        raw = row["levels"] or ""
        out[row["model"]] = {
            "levels": [v for v in raw.split(",") if v] if raw else None,
            "at": float(row["at"] or 0),
        }
    return out


def effort_cache_set(model: str, support: int, err: str = "", levels=None):
    conn = _usage_db_connect()
    try:
        conn.execute(
            "INSERT INTO effort_probe (model, support, at, err, levels) VALUES (?,?,?,?,?) "
            "ON CONFLICT(model) DO UPDATE SET support = excluded.support, "
            "at = excluded.at, err = excluded.err, levels = excluded.levels",
            (model, 1 if support else 0, time.time(), (err or "")[:200],
             ",".join(levels or [])),
        )
        conn.commit()
    except Exception:
        pass
    finally:
        conn.close()


def usage_query(range_kind: str = "today", limit: int = 0) -> dict:
    """Aggregate usage rows for a time range plus per-model breakdown.

    range_kind: 'today' | 'yesterday' | 'month' | 'cumulative' | 'recent'
    limit: when range_kind == 'recent', how many individual rows to return.
    """
    now = time.time()
    today_local = time.localtime(now)
    # local midnight as unix seconds
    midnight = time.mktime(
        time.struct_time(
            (today_local.tm_year, today_local.tm_mon, today_local.tm_mday,
             0, 0, 0, 0, 0, -1)
        )
    )

    params: tuple = ()
    where = ""
    if range_kind == "today":
        where = "WHERE ts >= ?"
        params = (midnight,)
    elif range_kind == "yesterday":
        where = "WHERE ts >= ? AND ts < ?"
        params = (midnight - 86400, midnight)
    elif range_kind == "month":
        # first day of this month, local midnight
        month_start = time.mktime(
            time.struct_time(
                (today_local.tm_year, today_local.tm_mon, 1, 0, 0, 0, 0, 0, -1)
            )
        )
        where = "WHERE ts >= ?"
        params = (month_start,)
    elif range_kind == "recent":
        pass  # no WHERE; returns individual rows below

    conn = _usage_db_connect()
    try:
        if range_kind == "recent":
            rows = conn.execute(
                "SELECT ts, model, in_tokens, out_tokens, cached_tokens, "
                "latency_ms, status, is_stream, estimated, error, cache_reported, "
                "ttft_ms, reasoning_tokens, reasoning_reported "
                "FROM usage ORDER BY ts DESC LIMIT ?",
                (int(limit) if limit else 100,),
            ).fetchall()
            return {"range": range_kind, "rows": [dict(r) for r in rows]}

        agg = conn.execute(
            "SELECT "
            "  COUNT(*)                       AS calls, "
            "  COALESCE(SUM(in_tokens),0)     AS in_tokens, "
            "  COALESCE(SUM(out_tokens),0)    AS out_tokens, "
            "  COALESCE(SUM(cached_tokens),0) AS cached_tokens, "
            "  COALESCE(SUM(latency_ms),0)    AS latency_ms, "
            "  COALESCE(SUM(status != 200),0) AS errors, "
            "  COALESCE(SUM(estimated),0)     AS estimated_calls, "
            "  COALESCE(SUM(cache_reported),0) AS cache_reported_calls, "
            "  COALESCE(SUM(ttft_ms),0)       AS ttft_ms, "
            "  COALESCE(SUM(ttft_ms > 0),0)   AS ttft_calls, "
            "  COALESCE(SUM(is_stream),0)     AS stream_calls, "
            "  COALESCE(SUM(reasoning_tokens),0)    AS reasoning_tokens, "
            "  COALESCE(SUM(reasoning_reported),0)  AS reasoning_reported_calls "
            f"FROM usage {where}",
            params,
        ).fetchone()

        per_model = conn.execute(
            "SELECT model, "
            "  COUNT(*)                       AS calls, "
            "  COALESCE(SUM(in_tokens),0)     AS in_tokens, "
            "  COALESCE(SUM(out_tokens),0)    AS out_tokens, "
            "  COALESCE(SUM(cached_tokens),0) AS cached_tokens, "
            "  COALESCE(SUM(latency_ms),0)    AS latency_ms, "
            "  COALESCE(SUM(status != 200),0) AS errors, "
            "  COALESCE(SUM(estimated),0)     AS estimated_calls, "
            "  COALESCE(SUM(cache_reported),0) AS cache_reported_calls, "
            "  COALESCE(SUM(ttft_ms),0)       AS ttft_ms, "
            "  COALESCE(SUM(ttft_ms > 0),0)   AS ttft_calls, "
            "  COALESCE(SUM(is_stream),0)     AS stream_calls, "
            "  COALESCE(SUM(reasoning_tokens),0)    AS reasoning_tokens, "
            "  COALESCE(SUM(reasoning_reported),0)  AS reasoning_reported_calls "
            f"FROM usage {where} GROUP BY model ORDER BY calls DESC",
            params,
        ).fetchall()

        # Daily series (local date -> per-day totals) for charts, read from the
        # rollup rather than grouped from `usage` on every poll. For the aggregate
        # ranges the window is pushed down as a day comparison, so the query touches
        # one index instead of scanning the call table.
        since_day = ""
        if range_kind == "today":
            since_day = _day_of(midnight)
        elif range_kind == "yesterday":
            since_day = _day_of(midnight - 86400)
        elif range_kind == "month":
            since_day = _day_of(time.mktime(
                time.struct_time(
                    (today_local.tm_year, today_local.tm_mon, 1, 0, 0, 0, 0, 0, -1)
                )
            ))
        daily = _daily_rows(conn, since_day)
        if range_kind == "yesterday":
            # A day comparison cannot express "and before today", so trim the newer
            # day the rollup read brought in.
            daily = [d for d in daily if d["day"] < _day_of(midnight)]

        return {
            "range": range_kind,
            "since": int(params[0]) if params else None,
            "summary": dict(agg) if agg else None,
            "per_model": [dict(r) for r in per_model],
            "daily": [dict(r) for r in daily],
        }
    finally:
        conn.close()


# ---------------------------------------------- usage parsing (per-call)
# We extract the upstream `usage` object from three positions, in priority:
#   1. final streamed chunk's `usage` field (OpenAI/vLLM cumulative snapshot)
#   2. non-streamed JSON response's `usage` field
#   3. tiktoken estimation on the request messages + completion text
# If none of the above yields anything, we zero-fill and mark `estimated=true`.

SSE_DATA_RE = re.compile(r"^data:\s*(.+)$", re.DOTALL)


def extract_usage_block(obj: dict) -> dict | None:
    """Pull the canonical usage object out of an OpenAI-shaped response body.
    Returns None if no usable usage is present."""
    if not isinstance(obj, dict):
        return None
    usage = obj.get("usage")
    if not isinstance(usage, dict):
        return None
    return usage


def _cached_tokens_from_usage(usage: dict) -> int:
    """vLLM/OpenAI report cache hits in a few shapes; normalise them."""
    if not isinstance(usage, dict):
        return 0
    details = usage.get("prompt_tokens_details")
    if isinstance(details, dict):
        v = details.get("cached_tokens")
        if isinstance(v, (int, float)):
            return int(v)
    # vLLM sometimes flattens it to the top level.
    v = usage.get("cached_tokens")
    if isinstance(v, (int, float)):
        return int(v)
    return 0


def _cache_reported_from_usage(usage: dict) -> int:
    """1 when the upstream response itself carried a cache-token field, so a
    cached_tokens of 0 means "no cache hits" rather than "cache untracked".
    Mirrors _cached_tokens_from_usage's accepted shapes."""
    if not isinstance(usage, dict):
        return 0
    details = usage.get("prompt_tokens_details")
    if isinstance(details, dict) and "cached_tokens" in details:
        return 1
    if "cached_tokens" in usage:
        return 1
    return 0


def _reasoning_tokens_from_usage(usage: dict) -> int:
    """Thinking-token count, when the upstream reports it apart from completion.

    These are a SUBSET of completion_tokens in the OpenAI/vLLM shape
    (`completion_tokens_details.reasoning_tokens`), so they are stored in their
    own column and never added to out_tokens - a total that counts thinking
    twice would be wrong in a way that is hard to notice."""
    if not isinstance(usage, dict):
        return 0
    details = usage.get("completion_tokens_details")
    if isinstance(details, dict):
        v = details.get("reasoning_tokens")
        if isinstance(v, (int, float)):
            return int(v)
    # Some gateways flatten it to the top level instead.
    v = usage.get("reasoning_tokens")
    if isinstance(v, (int, float)):
        return int(v)
    return 0


def _reasoning_reported_from_usage(usage: dict) -> int:
    """1 when the upstream carried a reasoning-token field at all, so a stored 0
    means "the model thought nothing" rather than "nobody told us"."""
    if not isinstance(usage, dict):
        return 0
    details = usage.get("completion_tokens_details")
    if isinstance(details, dict) and "reasoning_tokens" in details:
        return 1
    if "reasoning_tokens" in usage:
        return 1
    return 0


def _tiktoken_for(model: str):
    """Return an encoder for a model id, tolerate unknown model names by
    falling back to the cl100k/o200k base. Returns None if tiktoken missing."""
    if _TIKTOKEN is None:
        return None
    try:
        return _TIKTOKEN.encoding_for_model(model)
    except Exception:
        try:
            # `o200k_base` covers GPT-4o / o1; `cl100k_base` covers GPT-4/3.5.
            return _TIKTOKEN.get_encoding("o200k_base")
        except Exception:
            try:
                return _TIKTOKEN.get_encoding("cl100k_base")
            except Exception:
                return None


def _stringify_message(msg) -> str:
    """Flatten one chat message to a rough string for tiktoken estimation."""
    if not isinstance(msg, dict):
        return str(msg or "")
    parts = [str(msg.get("role") or "")]
    content = msg.get("content")
    if isinstance(content, str):
        parts.append(content)
    elif isinstance(content, list):
        for c in content:
            if isinstance(c, dict):
                parts.append(str(c.get("text") or c.get("content") or ""))
            else:
                parts.append(str(c))
    if msg.get("name"):
        parts.append(str(msg["name"]))
    return "\n".join(parts)


def _estimate_prompt_tokens(messages, model: str) -> int:
    enc = _tiktoken_for(model)
    if enc is None or not isinstance(messages, list):
        return 0
    total = 0
    try:
        for m in messages:
            total += len(enc.encode(_stringify_message(m)))
        # ~3 per message overhead (role/sep) is a decent rule of thumb.
        total += 3 * len(messages)
    except Exception:
        return 0
    return int(total)


def _estimate_completion_tokens(text: str, model: str) -> int:
    enc = _tiktoken_for(model)
    if enc is None or not text:
        return 0
    try:
        return int(len(enc.encode(text)))
    except Exception:
        return 0


def build_usage_row(
    *,
    model: str,
    status: int,
    is_stream: bool,
    latency_ms: int,
    body: dict,
    upstream_usage: dict | None = None,
    completion_text: str = "",
    error: str = "",
    ttft_ms: int = 0,
) -> dict:
    """Compose one usage row from everything we know about a call.

    `upstream_usage` is the parsed `usage` object (streamed chunk or
    non-streamed body); may be None on the no-usage branch.
    `completion_text` is only used by the estimation fallback path; for
    streaming we don't buffer the whole completion, so that estimate stays 0.
    `ttft_ms` is 0 when nothing was measured - it is never guessed, because a
    latency invented here would be averaged into every figure downstream.
    """
    row = {
        "ts": time.time(),
        "model": model or "",
        "in_tokens": 0,
        "out_tokens": 0,
        "cached_tokens": 0,
        "latency_ms": int(latency_ms or 0),
        "status": int(status or 0),
        "is_stream": bool(is_stream),
        "estimated": False,
        "error": error or "",
        "cache_reported": 0,
        "ttft_ms": max(0, int(ttft_ms or 0)),
        "reasoning_tokens": 0,
        "reasoning_reported": 0,
    }

    used_upstream = False
    if isinstance(upstream_usage, dict):
        pt = upstream_usage.get("prompt_tokens")
        ct = upstream_usage.get("completion_tokens")
        if isinstance(pt, (int, float)) or isinstance(ct, (int, float)):
            row["in_tokens"] = int(pt or 0)
            row["out_tokens"] = int(ct or 0)
            row["cached_tokens"] = _cached_tokens_from_usage(upstream_usage)
            row["cache_reported"] = _cache_reported_from_usage(upstream_usage)
            row["reasoning_tokens"] = _reasoning_tokens_from_usage(upstream_usage)
            row["reasoning_reported"] = _reasoning_reported_from_usage(upstream_usage)
            used_upstream = True

    if not used_upstream and status == 200:
        # Estimation fallback: only about the prompt (we never buffer the
        # whole streamed completion; for non-stream we have completion_text).
        messages = body.get("messages") if isinstance(body, dict) else None
        est_in = _estimate_prompt_tokens(messages, model)
        est_out = _estimate_completion_tokens(completion_text, model)
        row["in_tokens"] = est_in
        row["out_tokens"] = est_out
        row["estimated"] = True
    elif not used_upstream and status != 200:
        # Failed call: nothing to estimate, leave zeros, mark estimated=false.
        row["estimated"] = False

    return row

