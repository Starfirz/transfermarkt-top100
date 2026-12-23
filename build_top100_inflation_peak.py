# -*- coding: utf-8 -*-
"""Rebuild Transfermarkt Top100 by inflation-adjusted peak market value (2026 euros)."""

import os
import sys
from datetime import date, datetime

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.table import Table, TableStyleInfo

import build_top100 as base
from build_top100 import (
    CACHE_DIR, DATA_BASE, TODAY, log, read_gz_csv, fetch_player_records,
    fetch_histories, fetch_club_names, compute_record, parse_date, assignment_info,
)

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def norm_name(s):
    import re
    return re.sub(r"\s+", " ", s or "").strip()


def load_dataset_adjusted_peaks(factors):
    """Compute each player's max inflation-adjusted valuation from the dataset snapshot."""
    valuations_csv = os.path.join(CACHE_DIR, "player_valuations.csv.gz")
    min_year = min(factors)

    def infl(year):
        if year in factors:
            return factors[year]
        return factors[min_year] if year < min_year else 1.0

    ds_adj = {}
    for r in read_gz_csv(valuations_csv):
        try:
            v = int(r["market_value_in_eur"])
            d = r["date"] or ""
            if v <= 0 or not d:
                continue
            y = int(d[:4])
        except Exception:
            continue
        adj = int(round(v * infl(y)))
        pid = r["player_id"]
        cur = ds_adj.get(pid)
        if cur is None or adj > cur[0]:
            ds_adj[pid] = (adj, d, v)
    return ds_adj


def estimate_live_peak(pid, ds_adj, pc, factors):
    best = ds_adj.get(str(pid), (0, "", 0))[0]
    rec = pc.get(str(pid)) or {}
    mvd = rec.get("marketValueDetails") or {}
    hv = mvd.get("highest") or {}
    if hv.get("value"):
        y = int(hv["determined"][:4]) if hv.get("determined") else TODAY.year
        f = factors.get(y, 1.0)
        best = max(best, int(round(int(hv["value"]) * f)))
    cur = mvd.get("current") or {}
    if cur.get("value") and int(cur["value"]) > 0:
        best = max(best, int(cur["value"]))
    return best


def build_candidate_record(pid, pc, hist, ds_players, factors):
    r = compute_record(pid, pc[str(pid)], hist[str(pid)], {}, ds_players.get(str(pid)), factors)
    min_year = min(factors)

    def infl(y):
        if y in factors:
            return factors[y]
        return factors[min_year] if y < min_year else 1.0

    best, best_d = 0, None
    for d, v, _ in r["details"]:
        a = int(round(v * infl(d.year)))
        if a > best or (a == best and (best_d is None or d > best_d)):
            best, best_d = a, d
    r["peak_adj_calc"] = best
    r["peak_adj_date"] = best_d
    return r


