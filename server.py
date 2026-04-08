#!/usr/bin/env python3
"""Hospitality Analytics — UI server.

Data source: Treasure Data  (td_consumption_layer database)
  Primary table : hospitality_analytics
  Wine club     : wineclub_analytics
  LTV           : customer_brand_ltv_analytics

Serves static files from ui/ and exposes:
  GET  /api/schema              — table schema (column names + types)
  GET  /api/filter-options      — distinct Business Name & Experience Name values
  POST /api/run-analysis        — SSE: run all queries + stream Gemini narrative
  POST /api/geo-data            — geographic distribution (states + international)
  POST /api/reservation-details — reservation metrics grouped by fiscal year
"""

import csv
import io
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from decimal import Decimal
from datetime import date, datetime

import td_client as _td

UI_DIR = Path(__file__).parent / "ui"

# Primary TD table used by most analysis endpoints
TD_TABLE          = "hospitality_analytics"
TD_WC_TABLE       = "wineclub_analytics"
TD_LTV_TABLE      = "customer_brand_ltv_analytics"
TD_AUDIENCE_TABLE = "customer_audiences"

# Mapping from hospitality_analytics.business_name → wineclub_analytics.shop_name
_BIZ_TO_SHOP = {
    "Arch & Tower":                                   None,
    "Booker Vineyard":                                "Booker Wines",
    "Copper & Kings Distillery & Rooftop Bar":         None,
    "High West Distillery and Tasting Room in Wanship": "high-west-whiskey",
    "Lingua Franca":                                  "Lingua Franca",
    "My Favorite Neighbor - Paso Robles":             "My Favorite Neighbor",
    "Nelson's Green Brier Distillery":                "nelsons-green-brier",
    "Robert Mondavi Winery":                          "robert-mondavi-winery",
    "SALDO Salon":                                    None,
    "Simi Winery":                                    "simiwinery",
    "The Nelson Cottage by High West":                "high-west-whiskey",
    "The Prisoner Wine Company":                      "theprisonerwinecompany",
    "To Kalon Collective":                            "tokalonvineyardcompany",
}

# Module-level caches
_schema_cache  = None   # {col_name: field_type}
_filter_cache  = {}     # {col_type: [values]}

FILTER_CACHE_PATH = Path(__file__).parent / ".filter_options_cache.json"


def _load_filter_cache() -> dict | None:
    """Return cached filter options if they were written today, else None."""
    try:
        if not FILTER_CACHE_PATH.exists():
            return None
        raw = json.loads(FILTER_CACHE_PATH.read_text())
        if raw.get("cache_date") == date.today().isoformat():
            print("[filter_options] serving from disk cache")
            return raw["data"]
    except Exception as exc:
        print(f"[filter_options] cache read error: {exc}")
    return None


def _save_filter_cache(data: dict) -> None:
    """Persist filter options to disk with today's date stamp."""
    try:
        FILTER_CACHE_PATH.write_text(
            json.dumps({"cache_date": date.today().isoformat(), "data": data})
        )
        print("[filter_options] cache written to disk")
    except Exception as exc:
        print(f"[filter_options] cache write error: {exc}")

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js":   "application/javascript",
    ".css":  "text/css",
    ".json": "application/json",
    ".png":  "image/png",
    ".jpg":  "image/jpeg",
    ".ico":  "image/x-icon",
    ".svg":  "image/svg+xml",
}

# Known US state abbreviations for geo classification
US_STATE_ABBR = {
    'AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA',
    'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
    'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT',
    'VA','WA','WV','WI','WY','DC',
}

US_STATE_NAMES = {
    'ALABAMA','ALASKA','ARIZONA','ARKANSAS','CALIFORNIA','COLORADO','CONNECTICUT',
    'DELAWARE','FLORIDA','GEORGIA','HAWAII','IDAHO','ILLINOIS','INDIANA','IOWA',
    'KANSAS','KENTUCKY','LOUISIANA','MAINE','MARYLAND','MASSACHUSETTS','MICHIGAN',
    'MINNESOTA','MISSISSIPPI','MISSOURI','MONTANA','NEBRASKA','NEVADA',
    'NEW HAMPSHIRE','NEW JERSEY','NEW MEXICO','NEW YORK','NORTH CAROLINA',
    'NORTH DAKOTA','OHIO','OKLAHOMA','OREGON','PENNSYLVANIA','RHODE ISLAND',
    'SOUTH CAROLINA','SOUTH DAKOTA','TENNESSEE','TEXAS','UTAH','VERMONT',
    'VIRGINIA','WASHINGTON','WEST VIRGINIA','WISCONSIN','WYOMING',
    'DISTRICT OF COLUMBIA',
}

STATE_NAME_TO_ABBR = {
    'ALABAMA':'AL','ALASKA':'AK','ARIZONA':'AZ','ARKANSAS':'AR','CALIFORNIA':'CA',
    'COLORADO':'CO','CONNECTICUT':'CT','DELAWARE':'DE','FLORIDA':'FL','GEORGIA':'GA',
    'HAWAII':'HI','IDAHO':'ID','ILLINOIS':'IL','INDIANA':'IN','IOWA':'IA',
    'KANSAS':'KS','KENTUCKY':'KY','LOUISIANA':'LA','MAINE':'ME','MARYLAND':'MD',
    'MASSACHUSETTS':'MA','MICHIGAN':'MI','MINNESOTA':'MN','MISSISSIPPI':'MS',
    'MISSOURI':'MO','MONTANA':'MT','NEBRASKA':'NE','NEVADA':'NV',
    'NEW HAMPSHIRE':'NH','NEW JERSEY':'NJ','NEW MEXICO':'NM','NEW YORK':'NY',
    'NORTH CAROLINA':'NC','NORTH DAKOTA':'ND','OHIO':'OH','OKLAHOMA':'OK',
    'OREGON':'OR','PENNSYLVANIA':'PA','RHODE ISLAND':'RI','SOUTH CAROLINA':'SC',
    'SOUTH DAKOTA':'SD','TENNESSEE':'TN','TEXAS':'TX','UTAH':'UT','VERMONT':'VT',
    'VIRGINIA':'VA','WASHINGTON':'WA','WEST VIRGINIA':'WV','WISCONSIN':'WI',
    'WYOMING':'WY','DISTRICT OF COLUMBIA':'DC',
}


# ── Treasure Data query helpers ───────────────────────────────────────────────

def _run_query(sql, table=None):
    """Execute Presto SQL against TD and return list of dicts.

    Values are normalised to JSON-serialisable Python types.
    """
    rows = _td.td_run_query(sql)
    result = []
    for row in rows:
        rec = {}
        for k, v in row.items():
            if isinstance(v, (date, datetime)):
                rec[k] = v.isoformat()
            elif isinstance(v, Decimal):
                rec[k] = float(v)
            elif isinstance(v, float) and (v != v):   # NaN
                rec[k] = None
            else:
                rec[k] = v
        result.append(rec)
    return result


def _get_schema():
    """Return {col_name: td_type} dict for the primary table, cached."""
    global _schema_cache
    if _schema_cache is not None:
        return _schema_cache
    try:
        cols = _td.td_get_schema(TD_TABLE)
        # Normalise TD types to uppercase to match the rest of the logic
        _schema_cache = {c["name"]: c["type"].upper() for c in cols}
        print(f"[schema] {len(_schema_cache)} columns loaded from TD:{TD_TABLE}")
        print(f"[schema] columns: {list(_schema_cache.keys())}")
    except Exception as exc:
        print(f"[schema] WARN — could not load schema from TD: {exc}")
        _schema_cache = {}
    return _schema_cache


