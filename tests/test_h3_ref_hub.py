# -*- coding: utf-8 -*-
"""
h3_ref_hub.py 测试（H3 全能参考聚合 + H3 输出聚合）

守七件事：

  ① **一采公式** 和官方 ResolutionSelector 完全一致（含银行家舍入、1024*1024 一步）。
  ② **二采公式** 和原工作流两条 ComfyMathExpression 完全一致（1,000,000 一步、32 倍数）。
  ③ **帧数公式** max(5, round(秒*24)) 再抬到 17k+5。
  ④ **短边限制** 参考图短边缩到指定值、长边等比、不裁不补。
  ⑤ **独立开关** 关掉的槽位输出 None，没素材也是 None。
  ⑥ **配置容错** 配置数据为空/畸形/老格式都不能让节点崩。
  ⑦ **两段式接口** Hub 无输入口、只输出「参考包」；输出聚合节点 1 进 25 出
     （20 路基础 + 1 路带音轨 VIDEO + 续接帧 / 续接帧数 / 是否要续接 + 放大倍率），逐位一致。
  ⑧ **续接视频** 独立开关 + 续接帧数只允许 5 / 22 / 39；开启时输出末尾 N 帧 IMAGE、帧数 INT、True；
     关闭或空槽时输出 None / 0 / False，且关闭时不读取文件。
"""

import importlib
import importlib.util
import json
import math
import os
import sys
import types
import wave

import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # 插件根目录

torch = pytest.importorskip("torch")
Image = pytest.importorskip("PIL.Image")
np = pytest.importorskip("numpy")

# comfy.utils 在 ComfyUI 根目录下，测试时把根目录塞进 sys.path
COMFY_ROOT = os.path.dirname(os.path.dirname(HERE))
if COMFY_ROOT not in sys.path:
    sys.path.insert(0, COMFY_ROOT)


def _load_pkg():
    """h3_ref_hub 用的是包内相对 import，得先造一个可导入的包壳。"""
    name = "dk_h3_ref_hub_test_pkg"
    if name not in sys.modules:
        pkg = types.ModuleType(name)
        pkg.__path__ = [HERE]
        sys.modules[name] = pkg
    return importlib.import_module(name + ".h3_ref_hub")


hub = _load_pkg()

IMG_OFFSET = 6
AUD_OFFSET = IMG_OFFSET + hub.MAX_IMAGES
VID_OFFSET = AUD_OFFSET + hub.MAX_AUDIOS      # 18：参考视频 / 视频音频
VIDEO_OUT = VID_OFFSET + 2                    # 20：带音轨 VIDEO 输出在拆包后的下标
BUNDLE_OUT = VID_OFFSET + 2 + 3 + 1           # 24：参考包里的原始值（基础 20 + 续接 3 + 放大倍率 1）
TOTAL_OUT = BUNDLE_OUT + 1                    # 25：输出聚合节点多 1 路 VIDEO
SCALE_OUT = TOTAL_OUT - 1                     # 24：放大倍率透传输出在拆包后的下标
CONT_OFFSET = TOTAL_OUT - 4                   # 21：续接帧 / 续接帧数 / 是否要续接


# ---------------------------------------------------------------- 造素材

@pytest.fixture(autouse=True)
def _confine_input(tmp_path):
    """注册审核后媒体只读 input 内相对路径：把 input 根指到本用例的 tmp_path。
    hub 经包内相对 import 加载 audio_split，其 `from .nodes import _resolve_confined`
    命中的是**包内** nodes 实例，故须在该实例上设 override。"""
    pkg_nodes = importlib.import_module("dk_h3_ref_hub_test_pkg.nodes")
    pkg_nodes._INPUT_ROOT_OVERRIDE = str(tmp_path)
    yield
    pkg_nodes._INPUT_ROOT_OVERRIDE = None


def _make_image(path, w, h, color=(120, 160, 200)):
    Image.new("RGB", (w, h), color).save(path)
    return os.path.basename(str(path))   # 相对 input 的相对路径


def _make_wav(path, seconds=0.25, rate=8000):
    n = int(seconds * rate)
    data = (np.sin(np.linspace(0, 100, n)) * 8000).astype(np.int16)
    with wave.open(str(path), "wb") as fh:
        fh.setnchannels(1)
        fh.setsampwidth(2)
        fh.setframerate(rate)
        fh.writeframes(data.tobytes())
    return os.path.basename(str(path))   # 相对 input 的相对路径


