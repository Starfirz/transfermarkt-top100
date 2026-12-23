# -*- coding: utf-8 -*-
"""Build Transfermarkt weighted-average market value Top100 report (xlsx)."""

import argparse
import csv
import gzip
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.table import Table, TableStyleInfo

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(tempfile.gettempdir(), "tm_top100_cache")
os.makedirs(CACHE_DIR, exist_ok=True)

DATA_BASE = "https://pub-e682421888d945d684bcae8890b0ec20.r2.dev/data"
TMAPI_BASE = "https://tmapi.transfermarkt.technology"
TODAY = date.today()
CANDIDATE_THRESHOLD = 40_000_000
RETIRED_CLUB_ID = "123"
BATCH_SIZE = 100


def log(msg):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


def download_file(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return
    tmp = path + ".part"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(tmp, "wb") as f:
        shutil.copyfileobj(resp, f)
    os.replace(tmp, path)


def read_gz_csv(gz_path):
    with gzip.open(gz_path, "rt", encoding="utf-8", newline="") as f:
        yield from csv.DictReader(f)


def load_cache(name, default=None):
    path = os.path.join(CACHE_DIR, name)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return {} if default is None else default


def save_cache(name, data):
    path = os.path.join(CACHE_DIR, name)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def api_get(path, params=None, retries=5):
    url = TMAPI_BASE + path
    if params:
        url += "?" + urllib.parse.urlencode(params, doseq=True)
    for attempt in range(retries):
        req = urllib.request.Request(
            url, headers={"Accept": "application/json", "User-Agent": "transfermarkt-api"}
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            if not payload.get("success") or "data" not in payload:
                raise ValueError(f"unsuccessful payload: {str(payload)[:200]}")
            return payload["data"]
        except Exception as e:  # network / upstream errors
            log(f"GET {path} failed ({e}), attempt {attempt + 1}")
            time.sleep(4 + attempt * 4)
    return None


def build_candidates():
    players_csv = os.path.join(CACHE_DIR, "players.csv.gz")
    valuations_csv = os.path.join(CACHE_DIR, "player_valuations.csv.gz")
    download_file(f"{DATA_BASE}/players.csv.gz", players_csv)
    download_file(f"{DATA_BASE}/player_valuations.csv.gz", valuations_csv)

    ds_players = {}
    peak = {}
    for r in read_gz_csv(players_csv):
        pid = r["player_id"]
        ds_players[pid] = r
        if r.get("highest_market_value_in_eur"):
            peak[pid] = int(r["highest_market_value_in_eur"])

    vals_by_year = {}
    for r in read_gz_csv(valuations_csv):
        pid = r["player_id"]
        v = r.get("market_value_in_eur")
        d = r.get("date") or ""
        if not v or not d:
            continue
        v = int(v)
        if v > peak.get(pid, -1):
            peak[pid] = v
        y = int(d[:4])
        yd = vals_by_year.setdefault(y, {})
        cur = yd.get(pid)
        if cur is None or d > cur[0]:
            yd[pid] = (d, v)

    # Football market value inflation index: mean value of the year's top100 players (year-end snapshot)
    levels = {}
    for y, yd in vals_by_year.items():
        if y < 2004:
            continue
        top_vals = sorted((v for _, v in yd.values()), reverse=True)[:100]
        if len(top_vals) == 100:
            levels[y] = sum(top_vals) / 100
    base_year = max(levels)
    factors = {y: levels[base_year] / lvl for y, lvl in levels.items()}
    inflation = {"levels": levels, "factors": factors, "base_year": base_year}
    log(f"Inflation index base {base_year}: factor 2004={factors.get(2004, 1):.3f}x, "
        f"2012={factors.get(2012, 1):.3f}x, 2018={factors.get(2018, 1):.3f}x")

    candidates = [pid for pid, v in peak.items() if v >= CANDIDATE_THRESHOLD]
    existing = set(candidates)
    risers = discover_risers(existing)
    if risers:
        pc = load_cache("tmapi_players.json")
        for pid in risers:
            rec = pc.get(str(pid)) or {}
            hv = int(((rec.get("marketValueDetails") or {}).get("highest") or {}).get("value") or 0)
            peak[pid] = max(peak.get(pid, 0), hv)
            candidates.append(pid)
    candidates.sort(key=lambda pid: (-peak.get(pid, 0), int(pid)))
    log(f"Candidate pool: {len(candidates)} players (dataset peak >= {CANDIDATE_THRESHOLD/1e6:.0f}M "
        f"+ {len(risers)} live risers from top-5 leagues)")
    return candidates, ds_players, peak, inflation


WA_CANDIDATE_TOP_N = 400


def build_wa_candidates(top_n=WA_CANDIDATE_TOP_N):
    """Approximate career weighted-average leaders from the dataset snapshot, for candidate discovery."""
    valuations_csv = os.path.join(CACHE_DIR, "player_valuations.csv.gz")
    snaps = {}
    tail = date(2004, 1, 1)
    for r in read_gz_csv(valuations_csv):
        v = r.get("market_value_in_eur")
        d = r.get("date") or ""
        if not v or not d:
            continue
        v = int(v)
        if v <= 0:
            continue
        snaps.setdefault(r["player_id"], {})[d] = v
        if d > tail.isoformat():
            tail = date.fromisoformat(d)
    out = []
    for pid, by_date in snaps.items():
        items = sorted(by_date.items())
        start = date.fromisoformat(items[0][0])
        last = date.fromisoformat(items[-1][0])
        end = tail if (tail - last).days <= 548 else last
        total = (end - start).days
        if total <= 0:
            continue
        acc = 0
        for i, (ds, v) in enumerate(items):
            d0 = date.fromisoformat(ds)
            d1 = date.fromisoformat(items[i + 1][0]) if i + 1 < len(items) else end
            acc += v * max(0, (d1 - d0).days)
        out.append((acc / total, pid))
    out.sort(key=lambda x: (-x[0], x[1]))
    out = out[:top_n]
    log(f"Dataset approx weighted-average top{top_n}: threshold ≈ €{out[-1][0] / 1e6:.1f}M "
        f"(from {len(snaps)} players with valuations)")
    return out


TOP5_LEAGUES = ["GB1", "ES1", "IT1", "L1", "FR1"]


def discover_risers(existing_ids):
    """Find high-value players in top-5 league squads that are missing from the dataset snapshot."""
    cache = load_cache("live_discovery.json")
    today = TODAY.isoformat()
    if cache.get("date") == today and "ids" in cache:
        return [str(x) for x in cache["ids"]]

    club_ids = set()
    for comp in TOP5_LEAGUES:
        data = api_get(f"/competition/{comp}/club")
        for cid in (data or {}).get("clubIds") or []:
            club_ids.add(str(cid))
    log(f"Discovery: {len(club_ids)} clubs from top-5 leagues")

    def squad_of(cid):
        data = api_get(f"/club/{cid}/squad")
        out = set()
        for a in (data or {}).get("squad") or []:
            if a.get("playerId") and a.get("type") == "current":
                out.add(str(a["playerId"]))
        return out

    player_ids = set()
    if club_ids:
        with ThreadPoolExecutor(max_workers=4) as pool:
            for s in pool.map(squad_of, sorted(club_ids)):
                player_ids |= s
    log(f"Discovery: {len(player_ids)} squad players fetched")

    records = fetch_player_records(sorted(player_ids))
    extra = []
    for pid, rec in records.items():
        if pid in existing_ids:
            continue
        mvd = rec.get("marketValueDetails") or {}
        hv = int((mvd.get("highest") or {}).get("value") or 0)
        cv = int((mvd.get("current") or {}).get("value") or 0)
        if max(hv, cv) >= 60_000_000:
            extra.append(pid)
    save_cache("live_discovery.json", {"date": today, "ids": sorted(extra)})
    log(f"Discovery: {len(extra)} live risers not in dataset candidates (value >= 60M)")
    return extra


def fetch_player_records(ids):
    cache = load_cache("tmapi_players.json")
    todo = [pid for pid in ids if str(pid) not in cache]
    chunks = [todo[i:i + BATCH_SIZE] for i in range(0, len(todo), BATCH_SIZE)]
    log(f"Fetching {len(todo)} player records in {len(chunks)} batch requests")
    if chunks:
        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(
                lambda ch: api_get("/players", [("ids[]", str(p)) for p in ch]), chunks
            ))
        for ch, data in zip(chunks, results):
            if data is None:
                log(f"FAILED player batch: {ch[:3]}...")
                continue
            for rec in data:
                cache[str(rec["id"])] = rec
        save_cache("tmapi_players.json", cache)
    return cache


def fetch_histories(ids):
    cache = load_cache("tmapi_histories.json")
    todo = [str(pid) for pid in ids if str(pid) not in cache]
    log(f"Fetching market value history for {len(todo)} players")

    def fetch_one(pid):
        return pid, api_get(f"/player/{pid}/market-value-history")

    if todo:
        with ThreadPoolExecutor(max_workers=4) as pool:
            for pid, data in pool.map(fetch_one, todo):
                if data is not None:
                    cache[pid] = data
                else:
                    log(f"FAILED history for {pid}")
        save_cache("tmapi_histories.json", cache)
    return cache


def fetch_attributes():
    attrs = load_cache("tmapi_attributes.json")
    if not attrs:
        attrs = api_get("/attributes") or {}
        save_cache("tmapi_attributes.json", attrs)
    return attrs


def fetch_club_names(club_ids):
    cache = load_cache("tmapi_clubs.json")
    todo = sorted({str(c) for c in club_ids if c and str(c) != "0" and str(c) != RETIRED_CLUB_ID} - set(cache))
    chunks = [todo[i:i + BATCH_SIZE] for i in range(0, len(todo), BATCH_SIZE)]
    log(f"Fetching {len(todo)} club names in {len(chunks)} batch requests")
    if chunks:
        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(
                lambda ch: api_get("/clubs", [("ids[]", c) for c in ch]), chunks
            ))
        for ch, data in zip(chunks, results):
            if data is None:
                continue
            for rec in data:
                cache[str(rec["id"])] = rec.get("name") or "—"
        save_cache("tmapi_clubs.json", cache)
    return cache