def _find_col(schema, *candidates):
    """Return first column that matches any candidate name (case-insensitive)."""
    lower = {k.lower(): k for k in schema}
    for c in candidates:
        found = lower.get(c.lower())
        if found:
            return found
    return None


def _find_cols_containing(schema, *keywords):
    """Return all column names whose name contains ALL of the given keywords (case-insensitive)."""
    result = []
    for col in schema:
        cl = col.lower()
        if all(kw.lower() in cl for kw in keywords):
            result.append(col)
    return sorted(result)


def _classify_field_names(schema):
    """Discover field name mappings from schema."""
    return {
        "biz_col":    _find_col(schema, "BUSINESS_NAME", "WINERY_NAME", "PROPERTY_NAME", "LOCATION_NAME", "BRAND_NAME"),
        "exp_col":    _find_col(schema, "EXPERIENCE_NAME", "EXPERIENCE_TYPE", "EXPERIENCE", "TASTING_EXPERIENCE"),
        "date_col":   _find_col(schema, "VISIT_DATE", "RESERVATION_DATE", "RESERVATION_VISIT_DATE", "RES_DATE", "VISIT_DT"),
        "party_col":  _find_col(schema, "PARTYSIZE", "PARTY_SIZE", "PARTY_SIZE_ACTUAL", "GROUP_SIZE", "NUM_GUESTS"),
        "state_col":  _find_col(schema, "STATE", "VISIT_STATE", "GUEST_STATE"),
        "country_col":_find_col(schema, "COUNTRY_CODE", "COUNTRY_OF_ORIGIN", "HOME_COUNTRY", "GUEST_COUNTRY", "COUNTRY", "VISITOR_COUNTRY"),
        "fy_col":     _find_col(schema, "RESERVATION_WITHIN_FISCAL_YEAR", "FISCAL_YEAR", "FY"),
        "pre_spend_cols":  (_find_cols_containing(schema, "spend", "pre") or
                           _find_cols_containing(schema, "pre", "reservation")),
        "post_spend_cols": (_find_cols_containing(schema, "spend", "post") or
                           _find_cols_containing(schema, "post", "reservation")),
        # Preferred single-column totals (avoids NULL-propagation when summing many cols)
        "pre_total_col":   _find_col(schema, "PRE_RESERVATION_TOTAL_BRAND",
                                    "PRE_TOTAL_SPEND", "PRE_VISIT_TOTAL"),
        "post_total_col":  _find_col(schema, "POST_RESERVATION_TOTAL_BRAND",
                                    "POST_TOTAL_SPEND", "POST_VISIT_TOTAL"),
        "wc_visit_cols":   (_find_cols_containing(schema, "wine_club") or
                           _find_cols_containing(schema, "wineclub")),
        "wc_active_col":   _find_col(schema, "ACTIVEWINECLUBCOUNTATRESERVATIONTIME", "ACTIVE_WINE_CLUB_COUNT", "ACTIVEWINECLUBCOUNT"),
        "wc_visit_day_col":_find_col(schema, "VISITDAYWINECLUBCOUNT", "VISIT_DAY_WINE_CLUB_COUNT", "VISITDAY_WINECLUB_COUNT"),
        "wc_post_col":     _find_col(schema, "VISITWINECLUBCOUNTPOSTVISITALLTIME", "POST_VISIT_WINE_CLUB_COUNT", "POSTVISIT_WINECLUB_COUNT"),
        "visit_day_total_col": _find_col(schema, "TOTAL_WITHIN_2_DAYS_OF_VISIT_BRAND"),
        "age_col":         _find_col(schema, "AGE", "VISITOR_AGE", "GUEST_AGE", "CUSTOMER_AGE"),
    }


def _build_where(filters, schema):
    """Build a Presto WHERE clause from filter dict.

    Presto differences from BigQuery:
      - Identifiers quoted with double-quotes, not backticks
      - No SAFE_CAST; use TRY_CAST
      - Date parsing: date_parse(str, '%m/%d/%Y') not SAFE.PARSE_DATE
      - String literals use single-quoted values (same as BQ)
    """
    conditions = []
    fields     = _classify_field_names(schema)

    biz_names = filters.get("business_names", [])
    if biz_names and fields["biz_col"]:
        col    = fields["biz_col"]
        quoted = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}'" for n in biz_names)
        conditions.append(f'"{col}" IN ({quoted})')

    exp_names = filters.get("experience_names", [])
    if exp_names and fields["exp_col"]:
        col    = fields["exp_col"]
        quoted = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}'" for n in exp_names)
        conditions.append(f'"{col}" IN ({quoted})')

    fy_values = filters.get("fiscal_years", [])
    if fy_values and fields["fy_col"]:
        col    = fields["fy_col"]
        quoted = ", ".join(f"'{v.replace(chr(39), chr(39)*2)}'" for v in fy_values)
        conditions.append(f'"{col}" IN ({quoted})')

    audience_names = filters.get("audience_names", [])
    if audience_names:
        cid_col = _find_col(schema, "CDP_CUSTOMER_ID", "CUSTOMER_ID", "CID")
        biz_col = fields["biz_col"]
        if cid_col:
            quoted = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}'" for n in audience_names)
            if biz_col:
                conditions.append(
                    f'("{cid_col}", "{biz_col}") IN ('
                    f'SELECT "cdp_customer_id", "shop_name" FROM {TD_AUDIENCE_TABLE} '
                    f'WHERE "audience_name" IN ({quoted}))'
                )
            else:
                conditions.append(
                    f'"{cid_col}" IN ('
                    f'SELECT "cdp_customer_id" FROM {TD_AUDIENCE_TABLE} '
                    f'WHERE "audience_name" IN ({quoted}))'
                )

    date_from = (filters.get("date_from") or "").strip()
    date_to   = (filters.get("date_to")   or "").strip()
    if (date_from or date_to) and fields["date_col"]:
        col      = fields["date_col"]
        col_type = schema.get(col, "STRING").upper()
        # Build a DATE expression that works for the actual TD column type.
        # In TD/Presto, TIMESTAMP columns can be cast with CAST(x AS DATE);
        # STRING columns holding 'M/D/YYYY H:MM' need date_parse + regexp.
        if col_type == "DATE":
            date_expr = f'"{col}"'
        elif col_type in ("TIMESTAMP",):
            date_expr = f'CAST("{col}" AS DATE)'
        else:  # STRING — extract date portion then parse as M/D/YYYY
            date_expr = (
                f"date_parse(regexp_extract(\"{col}\", '(\\d+/\\d+/\\d+)'), "
                f"'%m/%d/%Y')"
            )
        if date_from:
            conditions.append(f"{date_expr} >= DATE '{date_from}'")
        if date_to:
            conditions.append(f"{date_expr} <= DATE '{date_to}'")

    return " AND ".join(conditions) if conditions else "1=1"


