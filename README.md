# 德转球员身价 Top100 · 数据分析与可视化

抓取 Transfermarkt（德转）球员身价历史，生成 Excel 报表与静态可视化网站，包含「加权平均 Top100」与「通胀调整巅峰 Top100」两张榜单。

- 在线站点：https://37q2bv6s4akx0ybuofz.traesite.cn
- 数据更新：2026-12-23

## 数据来源

- **候选池与通胀指数**：[dcaribou/transfermarkt-datasets](https://github.com/dcaribou/transfermarkt-datasets) 公开快照（`players.csv.gz`、`player_valuations.csv.gz`，截至 2026-06-12）
- **实时档案、完整身价历史、退役状态、俱乐部名称**：Transfermarkt 官方 JSON 接口 `https://tmapi.transfermarkt.technology`
- **新星发现**：抓取五大联赛俱乐部当前阵容（`/competition/{id}/club` + `/club/{id}/squad`），补充数据集中未覆盖的高身价球员

> 德转身价记录约始于 2004 年，2004 年前退役或度过巅峰的球员不在覆盖范围内；身价为德转评估值，仅供数据研究与交流。

## 指标口径

### 加权平均身价（核心）

按持续时间（天）加权，而不是简单平均或年末值：

```
加权平均 = Σ(每条估值 × 该估值持续天数) / 总天数
```

- 起点：该球员第一条有效身价记录日期（忽略 0 值记录）
- 终点：现役球员至数据生成日；退役球员至退役日期
- 每条估值持续到下一次估值更新，最后一条持续至终点

### 足球市场通胀系数

以「当年身价最高的 100 名球员的平均身价」作为年度价格水平（取自同一数据集 2004–2026 年每年最后一次估值），以 2026 年为基准 1：

```
换算系数[year] = 年度水平[2026] / 年度水平[year]
调整后估值 = 估值 × 换算系数[估值所在年份]
```

典型系数：2004 ×5.32、2012 ×2.48、2018 ×1.09。网站表3 还支持切换固定 2% / 5% / 8% 年通胀做情景对比。

### 两张榜单

| 榜单 | 入选规则 | 默认排序 |
|---|---|---|
| 表1 加权平均 Top100 | 生涯时间加权平均身价最高 100 人（并列按巅峰身价、姓名） | 加权平均身价 |
| 表3 通胀调整巅峰 Top100 | 每条历史估值换算为 2026 欧元后的巅峰身价最高 100 人 | 通胀调整巅峰身价 |

## 目录结构

```
build_top100.py                   抓取实时数据，生成表1（加权平均 Top100）Excel
build_top100_inflation_peak.py    按通胀调整巅峰重排，生成表3 Excel
extract_web_data.py               将 Excel 与扩展检索池导出为 web/data.js
update_web.py                     一键更新脚本
transfermarkt_top100_YYYYMMDD.xlsx               表1（含通胀对比列）
transfermarkt_top100_inflation_peak_YYYYMMDD.xlsx 表3
web/                              静态可视化网站
  index.html
  styles.css
  app.js
  data.js                         由脚本生成，含 707 人检索池
```

## 使用

依赖：Python 3.10+、`openpyxl`；浏览器直接打开 `web/index.html` 即可查看。

```bash
# 仅用现有 Excel/缓存重新导出 web/data.js
python update_web.py

# 重新抓取 Transfermarkt 实时数据并重建两张表，再导出网站数据
python update_web.py --refresh
```

`build_top100.py` / `build_top100_inflation_peak.py` 的抓取缓存位于系统临时目录 `tm_top100_cache/`，删除其中的 `tmapi_players.json`、`tmapi_histories.json`、`live_discovery.json` 可强制全量刷新。

## 网站功能

- 表1 / 表3 切换，表头排序、搜索、现役/退役/保留/新进筛选
- 球员详情：核心指标、生涯身价曲线（按当时俱乐部着色）、逐年身价表
- 球员对比：两条曲线叠加，悬停同步查看双方数据
- 分享卡片：导出 1080×1350 PNG
- 榜外搜索：检索池 707 人，未进 Top100 也能查
- 通胀情景：市场指数 / 2% / 5% / 8% 实时重算榜内排名
- 可分享链接（`#ds=t3&p=28003&cmp=418560&sc=flat5`）
- 移动端卡片列表、深色滚动条、口径提示条

## 部署

使用 TRAE deployment 插件部署静态站点，站点 ID：`37q2bv6s4akx0ybuofz`。
