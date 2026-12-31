use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicU64, Ordering}, Mutex},
};

use chrono::{Datelike, Duration, Local, TimeZone};
use owui_core::{
    DailyUsage, EffortProbe, ModelUsage, PriceEntry, PricesFile, PricesResponse, UsageReport,
    UsageRow, UsageSummary,
};
use rusqlite::{params, Connection, OptionalExtension, Row};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    model TEXT NOT NULL,
    in_tokens INTEGER NOT NULL DEFAULT 0,
    out_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 200,
    is_stream INTEGER NOT NULL DEFAULT 0,
    estimated INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    cache_reported INTEGER NOT NULL DEFAULT 0,
    ttft_ms INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_reported INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
CREATE TABLE IF NOT EXISTS effort_probe (
    model TEXT PRIMARY KEY,
    support INTEGER NOT NULL,
    levels TEXT NOT NULL,
    at REAL NOT NULL,
    error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS usage_daily (
    day TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0,
    in_tokens INTEGER NOT NULL DEFAULT 0,
    out_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    ttft_ms INTEGER NOT NULL DEFAULT 0,
    ttft_calls INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS usage_meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
"#;

const SUMMARY_COLS: &str = "COUNT(*), COALESCE(SUM(in_tokens),0), COALESCE(SUM(out_tokens),0), \
    COALESCE(SUM(cached_tokens),0), COALESCE(SUM(latency_ms),0), \
    COALESCE(SUM(CASE WHEN status >= 200 AND status < 300 THEN 0 ELSE 1 END),0), \
    COALESCE(SUM(estimated),0), COALESCE(SUM(cache_reported),0), \
    COALESCE(SUM(ttft_ms),0), COALESCE(SUM(CASE WHEN ttft_ms > 0 THEN 1 ELSE 0 END),0), \
    COALESCE(SUM(is_stream),0), COALESCE(SUM(reasoning_tokens),0), \
    COALESCE(SUM(reasoning_reported),0)";

#[derive(Debug, Clone, Default)]
pub struct NewUsage {
    pub ts: f64,
    pub model: String,
    pub in_tokens: i64,
    pub out_tokens: i64,
    pub cached_tokens: i64,
    pub latency_ms: i64,
    pub status: i64,
    pub is_stream: bool,
    pub estimated: bool,
    pub error: Option<String>,
    pub cache_reported: bool,
    pub ttft_ms: i64,
    pub reasoning_tokens: i64,
    pub reasoning_reported: bool,
}

pub struct UsageStore {
    conn: Mutex<Connection>,
    prices_path: PathBuf,
    inserts: AtomicU64,
}

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        params![table, column],
        |row| row.get(0),
    )
}

/// The 0.11 Python proxy wrote the same `usage` table but an older
/// `effort_probe` with an `err` column. Bringing an existing database forward
/// must never be a destructive rebuild: user history is the point of the file.
/// Missing columns are added with the old "0 = not measured" defaults, and the
/// effort error column is renamed in place (its data is kept).
fn migrate_legacy_schema(conn: &Connection) -> rusqlite::Result<()> {
    for (column, ddl) in [
        (
            "cache_reported",
            "ALTER TABLE usage ADD COLUMN cache_reported INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "ttft_ms",
            "ALTER TABLE usage ADD COLUMN ttft_ms INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "reasoning_tokens",
            "ALTER TABLE usage ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0",
        ),
        (
            "reasoning_reported",
            "ALTER TABLE usage ADD COLUMN reasoning_reported INTEGER NOT NULL DEFAULT 0",
        ),
    ] {
        if !has_column(conn, "usage", column)? {
            conn.execute_batch(ddl)?;
        }
    }

    if !has_column(conn, "effort_probe", "levels")? {
        conn.execute_batch(
            "ALTER TABLE effort_probe ADD COLUMN levels TEXT NOT NULL DEFAULT ''",
        )?;
    }
    let has_err = has_column(conn, "effort_probe", "err")?;
    let has_error = has_column(conn, "effort_probe", "error")?;
    if has_err && !has_error {
        conn.execute_batch("ALTER TABLE effort_probe RENAME COLUMN err TO error")?;
    } else if !has_error {
        conn.execute_batch(
            "ALTER TABLE effort_probe ADD COLUMN error TEXT NOT NULL DEFAULT ''",
        )?;
    }
    Ok(())
}