def _cfg(images=(), audios=(), video=None, continuation=None):
    return json.dumps({
        "images": list(images),
        "audios": list(audios),
        "video": video or {"path": "", "on": True},
        "continuation": continuation or {"path": "", "on": True, "frames": 5},
    })


# ---------------------------------------------------------------- ① 一采公式

@pytest.mark.parametrize("ratio,mp,multiple", [
    ("16:9", 0.6, 32),
    ("16:9", 0.4, 32),
    ("9:16", 0.6, 32),
    ("1:1", 1.0, 8),
    ("4:3", 0.7, 32),
    ("21:9", 1.5, 32),
])
def test_first_pass_matches_official_formula(ratio, mp, multiple):
    """和官方 nodes_resolution.ResolutionSelector 的算式逐项对拍。"""
    w_ratio, h_ratio = hub.ASPECT_RATIOS[ratio]
    total = mp * 1024 * 1024
    scale = math.sqrt(total / (w_ratio * h_ratio))
    want_w = round(w_ratio * scale / multiple) * multiple
    want_h = round(h_ratio * scale / multiple) * multiple
    got_w, got_h = hub.compute_first_pass(ratio, mp, multiple)
    assert (got_w, got_h) == (want_w, want_h)
    assert got_w % multiple == 0 and got_h % multiple == 0


def test_first_pass_known_values():
    assert hub.compute_first_pass("16:9", 0.6, 32) == (1056, 608)
    assert hub.compute_first_pass("16:9", 0.4, 32) == (864, 480)
    assert hub.compute_first_pass("9:16", 0.6, 32) == (608, 1056)
    # 未知比例/畸形像素回退默认，不抛异常
    assert hub.compute_first_pass("??", "abc", 32) == hub.compute_first_pass("16:9", 0.6, 32)


# ---------------------------------------------------------------- ② 二采公式

@pytest.mark.parametrize("a,b,c", [
    (1056, 608, 1.3), (1344, 768, 1.3), (544, 960, 1.0), (864, 480, 3.69), (832, 832, 2.0),
])
def test_second_pass_matches_workflow_expressions(a, b, c):
    """和工作流两条 ComfyMathExpression 逐位一致。"""
    want_w = math.ceil(math.sqrt(c * 1000000 * a / b) / 32) * 32
    want_h = math.ceil(((math.ceil(math.sqrt(c * 1000000 * a / b) / 32) * 32) * b / a) / 32) * 32
    got_w, got_h = hub.compute_second_pass(a, b, c, 32)
    assert (got_w, got_h) == (want_w, want_h)
    assert got_w % 32 == 0 and got_h % 32 == 0
    assert got_w >= a and got_h >= b


def test_second_pass_known_value():
    assert hub.compute_second_pass(1056, 608, 1.3) == (1504, 896)
    assert hub.compute_second_pass(1056, 608, 1.3, 32) == (1504, 896)


def test_second_pass_zero_means_passthrough():
    assert hub.compute_second_pass(1056, 608, 0) == (1056, 608)
    assert hub.compute_second_pass(1056, 608, -1) == (1056, 608)


def test_second_pass_invalid_source_raises():
    with pytest.raises(ValueError):
        hub.compute_second_pass(0, 608, 1.3)


# ---------------------------------------------------------------- ③ 帧数公式

@pytest.mark.parametrize("sec,want", [
    (10.0, 243),
    (5.0, 124),
    (1.0, 39),
    (15.0, 362),
    (0.2, 5),
    (0.1, 5),
    (4.6, 124),
])
def test_length_formula(sec, want):
    got = hub.compute_length(sec)
    assert got == want
    assert got % 17 == 5 or got == 5
    # 同一公式直接对拍
    raw = max(5, round(sec * 24))
    assert got == max(5, min(raw + (5 - (raw % 17)) % 17, 3600))


def test_length_capped():
    assert hub.compute_length(9999) == 3600


# ---------------------------------------------------------------- ④ 短边限制

def test_resize_tensor_downscale_short_edge():
    img = torch.rand(1, 100, 200, 3)
    out = hub.resize_image_tensor(img, 64)
    assert tuple(out.shape) == (1, 64, 128, 3)
    # 竖图：短边是宽
    out2 = hub.resize_image_tensor(torch.rand(1, 200, 100, 3), 64)
    assert tuple(out2.shape) == (1, 128, 64, 3)


