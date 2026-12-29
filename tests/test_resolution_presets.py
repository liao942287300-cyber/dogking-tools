# -*- coding: utf-8 -*-
"""
resolution_presets.py 挡位表测试

守三件事：

  ① **容差口径** —— 用短边 / 长边归一化比例，绝对容差 ±0.015；横竖比例严格对称，
     16:9 与 9:16 在 2× / 1.5× 下分别是 11 / 5 个挡位。
  ② **16:9 白名单** —— 收紧后的 16:9 挡位列表与验收方案逐项一致。
  ③ **默认挡位不变** —— 16:9 / 2× 默认仍是 1024×576 → 2048×1152。
"""

import importlib.util
import os

import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load():
    path = os.path.join(HERE, "resolution_presets.py")
    spec = importlib.util.spec_from_file_location("dk_resolution_presets_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rp = _load()


def test_ratio_tolerance_is_half_and_symmetric():
    assert rp.RATIO_TOLERANCE == 0.015
    pairs = [("16:9", "9:16"), ("3:2", "2:3"), ("4:3", "3:4")]
    for scale in rp.SCALE_LABELS:
        for a, b in pairs:
            assert len(rp.ROWS_BY_SCALE[scale][a]) == len(rp.ROWS_BY_SCALE[scale][b])
    assert len(rp.ROWS_BY_SCALE["2×"]["16:9"]) == 11
    assert len(rp.ROWS_BY_SCALE["1.5×"]["16:9"]) == 5


@pytest.mark.parametrize("scale,want", [
    ("2×", [
        (1024, 576), (992, 544), (960, 544), (928, 512), (896, 512),
        (864, 480), (832, 480), (800, 448), (736, 416), (672, 384), (640, 352),
    ]),
    ("1.5×", [
        (1344, 768), (1280, 704), (1152, 640), (1024, 576), (896, 512),
    ]),
])
def test_16_9_tiers_match_approved_scheme(scale, want):
    rows = rp.ROWS_BY_SCALE[scale]["16:9"]
    assert [(r["one_w"], r["one_h"]) for r in rows] == want
    for r in rows:
        want_two = r["one_w"] * 2 if scale == "2×" else r["one_w"] * 3 // 2
        assert r["two_w"] == want_two
        assert r["one_w"] * r["one_h"] <= r["two_w"] * r["two_h"]


def test_9_16_is_exact_reciprocal_of_16_9():
    for scale in rp.SCALE_LABELS:
        a = [(r["one_w"], r["one_h"]) for r in rp.ROWS_BY_SCALE[scale]["16:9"]]
        b = [(r["one_w"], r["one_h"]) for r in rp.ROWS_BY_SCALE[scale]["9:16"]]
        assert b == [(h, w) for w, h in a]


def test_rows_respect_short_long_tolerance_and_default():
    assert rp.DEFAULT_TIER == "2.359M · 2048×1152"
    row = rp.resolve_resolution("2×", "16:9", rp.DEFAULT_TIER)
    assert (row["one_w"], row["one_h"], row["two_w"], row["two_h"]) == (1024, 576, 2048, 1152)
    for row in rp.RESOLUTION_TABLE:
        short_long = min(row["one_w"] / row["one_h"], row["one_h"] / row["one_w"])
        target_norm = next(
            (v if v <= 1 else 1 / v) for k, v in rp.RATIO_TARGETS if k == row["ratio"]
        )
        assert abs(short_long - target_norm) <= rp.RATIO_TOLERANCE + 1e-12