"""Treasure Data REST Query API helpers for Hospitality Analytics.

Configuration (via environment variables or a .env file):
  TD_API_KEY   — required  ; your TD service-account API key
  TD_ENDPOINT  — optional  ; API hostname (no protocol prefix)
                             US    : api.treasuredata.com        (default)
                             EU    : api.eu01.treasuredata.com
                             Tokyo : api.ap02.treasuredata.com
  TD_DATABASE  — optional  ; default database to query
                             (defaults to 'td_consumption_layer')

Usage example
-------------
  from td_client import td_list_tables, td_get_schema, td_run_query

  # List all tables in the consumption layer
  for t in td_list_tables():
      print(t["name"], t["count"])

  # Inspect a table's columns
  cols = td_get_schema("my_table")

  # Run a Presto SELECT and get back a list of dicts
  rows = td_run_query("SELECT * FROM my_table LIMIT 10")
"""

import os
import time
import traceback
from datetime import datetime

TD_API_KEY  = os.environ.get("TD_API_KEY",  "").strip()
TD_ENDPOINT = os.environ.get("TD_ENDPOINT", "api.treasuredata.com").strip()
TD_DATABASE = os.environ.get("TD_DATABASE", "td_consumption_layer").strip()

# ── Session Query Log ─────────────────────────────────────────────────────────
# Every TD call is appended here for the verification tab.
_query_log: list[dict] = []
_log_seq = 0  # monotonic counter


def td_get_query_log() -> list[dict]:
    """Return a copy of the session query log (newest first)."""
    return list(reversed(_query_log))


def td_clear_query_log() -> None:
    """Clear the session query log."""
    global _log_seq
    _query_log.clear()
    _log_seq = 0


def _log_entry(*, kind: str, sql: str | None = None, table: str | None = None,
               database: str | None = None, caller: str | None = None) -> dict:
    """Create a new log entry and append it. Returns the entry so callers can
    update it with timing / results after the call completes."""
    global _log_seq
    _log_seq += 1
    entry = {
        "seq":        _log_seq,
        "kind":       kind,          # "query", "schema", "list_tables", "discover"
        "sql":        sql,
        "table":      table,
        "database":   database or TD_DATABASE,
        "caller":     caller or _get_caller(),
        "status":     "running",     # "running" → "ok" | "error" | "timeout"
        "started_at": datetime.now().isoformat(timespec="milliseconds"),
        "finished_at": None,
        "elapsed_ms": None,
        "job_id":     None,
        "row_count":  None,
        "col_count":  None,
        "columns":    None,
        "error":      None,
        "traceback":  None,
    }
    _query_log.append(entry)
    return entry


def _finish_entry(entry: dict, *, status: str = "ok", row_count: int | None = None,
                  col_count: int | None = None, columns: list | None = None,
                  job_id: str | None = None, error: str | None = None,
                  tb: str | None = None):
    """Mark a log entry as finished."""
    now = datetime.now()
    entry["finished_at"] = now.isoformat(timespec="milliseconds")
    started = datetime.fromisoformat(entry["started_at"])
    entry["elapsed_ms"] = round((now - started).total_seconds() * 1000)
    entry["status"]     = status
    entry["row_count"]  = row_count
    entry["col_count"]  = col_count
    entry["columns"]    = columns
    entry["job_id"]     = job_id
    entry["error"]      = error
    entry["traceback"]  = tb


def _get_caller() -> str:
    """Walk the stack to find the first frame outside td_client.py."""
    for frame_info in traceback.extract_stack():
        if "td_client" not in frame_info.filename and frame_info.filename != __file__:
            return f"{os.path.basename(frame_info.filename)}:{frame_info.lineno} {frame_info.name}"
    return "unknown"


# Known tables in the consumption layer used by this application
KNOWN_TABLES = [
    "hospitality_analytics",
    "wineclub_analytics",
    "customer_brand_ltv_analytics",
]


def td_is_configured() -> bool:
    """Return True if a TD_API_KEY is available."""
    return bool(TD_API_KEY)


def td_discover_tables(
    tables: list[str] | None = None,
    database: str | None = None,
) -> list[dict]:
    """Return schema + row-count for each of the known consumption-layer tables.

    Parameters
    ----------
    tables   : list of table names to inspect; defaults to KNOWN_TABLES
    database : TD database name; defaults to TD_DATABASE

    Returns
    -------
    List of dicts::

        [
          {
            "table":    "hospitality_analytics",
            "database": "td_consumption_layer",
            "count":    123456,
            "columns":  [{"name": "CDP_CUSTOMER_ID", "type": "string"}, ...]
          },
          ...
        ]
    """
    db      = database or TD_DATABASE
    targets = tables   or KNOWN_TABLES
    results = []
    log = _log_entry(kind="discover", table=",".join(targets), database=db)

    try:
        with _td_client() as client:
            for tbl in targets:
                entry = {"table": tbl, "database": db, "count": None, "columns": [],
                         "error": None}
                try:
                    t = client.table(db, tbl)
                    raw_schema = getattr(t, "schema", None) or []
                    entry["count"]   = getattr(t, "count", None)
                    entry["columns"] = [{"name": col[0], "type": col[1]}
                                        for col in raw_schema]
                except Exception as exc:  # table may not exist yet
                    entry["error"] = str(exc)
                results.append(entry)

        total_cols = sum(len(e["columns"]) for e in results)
        _finish_entry(log, row_count=len(results), col_count=total_cols)
    except Exception as exc:
        _finish_entry(log, status="error", error=str(exc), tb=traceback.format_exc())
        raise

    return results