def test_resize_tensor_upscale_and_zero():
    img = torch.rand(1, 50, 80, 3)
    out = hub.resize_image_tensor(img, 100)   # 50 -> 100，放大两倍
    assert tuple(out.shape) == (1, 100, 160, 3)
    same = hub.resize_image_tensor(img, 0)
    assert same is img                      # 0 = 不限制，原样返回
    assert hub.resize_image_tensor(None, 64) is None


def test_reference_video_decode_size_matches_adapt_canvas():
    # 4K 横屏压到 adapt_canvas 的 768 短边画布
    assert hub.reference_video_decode_size(3840, 2160) == (1344, 768)
    # 源片比画布小时不放大，只对齐 32
    assert hub.reference_video_decode_size(640, 480) == (640, 480)
    assert hub.reference_video_decode_size(650, 480) == (640, 480)


@pytest.mark.parametrize("dur,want", [(5.0, 124), (0.5, 22), (10.0, 243), (999.0, 362), (0.0, 5)])
def test_ref_video_frame_count(dur, want):
    got = hub.ref_video_frame_count(dur)
    assert got == want
    assert got % 17 == 5


# ---------------------------------------------------------------- ⑥ 配置容错

@pytest.mark.parametrize("raw", ["", "null", "[]", "not json", '{"images": "abc"}', "{}", None])
def test_config_never_raises(raw):
    cfg = hub.parse_hub_config(raw)
    assert len(cfg["images"]) == hub.MAX_IMAGES
    assert len(cfg["audios"]) == hub.MAX_AUDIOS
    assert all(s == {"path": "", "on": False} for s in cfg["images"])
    assert cfg["video"] == {"path": "", "on": False}
    assert cfg["continuation"] == {"path": "", "on": False, "frames": 5}


def test_config_continuation_normalized():
    raw = json.dumps({
        "continuation": {"path": "  D:/next.mp4  ", "on": "关", "frames": 30},
    }, ensure_ascii=False)
    cfg = hub.parse_hub_config(raw)
    assert cfg["continuation"] == {"path": "D:/next.mp4", "on": False, "frames": 22}
    # 纯字符串旧写法 + 畸形帧数
    assert hub.parse_hub_config(json.dumps({"continuation": "a.mp4"}))["continuation"] == {
        "path": "a.mp4", "on": True, "frames": 5}
    assert hub.parse_hub_config(json.dumps({"continuation": {"frames": "abc"}}))["continuation"]["frames"] == 5


@pytest.mark.parametrize("raw,want", [
    (5, 5), (1, 5), (-3, 5), (21, 5), (22, 22), (30, 22),
    (38, 22), (39, 39), (999, 39), ("22", 22), (None, 5), ("abc", 5),
])
def test_normalize_continue_frames(raw, want):
    assert hub.normalize_continue_frames(raw) == want


def test_config_plain_paths_and_switches():
    raw = json.dumps({
        "images": ["a.png", {"path": "b.png", "on": False}, {"path": "c.png", "on": "关"}],
        "audios": [{"path": "v.wav", "on": 0}, {"path": "w.wav"}],
        "video": {"path": "v.mp4", "on": "false"},
    }, ensure_ascii=False)
    cfg = hub.parse_hub_config(raw)
    assert cfg["images"][0] == {"path": "a.png", "on": True}
    assert cfg["images"][1] == {"path": "b.png", "on": False}
    assert cfg["images"][2] == {"path": "c.png", "on": False}
    assert cfg["audios"][0] == {"path": "v.wav", "on": False}
    assert cfg["audios"][1] == {"path": "w.wav", "on": True}
    assert cfg["video"] == {"path": "v.mp4", "on": False}


def test_dump_roundtrip():
    cfg = hub.parse_hub_config("")
    cfg["images"][0] = {"path": "C:/a b/图.png", "on": False}
    cfg["video"] = {"path": "D:/v.mp4", "on": True}
    cfg["continuation"] = {"path": "D:/next.mp4", "on": False, "frames": 39}
    back = hub.parse_hub_config(hub.dump_hub_config(cfg))
    assert back == cfg
    dumped = json.loads(hub.dump_hub_config(cfg))
    assert dumped["continuation"] == {"path": "D:/next.mp4", "on": False, "frames": 39}