def main():
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=os.path.join(
        BASE_DIR, f"transfermarkt_top100_inflation_peak_{TODAY.strftime('%Y%m%d')}.xlsx"))
    args = parser.parse_args()

    candidates_raw, ds_players, peak_ds, inflation = base.build_candidates()
    factors = inflation["factors"]

    ds_adj = load_dataset_adjusted_peaks(factors)
    log(f"Dataset adjusted-peak computed for {len(ds_adj)} players; #100 threshold ≈ "
        f"€{sorted((v[0] for v in ds_adj.values()), reverse=True)[99]/1e6:.1f}M (pre-live-update)")

    # Raw-peak candidate live records (from previous selection pipeline, cached)
    raw_records = fetch_player_records(candidates_raw)

    # Candidate pool: top 500 by dataset adjusted peak + live-updated risers from raw pool
    top_ds = sorted(ds_adj.items(), key=lambda kv: (-kv[1][0], kv[0]))[:500]
    cand_ids = {pid for pid, _ in top_ds}
    for pid in candidates_raw:
        if estimate_live_peak(pid, ds_adj, raw_records, factors) >= 100_000_000:
            cand_ids.add(str(pid))
    cand_ids = list(cand_ids)
    log(f"Candidate pool for adjusted-peak selection: {len(cand_ids)} players")

    pc = fetch_player_records(cand_ids)
    estimates = {pid: estimate_live_peak(pid, ds_adj, pc, factors) for pid in cand_ids}
    sorted_est = sorted(cand_ids, key=lambda p: (-estimates[p], p))

    # Fetch histories for top candidates by estimate, extend if boundary candidates remain unfetched
    top_fetch = 160
    hist = fetch_histories(sorted_est[:top_fetch])
    fetched = set(sorted_est[:top_fetch])
    while True:
        scored = []
        for pid in fetched:
            if pid not in pc or pid not in hist:
                continue
            scored.append(build_candidate_record(pid, pc, hist, ds_players, factors))
        scored.sort(key=lambda r: (-r["peak_adj_calc"], -r["weighted_avg_adj"], -r["peak"], r["name"]))
        if len(scored) < 100:
            raise RuntimeError(f"Only {len(scored)} valid candidates fetched")
        cutoff = scored[99]["peak_adj_calc"]
        missing = [p for p in cand_ids if p not in fetched and estimates[p] >= cutoff]
        if not missing:
            break
        log(f"Extending history fetch for {len(missing)} more candidates...")
        hist = fetch_histories(missing)
        fetched.update(missing)

    top_scored = scored[:100]
    top_ids = [r["player_id"] for r in top_scored]
    # tie / boundary diagnostics
    tied_all = [r for r in scored if r["peak_adj_calc"] == cutoff]
    tied_in = [r for r in top_scored if r["peak_adj_calc"] == cutoff]
    tie_note = f"本次第100名分数线 €{cutoff/1e6:g}M，共 {len(tied_all)} 人并列，按调整后加权平均高者优先取其中 {len(tied_in)} 人"
    log(f"Adjusted-peak #100 threshold: €{cutoff/1e6:.1f}M ({len(tied_all)} tied, {len(tied_in)} included)")
    if len(scored) > 100:
        log(f"#101: {scored[100]['name']} €{scored[100]['peak_adj_calc']/1e6:.1f}M")
    max_unfetched = max((estimates[p] for p in cand_ids if p not in fetched), default=0)
    log(f"Max unfetched candidate estimate: €{max_unfetched/1e6:.1f}M")

    # Original raw-peak Top100 (for comparison flag)
    raw_live = []
    for pid in candidates_raw:
        rec = raw_records.get(str(pid)) or {}
        hv = ((rec.get("marketValueDetails") or {}).get("highest") or {}).get("value") or 0
        cur = ((rec.get("marketValueDetails") or {}).get("current") or {}).get("value") or 0
        _, retired = assignment_info(rec)
        raw_live.append((int(hv), -1 if retired else int(cur), norm_name(rec.get("name")), str(pid)))
    raw_live.sort(key=lambda x: (-x[0], -x[1], x[2]))
    orig_top100 = {x[3] for x in raw_live[:100]}
    overlap = len(orig_top100 & set(top_ids))
    log(f"Overlap with original nominal-peak Top100: {overlap}; new entrants: {100 - overlap}")

    # Club names for selected top100
    club_ids = set()
    for pid in top_ids:
        rec = pc[str(pid)]
        cur_assignment, retired = assignment_info(rec)
        if cur_assignment and cur_assignment.get("clubId"):
            club_ids.add(cur_assignment["clubId"])
        if retired and rec.get("lastClubId"):
            club_ids.add(rec["lastClubId"])
        for entry in (hist[str(pid)].get("history") or []):
            if entry.get("clubId"):
                club_ids.add(entry["clubId"])
    club_names = fetch_club_names(club_ids)

    records = []
    for pid in top_ids:
        rec = pc[str(pid)]
        mv = hist[str(pid)]
        r = compute_record(pid, rec, mv, club_names, ds_players.get(str(pid)), factors)
        # adjusted peak date from details
        min_year = min(factors)

        def infl(y):
            if y in factors:
                return factors[y]
            return factors[min_year] if y < min_year else 1.0

        best, best_d = 0, None
        for d, v, _ in r["details"]:
            a = int(round(v * infl(d.year)))
            if a > best or (a == best and (best_d is None or d > best_d)):
                best, best_d = a, d
        r["peak_adj_calc"] = best
        r["peak_adj_date"] = best_d
        r["yearly_adj"] = {
            y: int(round(v * infl(y))) for y, v in r["yearly"].items() if v is not None
        }
        r["in_original"] = "保留" if pid in orig_top100 else "新进"
        r["player_id"] = str(pid)
        records.append(r)

    # ranks within new list
    def rank_by(key, items):
        return {x["player_id"]: 1 + sum(1 for z in items if (z[key] or 0) > (x[key] or 0)) for x in items}

    adj_wa_rank = rank_by("weighted_avg_adj", records)
    raw_wa_rank = rank_by("weighted_avg", records)
    active = [x for x in records if not x["retired"] and x["current"] is not None]
    cur_rank = rank_by("current", active)
    for i, r in enumerate(records, 1):
        r["ap_rank"] = i
        r["adj_wa_rank"] = adj_wa_rank[r["player_id"]]
        r["raw_wa_rank"] = raw_wa_rank[r["player_id"]]
        r["current_rank"] = cur_rank.get(r["player_id"])

    write_workbook(records, inflation, overlap, tie_note, args.out)
    log("Top 15 by inflation-adjusted peak:")
    for r in records[:15]:
        log(f"  {r['ap_rank']:>2} {r['name']:<24} adj_peak=€{r['peak_adj']/1e6:6.1f}M "
            f"(raw €{r['peak']/1e6:5.0f}M @{r['peak_adj_date']})  "
            f"adj_wa=€{r['weighted_avg_adj']/1e6:6.1f}M  {r['in_original']}")