def _td_client():
    """Create and return an authenticated tdclient.Client.

    Raises RuntimeError if TD_API_KEY is not set.
    """
    import tdclient  # imported lazily so missing package only errors on actual use
    if not TD_API_KEY:
        raise RuntimeError(
            "TD_API_KEY environment variable is not set.\n"
            "Set it before starting the server, e.g.:\n"
            "  export TD_API_KEY=<your-api-key>\n"
            "Or add it to a .env file in the project root."
        )
    return tdclient.Client(apikey=TD_API_KEY, endpoint=TD_ENDPOINT)


# ── Table / schema helpers ────────────────────────────────────────────────────

def td_list_tables(database: str | None = None) -> list[dict]:
    """Return a list of dicts describing every table in *database*.

    Each dict contains: name, count, created_at, updated_at.
    """
    db = database or TD_DATABASE
    log = _log_entry(kind="list_tables", database=db)
    try:
        with _td_client() as client:
            tables = client.tables(db)
            result = [
                {
                    "name":       t.name,
                    "count":      t.count,
                    "created_at": str(getattr(t, "created_at", "") or ""),
                    "updated_at": str(getattr(t, "updated_at", "") or ""),
                }
                for t in sorted(tables, key=lambda t: t.name)
            ]
        _finish_entry(log, row_count=len(result))
        return result
    except Exception as exc:
        _finish_entry(log, status="error", error=str(exc), tb=traceback.format_exc())
        raise


def td_get_schema(table: str, database: str | None = None) -> list[dict]:
    """Return [{name, type}, …] for every column in *table*.

    Column types are as reported by the TD metadata API (e.g. "string",
    "long", "double", "array").
    """
    db = database or TD_DATABASE
    log = _log_entry(kind="schema", table=table, database=db)
    try:
        with _td_client() as client:
            t = client.table(db, table)
            raw_schema = getattr(t, "schema", None) or []
            result = [{"name": col[0], "type": col[1]} for col in raw_schema]
        _finish_entry(log, col_count=len(result),
                      columns=[c["name"] for c in result])
        return result
    except Exception as exc:
        _finish_entry(log, status="error", error=str(exc), tb=traceback.format_exc())
        raise


# ── Query helper ──────────────────────────────────────────────────────────────

def td_run_query(
    sql: str,
    database: str | None = None,
    timeout: int = 600,
    query_type: str = "presto",
) -> list[dict]:
    """Submit a Presto SELECT query to Treasure Data, wait, and return results.

    Parameters
    ----------
    sql        : Presto SQL to execute (must be a SELECT)
    database   : TD database name; defaults to TD_DATABASE env var
    timeout    : seconds to wait before raising a TimeoutError (default 600)
    query_type : 'presto' (default) or 'hive'

    Returns
    -------
    List of dicts, one per result row, keyed by column name.

    Raises
    ------
    RuntimeError  if the job fails on the TD side
    TimeoutError  if the job does not finish within *timeout* seconds
    """
    db = database or TD_DATABASE
    elapsed = 0
    poll_interval = 3   # seconds between status polls
    log = _log_entry(kind="query", sql=sql, database=db)

    try:
        with _td_client() as client:
            job = client.query(db, sql, type=query_type)
            job_id = job.job_id
            log["job_id"] = job_id
            print(f"[td] Job {job_id} submitted  db={db}  type={query_type}")

            while not job.finished():
                time.sleep(poll_interval)
                elapsed += poll_interval
                job = client.job(job_id)
                print(f"[td] Job {job_id}  status={job.status()}  elapsed={elapsed}s")
                if elapsed >= timeout:
                    _finish_entry(log, status="timeout", job_id=str(job_id),
                                  error=f"Timed out after {timeout}s (status: {job.status()})")
                    raise TimeoutError(
                        f"TD job {job_id} did not finish within {timeout}s "
                        f"(last status: {job.status()})"
                    )

            if not job.success():
                _finish_entry(log, status="error", job_id=str(job_id),
                              error=f"Job failed with status '{job.status()}'")
                raise RuntimeError(
                    f"TD job {job_id} failed with status '{job.status()}'"
                )

            # Build column-name list from result schema
            raw_schema = getattr(job, "result_schema", None) or []
            col_names  = [c[0] for c in raw_schema]

            rows = []
            for row in job.result():
                if col_names:
                    rows.append(dict(zip(col_names, row)))
                else:
                    rows.append({"values": list(row)})

            print(f"[td] Job {job_id}  rows={len(rows)}")
            _finish_entry(log, row_count=len(rows), col_count=len(col_names),
                          columns=col_names, job_id=str(job_id))
            return rows

    except (TimeoutError, RuntimeError):
        raise
    except Exception as exc:
        _finish_entry(log, status="error", error=str(exc), tb=traceback.format_exc())
        raise