# ---------------------------------------------------------------- 节点接口

def test_node_interface_names():
    spec = hub.DogkingH3RefHub.INPUT_TYPES()
    req = spec["required"]
    assert list(req) == list(hub.WIDGET_NAMES)
    assert "optional" not in spec or not spec["optional"]
    # Hub 本体：不要任何输入口，只保留 1 个参考包输出口；倍率随参考包交给输出聚合
    assert hub.DogkingH3RefHub.RETURN_TYPES == (hub.HUB_BUNDLE_TYPE,)
    assert hub.DogkingH3RefHub.RETURN_NAMES == ("参考包",)
    # 输出聚合节点：1 进 25 出（20 路基础 + 1 路带音轨 VIDEO + 3 路续接 + 1 路放大倍率）
    out_in = hub.DogkingH3RefHubOut.INPUT_TYPES()["required"]
    assert list(out_in) == ["参考包"]
    assert out_in["参考包"][0] == hub.HUB_BUNDLE_TYPE
    assert len(hub.DogkingH3RefHubOut.RETURN_TYPES) == TOTAL_OUT
    assert len(hub.DogkingH3RefHubOut.RETURN_NAMES) == TOTAL_OUT
    assert hub.DogkingH3RefHubOut.RETURN_TYPES[VIDEO_OUT] == "VIDEO"
    assert hub.DogkingH3RefHubOut.RETURN_TYPES[CONT_OFFSET:SCALE_OUT] == ("IMAGE", "INT", "BOOLEAN")
    assert hub.DogkingH3RefHubOut.RETURN_TYPES[SCALE_OUT] == "FLOAT"
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[SCALE_OUT] == "放大倍率"
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[:6] == (
        "提示词", "一采宽", "一采高", "二采宽", "二采高", "帧数")
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[IMG_OFFSET] == "参考图1"
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[IMG_OFFSET + 8] == "参考图9"
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[AUD_OFFSET] == "参考音频1"
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[AUD_OFFSET + 2] == "参考音频3"
    assert hub.DogkingH3RefHubOut.RETURN_NAMES[VID_OFFSET:] == (
        "参考视频", "视频音频", "参考视频（带音频）", "续接帧", "续接帧数", "是否要续接", "放大倍率")
    assert "DogkingH3RefHub" in hub.NODE_CLASS_MAPPINGS
    assert "DogkingH3RefHubOut" in hub.NODE_CLASS_MAPPINGS


def test_resolution_widgets_use_shared_presets():
    req = hub.DogkingH3RefHub.INPUT_TYPES()["required"]
    assert req["比例"][0] == hub.RATIO_NAMES
    assert req["比例"][1]["default"] == hub.DEFAULT_RATIO
    assert req["放大倍率"][0] == hub.SCALE_LABELS
    assert req["放大倍率"][1]["default"] == hub.DEFAULT_SCALE
    assert req["二采MP挡位"][0] == hub.ALL_TIER_LABELS
    assert req["二采MP挡位"][1]["default"] == hub.DEFAULT_TIER
    # 旧数值字段已移除，避免还在工作流里漏出旧参数
    assert "一采像素" not in req and "二采像素" not in req and "对齐倍数" not in req


# ---------------------------------------------------------------- ⑤ 执行 / 开关

def _run_bundle(**kwargs):
    node = hub.DogkingH3RefHub()
    args = dict(提示词="hello", 比例="16:9", 放大倍率="2×",
                二采MP挡位="2.359M · 2048×1152", 参考短边=64, 视频时长=10.0, 配置数据="")
    args.update(kwargs)
    out = node.aggregate(**args)
    result = out["result"]
    assert isinstance(result, tuple) and len(result) == 1
    bundle = result[0]
    assert isinstance(bundle, tuple) and len(bundle) == BUNDLE_OUT
    assert bundle[-1] == 2.0
    return bundle, out["ui"]["dk_hub_status"][0]


def _run(**kwargs):
    """运行 Hub 并把「参考包」交给输出聚合节点拆成 25 路输出。"""
    bundle, status = _run_bundle(**kwargs)
    unpacked = hub.DogkingH3RefHubOut().split(参考包=bundle)
    assert isinstance(unpacked, tuple) and len(unpacked) == TOTAL_OUT
    return unpacked, status


