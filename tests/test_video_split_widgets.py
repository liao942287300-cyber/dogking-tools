# -*- coding: utf-8 -*-
"""
video_split.py 的 widget / 尺寸约定测试

守三件事（都是这次改造里最容易悄悄回退的点）：

  ① **widget 顺序** —— 自动连续必须在输出模式下面，画面比例必须在一采像素上面；
     参考短边、参考视频像素排最后。旧工作流靠前端 `dogking_widget_order` 标记重排，
     不能靠后端顺序兜底。
  ② **默认值** —— 一采像素 0.7、参考短边 960、参考视频像素 0（跟随一采）、自动连续开。
     用户是照「缩放图像（像素）」节点给的参数（0.70 / 32 步长）。
  ③ **32 倍数** —— 参考视频帧的宽高只能落 32 的整倍数，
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


def test_visible_widget_order_v2():
    """自动连续紧跟输出模式；画面比例紧跟在一采像素上面。"""
    req = vs.DogkingVideoSplit.INPUT_TYPES()["required"]
    assert list(req)[:8] == [
        "视频路径", "输出模式", "自动连续", "当前段",
        "续接开关", "续接帧数", "画面比例", "一采像素",
    ]


# ---------------------------------------------------------------- ② 默认值

def test_defaults_match_zoom_image_node():
    req = vs.DogkingVideoSplit.INPUT_TYPES()["required"]
    assert req["一采像素"][1]["default"] == 0.7
    assert req["参考短边"][1]["default"] == 960
    assert req["参考短边"][1]["step"] == 32
    assert req["参考短边"][1]["min"] == 0          # 0 = 原图
    assert req["参考视频像素"][1]["default"] == 0.0  # 0 = 跟随一采
    assert req["参考视频像素"][1]["min"] == 0
    assert req["自动连续"][1]["default"] is True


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
    assert w % 32 == 0 and h % 32 == 0
