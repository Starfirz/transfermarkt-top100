# -*- coding: utf-8 -*-
"""Extract Table 1 and Table 3 workbooks + extended search pool into static web data.js."""

import glob
import json
import os
import re
import sys
from datetime import date, datetime

from openpyxl import load_workbook

import build_top100 as base

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(BASE_DIR, "web")
os.makedirs(WEB_DIR, exist_ok=True)


def latest_workbook(pattern):
    files = sorted(glob.glob(os.path.join(BASE_DIR, pattern)))
    if not files:
        raise FileNotFoundError(pattern)
    return files[-1]


T1_PATH = latest_workbook("transfermarkt_top100_20*.xlsx")
T3_PATH = latest_workbook("transfermarkt_top100_inflation_peak_*.xlsx")

EXTENDED_TOP_N = 300  # top N by raw peak and by adjusted peak are searchable
_m = re.search(r"(\d{8})", os.path.basename(T1_PATH))
DATA_DATE = datetime.strptime(_m.group(1), "%Y%m%d").date() if _m else date.today()
base.TODAY = DATA_DATE
TODAY = DATA_DATE
print("Workbooks:", os.path.basename(T1_PATH), "|", os.path.basename(T3_PATH), "| data date:", DATA_DATE)

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def val(x):
    if isinstance(x, datetime):
        return x.date().isoformat()
    if isinstance(x, date):
        return x.isoformat()
    return x


def rows(ws):
    data = [list(r) for r in ws.values]
    headers = data[0]
    out = []
    for r in data[1:]:
        out.append({headers[i]: val(r[i]) for i in range(len(headers))})
    return headers, out


def notes_of(ws):
    return [str(r[0]).strip() for r in ws.values if r and r[0] is not None and str(r[0]).strip()]


def norm_name(s):
    import re
    return re.sub(r"\s+", " ", s or "").strip()


def parse_date(s):
    return datetime.strptime(s, "%Y-%m-%d").date()