def test_execute_empty_returns_none_everywhere(tmp_path):
    res, status = _run(配置数据=_cfg())
    assert len(res) == TOTAL_OUT
    prompt, w1, h1, w2, h2, length = res[:6]
    assert prompt == "hello"
    assert (w1, h1) == (1024, 576)
    assert (w2, h2) == (2048, 1152)
    assert length == 243
    assert res[IMG_OFFSET:AUD_OFFSET] == (None,) * 9
    assert res[AUD_OFFSET:VID_OFFSET] == (None,) * 3
    assert res[VID_OFFSET:] == (None, None, None, None, 0, False, 2.0)
    assert "一采 1024×576" in status and "243" in status
    assert "参考视频 关" in status
    assert "续接 关" in status
    assert "开（未选素材）" not in status


def test_hub_returns_single_bundle_and_output_node_unpacks(tmp_path):
    p1 = _make_image(tmp_path / "a.png", 200, 100)
    bundle, _ = _run_bundle(配置数据=_cfg(images=[{"path": p1, "on": True}]))
    assert isinstance(bundle, tuple) and len(bundle) == BUNDLE_OUT
    out = hub.DogkingH3RefHubOut()
    unpacked = out.split(参考包=bundle)
    assert unpacked[:VIDEO_OUT] == bundle[:VIDEO_OUT]
    assert unpacked[VIDEO_OUT] is None
    assert unpacked[CONT_OFFSET:] == bundle[VIDEO_OUT:]
    assert out.split(参考包={"outputs": bundle}) == unpacked


def test_output_node_passes_scale_through():
    """参考包最后一位放大倍率要原样吐到「放大倍率」口（1.5 也透传，不写死 2.0）。"""
    bundle = (None,) * (BUNDLE_OUT - 1) + (1.5,)
    res = hub.DogkingH3RefHubOut().split(参考包=bundle)
    assert len(res) == TOTAL_OUT
    assert res[SCALE_OUT] == 1.5


def test_output_node_rejects_bad_bundle():
    out = hub.DogkingH3RefHubOut()
    for bad in (None, "not a bundle", (1, 2, 3), (1,) * (BUNDLE_OUT - 1), (1,) * TOTAL_OUT, {"x": 1}):
        with pytest.raises(ValueError):
            out.split(参考包=bad)


def test_output_node_video_output_bundles_frames_and_audio():
    frames = torch.rand(5, 64, 64, 3)
    audio = {"waveform": torch.zeros(1, 4000, 2), "sample_rate": 8000}
    bundle = (None,) * VID_OFFSET + (frames, audio) + (None, 0, False) + (2.0,)
    res = hub.DogkingH3RefHubOut().split(参考包=bundle)
    assert len(res) == TOTAL_OUT
    assert res[:VIDEO_OUT] == bundle[:VIDEO_OUT]
    comps = res[VIDEO_OUT].get_components()
    assert tuple(comps.images.shape) == (5, 64, 64, 3)
    assert comps.frame_rate == 24
    assert comps.audio is not None and comps.audio["sample_rate"] == 8000
    assert tuple(comps.audio["waveform"].shape) == (1, 4000, 2)
    assert res[CONT_OFFSET:] == (None, 0, False, 2.0)


def test_output_node_video_output_supports_silent_video():
    frames = torch.zeros(5, 32, 32, 3)
    bundle = (None,) * VID_OFFSET + (frames, None) + (None, 0, False) + (2.0,)
    video = hub.DogkingH3RefHubOut().split(参考包=bundle)[VIDEO_OUT]
    comps = video.get_components()
    assert comps.audio is None and tuple(comps.images.shape) == (5, 32, 32, 3)


