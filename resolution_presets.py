"""
dogking-tools —— 一采 / 二采分辨率搭配表（H3 数字人二采流的快速选择器数据）

筛选口径（固定，不要随意改）：
- 倍率：2× / 1.5×；二采宽高 = 一采宽高 × 倍率
- 比例：统一用「短边 / 长边」的归一化比例（<= 1）做绝对误差筛选，容差 ±0.015；
  横竖方向严格对称（如 16:9 与 9:16、3:2 与 2:3 在相同倍率下挡位数量一致）
- 一采、二采宽高均为 32 的倍数，短边 >= 288
  （因此 1.5× 档位的一采边长必须是 64 的倍数）
- 二采像素数 800,000 ~ 2,500,000（按 1M = 1,000,000）
- 16:9 名义比例使用 16/9（与 9/16 互为倒数，归一化后目标同为 9/16）
"""
from __future__ import annotations

# 顺序和 ResolutionSelector 下拉一致
RATIO_TARGETS = [
    ("1:1", 1.0),
    ("2:3", 2.0 / 3.0),
    ("3:2", 1.5),
    ("3:4", 0.75),
    ("4:3", 4.0 / 3.0),
    ("9:16", 9.0 / 16.0),
    ("16:9", 16.0 / 9.0),
    ("21:9", 21.0 / 9.0),
]
RATIO_NAMES = [name for name, _ in RATIO_TARGETS]

# (显示标签, 分子, 分母) —— 用整数比避免 1.5× 出现浮点误差
SCALE_SPECS = [
    ("2×", 2, 1),
    ("1.5×", 3, 2),
]
SCALE_LABELS = [label for label, _, _ in SCALE_SPECS]
SCALE_BY_LABEL = {label: (num, den) for label, num, den in SCALE_SPECS}

SIDE_STEP = 32
MIN_SHORT_SIDE = 288
RATIO_TOLERANCE = 0.015
MIN_TWO_PIXELS = 800_000
MAX_TWO_PIXELS = 2_500_000
DEFAULT_SCALE = "2×"
DEFAULT_RATIO = "16:9"


def _build_table():
    table = []
    for scale, num, den in SCALE_SPECS:
        for ratio, target in RATIO_TARGETS:
            target_norm = target if target <= 1.0 else 1.0 / target
            want_landscape = target > 1.0
            want_portrait = target < 1.0
            for w in range(MIN_SHORT_SIDE, 2001, SIDE_STEP):
                for h in range(MIN_SHORT_SIDE, 2001, SIDE_STEP):
                    aspect_wh = w / h
                    if want_landscape and aspect_wh <= 1.0:
                        continue
                    if want_portrait and aspect_wh >= 1.0:
                        continue
                    # 统一压到「短边 / 长边」再比较，保证横竖互换严格对称
                    ratio_norm = aspect_wh if aspect_wh <= 1.0 else 1.0 / aspect_wh
                    if abs(ratio_norm - target_norm) > RATIO_TOLERANCE:
                        continue
                    wn = w * num
                    hn = h * num
                    if wn % den or hn % den:
                        continue
                    two_w = wn // den
                    two_h = hn // den
                    # 二采也必须是 32 的倍数（1.5× 时一采边长自动落到 64 的倍数）
                    if two_w % SIDE_STEP or two_h % SIDE_STEP:
                        continue
                    one_pixels = w * h
                    two_pixels = two_w * two_h
                    if two_pixels < MIN_TWO_PIXELS or two_pixels > MAX_TWO_PIXELS:
                        continue
                    tier = "%0.3fM · %d×%d" % (two_pixels / 1_000_000.0, two_w, two_h)
                    table.append({
                        "scale": scale,
                        "scale_value": float(num) / den,
                        "ratio": ratio,
                        "tier": tier,
                        "one_w": w,
                        "one_h": h,
                        "two_w": two_w,
                        "two_h": two_h,
                        "one_pixels": one_pixels,
                        "two_pixels": two_pixels,
                        "one_mp": round(one_pixels / 1_000_000.0, 3),
                        "two_mp": round(two_pixels / 1_000_000.0, 3),
                        "aspect": round(w / h, 4),
                    })
    # 和最终表一致：一采像素降序，再按宽升序
    table.sort(key=lambda r: (-r["one_pixels"], r["one_w"]))
    return table