def parse_date(s):
    return datetime.strptime(s, "%Y-%m-%d").date()


def assignment_info(rec):
    assignments = rec.get("clubAssignments") or []
    current = next((a for a in assignments if a.get("type") == "current"), None)
    is_retired = bool(current and str(current.get("clubId")) == RETIRED_CLUB_ID)
    return current, is_retired


def compute_record(pid, rec, mv_data, club_names, ds_player, inflation_factors):
    mvd = rec.get("marketValueDetails") or {}
    current_assignment, is_retired = assignment_info(rec)

    def infl_factor(d):
        return inflation_factors.get(d.year, 1.0)

    dedup = {}
    for entry in (mv_data or {}).get("history") or []:
        m = entry.get("marketValue") or {}
        if not m.get("value") or int(m["value"]) <= 0 or not m.get("determined"):
            continue
        dedup[parse_date(m["determined"])] = (int(m["value"]), entry.get("clubId"))
    cur_obj = mvd.get("current") or {}
    if cur_obj.get("value") and int(cur_obj["value"]) > 0 and cur_obj.get("determined"):
        d = parse_date(cur_obj["determined"])
        dedup.setdefault(d, (int(cur_obj["value"]), None))
    items = sorted(dedup.items(), key=lambda x: x[0])
    if not items:
        raise ValueError(f"no market value history for {pid}")

    peak_val = max(v for _, (v, _) in items)
    highest = mvd.get("highest") or {}
    if highest.get("value"):
        peak_val = max(peak_val, int(highest["value"]))
    if highest.get("value") and int(highest["value"]) == peak_val and highest.get("determined"):
        peak_date = parse_date(highest["determined"])
    else:
        peak_date = max(d for d, (v, _) in items if v == peak_val)

    retired_since = parse_date(current_assignment["start"]) \
        if is_retired and current_assignment and current_assignment.get("start") else None

    start_date = items[0][0]
    if is_retired:
        end_date = retired_since or items[-1][0]
        use_items = [it for it in items if it[0] <= end_date] or items[:1]
        if use_items[-1][0] > end_date:
            end_date = use_items[-1][0]
    else:
        end_date = TODAY
        use_items = [it for it in items if it[0] <= end_date] or items[:1]
        if end_date < use_items[-1][0]:
            end_date = use_items[-1][0]

    total_days = (end_date - use_items[0][0]).days
    peak_adj = max(v * infl_factor(d) for d, (v, _) in items)
    if total_days <= 0:
        weighted_avg = float(use_items[-1][1][0])
        weighted_avg_adj = weighted_avg * infl_factor(use_items[-1][0])
        total_days = 0
    else:
        acc = 0
        acc_adj = 0
        for i, (d, (v, _)) in enumerate(use_items):
            next_d = use_items[i + 1][0] if i + 1 < len(use_items) else end_date
            days = max((next_d - d).days, 0)
            acc += v * days
            acc_adj += v * infl_factor(d) * days
        weighted_avg = acc / total_days
        weighted_avg_adj = acc_adj / total_days

    yearly = {}
    for year in range(start_date.year, end_date.year + 1):
        cutoff = min(date(year, 12, 31), end_date)
        vals = [v for d, (v, _) in use_items if d <= cutoff]
        yearly[year] = vals[-1] if vals else None

    current = cur_obj.get("value")
    if is_retired:
        current = None
    elif not current:
        current = use_items[-1][1][0]

    club_id = str(current_assignment.get("clubId")) if current_assignment and current_assignment.get("clubId") else None
    if is_retired:
        last_id = str(rec.get("lastClubId")) if rec.get("lastClubId") else None
        club_name = club_names.get(last_id or "", None) or "—"
    else:
        club_name = club_names.get(club_id or "", None) or "—"

    attrs = rec.get("attributes") or {}
    position = (attrs.get("position") or {}).get("name") if isinstance(attrs.get("position"), dict) else None
    nat_ids = ((rec.get("nationalityDetails") or {}).get("nationalities") or {})
    countries = fetch_attributes_countries()
    nats = []
    for nid in (nat_ids.get("nationalityId"), nat_ids.get("secondNationalityId")):
        if nid and int(nid) != 0:
            name = countries.get(str(nid))
            if name:
                nats.append(name)

    life = rec.get("lifeDates") or {}
    age = life.get("age")
    if age is None and life.get("dateOfBirth"):
        dob = parse_date(life["dateOfBirth"])
        age = TODAY.year - dob.year - ((TODAY.month, TODAY.day) < (dob.month, dob.day))

    name = rec.get("name") or (ds_player or {}).get("name") or str(pid)
    name = re.sub(r"\s+", " ", name).strip()

    return {
        "player_id": str(pid),
        "name": name,
        "nationality": " / ".join(nats),
        "position": position or "—",
        "age": age,
        "club": club_name,
        "retired": is_retired,
        "status": "退役" if is_retired else "现役",
        "current": int(current) if current else None,
        "peak": peak_val,
        "peak_adj": peak_adj,
        "peak_date": peak_date,
        "weighted_avg": weighted_avg,
        "weighted_avg_adj": weighted_avg_adj,
        "start_date": start_date,
        "end_date": end_date,
        "coverage_years": total_days / 365.25,
        "details": [(d, v, club_names.get(str(cid), None) if cid else None) for d, (v, cid) in items],
        "yearly": yearly,
    }