# ── HTTP Handler ──────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):

    def log_message(self, fmt, *args):
        print(f"[http] {fmt % args}")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/schema":
            self._handle_schema()
        elif parsed.path == "/api/filter-options":
            self._handle_filter_options()
        elif parsed.path == "/api/verification-log":
            self._handle_verification_log()
        elif parsed.path == "/api/td/status":
            self._handle_td_status()
        elif parsed.path == "/api/td/tables":
            self._handle_td_tables()
        elif parsed.path == "/api/td/schema":
            self._handle_td_schema(parsed)
        elif parsed.path == "/api/td/discover":
            self._handle_td_discover()
        else:
            self._serve_static(parsed.path)

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/run-analysis":
            self._handle_run_analysis()
        elif parsed.path == "/api/geo-data":
            self._handle_geo_data()
        elif parsed.path == "/api/reservation-details":
            self._handle_reservation_details()
        elif parsed.path == "/api/wine-club":
            self._handle_wine_club()
        elif parsed.path == "/api/clv":
            self._handle_clv()
        elif parsed.path == "/api/td/query":
            self._handle_td_query()
        elif parsed.path == "/api/td/preview":
            self._handle_td_preview()
        else:
            self.send_response(404)
            self.end_headers()

    # ── Helpers ───────────────────────────────────────────────────────────────

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin",  "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, status, data):
        body = json.dumps(data, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        length = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(length)) if length else {}

    def _serve_static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        file_path = UI_DIR / path.lstrip("/")
        if not file_path.is_file():
            self.send_response(404)
            self.end_headers()
            return
        ctype = CONTENT_TYPES.get(file_path.suffix.lower(), "application/octet-stream")
        data  = file_path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type",   ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache, must-revalidate")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def _sse_start(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self._cors()
        self.end_headers()

    def _sse(self, event_type, data):
        payload = json.dumps({"type": event_type, **data}, default=str)
        self.wfile.write(f"data: {payload}\n\n".encode())
        self.wfile.flush()

    # ── /api/schema ───────────────────────────────────────────────────────────

    def _handle_schema(self):
        try:
            schema = _get_schema()
            fields = _classify_field_names(schema)
            self._json(200, {"columns": list(schema.keys()), "types": schema, "fields": fields})
        except Exception as exc:
            self._json(500, {"error": str(exc)})

    # ── /api/verification-log ─────────────────────────────────────────────────

    def _handle_verification_log(self):
        """Return the session query log for the verification tab."""
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if "clear" in qs:
            _td.td_clear_query_log()
            self._json(200, {"cleared": True})
            return
        log = _td.td_get_query_log()
        # Summary stats
        total     = len(log)
        ok_count  = sum(1 for e in log if e["status"] == "ok")
        err_count = sum(1 for e in log if e["status"] == "error")
        tmo_count = sum(1 for e in log if e["status"] == "timeout")
        run_count = sum(1 for e in log if e["status"] == "running")
        total_ms  = sum(e.get("elapsed_ms") or 0 for e in log)
        total_rows = sum(e.get("row_count") or 0 for e in log)
        self._json(200, {
            "summary": {
                "total_calls":   total,
                "ok":            ok_count,
                "errors":        err_count,
                "timeouts":      tmo_count,
                "running":       run_count,
                "total_time_ms": total_ms,
                "total_rows":    total_rows,
            },
            "entries": log,
        })

    # ── /api/filter-options ───────────────────────────────────────────────────

    def _handle_filter_options(self):
        try:
            cached = _load_filter_cache()
            if cached is not None:
                self._json(200, cached)
                return

            schema = _get_schema()
            fields = _classify_field_names(schema)
            result = {"fields": fields, "business_names": [], "experience_names": [],
                      "biz_exp_map": {}, "fiscal_years": [], "audience_options": []}

            biz_col = fields["biz_col"]
            exp_col = fields["exp_col"]

            if biz_col and exp_col:
                # Single query returns all biz/exp pairs — used for both lists and cross-filter map
                rows = _run_query(
                    f'SELECT DISTINCT "{biz_col}" AS biz, "{exp_col}" AS exp '
                    f'FROM {TD_TABLE} '
                    f'WHERE "{biz_col}" IS NOT NULL AND "{exp_col}" IS NOT NULL '
                    f'ORDER BY 1, 2 LIMIT 10000'
                )
                biz_set = set()
                exp_set = set()
                biz_exp_map = {}   # {biz_name: [exp_name, ...]}
                for r in rows:
                    b, e = r.get("biz"), r.get("exp")
                    if b: biz_set.add(b)
                    if e: exp_set.add(e)
                    if b and e:
                        biz_exp_map.setdefault(b, []).append(e)
                result["business_names"]  = sorted(biz_set)
                result["experience_names"] = sorted(exp_set)
                result["biz_exp_map"]     = biz_exp_map
                print(f"[filter_options] {len(result['business_names'])} businesses, "
                      f"{len(result['experience_names'])} experiences")

            elif biz_col:
                rows = _run_query(
                    f'SELECT DISTINCT "{biz_col}" AS val FROM {TD_TABLE} '
                    f'WHERE "{biz_col}" IS NOT NULL ORDER BY 1 LIMIT 500'
                )
                result["business_names"] = [r["val"] for r in rows if r.get("val")]

            elif exp_col:
                rows = _run_query(
                    f'SELECT DISTINCT "{exp_col}" AS val FROM {TD_TABLE} '
                    f'WHERE "{exp_col}" IS NOT NULL ORDER BY 1 LIMIT 500'
                )
                result["experience_names"] = [r["val"] for r in rows if r.get("val")]

            fy_col = fields["fy_col"]
            if fy_col:
                fy_rows = _run_query(
                    f'SELECT DISTINCT "{fy_col}" AS val FROM {TD_TABLE} '
                    f'WHERE "{fy_col}" IS NOT NULL ORDER BY 1'
                )
                result["fiscal_years"] = [r["val"] for r in fy_rows if r.get("val")]
                print(f"[filter_options] {len(result['fiscal_years'])} fiscal years")

            # Audience options — queried from customer_audiences lookup table
            try:
                aud_rows = _run_query(
                    f'SELECT DISTINCT audience_name AS value, audience_label AS label '
                    f'FROM {TD_AUDIENCE_TABLE} '
                    f'WHERE audience_name IS NOT NULL ORDER BY 2'
                )
                result["audience_options"] = [
                    {"value": r["value"], "label": r.get("label") or r["value"]}
                    for r in aud_rows if r.get("value")
                ]
                print(f"[filter_options] {len(result['audience_options'])} audiences")
            except Exception as aud_exc:
                print(f"[filter_options] audience table not available: {aud_exc}")

            _save_filter_cache(result)
            self._json(200, result)
        except Exception as exc:
            print(f"[filter_options] ERROR: {exc}")
            self._json(500, {"error": str(exc)})

    # ── /api/run-analysis (SSE) ───────────────────────────────────────────────

    def _handle_run_analysis(self):
        body    = self._read_body()
        filters = body.get("filters", {})
        skip_ai = bool(body.get("skip_ai", False))

        self._sse_start()
        sse = self._sse

        try:
            schema = _get_schema()
            fields = _classify_field_names(schema)
            where  = _build_where(filters, schema)

            party_col = fields["party_col"] or "PARTYSIZE"
            biz_col   = fields["biz_col"]
            exp_col   = fields["exp_col"]
            fy_col    = fields["fy_col"] or "RESERVATION_WITHIN_FISCAL_YEAR"
            state_col = fields["state_col"] or "STATE"

            # ── Step 1: KPI totals ────────────────────────────────────────────
            sse("step", {"name": "kpi", "message": "Querying key performance metrics…"})

            pre_cols  = fields["pre_spend_cols"]
            post_cols = fields["post_spend_cols"]
            wc_cols   = fields["wc_visit_cols"]

            # Classify wine club columns
            wc_visit_day  = next((c for c in wc_cols if 'visit_day' in c.lower() or
                                  ('visit' in c.lower() and 'post' not in c.lower())), None)
            wc_post_visit = next((c for c in wc_cols if 'post' in c.lower()), None)
            # Fallback: use first two
            if not wc_visit_day and len(wc_cols) >= 1:
                wc_visit_day = wc_cols[0]
            if not wc_post_visit and len(wc_cols) >= 2:
                wc_post_visit = wc_cols[1]

            # Use COALESCE so NULL columns contribute 0, not poison the whole sum
            def _sum_expr(col): return f'COALESCE(SUM(TRY_CAST("{col}" AS DOUBLE)), 0)'
            def _wc_expr(col):
                return f'COALESCE(SUM(TRY_CAST("{col}" AS BIGINT)), 0)'

            # Prefer the dedicated total column; fall back to summing category cols
            pre_total_col  = fields.get("pre_total_col")
            post_total_col = fields.get("post_total_col")
            pre_total_expr  = (_sum_expr(pre_total_col) if pre_total_col
                               else " + ".join(_sum_expr(c) for c in pre_cols) if pre_cols
                               else "NULL")
            post_total_expr = (_sum_expr(post_total_col) if post_total_col
                               else " + ".join(_sum_expr(c) for c in post_cols) if post_cols
                               else "NULL")
            wc_visit_expr   = _wc_expr(wc_visit_day)  if wc_visit_day  else "NULL"
            wc_post_expr    = _wc_expr(wc_post_visit) if wc_post_visit else "NULL"

            # ── Steps 1 + 4: KPI totals + Fiscal year trend (single ROLLUP query) ──
            _kpi_fy = _run_query(f"""
            SELECT
              "{fy_col}"                                         AS fiscal_year,
              GROUPING("{fy_col}")                               AS is_total,
              COUNT(*)                                           AS reservations,
              SUM(TRY_CAST("{party_col}" AS BIGINT))            AS visitors,
              {pre_total_expr}                                   AS pre_spend,
              {post_total_expr}                                  AS post_spend,
              {wc_visit_expr}                                    AS wc_visit_day,
              {wc_post_expr}                                     AS wc_post_visit
            FROM {TD_TABLE}
            WHERE {where}
            GROUP BY ROLLUP("{fy_col}")
            ORDER BY "{fy_col}" NULLS LAST
            """)
            _total = next((r for r in _kpi_fy if r.get("is_total") == 1), {})
            kpi = {
                "total_reservations":  _total.get("reservations"),
                "total_visitors":      _total.get("visitors"),
                "total_pre_spend":     _total.get("pre_spend"),
                "total_post_spend":    _total.get("post_spend"),
                "wc_visit_day_count":  _total.get("wc_visit_day"),
                "wc_post_visit_count": _total.get("wc_post_visit"),
            }
            sse("kpi", {"data": kpi})

            # ── Steps 2 + 3: Business + Experience breakdown (single GROUPING SETS query) ──
            sse("step", {"name": "business", "message": "Analyzing business performance…"})
            biz_rows = []
            exp_rows = []
            if biz_col and exp_col:
                _biz_exp = _run_query(f"""
                SELECT
                  "{biz_col}"                                        AS business_name,
                  "{exp_col}"                                        AS experience_name,
                  GROUPING("{biz_col}", "{exp_col}")                 AS grp_bits,
                  COUNT(*)                                           AS reservations,
                  SUM(TRY_CAST("{party_col}" AS BIGINT))            AS visitors,
                  {pre_total_expr}                                   AS pre_spend,
                  {post_total_expr}                                  AS post_spend
                FROM {TD_TABLE}
                WHERE {where}
                GROUP BY GROUPING SETS ("{biz_col}", "{exp_col}")
                """)
                biz_rows = sorted(
                    [r for r in _biz_exp if r.get("grp_bits") == 1 and r.get("business_name") is not None],
                    key=lambda x: -(x.get("reservations") or 0))[:25]
                exp_rows = sorted(
                    [r for r in _biz_exp if r.get("grp_bits") == 2 and r.get("experience_name") is not None],
                    key=lambda x: -(x.get("reservations") or 0))[:25]
            elif biz_col:
                biz_rows = _run_query(f"""
                SELECT
                  "{biz_col}"                                        AS business_name,
                  COUNT(*)                                           AS reservations,
                  SUM(TRY_CAST("{party_col}" AS BIGINT))            AS visitors,
                  {pre_total_expr}                                   AS pre_spend,
                  {post_total_expr}                                  AS post_spend
                FROM {TD_TABLE}
                WHERE {where}
                GROUP BY 1 ORDER BY 2 DESC LIMIT 25
                """)
            elif exp_col:
                exp_rows = _run_query(f"""
                SELECT
                  "{exp_col}"                                        AS experience_name,
                  COUNT(*)                                           AS reservations,
                  SUM(TRY_CAST("{party_col}" AS BIGINT))            AS visitors
                FROM {TD_TABLE}
                WHERE {where}
                GROUP BY 1 ORDER BY 2 DESC LIMIT 25
                """)

            sse("step", {"name": "experience", "message": "Analyzing experience types…"})
            sse("step", {"name": "fiscal_year", "message": "Computing fiscal year trends…"})
            fy_rows = [r for r in _kpi_fy if r.get("is_total") == 0 and r.get("fiscal_year") is not None]

            # ── Step 5: Geographic summary ────────────────────────────────────
            sse("step", {"name": "geo", "message": "Computing geographic distribution…"})
            geo_sql = f"""
            SELECT
              "{state_col}"                                         AS state_value,
              COUNT(*)                                             AS reservations
            FROM {TD_TABLE}
            WHERE {where} AND "{state_col}" IS NOT NULL
            GROUP BY 1 ORDER BY 2 DESC LIMIT 60
            """
            geo_rows = _run_query(geo_sql)

            # Normalise: map full state names → abbreviations
            for r in geo_rows:
                sv = str(r.get("state_value") or "").upper().strip()
                if sv in STATE_NAME_TO_ABBR:
                    r["state_abbr"] = STATE_NAME_TO_ABBR[sv]
                elif sv in US_STATE_ABBR:
                    r["state_abbr"] = sv
                else:
                    r["state_abbr"] = None   # international / unknown

            # ── Step 6: Gemini narrative ──────────────────────────────────────
            full_narrative = []
            if skip_ai:
                sse("step", {"name": "gemini", "message": "AI analysis skipped (No AI mode)"})
            else:
                sse("step", {"name": "gemini", "message": "Generating AI analysis…"})

                filter_desc = []
                if filters.get("business_names"):
                    filter_desc.append(f"Businesses: {', '.join(filters['business_names'])}")
                if filters.get("experience_names"):
                    filter_desc.append(f"Experiences: {', '.join(filters['experience_names'])}")
                if filters.get("date_from") or filters.get("date_to"):
                    filter_desc.append(
                        f"Date range: {filters.get('date_from','(start)')} → "
                        f"{filters.get('date_to','(present)')}"
                    )
                filter_text = "\n".join(filter_desc) if filter_desc else "No filters — showing all data"

                def _fmt(v, prefix="$", decimals=0):
                    if v is None: return "N/A"
                    try:
                        n = float(v)
                        if prefix == "$":
                            return f"${n:,.{decimals}f}"
                        return f"{n:,.{decimals}f}"
                    except Exception:
                        return str(v)

                prompt = f"""You are a hospitality analytics specialist for a premium wine division.
Analyze the following filtered dataset and provide clear, actionable insights.

ACTIVE FILTERS:
{filter_text}

KEY METRICS:
- Total Reservations: {_fmt(kpi.get('total_reservations'), prefix='', decimals=0)}
- Total Visitors (party members): {_fmt(kpi.get('total_visitors'), prefix='', decimals=0)}
- Total Pre-Visit Spend: {_fmt(kpi.get('total_pre_spend'), decimals=2)}
- Total Post-Visit Spend: {_fmt(kpi.get('total_post_spend'), decimals=2)}
- Visit-Day Wine Club Joins: {_fmt(kpi.get('wc_visit_day_count'), prefix='', decimals=0)}
- Post-Visit Wine Club Joins: {_fmt(kpi.get('wc_post_visit_count'), prefix='', decimals=0)}

TOP BUSINESSES BY RESERVATIONS:
{json.dumps(biz_rows[:10], indent=2, default=str)}

TOP EXPERIENCES:
{json.dumps(exp_rows[:10], indent=2, default=str)}

FISCAL YEAR TRENDS:
{json.dumps(fy_rows, indent=2, default=str)}

TOP STATES:
{json.dumps([r for r in geo_rows[:10] if r.get('state_abbr')], indent=2, default=str)}

Write a concise hospitality analytics summary covering:
1. **Overview** — Headline metrics and what the data represents
2. **Top Performers** — Standout businesses and experiences by volume
3. **Spend Patterns** — Pre- vs post-visit spend observations
4. **Wine Club Conversions** — Visit-day and post-visit club sign-ups, conversion rate if calculable
5. **Geographic & Trends** — Notable state concentration and fiscal year trajectory
6. **Key Opportunities** — 2-3 specific, data-driven recommendations

Use markdown headers. Be specific and reference actual numbers. Keep it concise (400-600 words)."""

                import vertexai
                from vertexai.generative_models import GenerativeModel
                vertexai.init(project="hale-mode-180502", location="us-central1")
                model    = GenerativeModel("gemini-2.5-flash")
                response = model.generate_content(prompt, stream=True)

                for chunk in response:
                    text = getattr(chunk, "text", "") or ""
                    if text:
                        full_narrative.append(text)
                        sse("narrative_chunk", {"text": text})

            # ── Done ─────────────────────────────────────────────────────────
            sse("done", {
                "narrative": "".join(full_narrative),
                "kpi":       kpi,
                "biz_rows":  biz_rows,
                "exp_rows":  exp_rows,
                "fy_rows":   fy_rows,
                "geo_rows":  geo_rows,
                "fields":    fields,
            })
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        except Exception as exc:
            print(f"[run_analysis] ERROR: {exc}")
            import traceback; traceback.print_exc()
            try:
                sse("error", {"message": str(exc)})
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except Exception:
                pass

    # ── /api/geo-data ─────────────────────────────────────────────────────────

    def _handle_geo_data(self):
        body    = self._read_body()
        filters = body.get("filters", {})
        try:
            schema  = _get_schema()
            fields  = _classify_field_names(schema)
            where   = _build_where(filters, schema)
            state_col   = fields["state_col"] or "STATE"
            country_col = fields["country_col"]
            party_col   = fields["party_col"] or "PARTYSIZE"

            age_col     = fields["age_col"]

            if country_col:
                sql = f"""
                SELECT
                  "{state_col}"                                     AS state_value,
                  "{country_col}"                                   AS country,
                  COUNT(*)                                         AS reservation_count,
                  SUM(TRY_CAST("{party_col}" AS BIGINT))           AS total_visitors
                  {f', AVG(TRY_CAST("{age_col}" AS DOUBLE)) AS avg_age' if age_col else ', NULL AS avg_age'}
                FROM {TD_TABLE}
                WHERE {where}
                GROUP BY 1, 2 ORDER BY 3 DESC
                """
            else:
                sql = f"""
                SELECT
                  "{state_col}"                                     AS state_value,
                  NULL                                             AS country,
                  COUNT(*)                                         AS reservation_count,
                  SUM(TRY_CAST("{party_col}" AS BIGINT))           AS total_visitors
                  {f', AVG(TRY_CAST("{age_col}" AS DOUBLE)) AS avg_age' if age_col else ', NULL AS avg_age'}
                FROM {TD_TABLE}
                WHERE {where}
                GROUP BY 1, 2 ORDER BY 3 DESC
                """

            rows = _run_query(sql)

            # Split US vs international
            us_states     = []
            international = {}

            for r in rows:
                sv  = str(r.get("state_value") or "").upper().strip()
                cry = str(r.get("country") or "").upper().strip()

                abbr = None
                if sv in STATE_NAME_TO_ABBR:
                    abbr = STATE_NAME_TO_ABBR[sv]
                elif sv in US_STATE_ABBR:
                    abbr = sv

                if abbr:
                    # state_full: use full name if sv was a full name, otherwise look up from abbr
                    state_full = sv.title() if sv in STATE_NAME_TO_ABBR else abbr
                    us_states.append({
                        "state": abbr,
                        "state_full": state_full,
                        "reservation_count": r["reservation_count"],
                        "total_visitors":    r["total_visitors"],
                        "avg_age":           r.get("avg_age"),
                    })
                elif cry in ("US", "USA", "UNITED STATES", "UNITED STATES OF AMERICA", "") or not cry:
                    # Unknown / blank country — only include if state is recognisable
                    pass
                else:
                    # International: aggregate by country (keep country code uppercase for display)
                    key = cry if cry else "Unknown"
                    if key not in international:
                        international[key] = {"country": cry, "reservation_count": 0, "total_visitors": 0}
                    international[key]["reservation_count"] += (r["reservation_count"] or 0)
                    international[key]["total_visitors"]    += (r["total_visitors"]    or 0)

            # Deduplicate US states (STATE field may have mixed formats: "CA" + "California" both → CA)
            us_by_abbr = {}
            for entry in us_states:
                abbr = entry["state"]
                if abbr not in us_by_abbr:
                    us_by_abbr[abbr] = entry.copy()
                else:
                    us_by_abbr[abbr]["reservation_count"] = (us_by_abbr[abbr]["reservation_count"] or 0) + (entry["reservation_count"] or 0)
                    us_by_abbr[abbr]["total_visitors"]    = (us_by_abbr[abbr]["total_visitors"]    or 0) + (entry["total_visitors"]    or 0)
                    # Prefer the full state name over the abbreviation for display
                    if len(entry["state_full"]) > len(us_by_abbr[abbr]["state_full"]):
                        us_by_abbr[abbr]["state_full"] = entry["state_full"]
                    # Weighted average for age (weight by reservation_count)
                    a_age  = us_by_abbr[abbr].get("avg_age")
                    b_age  = entry.get("avg_age")
                    a_cnt  = us_by_abbr[abbr]["reservation_count"] or 0
                    b_cnt  = entry["reservation_count"] or 0
                    if a_age is not None and b_age is not None and (a_cnt + b_cnt) > 0:
                        us_by_abbr[abbr]["avg_age"] = (
                            (a_age * a_cnt + b_age * b_cnt) / (a_cnt + b_cnt)
                        )
                    elif b_age is not None:
                        us_by_abbr[abbr]["avg_age"] = b_age
            us_states = sorted(us_by_abbr.values(), key=lambda x: -(x["reservation_count"] or 0))

            intl_list = sorted(international.values(), key=lambda x: -x["reservation_count"])
            self._json(200, {"us_states": us_states, "international": intl_list})

        except Exception as exc:
            print(f"[geo_data] ERROR: {exc}")
            self._json(500, {"error": str(exc)})

    # ── /api/reservation-details ──────────────────────────────────────────────

    def _handle_reservation_details(self):
        body    = self._read_body()
        filters = body.get("filters", {})
        try:
            schema    = _get_schema()
            fields    = _classify_field_names(schema)
            where     = _build_where(filters, schema)
            party_col = fields["party_col"] or "PARTYSIZE"
            fy_col    = fields["fy_col"] or "RESERVATION_WITHIN_FISCAL_YEAR"
            age_col   = fields["age_col"]
            vd_total_col = fields.get("visit_day_total_col")
            exp_col   = fields["exp_col"]

            pre_cols  = fields["pre_spend_cols"]
            post_cols = fields["post_spend_cols"]
            wc_cols   = fields["wc_visit_cols"]

            wc_visit_day  = next((c for c in wc_cols if 'visit_day' in c.lower() or
                                  ('visit' in c.lower() and 'post' not in c.lower())), None)
            wc_post_visit = next((c for c in wc_cols if 'post' in c.lower()), None)
            if not wc_visit_day and len(wc_cols) >= 1:
                wc_visit_day = wc_cols[0]
            if not wc_post_visit and len(wc_cols) >= 2:
                wc_post_visit = wc_cols[1]

            def _wc_expr(col):
                return f'COALESCE(SUM(TRY_CAST("{col}" AS BIGINT)), 0)'

            select_parts = [
                f'"{fy_col}" AS fiscal_year',
                "COUNT(*) AS reservation_count",
                f'COALESCE(SUM(TRY_CAST("{party_col}" AS BIGINT)), 0) AS total_visitors',
            ]

            spend_meta = []
            for col in pre_cols:
                alias = col.lower()
                select_parts.append(f'COALESCE(SUM(TRY_CAST("{col}" AS DOUBLE)), 0) AS "{alias}"')
                spend_meta.append({"col": col, "alias": alias,
                                   "label": col.replace("_", " ").title(), "type": "pre"})
            for col in post_cols:
                alias = col.lower()
                select_parts.append(f'COALESCE(SUM(TRY_CAST("{col}" AS DOUBLE)), 0) AS "{alias}"')
                spend_meta.append({"col": col, "alias": alias,
                                   "label": col.replace("_", " ").title(), "type": "post"})

            if wc_visit_day:
                select_parts.append(f'{_wc_expr(wc_visit_day)} AS wc_visit_day_count')
            if wc_post_visit:
                select_parts.append(f'{_wc_expr(wc_post_visit)} AS wc_post_visit_count')
            if vd_total_col:
                select_parts.append(f'COALESCE(SUM(TRY_CAST("{vd_total_col}" AS DOUBLE)), 0) AS visit_day_total')
            if age_col:
                select_parts.append(f'AVG(TRY_CAST("{age_col}" AS DOUBLE)) AS avg_age')

            # ── Single ROLLUP query for per-FY rows and grand-total row ─────────
            rollup_select = [
                select_parts[0],                        # "{fy_col}" AS fiscal_year
                f'GROUPING("{fy_col}") AS is_total',
                *select_parts[1:],
            ]
            _all_rows = _run_query(f"""
            SELECT {', '.join(rollup_select)}
            FROM {TD_TABLE}
            WHERE {where}
            GROUP BY ROLLUP("{fy_col}")
            ORDER BY "{fy_col}" NULLS LAST
            """)
            fy_rows = sorted(
                [r for r in _all_rows if r.get("is_total") == 0 and r.get("fiscal_year") is not None],
                key=lambda x: x.get("fiscal_year") or "")
            totals_row = next((r for r in _all_rows if r.get("is_total") == 1), {})
            totals_row = {k: v for k, v in totals_row.items() if k not in ("is_total", "fiscal_year")}

            # Experience breakdown per FY (for expandable detail under each FY)
            exp_rows = []
            if exp_col:
                exp_parts = [
                    f'"{fy_col}" AS fiscal_year',
                    f'"{exp_col}" AS experience_name',
                    "COUNT(*) AS reservation_count",
                    f'COALESCE(SUM(TRY_CAST("{party_col}" AS BIGINT)), 0) AS total_visitors',
                ]
                for sm in spend_meta:
                    exp_parts.append(
                        f'COALESCE(SUM(TRY_CAST("{sm["col"]}" AS DOUBLE)), 0) AS "{sm["alias"]}"'
                    )
                if wc_visit_day:
                    exp_parts.append(f'{_wc_expr(wc_visit_day)} AS wc_visit_day_count')
                if wc_post_visit:
                    exp_parts.append(f'{_wc_expr(wc_post_visit)} AS wc_post_visit_count')
                if vd_total_col:
                    exp_parts.append(f'COALESCE(SUM(TRY_CAST("{vd_total_col}" AS DOUBLE)), 0) AS visit_day_total')
                if age_col:
                    exp_parts.append(f'AVG(TRY_CAST("{age_col}" AS DOUBLE)) AS avg_age')

                exp_sql = f"""
                SELECT {', '.join(exp_parts)}
                FROM {TD_TABLE}
                WHERE {where} AND "{fy_col}" IS NOT NULL AND "{exp_col}" IS NOT NULL
                GROUP BY 1, 2 ORDER BY 1, 3 DESC
                """
                exp_rows = _run_query(exp_sql)

            self._json(200, {
                "fiscal_years": fy_rows,
                "totals":       totals_row,
                "experience_rows": exp_rows,
                "spend_meta":   spend_meta,
                "has_wc_visit": bool(wc_visit_day),
                "has_wc_post":  bool(wc_post_visit),
                "has_vd_total": bool(vd_total_col),
                "has_age":      bool(age_col),
            })

        except Exception as exc:
            print(f"[reservation_details] ERROR: {exc}")
            self._json(500, {"error": str(exc)})


    # ── /api/wine-club ────────────────────────────────────────────────────────

    def _handle_wine_club(self):
        body    = self._read_body()
        filters = body.get("filters", {})
        try:
            schema    = _get_schema()
            fields    = _classify_field_names(schema)
            where     = _build_where(filters, schema)
            fy_col    = fields["fy_col"]    or "RESERVATION_WITHIN_FISCAL_YEAR"
            biz_col   = fields["biz_col"]
            party_col = fields["party_col"] or "PARTYSIZE"

            active_col   = fields["wc_active_col"]
            visitday_col = fields["wc_visit_day_col"]
            post_col     = fields["wc_post_col"]

            def _s(col):
                return f'SUM(TRY_CAST("{col}" AS BIGINT))' if col else "NULL"

            def _r(col):
                """Count reservations where this column is non-zero."""
                return f'COUNT_IF(TRY_CAST("{col}" AS BIGINT) > 0)' if col else "NULL"

            select_common = f"""
                COUNT(*)                                          AS reservation_count,
                SUM(TRY_CAST("{party_col}" AS BIGINT))           AS total_visitors,
                {_s(active_col)}                                 AS active_at_visit,
                {_s(visitday_col)}                               AS visit_day_signups,
                {_s(post_col)}                                   AS post_visit_signups,
                {_r(active_col)}                                 AS reservations_with_member,
                {_r(visitday_col)}                               AS reservations_with_signup,
                {_r(post_col)}                                   AS reservations_with_post_signup
            """

            # ── Single GROUPING SETS query for totals, by-FY, and by-business ──
            if biz_col:
                _wc_rows = _run_query(f"""
                    SELECT
                      "{fy_col}"                                AS fiscal_year,
                      "{biz_col}"                              AS business_name,
                      GROUPING("{fy_col}", "{biz_col}")        AS grp_bits,
                      {select_common}
                    FROM {TD_TABLE}
                    WHERE {where}
                    GROUP BY GROUPING SETS ((), ("{fy_col}"), ("{biz_col}"))
                    ORDER BY 1, 2 NULLS LAST
                """)
                _totals_row = next((r for r in _wc_rows if r.get("grp_bits") == 3), {})
                fy_rows  = sorted(
                    [r for r in _wc_rows if r.get("grp_bits") == 1 and r.get("fiscal_year") is not None],
                    key=lambda x: x.get("fiscal_year") or "")
                biz_rows = sorted(
                    [r for r in _wc_rows if r.get("grp_bits") == 2 and r.get("business_name") is not None],
                    key=lambda x: -(x.get("visit_day_signups") or 0))[:20]
            else:
                _wc_rows = _run_query(f"""
                    SELECT
                      "{fy_col}"           AS fiscal_year,
                      GROUPING("{fy_col}") AS is_total,
                      {select_common}
                    FROM {TD_TABLE}
                    WHERE {where}
                    GROUP BY ROLLUP("{fy_col}")
                    ORDER BY "{fy_col}" NULLS LAST
                """)
                _totals_row = next((r for r in _wc_rows if r.get("is_total") == 1), {})
                fy_rows  = sorted(
                    [r for r in _wc_rows if r.get("is_total") == 0 and r.get("fiscal_year") is not None],
                    key=lambda x: x.get("fiscal_year") or "")
                biz_rows = []
            totals_row = {k: v for k, v in _totals_row.items()
                         if k not in ("grp_bits", "is_total", "fiscal_year", "business_name")}

            # ── Individual wine clubs from wineclub_analytics table ───────
            club_rows = []
            try:
                wc_conditions = []
                biz_names = filters.get("business_names", [])
                if biz_names:
                    shop_names = list({_BIZ_TO_SHOP[b] for b in biz_names
                                       if _BIZ_TO_SHOP.get(b)})
                    if shop_names:
                        quoted = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}'" for n in shop_names)
                        wc_conditions.append(f'"shop_name" IN ({quoted})')
                    else:
                        # None of the selected businesses have wine clubs
                        wc_conditions.append("1=0")
                audience_names = filters.get("audience_names", [])
                if audience_names:
                    quoted = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}'" for n in audience_names)
                    wc_conditions.append(
                        f'("cdp_customer_id", "shop_name") IN ('
                        f'SELECT "cdp_customer_id", "shop_name" FROM {TD_AUDIENCE_TABLE} '
                        f'WHERE "audience_name" IN ({quoted}))'
                    )
                wc_where = " AND ".join(wc_conditions) if wc_conditions else "1=1"

                club_rows = _run_query(f"""
                    SELECT
                      "shop_name"                                       AS shop_name,
                      "club_name"                                       AS club_name,
                      COUNT(*)                                          AS member_count,
                      COUNT_IF(LOWER("membership_status") = 'active')   AS active_count,
                      COUNT_IF(LOWER("membership_status") != 'active')  AS inactive_count,
                      AVG("hospitalitiy_visit_prior_to_membership_brand") AS avg_visits_pre,
                      AVG("hospitality_count_during_membership_brand")   AS avg_visits_during,
                      AVG("total_during_membership_ecommerce")           AS avg_during_ecommerce,
                      AVG("total_during_membership_club")                AS avg_during_club,
                      AVG("total_during_membership_hospitality")         AS avg_during_hospitality,
                      AVG("total_during_membership_corporate_sales")     AS avg_during_corporate
                    FROM {TD_WC_TABLE}
                    WHERE {wc_where}
                    GROUP BY 1, 2
                    ORDER BY 1, 2
                """)
                print(f"[wine_club] {len(club_rows)} individual clubs loaded")
            except Exception as club_exc:
                print(f"[wine_club] club detail query failed: {club_exc}")

            self._json(200, {
                "totals":    totals_row,
                "fy_rows":   fy_rows,
                "biz_rows":  biz_rows,
                "club_rows": club_rows,
                "has_active":   bool(active_col),
                "has_visitday": bool(visitday_col),
                "has_post":     bool(post_col),
            })

        except Exception as exc:
            print(f"[wine_club] ERROR: {exc}")
            import traceback; traceback.print_exc()
            self._json(500, {"error": str(exc)})


    # ── /api/clv ──────────────────────────────────────────────────────────────

    def _handle_clv(self):
        """Customer Lifetime Value — query the CLV table filtered by shop_name."""
        body    = self._read_body()
        filters = body.get("filters", {})
        try:
            # Build WHERE clause for CLV table (filter by shop_name = business name)
            conditions = []
            biz_names = filters.get("business_names", [])
            if biz_names:
                quoted = ", ".join(
                    f"'{n.replace(chr(39), chr(39)*2)}'" for n in biz_names
                )
                conditions.append(f'"shop_name" IN ({quoted})')
            audience_names = filters.get("audience_names", [])
            if audience_names:
                quoted = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}'" for n in audience_names)
                conditions.append(
                    f'("cdp_customer_id", "shop_name") IN ('
                    f'SELECT "cdp_customer_id", "shop_name" FROM {TD_AUDIENCE_TABLE} '
                    f'WHERE "audience_name" IN ({quoted}))'
                )
            where = " AND ".join(conditions) if conditions else "1=1"

            # Overall KPIs
            totals_rows = _run_query(f"""
                SELECT
                  COUNT(*)                                            AS customer_count,
                  AVG(total_hospitality_visit_count)                  AS avg_visits,
                  AVG(total_wineclub_count)                           AS avg_wc_count,
                  AVG(alltime_totalbrand)                             AS avg_ltv,
                  SUM(alltime_totalbrand)                             AS total_ltv,
                  AVG(alltime_ecommerce_totalbrand)                   AS avg_ecommerce,
                  AVG(alltime_club_totalbrand)                        AS avg_club,
                  AVG(alltime_hospitality_totalbrand)                 AS avg_hospitality,
                  AVG(alltime_corporate_sales_totalbrand)             AS avg_corporate,
                  SUM(alltime_ecommerce_totalbrand)                   AS total_ecommerce,
                  SUM(alltime_club_totalbrand)                        AS total_club,
                  SUM(alltime_hospitality_totalbrand)                 AS total_hospitality,
                  SUM(alltime_corporate_sales_totalbrand)             AS total_corporate,
                  AVG(total_during_membership_ecommercebrand)         AS avg_during_ecommerce,
                  AVG(total_during_membership_clubbrand)              AS avg_during_club,
                  AVG(total_during_membership_hospitalitybrand)       AS avg_during_hospitality,
                  AVG(total_during_membership_corporate_salesbrand)   AS avg_during_corporate,
                  AVG(hospitalitiy_visit_prior_to_membership_brand)   AS avg_pre_membership_visits
                FROM {TD_LTV_TABLE}
                WHERE {where}
            """)

            # By shop (brand) breakdown
            shop_rows = _run_query(f"""
                SELECT
                  shop_name,
                  COUNT(*)                                            AS customer_count,
                  AVG(total_hospitality_visit_count)                  AS avg_visits,
                  AVG(total_wineclub_count)                           AS avg_wc_count,
                  AVG(alltime_totalbrand)                             AS avg_ltv,
                  SUM(alltime_totalbrand)                             AS total_ltv,
                  AVG(alltime_ecommerce_totalbrand)                   AS avg_ecommerce,
                  AVG(alltime_club_totalbrand)                        AS avg_club,
                  AVG(alltime_hospitality_totalbrand)                 AS avg_hospitality,
                  AVG(alltime_corporate_sales_totalbrand)             AS avg_corporate,
                  AVG(hospitalitiy_visit_prior_to_membership_brand)   AS avg_pre_membership_visits
                FROM {TD_LTV_TABLE}
                WHERE {where}
                GROUP BY 1 ORDER BY total_ltv DESC
            """)

            # Pre-period comparison (6m, 12m, 24m averages)
            pre_rows = _run_query(f"""
                SELECT
                  AVG(pre_total_6mbrand)                              AS avg_pre_6m,
                  AVG(pre_ecommerce_total_6mbrand)                    AS avg_pre_ecomm_6m,
                  AVG(pre_club_total_6mbrand)                         AS avg_pre_club_6m,
                  AVG(pre_hospitality_total_6mbrand)                  AS avg_pre_hosp_6m,
                  AVG(pre_corporate_sales_total_6mbrand)              AS avg_pre_corp_6m,
                  AVG(pre_total_12mbrand)                             AS avg_pre_12m,
                  AVG(pre_ecommerce_total_12mbrand)                   AS avg_pre_ecomm_12m,
                  AVG(pre_club_total_12mbrand)                        AS avg_pre_club_12m,
                  AVG(pre_hospitality_total_12mbrand)                 AS avg_pre_hosp_12m,
                  AVG(pre_corporate_sales_total_12mbrand)             AS avg_pre_corp_12m,
                  AVG(pre_total_24mbrand)                             AS avg_pre_24m,
                  AVG(pre_ecommerce_total_24mbrand)                   AS avg_pre_ecomm_24m,
                  AVG(pre_club_total_24mbrand)                        AS avg_pre_club_24m,
                  AVG(pre_hospitality_total_24mbrand)                 AS avg_pre_hosp_24m,
                  AVG(pre_corporate_sales_total_24mbrand)             AS avg_pre_corp_24m
                FROM {TD_LTV_TABLE}
                WHERE {where}
            """)

            self._json(200, {
                "totals":    totals_rows[0] if totals_rows else {},
                "shop_rows": shop_rows,
                "pre_periods": pre_rows[0] if pre_rows else {},
            })

        except Exception as exc:
            print(f"[clv] ERROR: {exc}")
            import traceback; traceback.print_exc()
            self._json(500, {"error": str(exc)})


    # ── /api/td/* ─────────────────────────────────────────────────────────────

    def _handle_td_status(self):
        self._json(200, {
            "configured":    _td.td_is_configured(),
            "database":      _td.TD_DATABASE,
            "endpoint":      _td.TD_ENDPOINT,
            "known_tables":  _td.KNOWN_TABLES,
        })

    def _handle_td_discover(self):
        try:
            results = _td.td_discover_tables()
            self._json(200, {"database": _td.TD_DATABASE, "tables": results})
        except Exception as exc:
            print(f"[td_discover] ERROR: {exc}")
            self._json(500, {"error": str(exc)})

    def _handle_td_tables(self):
        try:
            tables = _td.td_list_tables()
            self._json(200, {"database": _td.TD_DATABASE, "tables": tables})
        except Exception as exc:
            print(f"[td_tables] ERROR: {exc}")
            self._json(500, {"error": str(exc)})

    def _handle_td_schema(self, parsed):
        qs    = parse_qs(parsed.query)
        table = (qs.get("table") or [""])[0].strip()
        if not table:
            self._json(400, {"error": "?table= parameter is required"})
            return
        try:
            columns = _td.td_get_schema(table)
            self._json(200, {"database": _td.TD_DATABASE, "table": table,
                             "columns": columns})
        except Exception as exc:
            print(f"[td_schema] ERROR: {exc}")
            self._json(500, {"error": str(exc)})

    def _handle_td_query(self):
        import re
        body = self._read_body()
        sql      = (body.get("sql")      or "").strip()
        database = (body.get("database") or "").strip() or None
        if not sql:
            self._json(400, {"error": "'sql' field is required"})
            return
        if not re.match(r'^\s*SELECT\b', sql, re.IGNORECASE):
            self._json(400, {"error": "Only SELECT queries are permitted"})
            return
        # Validate optional database name (alphanumeric + underscores only)
        if database and not re.match(r'^[A-Za-z0-9_]+$', database):
            self._json(400, {"error": "Invalid database name"})
            return
        try:
            rows = _td.td_run_query(sql, database=database)
            self._json(200, {"rows": rows, "count": len(rows)})
        except Exception as exc:
            print(f"[td_query] ERROR: {exc}")
            self._json(500, {"error": str(exc)})

    def _handle_td_preview(self):
        import re
        body     = self._read_body()
        table    = (body.get("table")    or "").strip()
        database = (body.get("database") or _td.TD_DATABASE).strip()
        limit    = min(int(body.get("limit") or 100), 1000)
        if not table:
            self._json(400, {"error": "'table' field is required"})
            return
        # Restrict table/database names to safe identifier characters
        if not re.match(r'^[A-Za-z0-9_]+$', table):
            self._json(400, {"error": "Invalid table name"})
            return
        if not re.match(r'^[A-Za-z0-9_]+$', database):
            self._json(400, {"error": "Invalid database name"})
            return
        try:
            sql  = f"SELECT * FROM {table} LIMIT {limit}"
            rows = _td.td_run_query(sql, database=database)
            self._json(200, {"database": database, "table": table,
                             "rows": rows, "count": len(rows)})
        except Exception as exc:
            print(f"[td_preview] ERROR: {exc}")
            self._json(500, {"error": str(exc)})


# ── Entry point ───────────────────────────────────────────────────────────────

def run(port=8082):
    server = ThreadingHTTPServer(("", port), Handler)
    print(f"\n✅  Hospitality Analytics → http://localhost:{port}")
    print(f"    TD database : {_td.TD_DATABASE}")
    print(f"    TD table    : {TD_TABLE}")
    print(f"    TD endpoint : {_td.TD_ENDPOINT}")
    if not _td.td_is_configured():
        print("    ⚠️  TD_API_KEY not set — queries will fail until configured")
    print()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8082
    run(port)
