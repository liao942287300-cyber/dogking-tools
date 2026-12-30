# -*- coding: utf-8 -*-
"""
video_split.py 的 widget / 尺寸约定测试

守四件事（都是这次改造里最容易悄悄回退的点）：

  ① **widget 顺序** —— 自动连续必须在输出模式下面；比例 + 放大倍率 + 二采MP挡位
     紧跟续接帧数，和数字人节点同一套快速选择器；参考短边、参考视频像素排最后。
     旧工作流靠前端 `dogking_widget_order` 标记重排，不能靠后端顺序兜底。
  ② **默认值** —— 比例 16:9、倍率 2×、挡位按共享表默认、参考短边 960、
     参考视频像素 0（跟随一采）、自动连续开。
  ③ **共享挡位表** —— 后端选项来自 resolution_presets，和数字人节点保持同一张表。
  ④ **32 倍数** —— 参考视频帧的宽高只能落 32 的整倍数，
     否则 Ref2VA 那边会静默裁一刀，帧数账本对不上。
"""

import importlib
import os
import sys
import types

import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # 插件根目录

torch = pytest.importorskip("torch")
pytest.importorskip("numpy")


def _load_pkg():
    """video_split 用的是包内相对 import，得先造一个可导入的包壳。"""
    name = "dk_video_split_test_pkg"
    if name not in sys.modules:
        pkg = types.ModuleType(name)
        pkg.__path__ = [HERE]
        sys.modules[name] = pkg
    return importlib.import_module(name + ".video_split")


vs = _load_pkg()


# ---------------------------------------------------------------- ① widget 顺序

def test_new_widgets_are_last():
    req = vs.DogkingVideoSplit.INPUT_TYPES()["required"]
    assert list(req)[-2:] == ["参考短边", "参考视频像素"]


def test_visible_widget_order_v3():
    """自动连续紧跟输出模式；比例 + 放大倍率 + 二采MP挡位紧跟续接帧数。"""
    req = vs.DogkingVideoSplit.INPUT_TYPES()["required"]
    assert list(req)[:9] == [
        "视频路径", "输出模式", "自动连续", "当前段",
        "续接开关", "续接帧数", "比例", "放大倍率", "二采MP挡位",
    ]


# ---------------------------------------------------------------- ② 默认值

def test_defaults_match_resolution_presets():
    req = vs.DogkingVideoSplit.INPUT_TYPES()["required"]
    assert req["比例"][0] == vs.RATIO_NAMES
    assert req["比例"][1]["default"] == vs.DEFAULT_RATIO
    assert req["放大倍率"][0] == vs.SCALE_LABELS
    assert req["放大倍率"][1]["default"] == vs.DEFAULT_SCALE
    assert req["二采MP挡位"][0] == vs.ALL_TIER_LABELS
    assert req["二采MP挡位"][1]["default"] == vs.DEFAULT_TIER
    assert req["参考短边"][1]["default"] == 960
    assert req["参考短边"][1]["step"] == 32
    assert req["参考短边"][1]["min"] == 0          # 0 = 原图
    assert req["参考视频像素"][1]["default"] == 0.0  # 0 = 跟随一采
    assert req["参考视频像素"][1]["min"] == 0
    assert req["自动连续"][1]["default"] is True


def test_resolution_row_matches_shared_table():
    row = vs.resolve_resolution("2×", "16:9", "2.359M · 2048×1152")
    assert (row["one_w"], row["one_h"]) == (1024, 576)
    assert (row["two_w"], row["two_h"]) == (2048, 1152)
    assert row["tier"] == "2.359M · 2048×1152"


def test_reference_short_default_constant():
    assert vs.REF_SHORT_DEFAULT == 960


def test_next_event_name_is_namespaced():
    """前端按这个名字监听，改名等于自动连续失效。"""
    assert vs.EVENT_VIDEO_NEXT == "dogking-tools.video.next"


# ---------------------------------------------------------------- ①b 面板入口

def test_panel_has_no_duplicate_ref_mp_input():
    """参考视频像素只保留节点原生 widget，面板工具行不能再放一个同源输入。"""
    with open(os.path.join(HERE, "web", "js", "nodes", "video-split.js"), encoding="utf-8") as f:
        js = f.read()
    assert "refMpInput" not in js
    assert 'hook("视频路径"' in js


def test_autocontinue_signature_is_stamped_before_queue():
    """排队时就要钉住指纹，不能等执行完再记，否则换项目后第一次自动连续会误停。"""
    with open(os.path.join(HERE, "web", "js", "nodes", "video-split.js"), encoding="utf-8") as f:
        js = f.read()
    assert "p.lastSig = p.executionSignature()" in js


def test_frontend_migrates_legacy_resolution_widgets():
    """旧工作流重排到 v3：按名字取旧值并把 源视频比例 回落到默认比例。"""
    with open(os.path.join(HERE, "web", "js", "nodes", "video-split.js"), encoding="utf-8") as f:
        js = f.read()
    assert "WIDGET_ORDER_V3" in js
    assert 'dogking_widget_order: "v3"' in js
    assert 'hook("比例"' in js and 'hook("放大倍率"' in js
    assert "syncResolutionTierOptions" in js


# ---------------------------------------------------------------- ③ 32 倍数

@pytest.mark.parametrize("ar_w,ar_h", [(9, 16), (16, 9), (1, 1), (3, 4), (4, 3)])
def test_megapixel_sizes_are_multiples_of_32(ar_w, ar_h):
    w, h = vs._size_by_megapixels(ar_w, ar_h, 0.7)
    assert w % vs.SIZE_STEP == 0
    assert h % vs.SIZE_STEP == 0


@pytest.mark.parametrize("mp", [0.3, 0.7, 1.0, 2.0])
def test_pixel_budget_close_to_request(mp):
    """按 32 找近似尺寸，实际像素数不能离目标太远（±25% 以内）。"""
    w, h = vs._size_by_megapixels(9, 16, mp)
    got = w * h / 1e6
    assert mp * 0.75 <= got <= mp * 1.25


def test_zero_megapixels_uses_source_size_aligned():
    w, h = vs._size_by_megapixels(1080, 1920, 0.0)
    assert (w, h) == (1080, 1920) or (w % 32 == 0 and h % 32 == 0)


def test_output_ports_append_scale_passthrough():
    """输出口末尾透传当前挡位倍率（2× / 1.5×），原有口下标保持不变。"""
    cls = vs.DogkingVideoSplit
    assert len(cls.RETURN_TYPES) == len(cls.RETURN_NAMES) == 16 + 6 + 1
    assert cls.RETURN_NAMES[16:22] == ("图1", "图2", "图3", "图4", "图5", "图6")
    assert cls.RETURN_NAMES[-1] == "放大倍率"
    assert cls.RETURN_TYPES[-1] == "FLOAT"


def test_render_list_keeps_scroll_position():
    """展开段内参考图/换图会整表重建，必须保留列表滚动位置，避免跳到第一段。"""
    for name in ("video-split.js", "audio-split.js"):
        with open(os.path.join(HERE, "web", "js", "nodes", name), encoding="utf-8") as f:
            js = f.read()
        assert "const keepScroll = this.listEl.scrollTop;" in js, name
        assert "this.listEl.scrollTop = keepScroll;" in js, name