_ATTR_COUNTRIES = None


def fetch_attributes_countries():
    global _ATTR_COUNTRIES
    if _ATTR_COUNTRIES is None:
        attrs = fetch_attributes()
        _ATTR_COUNTRIES = {str(c["id"]): c["name"] for c in attrs.get("countries", [])}
    return _ATTR_COUNTRIES


def write_excel(records, out_path, inflation, tie_note=""):
    records = sorted(records, key=lambda r: (-r["weighted_avg"], -r["peak"], r["name"]))
    for i, r in enumerate(records, 1):
        r["wa_rank"] = i
    adj_order = sorted(records, key=lambda r: (-r["weighted_avg_adj"], -r["peak_adj"], r["name"]))
    for i, r in enumerate(adj_order, 1):
        r["wa_rank_adj"] = i
    for r in records:
        r["peak_rank"] = 1 + sum(1 for x in records if x["peak"] > r["peak"])
    active = [r for r in records if not r["retired"] and r["current"] is not None]
    active_ids = {r["player_id"] for r in active}
    for r in records:
        r["current_rank"] = (1 + sum(1 for x in active if x["current"] > r["current"])) \
            if r["player_id"] in active_ids else None

    wb = Workbook()
    ws = wb.active
    ws.title = "Top100汇总"

    headers = [
        ("加权平均排名", 11),
        ("球员", 24),
        ("国籍", 16),
        ("位置", 18),
        ("年龄", 6),
        ("俱乐部", 20),
        ("状态", 8),
        ("当前身价(€)", 14),
        ("当前身价排名", 12),
        ("巅峰身价(€)", 14),
        ("巅峰身价日期", 12),
        ("巅峰身价排名", 12),
        ("加权平均身价(€)", 16),
        ("首条身价日期", 12),
        ("统计截止日期", 12),
        ("覆盖年数", 9),
        ("通胀调整加权平均(€)", 18),
        ("通胀调整排名", 12),
        ("排名变化(原-新)", 12),
        ("通胀调整巅峰(€)", 16),
    ]
    header_fill = PatternFill("solid", fgColor="1F4E78")
    for col, (name, width) in enumerate(headers, 1):
        c = ws.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center", vertical="center")
        ws.column_dimensions[get_column_letter(col)].width = width

    for row_idx, r in enumerate(records, 2):
        values = [
            r["wa_rank"],
            r["name"],
            r["nationality"] or "—",
            r["position"],
            r["age"],
            r["club"],
            r["status"],
            r["current"],
            r["current_rank"],
            r["peak"],
            r["peak_date"],
            r["peak_rank"],
            int(round(r["weighted_avg"])),
            r["start_date"],
            r["end_date"],
            round(r["coverage_years"], 1),
            int(round(r["weighted_avg_adj"])),
            r["wa_rank_adj"],
            r["wa_rank"] - r["wa_rank_adj"],
            int(round(r["peak_adj"])),
        ]
        for col, val in enumerate(values, 1):
            c = ws.cell(row=row_idx, column=col, value=val)
            if col in (8, 10, 13, 17, 20) and val is not None:
                c.number_format = "#,##0"
            elif col in (11, 14, 15) and val is not None:
                c.number_format = "yyyy-mm-dd"
            elif col == 16:
                c.number_format = "0.0"
            if 8 <= col <= 20:
                c.alignment = Alignment(horizontal="right")
    ws.freeze_panes = "C2"
    ref = f"A1:{get_column_letter(len(headers))}{len(records) + 1}"
    table = Table(displayName="Top100Summary", ref=ref)
    table.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws.add_table(table)

    ws2 = wb.create_sheet("每年身价")
    min_year = min(r["start_date"].year for r in records)
    max_year = max(r["end_date"].year for r in records)
    years = list(range(min_year, max_year + 1))
    headers2 = ["加权平均排名", "球员"] + [str(y) for y in years]
    for col, name in enumerate(headers2, 1):
        c = ws2.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center")
        ws2.column_dimensions[get_column_letter(col)].width = 24 if col == 2 else 11
    for row_idx, r in enumerate(records, 2):
        ws2.cell(row=row_idx, column=1, value=r["wa_rank"])
        ws2.cell(row=row_idx, column=2, value=r["name"])
        for j, y in enumerate(years):
            val = r["yearly"].get(y)
            if val is not None:
                c = ws2.cell(row=row_idx, column=3 + j, value=val)
                c.number_format = "#,##0"
    ws2.freeze_panes = "C2"
    ref2 = f"A1:{get_column_letter(len(headers2))}{len(records) + 1}"
    table2 = Table(displayName="YearlyValue", ref=ref2)
    table2.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws2.add_table(table2)

    ws3 = wb.create_sheet("原始记录")
    headers3 = ["球员", "日期", "身价(€)", "当时俱乐部"]
    for col, name in enumerate(headers3, 1):
        c = ws3.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center")
        ws3.column_dimensions[get_column_letter(col)].width = [24, 12, 14, 24][col - 1]
    row_idx = 2
    for r in records:
        for d, v, club in r["details"]:
            ws3.cell(row=row_idx, column=1, value=r["name"])
            c = ws3.cell(row=row_idx, column=2, value=d)
            c.number_format = "yyyy-mm-dd"
            c2 = ws3.cell(row=row_idx, column=3, value=v)
            c2.number_format = "#,##0"
            ws3.cell(row=row_idx, column=4, value=club or "—")
            row_idx += 1
    ws3.freeze_panes = "A2"
    ref3 = f"A1:D{row_idx - 1}"
    table3 = Table(displayName="RawRecords", ref=ref3)
    table3.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws3.add_table(table3)

    # Inflation index sheet
    ws_infl = wb.create_sheet("通胀系数")
    headers_infl = ["年份", "年度Top100平均身价(€)", "换算系数(→2026欧元)"]
    for col, name in enumerate(headers_infl, 1):
        c = ws_infl.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center")
        ws_infl.column_dimensions[get_column_letter(col)].width = [10, 24, 20][col - 1]
    for row_idx, y in enumerate(sorted(inflation["levels"]), 2):
        ws_infl.cell(row=row_idx, column=1, value=y)
        c2 = ws_infl.cell(row=row_idx, column=2, value=int(round(inflation["levels"][y])))
        c2.number_format = "#,##0"
        c3 = ws_infl.cell(row=row_idx, column=3, value=round(inflation["factors"][y], 3))
        c3.number_format = "0.000"
    ws_infl.freeze_panes = "A2"
    table_infl = Table(displayName="InflationIndex",
                       ref=f"A1:C{len(inflation['levels']) + 1}")
    table_infl.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws_infl.add_table(table_infl)

    ws4 = wb.create_sheet("说明")
    ws4.column_dimensions["A"].width = 120
    notes = [
        "德转加权平均身价 Top100",
        f"生成日期: {TODAY.isoformat()}",
        "",
        "数据来源:",
        "1) 候选池: dcaribou/transfermarkt-datasets (快照截至 2026-06-12)：player_valuations 中近似生涯加权平均前 400 的球员 + 历史最高身价 ≥ €40M 的球员",
        "2) 实时档案、身价历史、退役状态: Transfermarkt 官方 JSON 接口 (tmapi.transfermarkt.technology，数据为生成当日最新)",
        "",
        "口径说明:",
        "1. Top100 选取: 对候选池逐个拉取最新身价历史，按「加权平均身价」降序取前 100；并列时按巅峰身价高者优先、再按姓名。"
        + (f" {tie_note}。" if tie_note else ""),
        "2. 加权平均身价（核心指标）: 按持续时间加权 = Σ(每条估值 × 该估值持续天数) / 总天数。",
        "   - 起点: 该球员第一条身价记录日期（只从有身价的年份算起；德转大多数球员记录始于 2004 年前后）。",
        f"   - 终点: 现役球员至 {TODAY.isoformat()}；退役球员至退役日期 retiredSince。",
        "   - 每条估值持续到下一次估值更新；最后一条估值持续至终点。",
        "3. 巅峰身价: 该球员历史最高估值，并标注达到该估值的日期；「巅峰身价排名」为榜内排名。",
        "4. 当前身价: 现役球员最新估值；退役球员为空。当前身价排名在榜单内现役球员中计算。",
        "5. 「每年身价」表: 取每年最后一次估值；当年无新估值则沿用上一次；退役后留空。",
        "6. 「原始记录」表: 展示每人全部身价快照，可用于核对加权平均计算。",
        "7. 汇总表已开启 Excel 筛选：点击表头筛选箭头即可按「加权平均身价」「巅峰身价」「当前身价」等任意列排序。",
        "8. 提示: 德转估值属于评估值；2004 年之前的身价记录较少，早期球员生涯前段可能不在统计区间。",
        "9. 通胀调整（口径对比）: 以「当年身价最高的100名球员的平均身价」作为足球市场身价指数"
        "（「通胀系数」页，取自同一数据集 2004–2026 年每年最后一次估值，2026=1），将历史各年身价换算成 2026 年欧元后再做同样的时长加权；"
        "换算系数 2004 年 ×5.32、2012 年 ×2.48、2018 年 ×1.09。调整后加权平均、排名、排名变化（原排名-新排名，正数=上升）及调整后巅峰见汇总表 Q–T 列。",
        "10. 注意: 该指数衡量足球市场身价膨胀（2004–2018 年化约 12%，2018 年后约 1–2%），不是欧元 CPI。",
        "11. 按通胀调整后巅峰身价重排的 Top100 另见 transfermarkt_top100_inflation_peak_*.xlsx（本表 Q–T 列仅为同一批球员的口径对比）。",
    ]
    for i, line in enumerate(notes, 1):
        c = ws4.cell(row=i, column=1, value=line)
        c.alignment = Alignment(wrap_text=True, vertical="top")
        if i == 1:
            c.font = Font(bold=True, size=14)
    ws4.cell(row=1, column=1).alignment = Alignment(wrap_text=False)

    wb.save(out_path)
    log(f"Saved workbook: {out_path}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--top-n", type=int, default=100)
    parser.add_argument("--limit-candidates", type=int, default=0, help="for testing only")
    parser.add_argument("--out", default=os.path.join(BASE_DIR, f"transfermarkt_top100_{TODAY.strftime('%Y%m%d')}.xlsx"))
    args = parser.parse_args()

    candidates, ds_players, peak_ds, inflation = build_candidates()
    wa_candidates = [pid for _, pid in build_wa_candidates()]
    pool = sorted(set(candidates) | set(wa_candidates), key=lambda pid: int(pid))
    if args.limit_candidates:
        pool = pool[: args.limit_candidates]
    log(f"Candidate pool for weighted-average Top{args.top_n}: {len(pool)} players "
        f"(peak candidates + top{len(wa_candidates)} dataset approx weighted average)")

    player_cache = fetch_player_records(pool)
    histories = fetch_histories(pool)

    registered = []
    for pid in pool:
        rec = player_cache.get(str(pid))
        mv = histories.get(str(pid))
        if not rec or not mv:
            continue
        try:
            r = compute_record(pid, rec, mv, {}, ds_players.get(str(pid)), inflation["factors"])
        except ValueError:
            continue
        registered.append(r)
    registered.sort(key=lambda r: (-r["weighted_avg"], -r["peak"], r["name"]))
    if len(registered) < args.top_n:
        raise RuntimeError(f"Only {len(registered)} players with valuation history in candidate pool")
    top_records = registered[: args.top_n]
    top_ids = [r["player_id"] for r in top_records]
    threshold = top_records[-1]["weighted_avg"]
    tied_all = [r for r in registered if r["weighted_avg"] == threshold]
    tied_in = [r for r in top_records if r["weighted_avg"] == threshold]
    tie_note = f"本次第{args.top_n}名分数线 €{threshold:,.0f}，共 {len(tied_all)} 人并列，取其中 {len(tied_in)} 人"
    log(f"Top{args.top_n} weighted-average threshold: €{threshold:,.0f} ({tie_note})")
    if len(registered) > args.top_n:
        nxt = registered[args.top_n]
        log(f"Top{args.top_n} boundary check: #{args.top_n + 1} = €{nxt['weighted_avg']:,.0f} ({nxt['name']})")

    club_ids = set()
    for pid in top_ids:
        rec = player_cache.get(str(pid)) or {}
        cur_assignment, retired = assignment_info(rec)
        if cur_assignment and cur_assignment.get("clubId"):
            club_ids.add(cur_assignment["clubId"])
        if retired and rec.get("lastClubId"):
            club_ids.add(rec["lastClubId"])
        for entry in ((histories.get(str(pid)) or {}).get("history") or []):
            if entry.get("clubId"):
                club_ids.add(entry["clubId"])
    club_names = fetch_club_names(club_ids)

    records = []
    for pid in top_ids:
        rec = player_cache.get(str(pid))
        mv = histories.get(str(pid))
        if not rec or not mv:
            log(f"Skipping {pid}: missing player record or history")
            continue
        records.append(compute_record(pid, rec, mv, club_names, ds_players.get(str(pid)), inflation["factors"]))

    write_excel(records, args.out, inflation, tie_note)
    log("Top 10 by weighted average:")
    for r in sorted(records, key=lambda x: -x["weighted_avg"])[:10]:
        log(f"  {r['name']:<24} peak={r['peak']/1e6:6.0f}M  cur={r['current']}  "
            f"wa={r['weighted_avg']/1e6:6.1f}M  {r['start_date']}~{r['end_date']}")
    log("Top 10 by inflation-adjusted weighted average:")
    for r in sorted(records, key=lambda x: -x["weighted_avg_adj"])[:10]:
        log(f"  {r['name']:<24} adj_wa={r['weighted_avg_adj']/1e6:6.1f}M  "
            f"(rank {r['wa_rank']}->{r['wa_rank_adj']})  adj_peak={r['peak_adj']/1e6:5.0f}M")


if __name__ == "__main__":
    main()