def write_workbook(records, inflation, overlap, tie_note, out_path):
    header_fill = PatternFill("solid", fgColor="1F4E78")
    wb = Workbook()
    ws = wb.active
    ws.title = "Top100汇总"

    headers = [
        ("通胀巅峰排名", 11), ("球员", 24), ("国籍", 18), ("位置", 18), ("年龄", 6),
        ("俱乐部", 22), ("状态", 8), ("当前身价(€)", 14), ("当前身价排名", 12),
        ("通胀调整巅峰(€)", 16), ("通胀巅峰日期", 12), ("原始巅峰(€)", 14),
        ("通胀调整加权平均(€)", 18), ("调整后加权排名", 12),
        ("原始加权平均(€)", 16), ("原始加权排名", 12),
        ("首条身价日期", 12), ("统计截止日期", 12), ("覆盖年数", 9), ("巅峰Top100", 10),
    ]
    for col, (name, width) in enumerate(headers, 1):
        c = ws.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center", vertical="center")
        ws.column_dimensions[get_column_letter(col)].width = width

    for row_idx, r in enumerate(records, 2):
        values = [
            r["ap_rank"], r["name"], r["nationality"] or "—", r["position"], r["age"],
            r["club"], r["status"], r["current"], r["current_rank"],
            r["peak_adj_calc"], r["peak_adj_date"], r["peak"],
            int(round(r["weighted_avg_adj"])), r["adj_wa_rank"],
            int(round(r["weighted_avg"])), r["raw_wa_rank"],
            r["start_date"], r["end_date"], round(r["coverage_years"], 1), r["in_original"],
        ]
        for col, val in enumerate(values, 1):
            c = ws.cell(row=row_idx, column=col, value=val)
            if col in (8, 10, 12, 13, 15) and val is not None:
                c.number_format = "#,##0"
            elif col in (11, 17, 18) and val is not None:
                c.number_format = "yyyy-mm-dd"
            elif col == 19:
                c.number_format = "0.0"
            if 8 <= col <= 19:
                c.alignment = Alignment(horizontal="right")
    ws.freeze_panes = "C2"
    t = Table(displayName="Top100Inflation", ref=f"A1:T{len(records) + 1}")
    t.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws.add_table(t)

    # yearly sheets (adjusted and nominal)
    min_year = min(r["start_date"].year for r in records)
    max_year = max(r["end_date"].year for r in records)
    years = list(range(min_year, max_year + 1))
    for title, key, table_name in (
        ("每年身价(调整€)", "yearly_adj", "YearlyAdj"),
        ("每年身价(名义€)", "yearly", "YearlyNominal"),
    ):
        ws_y = wb.create_sheet(title)
        hdr = ["通胀巅峰排名", "球员"] + [str(y) for y in years]
        for col, name in enumerate(hdr, 1):
            c = ws_y.cell(row=1, column=col, value=name)
            c.font = Font(bold=True, color="FFFFFF")
            c.fill = header_fill
            c.alignment = Alignment(horizontal="center")
            ws_y.column_dimensions[get_column_letter(col)].width = 24 if col == 2 else 11
        for row_idx, r in enumerate(records, 2):
            ws_y.cell(row=row_idx, column=1, value=r["ap_rank"])
            ws_y.cell(row=row_idx, column=2, value=r["name"])
            for j, y in enumerate(years):
                val = r[key].get(y)
                if val is not None:
                    c = ws_y.cell(row=row_idx, column=3 + j, value=val)
                    c.number_format = "#,##0"
        ws_y.freeze_panes = "C2"
        tbl = Table(displayName=table_name, ref=f"A1:{get_column_letter(len(hdr))}{len(records) + 1}")
        tbl.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
        ws_y.add_table(tbl)

    # raw records
    ws_raw = wb.create_sheet("原始记录")
    hdr_raw = ["球员", "日期", "身价-名义(€)", "身价-2026€", "当时俱乐部"]
    for col, name in enumerate(hdr_raw, 1):
        c = ws_raw.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center")
        ws_raw.column_dimensions[get_column_letter(col)].width = [24, 12, 14, 16, 24][col - 1]
    min_year = min(inflation["factors"])

    def infl(y):
        if y in inflation["factors"]:
            return inflation["factors"][y]
        return inflation["factors"][min_year] if y < min_year else 1.0

    row_idx = 2
    for r in records:
        for d, v, club in r["details"]:
            ws_raw.cell(row=row_idx, column=1, value=r["name"])
            c = ws_raw.cell(row=row_idx, column=2, value=d)
            c.number_format = "yyyy-mm-dd"
            c2 = ws_raw.cell(row=row_idx, column=3, value=v)
            c2.number_format = "#,##0"
            c3 = ws_raw.cell(row=row_idx, column=4, value=int(round(v * infl(d.year))))
            c3.number_format = "#,##0"
            ws_raw.cell(row=row_idx, column=5, value=club or "—")
            row_idx += 1
    ws_raw.freeze_panes = "A2"
    t_raw = Table(displayName="RawRecords", ref=f"A1:E{row_idx - 1}")
    t_raw.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws_raw.add_table(t_raw)

    # inflation index
    ws_i = wb.create_sheet("通胀系数")
    hdr_i = ["年份", "年度Top100平均身价(€)", "换算系数(→2026欧元)"]
    for col, name in enumerate(hdr_i, 1):
        c = ws_i.cell(row=1, column=col, value=name)
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = header_fill
        c.alignment = Alignment(horizontal="center")
        ws_i.column_dimensions[get_column_letter(col)].width = [10, 24, 20][col - 1]
    for row_idx, y in enumerate(sorted(inflation["levels"]), 2):
        ws_i.cell(row=row_idx, column=1, value=y)
        c2 = ws_i.cell(row=row_idx, column=2, value=int(round(inflation["levels"][y])))
        c2.number_format = "#,##0"
        c3 = ws_i.cell(row=row_idx, column=3, value=round(inflation["factors"][y], 3))
        c3.number_format = "0.000"
    ws_i.freeze_panes = "A2"
    t_i = Table(displayName="InflationIndex", ref=f"A1:C{len(inflation['levels']) + 1}")
    t_i.tableStyleInfo = TableStyleInfo(name="TableStyleMedium2", showRowStripes=True)
    ws_i.add_table(t_i)

    # notes
    ws_n = wb.create_sheet("说明")
    ws_n.column_dimensions["A"].width = 130
    notes = [
        "德转通胀调整巅峰身价 Top100（按 2026 年欧元重排）",
        f"生成日期: {TODAY.isoformat()}",
        "",
        "数据来源:",
        "1) 候选池与通胀指数: dcaribou/transfermarkt-datasets (快照截至 2026-06-12) 的 players / player_valuations 表",
        "2) 实时档案、身价历史、退役状态: Transfermarkt 官方 JSON 接口 (tmapi.transfermarkt.technology，生成当日最新)",
        "",
        "口径说明:",
        "1. 入选: 按「通胀调整后的巅峰身价」降序取前 100。候选池为数据集中调整后巅峰最高的 500 人 + 实时更新中可能进入前 100 的球员；"
        "并列时按调整后加权平均高者优先、再按原始巅峰、姓名排序。"
        + (f" {tie_note}。" if tie_note else "")
        + f" 与按原始巅峰身价选出的 Top100 相比：保留 {overlap} 人，新进 {100 - overlap} 人"
        f"（「巅峰Top100」列标记 保留/新进，指该球员是否也在原始巅峰 Top100 中）。",
        "2. 通胀系数: 以「当年身价最高的100名球员的平均身价」作为足球市场身价指数（见「通胀系数」页，2026=1）；"
        "历史每条估值乘以当年系数换算成 2026 年欧元。换算系数：2004 ×5.32、2008 ×3.34、2012 ×2.48、2016 ×1.91、2018 ×1.09、2024 ×1.07。",
        "3. 通胀调整巅峰: 该球员每条历史身价换算成 2026 年欧元后的最大值（附达到日期）；「原始巅峰」为未调整的最大值。",
        "4. 加权平均: 按持续时间（天）加权：Σ(每条估值 × 持续天数) / 总天数；起点为第一条身价记录日期，现役至 "
        f"{TODAY.isoformat()}、退役至退役日期。表中同时给出调整后（2026欧元）与原始名义两种口径及各自榜内排名。",
        "5. 当前身价为现役球员最新估值（2026 年欧元，无需再调整）；退役为空；当前身价排名仅在榜内现役球员中计算。",
        "6. 「每年身价(调整€)」和「每年身价(名义€)」: 分别给出按 2026 欧元调整后和未调整的逐年身价（取每年最后一次估值，无更新则沿用）；"
        "「原始记录」给出每条快照的名义金额与 2026 欧元金额。",
        "7. 覆盖范围提示: 德转身价记录约始于 2004 年；2004 年之前退役或度过巅峰的球员（如齐达内、贝利、马拉多纳等）不在数据源覆盖范围内，"
        "因此本榜实质是「2004 年以来有德转身价记录球员」的通胀调整 Top100。",
        "8. 汇总表已开启 Excel 筛选，可按任意列排序。",
    ]
    for i, line in enumerate(notes, 1):
        c = ws_n.cell(row=i, column=1, value=line)
        c.alignment = Alignment(wrap_text=True, vertical="top")
        if i == 1:
            c.font = Font(bold=True, size=14)
    ws_n.cell(row=1, column=1).alignment = Alignment(wrap_text=False)

    wb.save(out_path)
    log(f"Saved workbook: {out_path}")


if __name__ == "__main__":
    main()