def test_execute_video_slot_builds_video_with_audio(tmp_path, monkeypatch):
    vpath = tmp_path / "clip.mp4"
    vpath.write_bytes(b"fake")
    monkeypatch.setattr(hub, "resolve_audio_path", lambda p: p if os.path.isfile(p) else None)
    monkeypatch.setattr(hub, "probe_video", lambda p: {
        "width": 64, "height": 64, "duration": 0.25, "has_audio": True})
    monkeypatch.setattr(hub, "decode_frames", lambda path, start, count, size:
                        torch.rand(count, size[1], size[0], 3))
    monkeypatch.setattr(hub, "load_waveform", lambda p: (torch.zeros(1, 2000), 8000))
    res, status = _run(配置数据=_cfg(video={"path": str(vpath), "on": True}))
    assert tuple(res[VID_OFFSET].shape) == (22, 64, 64, 3)
    assert res[VID_OFFSET + 1]["sample_rate"] == 8000
    comps = res[VIDEO_OUT].get_components()
    assert tuple(comps.images.shape) == (22, 64, 64, 3)
    assert comps.frame_rate == 24 and comps.audio["sample_rate"] == 8000
    assert res[CONT_OFFSET:] == (None, 0, False, 2.0)
    assert "音轨" in status


def test_execute_files_and_switches(tmp_path):
    p1 = _make_image(tmp_path / "a.png", 200, 100)
    p2 = _make_image(tmp_path / "b.png", 80, 120, (200, 10, 10))
    w1 = _make_wav(tmp_path / "a.wav", 0.25)
    cfg = _cfg(
        images=[
            {"path": p1, "on": True},
            {"path": p2, "on": False},          # 开关关了 → None
            {"path": p1, "on": "false"},        # 字符串 false → None
        ],
        audios=[{"path": w1, "on": True}, {"path": w1, "on": False}],
    )
    res, status = _run(配置数据=cfg)
    imgs = res[IMG_OFFSET:AUD_OFFSET]
    auds = res[AUD_OFFSET:VID_OFFSET]

    assert tuple(imgs[0].shape) == (1, 64, 128, 3)     # 短边 64，长边等比 128
    assert imgs[1] is None and imgs[2] is None
    assert isinstance(auds[0], dict) and "waveform" in auds[0]
    assert auds[0]["sample_rate"] == 8000
    assert auds[1] is None and auds[2] is None
    assert res[VID_OFFSET:] == (None, None, None, None, 0, False, 2.0)
    assert "参考图 1/9" in status and "参考音频 1/3" in status


def test_execute_short_edge_zero_keeps_original(tmp_path):
    p1 = _make_image(tmp_path / "a.png", 200, 100)
    res, _ = _run(参考短边=0, 配置数据=_cfg(images=[{"path": p1, "on": True}]))
    assert tuple(res[IMG_OFFSET].shape) == (1, 100, 200, 3)


def test_empty_path_slot_is_none_even_when_on():
    cfg = _cfg(
        images=[{"path": "", "on": True}],
        audios=[{"path": "", "on": True}],
        video={"path": "", "on": True},
        continuation={"path": "", "on": True, "frames": 22},
    )
    res, _ = _run(配置数据=cfg)
    assert res[IMG_OFFSET:AUD_OFFSET] == (None,) * 9
    assert res[AUD_OFFSET:VID_OFFSET] == (None,) * 3
    assert res[VID_OFFSET:] == (None, None, None, None, 0, False, 2.0)


def test_missing_file_raises_clear_error(tmp_path):
    cfg = _cfg(images=[{"path": str(tmp_path / "missing.png"), "on": True}])
    with pytest.raises(ValueError, match="参考图1"):
        _run(配置数据=cfg)
    cfg = _cfg(audios=[{"path": str(tmp_path / "missing.wav"), "on": True}])
    with pytest.raises(ValueError, match="参考音频1"):
        _run(配置数据=cfg)
    cfg = _cfg(video={"path": str(tmp_path / "missing.mp4"), "on": True})
    with pytest.raises(ValueError, match="参考视频"):
        _run(配置数据=cfg)
    cfg = _cfg(continuation={"path": str(tmp_path / "missing_next.mp4"), "on": True, "frames": 5})
    with pytest.raises(ValueError, match="续接视频"):
        _run(配置数据=cfg)


