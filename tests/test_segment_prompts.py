# -*- coding: utf-8 -*-
"""
segment_prompts.py 测试（分段提示词文件）

守四件事：

  ① **格式别太娇气** —— 技能那边是手写/拼出来的 json：裸数组、`{"segments":[]}`、
     md 里裹一层 ```json、前后带说明文字，都得读得出来。读不出来就等于要人重敲一遍。
  ② **时间能自己补** —— 只写 duration 的段、只写 video 的段，按顺序累加/交给 clamp，
     不能因为缺 end 就整段丢掉。
  ③ **槽位必须是位置口** —— `<Picture 1>` 就是节点的图1。refs 从 1 连续才允许覆盖，
     跳号（`[2,3]`）必须丢弃并给警告，否则 `<Picture 2>` 会被顶到图1 上。
  ④ **片段匹配认得出** —— 全路径 / 文件名 / 编号（seg_003 ↔ 003.mp4）/ 段序号 / 顺序，
     五种匹配按优先级来；`seg_2` 要排在 `seg_10` 前面（自然排序）。

不写用户目录：所有素材都在临时目录里造。
"""

import importlib.util
import base64
import json
import os
import sys
import tempfile

import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # 插件根目录


def _load(name, alias):
    spec = importlib.util.spec_from_file_location(alias, os.path.join(HERE, name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


sp = _load("segment_prompts", "dk_segment_prompts_for_test")


def _tmpdir(tag="sp"):
    folder = tempfile.mkdtemp(prefix="dk_%s_" % tag)
    _load_nodes()._INPUT_ROOT_OVERRIDE = folder
    return folder


def _load_nodes():
    mod = sys.modules.get("nodes")
    if mod is None:
        mod = _load("nodes", "nodes")
        sys.modules["nodes"] = mod
    return mod


def _touch(folder, name, data=b"x"):
    path = os.path.join(folder, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    return path


def _write(folder, name, payload):
    path = os.path.join(folder, name)
    with open(path, "w", encoding="utf-8") as f:
        if isinstance(payload, str):
            f.write(payload)
        else:
            f.write(json.dumps(payload, ensure_ascii=False, indent=2))
    return path


# ---------------------------------------------------------------- 格式容错


def test_bare_array_and_duration_accumulate():
    """裸数组也认；没写 start 的段按上一段 end 累加。"""
    raw = [
        {"prompt": "第一段", "duration": 2.0},
        {"prompt": "第二段", "end": 5.0},
        {"prompt": "第三段", "end": 8.0},
    ]
    data = sp.normalize_prompt_data(raw, base_dir="", source="")
    segs = data["segments"]
    assert len(segs) == 3
    assert segs[0]["start"] == 0.0 and segs[0]["end"] == 2.0
    assert segs[1]["start"] == 2.0 and segs[1]["end"] == 5.0
    assert segs[2]["start"] == 5.0 and segs[2]["end"] == 8.0
    assert segs[0]["prompt"] == "第一段"


def test_code_fence_inside_prose():
    """md 里裹 ```json，前后还有说明文字，也要抽出 JSON。"""
    folder = _tmpdir()
    # 注册审核后 load_prompt_file 只读 input 内相对路径：把 input 根指到临时目录，
    # 并让 sp 内部 `from nodes import _resolve_confined` 命中同一个 nodes 实例
    nodes = _load("nodes", "nodes")
    sys.modules["nodes"] = nodes
    nodes._INPUT_ROOT_OVERRIDE = folder
    text = (
        "下面就是分段提示词文件：\n\n```json\n"
        '{"segments":[{"prompt":"甲","start":0,"end":3.8},'
        '{"prompt":"乙","video":"seg_002.mp4"}]}\n'
        "```\n\n导入节点即可。\n"
    )
    _write(folder, "prompts.md", text)
    data = sp.load_prompt_file("prompts.md")
    assert data["format"] == sp.PROMPT_FORMAT
    assert [seg["prompt"] for seg in data["segments"]] == ["甲", "乙"]
    # 只写 video 的段必须留下（时间交给 clamp），不能被丢掉
    assert data["segments"][1]["video"] == "seg_002.mp4"
    assert data["name"] == "prompts.md"


def test_empty_segments_raises():
    with pytest.raises(ValueError):
        sp.normalize_prompt_data({"segments": []}, base_dir="", source="")


# ---------------------------------------------------------------- 参考图槽位


def test_refs_contiguous_gives_override():
    folder = _tmpdir()
    _touch(folder, "ref_01.png")
    _touch(folder, "ref_02.png")
    data = sp.normalize_prompt_data(
        {
            "refs": {"images": [
                {"slot": 1, "name": "粉发", "file": "ref_01.png"},
                {"slot": 2, "name": "银发", "file": "ref_02.png"},
            ]},
            "segments": [{"prompt": "双人对话", "start": 0, "end": 3, "refs": [1, 2]}],
        },
        base_dir=folder,
    )
    pics = data["refs"]["images"]
    assert [pic["slot"] for pic in pics] == [1, 2]
    assert all(pic["exists"] for pic in pics)
    seg = data["segments"][0]
    assert seg["override"] is True
    assert seg["refs"] == [1, 2]
    assert len(seg["ref_images"]) == 2


def test_refs_gap_drops_override_and_warns():
    folder = _tmpdir()
    _touch(folder, "ref_02.png")
    _touch(folder, "ref_03.png")
    data = sp.normalize_prompt_data(
        {
            "refs": {"images": [
                {"slot": 2, "file": "ref_02.png"},
                {"slot": 3, "file": "ref_03.png"},
            ]},
            "segments": [{"prompt": "x", "start": 0, "end": 3, "refs": [2, 3]}],
        },
        base_dir=folder,
    )
    seg = data["segments"][0]
    assert seg["refs"] == [2, 3]
    assert seg["override"] is False
    assert seg["ref_images"] == []
    assert any("不是从 1 连续" in text for text in data["warnings"])


def test_relative_ref_found_in_refs_subdir():
    """只写文件名时，去 <文件目录>/refs 下面找。"""
    folder = _tmpdir()
    _touch(folder, os.path.join("refs", "角色卡.png"))
    data = sp.normalize_prompt_data(
        {
            "refs": {"images": [{"slot": 1, "file": "角色卡.png"}]},
            "segments": [{"prompt": "x", "start": 0, "end": 3}],
        },
        base_dir=folder,
    )
    pic = data["refs"]["images"][0]
    assert pic["exists"] is True
    assert pic["path"].replace("\\", "/").endswith("refs/角色卡.png")


# ---------------------------------------------------------------- 段内独立参考图

_PNG_1PX = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def test_segment_own_refs_are_independent():
    """每段各写各的图：两段数量一样但文件名不同，不能互相串。"""
    folder = _tmpdir()
    _touch(folder, "a.png")
    _touch(folder, "b.png")
    _touch(folder, "c.png")
    data = sp.normalize_prompt_data(
        {
            "segments": [
                {"prompt": "甲", "start": 0, "end": 3, "refs": [{"slot": 1, "file": "a.png"}]},
                {"prompt": "乙", "start": 3, "end": 6, "refs": [{"slot": 1, "file": "b.png"}, {"slot": 2, "file": "c.png"}]},
            ],
        },
        base_dir=folder,
    )
    first, second = data["segments"]
    assert first["refs_strict"] and second["refs_strict"]
    assert len(first["ref_images"]) == 1
    assert len(second["ref_images"]) == 2
    assert os.path.basename(first["ref_images"][0]) == "a.png"
    assert [os.path.basename(p) for p in second["ref_images"]] == ["b.png", "c.png"]
    assert data["refs_strict"] is True


def test_segment_strict_with_empty_refs_does_not_fall_back():
    """段里明确写 refs: {"images": []} —— 本段就是不用参考图，不能回退全局。"""
    folder = _tmpdir()
    _touch(folder, "global.png")
    data = sp.normalize_prompt_data(
        {
            "refs": {"images": [{"slot": 1, "file": "global.png"}]},
            "segments": [{"prompt": "空镜", "start": 0, "end": 3, "refs": {"images": []}}],
        },
        base_dir=folder,
    )
    seg = data["segments"][0]
    assert seg["refs_strict"] is True
    assert seg["ref_images"] == []
    assert seg["override"] is True   # 覆盖成「无图」，不是没声明


def test_segment_embedded_base64_saved_to_cache():
    """段里直接塞 base64：解出来落盘，后面按普通路径加载。"""
    data = sp.normalize_prompt_data(
        {
            "segments": [{
                "prompt": "内嵌图", "start": 0, "end": 3,
                "refs": [{"slot": 1, "name": "内嵌角色", "data": _PNG_1PX, "mime": "image/png"}],
            }],
        },
        base_dir="",
    )
    seg = data["segments"][0]
    assert seg["refs_strict"] is True
    assert len(seg["ref_images"]) == 1
    path = seg["ref_images"][0]
    assert path.startswith(sp.EMBED_PREFIX)
    assert sp.resolve_asset(path)
    assert os.path.isfile(os.path.join(sp.EMBED_DIR, os.path.basename(path)))
    assert path.lower().endswith(".png")
    # 同名同内容再解一次，复用同一个哈希文件，不堆副本
    again = sp.save_embedded_image(_PNG_1PX, mime="image/png")
    assert os.path.basename(again) == os.path.basename(path)


def test_data_uri_string_is_decoded():
    """`file` 直接写 data URI 也认。"""
    uri = "data:image/png;base64," + _PNG_1PX
    data = sp.normalize_prompt_data(
        {"segments": [{"prompt": "x", "start": 0, "end": 2, "refs": [{"slot": 1, "file": uri}]}]},
        base_dir="",
    )
    seg = data["segments"][0]
    assert seg["refs_strict"] is True
    assert seg["ref_images"][0].startswith(sp.EMBED_PREFIX)
    assert sp.resolve_asset(seg["ref_images"][0])


def test_segment_own_slots_renumbered_with_warning():
    """段内槽位跳号（只写 2、3）时按书写顺序排成图1、图2，并给提示。"""
    folder = _tmpdir()
    _touch(folder, "b.png")
    _touch(folder, "c.png")
    data = sp.normalize_prompt_data(
        {
            "segments": [{"prompt": "x", "start": 0, "end": 2, "refs": [
                {"slot": 2, "file": "b.png"}, {"slot": 3, "file": "c.png"},
            ]}],
        },
        base_dir=folder,
    )
    seg = data["segments"][0]
    assert [os.path.basename(p) for p in seg["ref_images"]] == ["b.png", "c.png"]
    assert any("不是从 1 连续" in text and "书写顺序" in text for text in data["warnings"])


# ---------------------------------------------------------------- 路径限制

def test_prompt_file_paths_cannot_probe_host_paths():
    """提示词文件来自上传，里面的绝对路径/越狱路径必须拒绝且响应不能泄露宿主路径。"""
    folder = _tmpdir()
    outside = tempfile.mkdtemp(prefix="dk_outside_")
    outside_img = _touch(outside, "secret.png")
    data = sp.normalize_prompt_data(
        {
            "video": outside_img,
            "refs": {"images": [{"slot": 1, "file": outside_img}]},
            "segments": [{"prompt": "x", "start": 0, "end": 2, "refs": [{"slot": 1, "file": outside_img}]}],
        },
        base_dir=folder,
    )
    assert data["refs"]["images"][0]["exists"] is False
    assert data["refs"]["images"][0]["path"] == ""
    assert data["video"] is None or data["video"]["exists"] is False
    assert data["video"] is None or data["video"]["path"] == ""
    assert data["segments"][0]["ref_images"] == []
    blob = json.dumps(data, ensure_ascii=False)
    assert outside_img.replace("\\", "/") not in blob.replace("\\", "/")
    assert os.path.basename(outside_img) not in blob

    # `..` 越级同样拒绝
    data2 = sp.normalize_prompt_data(
        {"refs": {"images": [{"slot": 1, "file": "../" + os.path.basename(outside_img)}]},
         "segments": [{"prompt": "x", "start": 0, "end": 2}]},
        base_dir=folder,
    )
    assert data2["refs"]["images"][0]["exists"] is False


def test_prompt_file_response_uses_relative_input_paths():
    folder = _tmpdir()
    _touch(folder, os.path.join("scripts", "prompt.json"))
    _touch(folder, os.path.join("scripts", "refs", "a.png"))
    _touch(folder, os.path.join("scripts", "seg_001.mp4"))
    real = os.path.join(folder, "scripts", "prompt.json")
    with open(real, "w", encoding="utf-8") as fh:
        json.dump({
            "video": "seg_001.mp4",
            "refs": {"images": [{"slot": 1, "file": "a.png"}]},
            "segments": [{"prompt": "x", "start": 0, "end": 2, "refs": [{"slot": 1, "file": "a.png"}]}],
        }, fh)
    data = sp.load_prompt_file("scripts/prompt.json")
    assert "/" in data["source"] and not os.path.isabs(data["source"])
    assert data["refs"]["images"][0]["path"] == "scripts/refs/a.png"
    assert data["segments"][0]["ref_images"] == ["scripts/refs/a.png"]
    assert data["video"]["path"] == "scripts/seg_001.mp4"
    blob = json.dumps(data, ensure_ascii=False)
    assert folder.replace("\\", "/") not in blob.replace("\\", "/")


# ---------------------------------------------------------------- 片段匹配


def _clips():
    base = os.path.join(tempfile.gettempdir(), "dk_clip_test")
    return [
        {"path": os.path.join(base, "seg_001.mp4"), "name": "seg_001.mp4"},
        {"path": os.path.join(base, "seg_002.mp4"), "name": "seg_002.mp4"},
        {"path": os.path.join(base, "seg_003.mp4"), "name": "seg_003.mp4"},
    ]


def test_match_by_name_number_and_order():
    segments = [
        {"index": 1, "video": "seg_002.mp4", "resolved_video": "", "name": ""},
        {"index": 2, "video": "0003", "resolved_video": "", "name": ""},
        {"index": 3, "video": "", "resolved_video": "", "name": ""},
    ]
    sp.match_clips(segments, _clips())
    assert os.path.basename(segments[0]["resolved_video"]).lower() == "seg_002.mp4"
    assert os.path.basename(segments[1]["resolved_video"]).lower() == "seg_003.mp4"
    # 没写 video：按 index 对第 3 个片段
    assert os.path.basename(segments[2]["resolved_video"]).lower() == "seg_003.mp4"
    assert segments[2]["match"] == "段序号"


def test_match_reports_extra_segments():
    segments = [
        {"index": 1, "video": "", "resolved_video": "", "name": ""},
        {"index": 2, "video": "", "resolved_video": "", "name": ""},
        {"index": 3, "video": "", "resolved_video": "", "name": ""},
        {"index": 4, "video": "", "resolved_video": "", "name": ""},
    ]
    warnings = sp.match_clips(segments, _clips()[:2])
    # 前两段对上，后面两段没有片段可对
    assert segments[0]["resolved_video"]
    assert segments[1]["resolved_video"]
    assert not segments[2]["resolved_video"]
    assert len(warnings) == 2


def test_list_media_natural_sort():
    folder = _tmpdir()
    for name in ["seg_10.mp4", "seg_2.mp4", "seg_1.mp4", "note.txt"]:
        _touch(folder, name)
    found = sp.list_media(folder, (".mp4",))
    names = [os.path.basename(p) for p in found]
    assert names == ["seg_1.mp4", "seg_2.mp4", "seg_10.mp4"]


# ---------------------------------------------------------------- 音频分段侧


def test_keep_video_keeps_order_and_clip():
    audio = _load("audio_split", "dk_audio_split_for_test")
    raw = {
        "segments": [
            {"video": "A.mp4", "start": 0.5, "end": 2.5, "prompt": "A 前"},
            {"video": "A.mp4", "start": 2.5, "end": 4.0, "prompt": "A 后"},
            {"video": "B.mp4", "start": 0.0, "end": 3.0, "prompt": "B"},
            {"video": "C.mp4", "prompt": "只有片段没写时间"},
        ]
    }
    segs = audio.parse_segments(raw, keep_video=True)
    assert [seg["prompt"] for seg in segs] == ["A 前", "A 后", "B", "只有片段没写时间"]
    assert [seg["video"] for seg in segs] == ["A.mp4", "A.mp4", "B.mp4", "C.mp4"]
    assert segs[3]["start"] == 0.0 and segs[3]["end"] == 0.0

    plain = audio.parse_segments(raw)
    assert all("video" not in seg for seg in plain)
    # 不带 video 时按 start 排序（B 的 0.0 排最前），只写了 video 的段被丢掉
    starts = [seg["start"] for seg in plain]
    assert starts == sorted(starts)