impl UsageStore {
    pub fn open(db_path: &Path, prices_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let conn = Connection::open(db_path).map_err(|e| format!("cannot open {}: {e}", db_path.display()))?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        conn.execute_batch(SCHEMA).map_err(|e| format!("cannot initialize usage database: {e}"))?;
        migrate_legacy_schema(&conn).map_err(|e| format!("cannot migrate usage database: {e}"))?;
        let _ = conn.execute(
            "INSERT INTO usage_meta(key, value) VALUES ('schema_version', '2') \
             ON CONFLICT(key) DO UPDATE SET value = '2'",
            [],
        );
        let _ = conn.execute(
            "INSERT OR IGNORE INTO usage_meta(key, value) VALUES ('created_at', ?1)",
            params![chrono::Utc::now().timestamp().to_string()],
        );
        Ok(Self {
            conn: Mutex::new(conn),
            prices_path: prices_path.to_path_buf(),
            inserts: AtomicU64::new(0),
        })
    }

    pub fn record(&self, new: &NewUsage, retention_days: i64) -> Result<(), String> {
        if new.ts <= 0.0 {
            return Err("usage timestamp must be positive".into());
        }
        let model = if new.model.trim().is_empty() {
            "unknown"
        } else {
            new.model.trim()
        };
        let error = new
            .error
            .as_deref()
            .map(|s| {
                if s.chars().count() > 500 {
                    format!("{}…", s.chars().take(500).collect::<String>())
                } else {
                    s.to_string()
                }
            })
            .unwrap_or_default();
        let day = Local
            .timestamp_opt(new.ts as i64, 0)
            .single()
            .map(|d| d.format("%Y-%m-%d").to_string())
            .unwrap_or_else(|| Local::now().format("%Y-%m-%d").to_string());
        let ttft_calls = if new.ttft_ms > 0 { 1 } else { 0 };
        let mut conn = self.conn.lock().map_err(|_| "usage database lock poisoned")?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO usage(ts, model, in_tokens, out_tokens, cached_tokens, latency_ms, status, \
             is_stream, estimated, error, cache_reported, ttft_ms, reasoning_tokens, reasoning_reported) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![
                new.ts,
                model,
                new.in_tokens.max(0),
                new.out_tokens.max(0),
                new.cached_tokens.max(0),
                new.latency_ms.max(0),
                new.status,
                new.is_stream as i64,
                new.estimated as i64,
                error,
                new.cache_reported as i64,
                new.ttft_ms.max(0),
                new.reasoning_tokens.max(0),
                new.reasoning_reported as i64,
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO usage_daily(day, calls, in_tokens, out_tokens, cached_tokens, ttft_ms, ttft_calls, reasoning_tokens) \
             VALUES (?1, 1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT(day) DO UPDATE SET \
               calls = calls + 1, \
               in_tokens = in_tokens + excluded.in_tokens, \
               out_tokens = out_tokens + excluded.out_tokens, \
               cached_tokens = cached_tokens + excluded.cached_tokens, \
               ttft_ms = ttft_ms + excluded.ttft_ms, \
               ttft_calls = ttft_calls + excluded.ttft_calls, \
               reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens",
            params![
                day,
                new.in_tokens.max(0),
                new.out_tokens.max(0),
                new.cached_tokens.max(0),
                new.ttft_ms.max(0),
                ttft_calls,
                new.reasoning_tokens.max(0),
            ],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;

        let count = self.inserts.fetch_add(1, Ordering::Relaxed) + 1;
        if retention_days > 0 && count % 100 == 0 {
            let cutoff = chrono::Utc::now().timestamp() as f64 - retention_days as f64 * 86400.0;
            let _ = conn.execute("DELETE FROM usage WHERE ts < ?1", params![cutoff]);
            let _ = conn.execute("DELETE FROM usage_daily WHERE day < ?1", params![
                (Local::now() - Duration::days(retention_days)).format("%Y-%m-%d").to_string()
            ]);
        }
        Ok(())
    }

    pub fn recent(&self, limit: i64) -> Result<Vec<UsageRow>, String> {
        let prices = self.load_prices();
        let limit = limit.clamp(1, 1000);
        let conn = self.conn.lock().map_err(|_| "usage database lock poisoned")?;
        let mut stmt = conn
            .prepare(
                "SELECT id, ts, model, in_tokens, out_tokens, cached_tokens, latency_ms, status, \
                 is_stream, estimated, error, cache_reported, ttft_ms, reasoning_tokens, reasoning_reported \
                 FROM usage ORDER BY id DESC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![limit]).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let ts: f64 = row.get(1).map_err(|e| e.to_string())?;
            let model: String = row.get(2).map_err(|e| e.to_string())?;
            let in_tokens: i64 = row.get(3).map_err(|e| e.to_string())?;
            let cached_tokens: i64 = row.get(5).map_err(|e| e.to_string())?;
            let out_tokens: i64 = row.get(4).map_err(|e| e.to_string())?;
            let cost = prices
                .prices
                .get(model.trim())
                .map(|p| p.cost(in_tokens, cached_tokens, out_tokens));
            let error: Option<String> = row
                .get::<_, Option<String>>(10)
                .map_err(|e| e.to_string())?
                .filter(|text| !text.trim().is_empty());
            out.push(UsageRow {
                id: row.get(0).map_err(|e| e.to_string())?,
                ts,
                model: Some(model),
                in_tokens,
                out_tokens,
                cached_tokens,
                latency_ms: row.get(6).map_err(|e| e.to_string())?,
                status: row.get(7).map_err(|e| e.to_string())?,
                is_stream: row.get::<_, i64>(8).map_err(|e| e.to_string())? != 0,
                estimated: row.get::<_, i64>(9).map_err(|e| e.to_string())? != 0,
                error,
                cache_reported: row.get::<_, i64>(11).map_err(|e| e.to_string())? != 0,
                ttft_ms: row.get(12).map_err(|e| e.to_string())?,
                reasoning_tokens: row.get(13).map_err(|e| e.to_string())?,
                reasoning_reported: row.get::<_, i64>(14).map_err(|e| e.to_string())? != 0,
                cost,
            });
        }
        Ok(out)
    }

    pub fn report(&self, range: &str, limit: i64) -> Result<UsageReport, String> {
        let prices = self.load_prices();
        let normalized = range.trim().to_ascii_lowercase();
        let now = Local::now();
        let now_secs = chrono::Utc::now().timestamp();
        if normalized == "recent" {
            return Ok(UsageReport {
                range: "recent".into(),
                summary: None,
                per_model: Vec::new(),
                daily: Vec::new(),
                rows: Some(self.recent(limit)?),
                currency: prices.currency,
                generated_at: now_secs,
            });
        }
        let (since, until) = range_bounds(&normalized, now);
        let conn = self.conn.lock().map_err(|_| "usage database lock poisoned")?;

        let summary = conn
            .query_row(
                &format!("SELECT {SUMMARY_COLS} FROM usage WHERE ts >= ?1 AND ts < ?2"),
                params![since as f64, until as f64],
                read_summary,
            )
            .map_err(|e| e.to_string())?;

        let mut per_model = Vec::new();
        {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT model, {SUMMARY_COLS} FROM usage WHERE ts >= ?1 AND ts < ?2 \
                     GROUP BY model ORDER BY COUNT(*) DESC, model"
                ))
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query(params![since as f64, until as f64]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let model: String = row.get(0).map_err(|e| e.to_string())?;
                let summary = read_summary_offset(row, 1).map_err(|e| e.to_string())?;
                let cost = prices
                    .prices
                    .get(model.trim())
                    .map(|p| p.cost(summary.in_tokens, summary.cached_tokens, summary.out_tokens));
                per_model.push(ModelUsage { model, summary, cost });
            }
        }

        let mut daily = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT strftime('%Y-%m-%d', ts, 'unixepoch', 'localtime') AS day, \
                     COUNT(*), COALESCE(SUM(in_tokens),0), COALESCE(SUM(out_tokens),0), \
                     COALESCE(SUM(cached_tokens),0), COALESCE(SUM(ttft_ms),0), \
                     COALESCE(SUM(CASE WHEN ttft_ms > 0 THEN 1 ELSE 0 END),0), \
                     COALESCE(SUM(reasoning_tokens),0), COALESCE(SUM(latency_ms),0), \
                     COALESCE(SUM(CASE WHEN status >= 200 AND status < 300 THEN 0 ELSE 1 END),0) \
                     FROM usage WHERE ts >= ?1 AND ts < ?2 GROUP BY day ORDER BY day",
                )
                .map_err(|e| e.to_string())?;
            let mut rows = stmt.query(params![since as f64, until as f64]).map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                daily.push(DailyUsage {
                    day: row.get::<_, Option<String>>(0).map_err(|e| e.to_string())?.unwrap_or_default(),
                    calls: row.get(1).map_err(|e| e.to_string())?,
                    in_tokens: row.get(2).map_err(|e| e.to_string())?,
                    out_tokens: row.get(3).map_err(|e| e.to_string())?,
                    cached_tokens: row.get(4).map_err(|e| e.to_string())?,
                    ttft_ms: row.get(5).map_err(|e| e.to_string())?,
                    ttft_calls: row.get(6).map_err(|e| e.to_string())?,
                    reasoning_tokens: row.get(7).map_err(|e| e.to_string())?,
                    latency_ms: row.get(8).map_err(|e| e.to_string())?,
                    errors: row.get(9).map_err(|e| e.to_string())?,
                });
            }
        }

        Ok(UsageReport {
            range: normalized,
            summary: Some(summary),
            per_model,
            daily,
            rows: None,
            currency: prices.currency,
            generated_at: now_secs,
        })
    }

    pub fn today_for_model(&self, model: &str) -> UsageSummary {
        let (since, until) = range_bounds("today", Local::now());
        let Ok(conn) = self.conn.lock() else {
            return UsageSummary::default();
        };
        conn.query_row(
            &format!("SELECT {SUMMARY_COLS} FROM usage WHERE ts >= ?1 AND ts < ?2 AND model = ?3"),
            params![since as f64, until as f64, model],
            read_summary,
        )
        .unwrap_or_default()
    }

    pub fn load_prices(&self) -> PricesFile {
        fs::read_to_string(&self.prices_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PricesFile>(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_prices(&self, body: &PricesResponse) -> Result<PricesFile, String> {
        let mut prices = BTreeMap::new();
        for (model, entry) in &body.prices {
            let model = model.trim();
            if model.is_empty() {
                return Err("price model name must not be empty".into());
            }
            for (label, value) in [("input", entry.input), ("cached", entry.cached), ("output", entry.output)] {
                if !value.is_finite() || value < 0.0 {
                    return Err(format!("price for {model} ({label}) must be a non-negative number"));
                }
            }
            prices.insert(model.to_string(), PriceEntry {
                input: entry.input,
                cached: entry.cached,
                output: entry.output,
            });
        }
        let file = PricesFile {
            currency: body.currency.trim().to_string(),
            prices,
        };
        if let Some(parent) = self.prices_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let text = serde_json::to_string_pretty(&file).map_err(|e| e.to_string())?;
        fs::write(&self.prices_path, text)
            .map_err(|e| format!("cannot write {}: {e}", self.prices_path.display()))?;
        Ok(file)
    }

    pub fn probes(&self) -> Result<Vec<EffortProbe>, String> {
        let conn = self.conn.lock().map_err(|_| "usage database lock poisoned")?;
        let mut stmt = conn
            .prepare("SELECT model, support, levels, at, error FROM effort_probe ORDER BY model")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            out.push(row_to_probe(row).map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn probe(&self, model: &str) -> Result<Option<EffortProbe>, String> {
        let conn = self.conn.lock().map_err(|_| "usage database lock poisoned")?;
        conn.query_row(
            "SELECT model, support, levels, at, error FROM effort_probe WHERE model = ?1",
            params![model],
            row_to_probe,
        )
        .optional()
        .map_err(|e| e.to_string())
    }

    pub fn save_probe(&self, model: &str, levels: &[String], error: Option<&str>) -> Result<(), String> {
        let now = chrono::Utc::now().timestamp() as f64;
        let support = if levels.is_empty() { 0 } else { 1 };
        let conn = self.conn.lock().map_err(|_| "usage database lock poisoned")?;
        conn.execute(
            "INSERT INTO effort_probe(model, support, levels, at, error) VALUES (?1,?2,?3,?4,?5) \
             ON CONFLICT(model) DO UPDATE SET support=excluded.support, levels=excluded.levels, \
             at=excluded.at, error=excluded.error",
            // The legacy table's error column is NOT NULL; "" is how both
            // generations spell "no error".
            params![model, support, levels.join(","), now, error.unwrap_or("")],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn row_to_probe(row: &Row<'_>) -> rusqlite::Result<EffortProbe> {
    let support: i64 = row.get(1)?;
    let levels_text: String = row.get(2)?;
    let parsed: Vec<String> = levels_text
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    let levels = if !parsed.is_empty() {
        Some(parsed)
    } else if support == 0 {
        // `support = 0` with an empty levels string is what a probe that
        // accepted no level writes: a known, definite empty list.
        Some(Vec::new())
    } else {
        // Pre-0.10.2 rows recorded only that "high" worked, with no level list.
        // Their levels are unknown, not an empty list; re-probing is required.
        None
    };
    Ok(EffortProbe {
        model: row.get(0)?,
        levels,
        at: Some(row.get(3)?),
        error: row
            .get::<_, Option<String>>(4)?
            .filter(|text| !text.trim().is_empty()),
    })
}

fn read_summary(row: &Row<'_>) -> rusqlite::Result<UsageSummary> {
    read_summary_offset(row, 0)
}

fn read_summary_offset(row: &Row<'_>, o: usize) -> rusqlite::Result<UsageSummary> {
    Ok(UsageSummary {
        calls: row.get(o)?,
        in_tokens: row.get(o + 1)?,
        out_tokens: row.get(o + 2)?,
        cached_tokens: row.get(o + 3)?,
        latency_ms: row.get(o + 4)?,
        errors: row.get(o + 5)?,
        estimated_calls: row.get(o + 6)?,
        cache_reported_calls: row.get(o + 7)?,
        ttft_ms: row.get(o + 8)?,
        ttft_calls: row.get(o + 9)?,
        stream_calls: row.get(o + 10)?,
        reasoning_tokens: row.get(o + 11)?,
        reasoning_reported_calls: row.get(o + 12)?,
    })
}

fn range_bounds(range: &str, now: chrono::DateTime<Local>) -> (i64, i64) {
    let today = now.date_naive();
    let start_of_day = |date: chrono::NaiveDate| -> i64 {
        local_midnight(date)
    };
    match range {
        "today" => (start_of_day(today), now.timestamp() + 1),
        "yesterday" => {
            let yesterday = today - Duration::days(1);
            (start_of_day(yesterday), start_of_day(today))
        }
        "7d" | "week" => (start_of_day(today - Duration::days(6)), now.timestamp() + 1),
        "month" => {
            let first = chrono::NaiveDate::from_ymd_opt(today.year(), today.month(), 1)
                .unwrap_or(today);
            (start_of_day(first), now.timestamp() + 1)
        }
        "cumulative" | "all" => (0, now.timestamp() + 1),
        _ => (0, now.timestamp() + 1),
    }
}

fn local_midnight(date: chrono::NaiveDate) -> i64 {
    let naive = date.and_hms_opt(0, 0, 0).expect("midnight is valid");
    Local
        .from_local_datetime(&naive)
        .earliest()
        .map(|dt| dt.timestamp())
        .unwrap_or_else(|| Local.from_utc_datetime(&naive).timestamp())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (tempfile::TempDir, UsageStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = UsageStore::open(&dir.path().join("usage.db"), &dir.path().join("prices.json")).unwrap();
        (dir, store)
    }

    fn sample(ts: f64, model: &str, status: i64) -> NewUsage {
        NewUsage {
            ts,
            model: model.into(),
            in_tokens: 100,
            out_tokens: 20,
            cached_tokens: 10,
            latency_ms: 50,
            status,
            is_stream: true,
            estimated: false,
            error: None,
            cache_reported: true,
            ttft_ms: 15,
            reasoning_tokens: 5,
            reasoning_reported: true,
        }
    }

    #[test]
    fn aggregates_and_recent_rows() {
        let (_dir, store) = temp_store();
        let now = chrono::Utc::now().timestamp() as f64;
        store.record(&sample(now, "Alpha", 200), 365).unwrap();
        store.record(&sample(now, "Alpha", 0), 365).unwrap();
        store.record(&sample(now, "Beta", 200), 365).unwrap();
        let report = store.report("today", 50).unwrap();
        let summary = report.summary.as_ref().unwrap();
        assert_eq!(summary.calls, 3);
        assert_eq!(summary.errors, 1);
        assert_eq!(summary.ttft_calls, 3);
        assert_eq!(report.per_model.len(), 2);
        assert_eq!(report.per_model[0].model, "Alpha");
        let recent = store.report("recent", 2).unwrap().rows.unwrap();
        assert_eq!(recent.len(), 2);
    }

    #[test]
    fn probes_round_trip() {
        let (_dir, store) = temp_store();
        assert!(store.probe("Alpha").unwrap().is_none());
        store.save_probe("Alpha", &["low".into(), "high".into()], None).unwrap();
        let p = store.probe("Alpha").unwrap().unwrap();
        assert_eq!(p.levels, Some(vec!["low".to_string(), "high".to_string()]));
        store.save_probe("Beta", &[], Some("none accepted")).unwrap();
        let p = store.probe("Beta").unwrap().unwrap();
        assert_eq!(p.levels, Some(vec![]));
        assert_eq!(store.probes().unwrap().len(), 2);
    }

    #[test]
    fn prices_are_validated_and_costed() {
        let (_dir, store) = temp_store();
        let mut prices = BTreeMap::new();
        prices.insert("Alpha".into(), PriceEntry { input: 2.0, cached: 0.5, output: 4.0 });
        store
            .save_prices(&PricesResponse { currency: "USD".into(), prices })
            .unwrap();
        let now = chrono::Utc::now().timestamp() as f64;
        store.record(&sample(now, "Alpha", 200), 365).unwrap();
        let report = store.report("today", 50).unwrap();
        assert_eq!(report.currency, "USD");
        let cost = report.per_model[0].cost.unwrap();
        // (90 fresh * 2 + 10 cached * 0.5 + 20 output * 4) / 1e6
        assert!((cost - 0.000265).abs() < 1e-12);
    }

    #[test]
    fn brings_a_legacy_python_database_forward_without_losing_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                r#"
                CREATE TABLE usage (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts REAL NOT NULL,
                    model TEXT NOT NULL,
                    in_tokens INTEGER NOT NULL DEFAULT 0,
                    out_tokens INTEGER NOT NULL DEFAULT 0,
                    cached_tokens INTEGER NOT NULL DEFAULT 0,
                    latency_ms INTEGER NOT NULL DEFAULT 0,
                    status INTEGER NOT NULL,
                    is_stream INTEGER NOT NULL DEFAULT 0,
                    estimated INTEGER NOT NULL DEFAULT 0,
                    error TEXT NOT NULL DEFAULT ''
                );
                INSERT INTO usage(ts, model, in_tokens, out_tokens, status)
                    VALUES (1000.0, 'Legacy', 11, 22, 200);
                CREATE TABLE effort_probe (
                    model TEXT PRIMARY KEY,
                    support INTEGER NOT NULL,
                    at REAL NOT NULL,
                    err TEXT NOT NULL DEFAULT '',
                    levels TEXT NOT NULL DEFAULT ''
                );
                INSERT INTO effort_probe VALUES ('Legacy', 1, 123.0, '', 'low,high');
                INSERT INTO effort_probe VALUES ('OldOnlyHigh', 1, 1.0, '', '');
                CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
                "#,
            )
            .unwrap();
        }

        let store = UsageStore::open(&path, &dir.path().join("prices.json")).unwrap();
        let legacy = store.probe("Legacy").unwrap().unwrap();
        assert_eq!(legacy.levels, Some(vec!["low".to_string(), "high".to_string()]));
        // The old "support only" rows have no level list -> unknown, not [].
        assert_eq!(store.probe("OldOnlyHigh").unwrap().unwrap().levels, None);

        // Writes after migration must satisfy the legacy NOT NULL columns.
        store.save_probe("Legacy", &["high".into()], None).unwrap();
        store.record(&sample(2000.0, "Legacy", 200), 365).unwrap();
        let recent = store.recent(5).unwrap();
        assert_eq!(recent.len(), 2);
        assert_eq!(recent[0].error, None);
        assert_eq!(recent[0].cached_tokens, 10);
        // The added-with-default columns read as "not measured", not as a value.
        assert_eq!(recent[1].ttft_ms, 0);
        assert!(!recent[1].reasoning_reported);
    }
}