RESOLUTION_TABLE = _build_table()

ROWS_BY_SCALE = {scale: {} for scale in SCALE_LABELS}
for _row in RESOLUTION_TABLE:
    ROWS_BY_SCALE[_row["scale"]].setdefault(_row["ratio"], []).append(_row)

# 兼容旧引用：默认 2×
ROWS_BY_RATIO = ROWS_BY_SCALE[DEFAULT_SCALE]

# 后端 combo 需要覆盖所有可选档位标签（运行时前端会按 倍率 + 比例 动态过滤）
ALL_TIER_LABELS = []
_seen_tiers = set()
for _row in RESOLUTION_TABLE:
    if _row["tier"] not in _seen_tiers:
        _seen_tiers.add(_row["tier"])
        ALL_TIER_LABELS.append(_row["tier"])

DEFAULT_TIER = ROWS_BY_SCALE[DEFAULT_SCALE].get(DEFAULT_RATIO, [{}])[0].get("tier", "")


def tiers_for_ratio(ratio, scale=DEFAULT_SCALE):
    """返回某倍率、某比例下的二采MP挡位标签，保持表中的顺序。"""
    scale = str(scale or DEFAULT_SCALE)
    if scale not in ROWS_BY_SCALE:
        scale = DEFAULT_SCALE
    rows = ROWS_BY_SCALE[scale].get(str(ratio), [])
    return [row["tier"] for row in rows]


def resolve_resolution(scale=None, ratio=None, tier=None):
    """按（倍率, 比例, 二采挡位）取一行；旧工作流或手填错值时回退到该比例第一挡。"""
    scale_name = str(scale or DEFAULT_SCALE)
    if scale_name not in ROWS_BY_SCALE:
        scale_name = DEFAULT_SCALE
    name = str(ratio or DEFAULT_RATIO)
    rows_by_ratio = ROWS_BY_SCALE.get(scale_name, {})
    rows = rows_by_ratio.get(name)
    if not rows:
        name = DEFAULT_RATIO
        rows = rows_by_ratio.get(name, [])
    if not rows:
        # 某些比例在 1.5× 下可能没有档位，退回该倍率任意可用比例
        for fallback_rows in rows_by_ratio.values():
            if fallback_rows:
                rows = fallback_rows
                break
    if not rows:
        raise ValueError("分辨率搭配表为空，请检查 resolution_presets.py")

    target = str(tier or "")
    row = next((r for r in rows if r["tier"] == target), None)
    if row is None and target:
        # 兼容只填了尺寸或只填了 MP 的旧值
        row = next((r for r in rows if target.endswith("%d×%d" % (r["two_w"], r["two_h"]))), None)
    if row is None:
        row = rows[0]
    return row


def describe_resolution(row):
    return "%s · %s · 一采 %d×%d (%0.3fM) → 二采 %d×%d (%0.3fM) · 比例 %0.4f" % (
        row["ratio"], row["scale"],
        row["one_w"], row["one_h"], row["one_pixels"] / 1_000_000.0,
        row["two_w"], row["two_h"], row["two_pixels"] / 1_000_000.0,
        row["aspect"],
    )


def table_payload():
    return {
        "scales": SCALE_LABELS,
        "default_scale": DEFAULT_SCALE,
        "ratios": RATIO_NAMES,
        "default_ratio": DEFAULT_RATIO,
        "default_tier": DEFAULT_TIER,
        "rows": RESOLUTION_TABLE,
        "by_scale": {
            scale: {
                ratio: [row["tier"] for row in ROWS_BY_SCALE.get(scale, {}).get(ratio, [])]
                for ratio in RATIO_NAMES
            }
            for scale in SCALE_LABELS
        },
        # 兼容旧前端读取 by_ratio（默认 2×）
        "by_ratio": {
            ratio: [row["tier"] for row in ROWS_BY_RATIO.get(ratio, [])]
            for ratio in RATIO_NAMES
        },
    }