def test_execute_continuation_tail_frames(tmp_path, monkeypatch):
    cpath = tmp_path / "next.mp4"
    cpath.write_bytes(b"fake")
    monkeypatch.setattr(hub, "resolve_audio_path", lambda p: p if os.path.isfile(p) else None)
    monkeypatch.setattr(hub, "probe_video", lambda p: {
        "width": 64, "height": 64, "duration": 3.0, "has_audio": True})
    calls = {}

    def fake_tail(path, end_time, count, size):
        calls.update(path=path, end_time=end_time, count=count, size=size)
        return torch.rand(count, size[1], size[0], 3)

    monkeypatch.setattr(hub, "tail_frames", fake_tail)
    monkeypatch.setattr(hub, "decode_frames", lambda *a, **k: (_ for _ in ()).throw(AssertionError("不应整段解码")))
    res, status = _run(配置数据=_cfg(continuation={"path": str(cpath), "on": True, "frames": 22}))
    assert calls["count"] == 22 and calls["end_time"] == 3.0 and calls["size"] == (64, 64)
    cont = res[CONT_OFFSET]
    assert tuple(cont.shape) == (22, 64, 64, 3)
    assert res[CONT_OFFSET + 1] == 22 and res[CONT_OFFSET + 2] is True
    assert "续接 末尾 22 帧 64×64" in status


@pytest.mark.parametrize("frames,shape0", [(5, 5), (22, 22), (39, 39)])
def test_execute_continuation_all_frame_options(tmp_path, monkeypatch, frames, shape0):
    cpath = tmp_path / "next.mp4"
    cpath.write_bytes(b"fake")
    monkeypatch.setattr(hub, "resolve_audio_path", lambda p: p if os.path.isfile(p) else None)
    monkeypatch.setattr(hub, "probe_video", lambda p: {
        "width": 32, "height": 32, "duration": 3.0, "has_audio": False})
    monkeypatch.setattr(hub, "tail_frames", lambda path, end_time, count, size:
                        torch.rand(count, size[1], size[0], 3))
    res, _ = _run(配置数据=_cfg(continuation={"path": str(cpath), "on": True, "frames": frames}))
    assert tuple(res[CONT_OFFSET].shape) == (shape0, 32, 32, 3)
    assert res[CONT_OFFSET + 1] == frames and res[CONT_OFFSET + 2] is True


def test_continuation_switch_off_skips_file(tmp_path, monkeypatch):
    monkeypatch.setattr(hub, "resolve_audio_path",
                        lambda p: (_ for _ in ()).throw(AssertionError("关闭续接开关不应读取文件")))
    monkeypatch.setattr(hub, "tail_frames",
                        lambda *a, **k: (_ for _ in ()).throw(AssertionError("关闭续接开关不应解码")))
    res, status = _run(配置数据=_cfg(
        continuation={"path": str(tmp_path / "missing_next.mp4"), "on": False, "frames": 39}))
    assert res[CONT_OFFSET:] == (None, 0, False, 2.0)
    assert "续接 关" in status


def test_continuation_switch_on_without_file_outputs_false(monkeypatch):
    monkeypatch.setattr(hub, "tail_frames",
                        lambda *a, **k: (_ for _ in ()).throw(AssertionError("空槽不应解码")))
    res, status = _run(配置数据=_cfg(continuation={"path": "", "on": True, "frames": 22}))
    assert res[CONT_OFFSET:] == (None, 0, False, 2.0)
    assert "参考视频 关" in status
    assert "续接 关" in status
    assert "开（未选素材）" not in status


def test_continuation_tail_failure_raises(tmp_path, monkeypatch):
    cpath = tmp_path / "bad.mp4"
    cpath.write_bytes(b"fake")
    monkeypatch.setattr(hub, "resolve_audio_path", lambda p: p if os.path.isfile(p) else None)
    monkeypatch.setattr(hub, "probe_video", lambda p: {"width": 64, "height": 64, "duration": 1.0})
    monkeypatch.setattr(hub, "tail_frames", lambda *a, **k: None)
    with pytest.raises(ValueError, match="续接视频读取失败"):
        _run(配置数据=_cfg(continuation={"path": str(cpath), "on": True, "frames": 5}))


def test_continuation_bundle_values_pass_through_output_node():
    frames = torch.rand(39, 32, 32, 3)
    bundle = (None,) * VIDEO_OUT + (frames, 39, True) + (2.0,)
    res = hub.DogkingH3RefHubOut().split(参考包=bundle)
    assert len(res) == TOTAL_OUT
    assert res[CONT_OFFSET] is frames
    assert res[CONT_OFFSET + 1] == 39 and res[CONT_OFFSET + 2] is True


def test_disabled_missing_file_does_not_raise(tmp_path):
    cfg = _cfg(images=[{"path": str(tmp_path / "missing.png"), "on": False}])
    res, _ = _run(配置数据=cfg)
    assert res[IMG_OFFSET] is None