def main():
    # ---- workbooks (authoritative membership / ranks) ----
    wb1 = load_workbook(T1_PATH, read_only=True, data_only=True)
    _, s1 = rows(wb1["Top100汇总"])
    wb1.close()

    wb3 = load_workbook(T3_PATH, read_only=True, data_only=True)
    _, s3 = rows(wb3["Top100汇总"])
    _, idx3 = rows(wb3["通胀系数"])
    notes3 = notes_of(wb3["说明"])
    wb3.close()
    notes1 = [
        "德转加权平均身价 Top100",
        "数据来源：Transfermarkt 公开数据集快照（截至 2026-06-12）用于候选池，官方 JSON 接口（tmapi.transfermarkt.technology）用于最新档案、身价历史与退役状态。",
        "1. Top100 选取：候选池为数据集中近似生涯加权平均前 400 的球员 + 历史最高身价 ≥ €40M 的球员，全部拉取最新身价历史后按「加权平均身价」降序取前 100；并列按巅峰身价高者优先、再按姓名。",
        "2. 加权平均身价（核心指标）：按持续时间加权 = Σ(每条估值 × 该估值持续天数) / 总天数。起点为第一条有效身价记录日期，现役至数据生成日，退役至退役日期；每条估值持续到下一次更新，最后一条持续至终点。",
        "3. 巅峰身价：该球员历史最高估值，并标注达到该估值的日期；「巅峰身价排名」为榜内排名。",
        "4. 当前身价：现役球员最新估值；退役球员为空。当前身价排名在榜单内现役球员中计算。",
        "5. 每年身价：取每年最后一次估值，当年无新估值则沿用上一次，退役后留空。",
        "6. 口径提示：德转估值属于评估值；身价记录约始于 2004 年，2004 年前退役或度过巅峰的球员不在覆盖范围。",
    ]

    # dataset basics from build_top100 (also gives full-precision inflation factors + ds player names)
    _, ds_players, _, inflation = base.build_candidates()
    factors = dict(inflation["factors"])
    min_year = min(factors)
    base_year = max(factors)

    inflation_index = [
        {
            "year": int(r["年份"]),
            "level": int(round(inflation["levels"].get(int(r["年份"]), r["年度Top100平均身价(€)"]))),
            "factor": round(factors[int(r["年份"])], 6),
        }
        for r in idx3
    ]

    def infl_factor(y):
        if y in factors:
            return factors[y]
        return factors[min_year] if y < min_year else 1.0

    # ---- cached live player records & histories ----
    pc = base.load_cache("tmapi_players.json")
    hist_cache = base.load_cache("tmapi_histories.json")

    name2ids = {}
    for pid, rec in pc.items():
        nm = norm_name(rec.get("name"))
        name2ids.setdefault(nm, []).append(pid)

    def pid_of_workbook_row(row, peak_key):
        nm = norm_name(row["球员"])
        cands = name2ids.get(nm, [])
        if not cands:
            raise RuntimeError(f"cannot map workbook player to id: {nm}")
        if len(cands) == 1:
            return cands[0]
        target = int(row[peak_key])
        for pid in cands:
            hv = ((pc[pid].get("marketValueDetails") or {}).get("highest") or {}).get("value")
            if hv and int(hv) == target:
                return pid
        return cands[0]

    t1_order = [pid_of_workbook_row(r, "巅峰身价(€)") for r in s1]
    t3_order = [pid_of_workbook_row(r, "通胀调整巅峰(€)") for r in s3]
    t1_by_id = {pid: r for pid, r in zip(t1_order, s1)}
    t3_by_id = {pid: r for pid, r in zip(t3_order, s3)}

    # ---- extended search pool: top N by raw peak and by adjusted peak ----
    def live_peak_info(rec):
        hv = ((rec.get("marketValueDetails") or {}).get("highest") or {})
        return int(hv.get("value") or 0), hv.get("determined")

    est_rows = []
    for pid, rec in pc.items():
        v, d = live_peak_info(rec)
        if not v:
            continue
        y = int(d[:4]) if d else base_year
        est_rows.append((pid, v, int(round(v * infl_factor(y)))))
    raw_sorted = sorted(est_rows, key=lambda x: (-x[1], x[0]))
    adj_sorted = sorted(est_rows, key=lambda x: (-x[2], x[0]))
    wa_sorted = [pid for _, pid in base.build_wa_candidates(EXTENDED_TOP_N)]

    pool = set(t1_order) | set(t3_order)
    pool |= {x[0] for x in raw_sorted[:EXTENDED_TOP_N]}
    pool |= {x[0] for x in adj_sorted[:EXTENDED_TOP_N]}
    pool |= set(wa_sorted)
    pool |= {pid for pid in hist_cache if pid in pc}
    pool = sorted(pool, key=lambda p: int(p))
    print(f"Search pool: {len(pool)} players (top {EXTENDED_TOP_N} raw + adjusted + weighted avg + top100s)")

    # fetch missing player records / histories / club names
    pc = base.fetch_player_records(pool)
    hist_cache = base.fetch_histories(pool)

    club_ids = set()
    for pid in pool:
        rec = pc.get(pid) or {}
        cur_assignment, retired = base.assignment_info(rec)
        if cur_assignment and cur_assignment.get("clubId"):
            club_ids.add(cur_assignment["clubId"])
        if retired and rec.get("lastClubId"):
            club_ids.add(rec["lastClubId"])
        for entry in (hist_cache.get(pid) or {}).get("history") or []:
            if entry.get("clubId"):
                club_ids.add(entry["clubId"])
    club_names = base.fetch_club_names(club_ids)

    assert abs(factors[base_year] - 1.0) < 1e-9

    players = {}
    for pid in pool:
        rec = pc.get(pid)
        mv = hist_cache.get(pid)
        if not rec or not mv:
            continue
        r = base.compute_record(pid, rec, mv, club_names, ds_players.get(pid), factors)
        best_adj, best_adj_d = 0, None
        for d, v, _ in r["details"]:
            a = int(round(v * infl_factor(d.year)))
            if a > best_adj or (a == best_adj and (best_adj_d is None or d > best_adj_d)):
                best_adj, best_adj_d = a, d
        if not r["details"]:
            continue

        entry = {
            "id": pid,
            "name": r["name"],
            "nationality": r["nationality"] or "",
            "position": r["position"] or "",
            "age": r["age"],
            "club": r["club"],
            "status": r["status"],
            "retired": bool(r["retired"]),
            "current": r["current"],
            "peakRaw": int(r["peak"]),
            "peakRawDate": r["peak_date"].isoformat(),
            "weightedAvg": int(round(r["weighted_avg"])),
            "coverageYears": round(float(r["coverage_years"]), 1),
            "startDate": r["start_date"].isoformat(),
            "endDate": r["end_date"].isoformat(),
            "peakAdj": best_adj,
            "peakAdjDate": best_adj_d.isoformat() if best_adj_d else None,
            "weightedAvgAdj": int(round(r["weighted_avg_adj"])),
            "yearly": {str(y): int(v) for y, v in r["yearly"].items() if v is not None},
            "yearlyAdj": {str(y): int(round(v * infl_factor(y))) for y, v in r["yearly"].items() if v is not None},
            "history": [[d.isoformat(), int(v), club or "—"] for d, v, club in r["details"]],
            "ranks": {"t1": None, "t3": None},
            "inOriginal": None,
            "t1CurrentRank": None,
            "t3WeightedRankAdj": None,
            "t3WeightedRankRaw": None,
            "t3CurrentRank": None,
        }

        if pid in t1_by_id:
            w = t1_by_id[pid]
            entry["ranks"]["t1"] = int(w["加权平均排名"])
            entry["t1CurrentRank"] = w["当前身价排名"]
            # cross-check workbook values vs computed
            if abs(int(w["加权平均身价(€)"]) - entry["weightedAvg"]) > 2:
                print(f"WARN t1 weighted avg mismatch {entry['name']}: wb={w['加权平均身价(€)']} calc={entry['weightedAvg']}")
            if int(w["巅峰身价(€)"]) != entry["peakRaw"]:
                print(f"WARN t1 peak mismatch {entry['name']}: wb={w['巅峰身价(€)']} calc={entry['peakRaw']}")
        if pid in t3_by_id:
            w = t3_by_id[pid]
            entry["ranks"]["t3"] = int(w["通胀巅峰排名"])
            entry["inOriginal"] = w["巅峰Top100"]
            entry["t3WeightedRankAdj"] = int(w["调整后加权排名"])
            entry["t3WeightedRankRaw"] = int(w["原始加权排名"])
            entry["t3CurrentRank"] = w["当前身价排名"]
            if abs(int(w["通胀调整加权平均(€)"]) - entry["weightedAvgAdj"]) > 2:
                print(f"WARN t3 adj weighted mismatch {entry['name']}: wb={w['通胀调整加权平均(€)']} calc={entry['weightedAvgAdj']}")
            if abs(int(w["通胀调整巅峰(€)"]) - entry["peakAdj"]) > 2:
                print(f"WARN t3 adj peak mismatch {entry['name']}: wb={w['通胀调整巅峰(€)']} calc={entry['peakAdj']}")

        players[pid] = entry

    missing_hist = [pid for pid in pool if pid not in players]
    if missing_hist:
        print("WARN players skipped (no history):", missing_hist[:10], len(missing_hist))

    # keep dataset lists exactly the workbook top100
    for pid in t1_order:
        if pid not in players:
            raise RuntimeError(f"t1 player missing from computed pool: {pid}")
    for pid in t3_order:
        if pid not in players:
            raise RuntimeError(f"t3 player missing from computed pool: {pid}")

    t1_threshold = min(players[p]["weightedAvg"] for p in t1_order)
    t3_threshold = min(players[p]["peakAdj"] for p in t3_order)

    payload = {
        "updatedAt": DATA_DATE.isoformat(),
        "indexBaseYear": base_year,
        "inflationIndex": inflation_index,
        "thresholds": {"t1": t1_threshold, "t3": t3_threshold},
        "players": players,
        "datasets": {
            "t1": {
                "id": "t1",
                "label": "表1",
                "name": "加权平均 Top100",
                "tagline": "按生涯时间加权平均身价选出前 100，并以其排名",
                "description": "加权平均口径：以每条身价乘以持续天数的生涯均值选出 Top100，原始欧元计价，未做通胀调整。",
                "scoreLabel": "加权平均身价",
                "peakLabel": "巅峰身价",
                "rankLabel": "加权平均排名",
                "years": [int(y) for y in sorted({int(y) for p in t1_order for y in players[p]["yearly"]})],
                "playerIds": t1_order,
                "notes": notes1,
            },
            "t3": {
                "id": "t3",
                "label": "表3",
                "name": "通胀调整巅峰 Top100",
                "tagline": "把历史身价换算为 2026 年欧元后，按调整后巅峰身价重排 Top100",
                "description": "通胀调整口径：使用足球市场身价指数把每条历史估值换算为 2026 年欧元，按调整后的巅峰身价重新选出 Top100，同时展示通胀调整与原始加权平均。",
                "scoreLabel": "通胀调整加权平均",
                "peakLabel": "通胀调整巅峰",
                "rankLabel": "通胀巅峰排名",
                "years": [int(y) for y in sorted({int(y) for p in t3_order for y in players[p]["yearly"]})],
                "playerIds": t3_order,
                "notes": notes3,
            },
        },
    }

    out_js = os.path.join(WEB_DIR, "data.js")
    with open(out_js, "w", encoding="utf-8") as f:
        f.write("window.__TM_DATA__ = ")
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
        f.write(";\n")
    print("wrote", out_js, os.path.getsize(out_js), "bytes")
    print("players:", len(players), "| t1:", len(t1_order), "| t3:", len(t3_order))
    print("updatedAt:", payload["updatedAt"], "| thresholds:", t1_threshold, t3_threshold)


if __name__ == "__main__":
    main()
