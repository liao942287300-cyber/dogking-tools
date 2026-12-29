# -*- coding: utf-8 -*-
"""
audio_split.py 测试（数字人音频分段）

守四件事：

  ① **分段表容错** —— 前端拖动过程中会写进 `start >= end`、null、字符串数字，
     这些必须被安静丢掉，不能抛异常（否则用户手一抖节点就红）。
  ② **切片准确** —— 秒 → 采样点的换算不能差一帧，越界要裁到文件长度。
  ③ **游标** —— 顺序模式走完一轮归零；改切点重置，只改提示词**不**重置。
  ④ **提示词覆盖** —— 段内有词就用段内，空着才回退全局（含全是空白的坑）。

全部用假音频（torch 张量），不读真实文件，也不写用户 state.json。
"""

import importlib.util
import json
import os
import sys
import wave

import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # 插件根目录


def _load(name, alias):
    spec = importlib.util.spec_from_file_location(alias, os.path.join(HERE, name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_av = _load("audio_split", "dk_audio_split_for_test")

torch = pytest.importorskip("torch")


@pytest.fixture(autouse=True)
def _clean_state():
    """每个用例前清空内存态游标，避免互相干扰。"""
    _av._MEM_STATE.clear()
    yield
    _av._MEM_STATE.clear()


def _audio(seconds=2.0, rate=8000):
    return {
        "waveform": torch.zeros(1, 1, int(round(seconds * rate))),
        "sample_rate": rate,
    }


def _segments(*pairs):
    return json.dumps({"segments": [{"start": a, "end": b, "prompt": p} for a, b, p in pairs]})


# ---------------------------------------------------------------- ① 解析

def test_parse_normal():
    segs = _av.parse_segments(_segments((0, 1.5, ""), (1.5, 3.0, "唱歌")))
    assert len(segs) == 2
    assert segs[0] == {"start": 0.0, "end": 1.5, "prompt": "", "images": [], "strict_refs": False}
    assert segs[1]["prompt"] == "唱歌"


def test_parse_sorts_by_start():
    segs = _av.parse_segments(_segments((5, 6, ""), (0, 2, "")))
    assert [s["start"] for s in segs] == [0.0, 5.0]


def test_parse_drops_broken_entries():
    raw = json.dumps({"segments": [
        {"start": 2, "end": 1},          # 倒序 → 丢
        {"start": 1, "end": 1},          # 零长 → 丢
        {"start": None, "end": 3},       # 非数字 → 丢
        {"start": 0, "end": 1},          # 正常
    ]})
    segs = _av.parse_segments(raw)
    assert len(segs) == 1


def test_parse_accepts_string_numbers_and_negative_start():
    segs = _av.parse_segments('{"segments":[{"start":"-0.5","end":"2.5"}]}')
    assert len(segs) == 1
    assert segs[0]["start"] == 0.0          # 负数夹到 0
    assert segs[0]["end"] == 2.5


def test_parse_tolerates_garbage():
    for raw in ("", "{}", "null", "[]", "not json", None, 42):
        assert _av.parse_segments(raw) == []


def test_parse_accepts_bare_list():
    segs = _av.parse_segments([{"start": 0, "end": 1}])
    assert len(segs) == 1


def test_parse_ignores_range_key():
    """
    前端现在会往「分段数据」里多写一个 range（选区/裁剪窗口）。

    后端只按 segments 切音频 —— range 只是前端的框选状态，真正的裁剪已经体现在
    每段的 start/end 上了。多出来这个 key 不能被当成坏数据。
    """
    raw = json.dumps({
        "range": {"start": 6.0, "end": 20.0},
        "segments": [
            {"start": 6.0, "end": 9.0, "prompt": "甲"},
            {"start": 9.0, "end": 12.0, "prompt": ""},
        ],
    }, ensure_ascii=False)
    segs = _av.parse_segments(raw)
    assert [s["start"] for s in segs] == [6.0, 9.0]
    assert segs[0]["prompt"] == "甲"


# ---------------------------------------------------------------- ② 指纹 / 提示词

def test_signature_changes_with_cut_points():
    a = _av.parse_segments(_segments((0, 5, "")))
    b = _av.parse_segments(_segments((0, 4, ""), (4, 5, "")))
    assert _av.timeline_signature(a) != _av.timeline_signature(b)


def test_signature_ignores_prompt_edits():
    """只改某段提示词不该重置游标 —— 否则改一个错字就得从头跑。"""
    a = _av.parse_segments(_segments((0, 5, "")))
    b = _av.parse_segments(_segments((0, 5, "换了个词")))
    assert _av.timeline_signature(a) == _av.timeline_signature(b)


def test_prompt_priority():
    seg = {"start": 0, "end": 1, "prompt": "段内词"}
    assert _av.resolve_prompt(seg, "全局词") == "段内词"
    assert _av.resolve_prompt({"prompt": ""}, "全局词") == "全局词"
    # 全是空白 ≠ 有独立提示词（输入框点一下再点走很容易留空格）
    assert _av.resolve_prompt({"prompt": "   "}, "全局词") == "全局词"
    assert _av.resolve_prompt({"prompt": ""}, "") == ""


# ---------------------------------------------------------------- ③ 切片

def test_slice_length():
    audio = _audio(2.0, 8000)
    piece = _av.slice_audio(audio, 0.5, 1.25)
    # 0.75 秒 @ 8000 = 6000 样本
    assert int(piece["waveform"].shape[-1]) == 6000
    assert piece["sample_rate"] == 8000


def test_slice_clamps_beyond_end():
    audio = _audio(1.0, 8000)
    piece = _av.slice_audio(audio, 0.5, 99.0)
    assert int(piece["waveform"].shape[-1]) == 4000     # 裁到文件末尾


def test_slice_negative_start():
    audio = _audio(1.0, 8000)
    piece = _av.slice_audio(audio, -3, 0.5)
    assert int(piece["waveform"].shape[-1]) == 4000


def test_slice_empty_raises():
    audio = _audio(1.0, 8000)
    with pytest.raises(ValueError):
        _av.slice_audio(audio, 1.0, 1.0)


def test_slice_does_not_touch_source():
    audio = _audio(1.0, 8000)
    before = audio["waveform"].clone()
    piece = _av.slice_audio(audio, 0.1, 0.2)
    piece["waveform"] += 1.0            # 改切片
    assert torch.equal(audio["waveform"], before)


def test_to_comfy_audio_shapes():
    assert _av.to_comfy_audio(torch.zeros(100), 8000)["waveform"].shape == (1, 1, 100)
    assert _av.to_comfy_audio(torch.zeros(2, 100), 8000)["waveform"].shape == (1, 2, 100)
    assert _av.to_comfy_audio(torch.zeros(1, 2, 100), 8000)["waveform"].shape == (1, 2, 100)


def test_audio_duration():
    assert _av.audio_duration(_audio(2.5, 8000)) == pytest.approx(2.5)
    assert _av.audio_duration({}) == 0.0


# ---------------------------------------------------------------- ④ 节点

def _run(node, segments, mode="顺序", prompt="全局词", audio=None, uid="t1", auto=False, cur=1):
    return node.split(
        分段数据=segments,
        全局提示词=prompt,
        输出模式=mode,
        当前段=cur,
        自动连续=auto,
        文件路径="",
        音频=audio if audio is not None else _audio(3.0),
        unique_id=uid,
    )


def test_node_sequence_walks_and_wraps():
    node = _av.DogkingAudioSplit()
    segs = _segments((0, 1, ""), (1, 2, ""), (2, 3, ""))

    seen = [_run(node, segs)["result"][2] for _ in range(4)]
    # 三轮走完，第四轮回到第一段
    assert seen == [1, 2, 3, 1]


def test_node_single_mode_ignores_cursor():
    node = _av.DogkingAudioSplit()
    segs = _segments((0, 1, ""), (1, 2, ""))
    out = _run(node, segs, mode="单段", cur=2)
    assert out["result"][2] == 2
    # 连跑两次都是第 2 段（单段模式不推进游标）
    assert _run(node, segs, mode="单段", cur=2)["result"][2] == 2


def test_node_single_mode_clamps_cursor():
    node = _av.DogkingAudioSplit()
    segs = _segments((0, 1, ""), (1, 2, ""))
    assert _run(node, segs, mode="单段", cur=99)["result"][2] == 2


def test_node_out_total_reports_run_size():
    """
    「段数」口报的是**这次产出几段**，不是切了几段：
    单段模式恒为 1（一次只吐一段），顺序模式才是总段数。
    拿它当循环次数 / 批量上限时，单段不该被「切了 8 段」牵连。
    """
    node = _av.DogkingAudioSplit()
    segs = _segments((0, 1, ""), (1, 2, ""), (2, 3, ""))

    for cur in (1, 2, 3):
        out = _run(node, segs, mode="单段", cur=cur)
        assert out["result"][3] == 1, "单段模式的段数必须是 1"
        assert out["result"][2] == cur, "段序号仍报真实段号"

    assert _run(node, segs, mode="顺序", cur=1)["result"][3] == 3


def test_parse_range_reads_selection():
    data = json.dumps({"range": {"start": 2, "end": 6}, "segments": []}, ensure_ascii=False)
    assert _av.parse_range(data) == (2.0, 6.0)
    # 老工作流没有 range / 选区被写反 / 空串 → None，调用方退回「整条音频」
    assert _av.parse_range(_segments((0, 1, ""))) is None
    assert _av.parse_range(json.dumps({"range": {"start": 5, "end": 3}})) is None
    assert _av.parse_range("") is None
    assert _av.parse_range(None) is None


def test_selected_audio_output_is_whole_range():
    """
    「选区音频」必须是**整条选区**（2–6 秒 = 4 秒），不能是当前那一段（2 秒）。

    合并节点最后靠这一口压音轨 —— 要是给成当前段，成片就只有第一截有声音。
    """
    node = _av.DogkingAudioSplit()
    data = json.dumps({
        "range": {"start": 2, "end": 6},
        "segments": [
            {"start": 2, "end": 4, "prompt": ""},
            {"start": 4, "end": 6, "prompt": ""},
        ],
    }, ensure_ascii=False)
    out = _run(node, data, mode="单段", cur=1, audio=_audio(10.0, 8000), uid="sel")

    assert out["result"][0]["waveform"].shape[-1] == 2 * 8000    # 当前段 2 秒
    selected = out["result"][5]
    assert selected["waveform"].shape[-1] == 4 * 8000            # 选区 4 秒
    assert int(selected["sample_rate"]) == 8000


def test_selected_audio_falls_back_to_whole_file():
    """没有选区（老工作流）时「选区音频」= 整条音频，行为和以前一致。"""
    node = _av.DogkingAudioSplit()
    out = _run(node, _segments((0, 1, "")), mode="单段", cur=1,
               audio=_audio(3.0, 8000), uid="sel2")
    assert out["result"][5]["waveform"].shape[-1] == 3 * 8000


def test_node_cut_change_resets_cursor():
    node = _av.DogkingAudioSplit()
    segs_a = _segments((0, 1, ""), (1, 2, ""), (2, 3, ""))
    _run(node, segs_a)                      # 游标推到 1
    _run(node, segs_a)                      # 推到 2
    segs_b = _segments((0, 1.5, ""), (1.5, 3, ""))   # 切点变了
    assert _run(node, segs_b)["result"][2] == 1


def test_node_prompt_edits_keep_cursor():
    node = _av.DogkingAudioSplit()
    segs_a = _segments((0, 1, ""), (1, 2, ""), (2, 3, ""))
    _run(node, segs_a)                      # → 1
    segs_b = _segments((0, 1, "新词"), (1, 2, ""), (2, 3, ""))
    # 只改了提示词：游标继续，出第 2 段
    assert _run(node, segs_b)["result"][2] == 2


def test_node_prompt_fallback_and_override():
    node = _av.DogkingAudioSplit()
    segs = _segments((0, 1, "独立词"), (1, 2, ""))
    out1 = _run(node, segs, mode="单段", cur=1, prompt="全局词")
    assert out1["result"][1] == "独立词"
    out2 = _run(node, segs, mode="单段", cur=2, prompt="全局词")
    assert out2["result"][1] == "全局词"


def test_node_returns_sliced_audio():
    node = _av.DogkingAudioSplit()
    segs = _segments((0.5, 1.0, ""))
    out = _run(node, segs, mode="单段", audio=_audio(3.0, 8000))
    assert int(out["result"][0]["waveform"].shape[-1]) == 4000
    assert out["result"][4] == pytest.approx(0.5)


def test_output_ports_have_single_prompt_port():
    """
    输出口只有**一个**「提示词」，不再单独开「全局提示词」。

    两个口摆一起的实际后果：用户接到「全局提示词」那一路，全局词就把段内独立词
    全顶掉了，「独立词覆盖全局」这个功能等于白做。合并成一个口，它吐的永远是
    「该段最终该用的词」。
    """
    cls = _av.DogkingAudioSplit
    assert "全局提示词" not in cls.RETURN_NAMES
    assert cls.RETURN_NAMES.count("提示词") == 1
    # 12 个固定口 + 5 个分辨率口 + 6 个参考图口（图1~图6）+ 1 个放大倍率透传口。
    # 分辨率口必须在图片口上面；图片口仍保持原下标；放大倍率追加在最后。
    assert len(cls.RETURN_TYPES) == len(cls.RETURN_NAMES) == 12 + 5 + 6 + 1
    assert cls.RETURN_NAMES[6:12] == (
        "生成长度", "有效帧数", "裁剪起点", "音频起点", "续接帧数", "有上一段"
    )
    assert cls.RETURN_NAMES[12:17] == (
        "一采宽", "一采高", "二采宽", "二采高", "分辨率说明"
    )
    assert cls.RETURN_NAMES[17:23] == ("图1", "图2", "图3", "图4", "图5", "图6")
    assert cls.RETURN_NAMES[23] == "放大倍率"
    assert cls.RETURN_TYPES[-1] == "FLOAT"

    segs = _segments((0, 1, "独立词"), (1, 2, ""))
    node = cls()
    with_prompt = _run(node, segs, mode="单段", cur=1, prompt="全局词")
    without_prompt = _run(node, segs, mode="单段", cur=2, prompt="全局词")
    assert len(with_prompt["result"]) == len(cls.RETURN_NAMES)
    assert with_prompt["result"][1] == "独立词"      # 有独立词 → 出独立词
    assert without_prompt["result"][1] == "全局词"   # 没独立词 → 出全局词
    assert with_prompt["result"][-1] == 2.0       # 放大倍率浮点透传


def test_node_errors_are_chinese_and_actionable():
    node = _av.DogkingAudioSplit()
    with pytest.raises(ValueError) as err:
        _run(node, "{}")                     # 没有分段
    assert "还没有分段" in str(err.value)

    with pytest.raises(ValueError) as err2:
        node.split(分段数据=_segments((0, 1, "")), 全局提示词="", 输出模式="单段",
                   当前段=1, 自动连续=False, 文件路径="", 音频=None, unique_id="x")
    assert "没有音频" in str(err2.value)


def test_node_status_and_badge():
    node = _av.DogkingAudioSplit()
    out = _run(node, _segments((0, 0.5, "独立词"), (0.5, 1, "")), mode="单段", cur=1)
    assert "第 1/2 段" in out["ui"]["dogking_status"][0]
    assert "独立提示词" in out["ui"]["dogking_status"][0]
    assert out["ui"]["dogking_badge"][0].startswith("1/2")


def test_is_changed_always_dirty():
    """顺序模式的游标是外部状态，必须每次都重跑，不能吃缓存。"""
    value = _av.DogkingAudioSplit.IS_CHANGED(分段数据="", 全局提示词="")
    assert value != value                    # NaN 的经典自检


# ---------------------------------------------------------------- ⑤ 波形峰值

def test_compute_peaks_from_wav():
    """真写一个 wav，验证时长、峰值数量与归一化。"""
    import math
    import tempfile

    path = os.path.join(tempfile.mkdtemp(prefix="dk_peaks_"), "tone.wav")
    rate = 8000
    seconds = 1.0
    frames = int(rate * seconds)
    with wave.open(path, "wb") as fh:
        fh.setnchannels(1)
        fh.setsampwidth(2)
        fh.setframerate(rate)
        data = bytearray()
        for i in range(frames):
            value = int(12000 * math.sin(2 * math.pi * 220 * i / rate))
            data += int(value).to_bytes(2, "little", signed=True)
        fh.writeframes(bytes(data))

    duration, got_rate, peaks, raw = _av.compute_peaks(path, buckets=200)
    assert duration == pytest.approx(seconds, abs=1e-3)
    assert got_rate == rate
    assert len(peaks) == 200
    assert max(peaks) == pytest.approx(1.0)     # 归一化后最大值为 1
    assert raw > 0.2                            # 原始峰值合理（12000/32767 ≈ 0.37）


def test_compute_peaks_more_buckets_than_samples_is_clamped():
    import tempfile

    path = os.path.join(tempfile.mkdtemp(prefix="dk_peaks2_"), "tiny.wav")
    with wave.open(path, "wb") as fh:
        fh.setnchannels(1)
        fh.setsampwidth(2)
        fh.setframerate(8000)
        fh.writeframes(b"\x00\x00" * 10)        # 只有 10 个样本
    _duration, _rate, peaks, _raw = _av.compute_peaks(path, buckets=500)
    assert len(peaks) == 10                     # 桶数不能超过样本数


# ---------------------------------------------------------------- 解码链
#
# 🔴 这一组守的是「别再走 torchaudio」：这台机器的 torchaudio 把解码交给
#    torchcodec，而它的 DLL 和 torch 版本对不上 → 弹「无法定位程序输入点」，
#    模态框不点掉请求就卡死，面板永远停在「解码中…」。


def _tiny_wav(prefix="dk_decode_"):
    """写一个 0.25 秒的立体声 wav，返回路径。"""
    import math
    import tempfile

    path = os.path.join(tempfile.mkdtemp(prefix=prefix), "tone.wav")
    rate = 8000
    with wave.open(path, "wb") as fh:
        fh.setnchannels(2)
        fh.setsampwidth(2)
        fh.setframerate(rate)
        data = bytearray()
        for i in range(int(rate * 0.25)):
            value = int(8000 * math.sin(2 * math.pi * 220 * i / rate))
            data += int(value).to_bytes(2, "little", signed=True) * 2
        fh.writeframes(bytes(data))
    return path, rate


def test_load_waveform_never_touches_torchaudio():
    """解码链里不能再出现 torchaudio —— 它一被 import 就可能触发 torchcodec。"""
    import ast

    src = open(os.path.join(HERE, "audio_split.py"), encoding="utf-8").read()
    tree = ast.parse(src)

    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names = [a.name for a in node.names]
            if isinstance(node, ast.ImportFrom):
                names.append(node.module or "")
            assert not any("torchaudio" in n for n in names), (
                "audio_split.py 又 import torchaudio 了 —— 这台机器上它会拉起 torchcodec "
                "并弹「无法定位程序输入点」的模态框，面板会卡在「解码中…」"
            )
        if (
            isinstance(node, ast.Attribute)
            and node.attr == "load"
            and isinstance(node.value, ast.Name)
            and node.value.id == "torchaudio"
        ):
            raise AssertionError("又用 torchaudio.load() 解码了")

    path, rate = _tiny_wav()
    wav, got_rate = _av.load_waveform(path)
    assert got_rate == rate
    assert tuple(wav.shape) == (2, int(rate * 0.25))


def test_load_waveform_falls_back_to_av(monkeypatch):
    """soundfile 读不了（比如某些容器）时，PyAV 要能顶上。"""
    import soundfile

    real_read = soundfile.read

    def _boom(*_a, **_kw):
        raise RuntimeError("libsndfile 不支持这个格式")

    monkeypatch.setattr(soundfile, "read", _boom)
    path, rate = _tiny_wav("dk_decode_av_")
    try:
        wav, got_rate = _av.load_waveform(path)
    finally:
        monkeypatch.setattr(soundfile, "read", real_read)

    assert got_rate == rate
    assert tuple(wav.shape) == (2, int(rate * 0.25))


def test_load_waveform_falls_back_to_stdlib_wave(monkeypatch):
    """soundfile 和 PyAV 都不可用时，纯 wav 还得能读。"""
    import builtins

    real_import = builtins.__import__

    def _blocked(name, *args, **kwargs):
        if name in ("soundfile", "av"):
            raise ImportError("模拟没装 %s" % name)
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _blocked)
    path, rate = _tiny_wav("dk_decode_wave_")
    try:
        wav, got_rate = _av.load_waveform(path)
    finally:
        monkeypatch.setattr(builtins, "__import__", real_import)

    assert got_rate == rate
    assert tuple(wav.shape) == (2, int(rate * 0.25))
    assert float(wav.abs().max()) > 0.1


def test_load_waveform_reports_all_failures():
    """三种方式全失败时报错要带上各自原因，别只说一句「解码失败」。"""
    import tempfile

    path = os.path.join(tempfile.mkdtemp(prefix="dk_decode_bad_"), "bad.mp3")
    with open(path, "wb") as fh:
        fh.write(b"not audio at all")
    with pytest.raises(ValueError) as err:
        _av.load_waveform(path)
    message = str(err.value)
    assert "soundfile" in message and "pyav" in message and "wave" in message


def test_video_extensions_supported_for_audio():
    """「选择音频/视频」要认视频扩展名：视频自动取音轨。"""
    for ext in (".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"):
        assert ext in _av.VIDEO_EXTENSIONS
        assert ext in _av.MEDIA_EXTENSIONS
    assert ".wav" in _av.MEDIA_EXTENSIONS
    assert _av.is_video_file("C:/clips/a.MP4")
    assert not _av.is_video_file("C:/clips/a.wav")


def test_ensure_audio_preview_writes_cached_wav(monkeypatch, tmp_path):
    """视频试听代理：抽出 WAV（和波形同源），再调一次直接命中缓存。"""
    monkeypatch.setattr(_av, "_AUDIO_PREVIEW_DIR", str(tmp_path / "preview"))
    path, rate = _tiny_wav("dk_preview_src_")

    out = _av.ensure_audio_preview(path)
    assert os.path.isfile(out) and out.endswith(".wav")
    with wave.open(out, "rb") as fh:
        assert fh.getnchannels() == 2
        assert fh.getframerate() == rate
        assert fh.getnframes() > 0

    mtime = os.path.getmtime(out)
    again = _av.ensure_audio_preview(path)
    assert again == out
    assert os.path.getmtime(out) == mtime



# ---------------------------------------------------------------- 直接运行

# ---------------------------------------------------------------- 前置重叠（音画对齐）

def _ramp_audio(seconds=6.0, rate=8000):
    """单调上升的波形：第 t 秒的值就是 t，能直接反推切的是哪一段。"""
    import torch
    n = int(seconds * rate)
    t = torch.linspace(0, seconds, n, dtype=torch.float32)
    return {"waveform": t.view(1, 1, -1), "sample_rate": rate}


def _run_at(node, segments, cur, lead):
    """
    取指定段号：走**顺序模式**连跑，用独立 unique_id 隔离游标。

    不能用单段模式 —— 单段模式没有「上一段」可续（画面不裁、引导不取），
    按设计就不该前置音频，测不到前导逻辑。
    """
    total = len(json.loads(segments)["segments"])
    key = "lead-test-%d-%d-%d" % (id(node), cur, lead)
    for _ in range(total + 2):
        out = node.split(
            分段数据=segments, 全局提示词="", 输出模式="顺序", 当前段=1,
            自动连续=False, 文件路径="", 续接帧数=lead,
            音频=_ramp_audio(), unique_id=key,
        )
        if out["result"][2] == cur:
            return out
    raise AssertionError("顺序模式没跑到第 %d 段" % cur)


def test_first_segment_has_no_pre_roll():
    """第 1 段没有上一段，不能凭空往前多带，否则开头会多出 0.92 秒无画面。"""
    node = _av.DogkingAudioSplit()
    segs = _segments((1, 3, ""), (3, 5, ""))
    out = _run_at(node, segs, 1, 22)
    audio = out["result"][0]
    assert _av.audio_duration(audio) == pytest.approx(2.0, abs=1e-3)
    assert float(audio["waveform"].flatten()[0]) == pytest.approx(1.0, abs=2e-3)


def test_second_segment_carries_pre_roll():
    """
    段 2 的音频必须从「段起点 − 22 帧」开始：那 22 帧正是被钉在画面第 0~21 帧的
    上一段尾巴。音频不跟上的话，裁完画面就比声音超前，口型每段越跑越快。
    """
    node = _av.DogkingAudioSplit()
    segs = _segments((1, 3, ""), (3, 5, ""))
    out = _run_at(node, segs, 2, 22)

    expect = 22 / 24.0
    audio = out["result"][0]
    assert _av.audio_duration(audio) == pytest.approx(2.0 + expect, abs=2e-3)
    # 第一个采样应该落在 3.0 − 22/24 秒
    assert float(audio["waveform"].flatten()[0]) == pytest.approx(3.0 - expect, abs=3e-3)


def test_pre_roll_does_not_change_segment_duration():
    """
    「本段时长」必须还是真实段长。下游拿它算帧长（a*24）和裁剪长度，
    把前导算进去会让帧长多 22 帧，裁剪点跟着错。
    """
    node = _av.DogkingAudioSplit()
    segs = _segments((1, 3, ""), (3, 5, ""))
    out = _run_at(node, segs, 2, 22)
    assert out["result"][4] == pytest.approx(2.0, abs=1e-6)


def test_pre_roll_zero_keeps_old_behaviour():
    """填 0 = 老行为，不做任何前导。"""
    node = _av.DogkingAudioSplit()
    segs = _segments((1, 3, ""), (3, 5, ""))
    out = _run_at(node, segs, 2, 0)
    audio = out["result"][0]
    assert _av.audio_duration(audio) == pytest.approx(2.0, abs=1e-3)
    assert float(audio["waveform"].flatten()[0]) == pytest.approx(3.0, abs=2e-3)


def test_pre_roll_clamps_at_zero():
    """段起点比前导还短时从 0 开始，不能负索引（也不能报错）。"""
    node = _av.DogkingAudioSplit()
    segs = _segments((0.0, 0.3, ""), (0.5, 2.5, ""))   # 段 2 起点 0.5s < 前导 0.917s
    out = _run_at(node, segs, 2, 22)
    audio = out["result"][0]
    assert _av.audio_duration(audio) == pytest.approx(2.5, abs=2e-3)   # 从 0 到 2.5
    assert float(audio["waveform"].flatten()[0]) == pytest.approx(0.0, abs=2e-3)


def test_pre_roll_status_mentions_it():
    """状态行要写出来，否则用户没法判断到底前置了还是没前置。"""
    node = _av.DogkingAudioSplit()
    segs = _segments((1, 3, ""), (3, 5, ""))
    assert "音频前置 22 帧" in _run_at(node, segs, 2, 22)["ui"]["dogking_status"][0]
    assert "音频前置" not in _run_at(node, segs, 1, 22)["ui"]["dogking_status"][0]


# ---------------------------------------------------------------- 音频口只有两个

def test_only_two_audio_outputs():
    """
    音频口只留两个：当前段、整条选区。

    第三个口（对齐音频）是「把 22 帧引导裁掉」的副产物 —— 裁掉之后画面比音频短
    0.917s，预览就会音画不同步。改成一采预览**不裁**（开头那 22 帧就是引导帧），
    同一份音频两边都对得上，那个口就不需要了。
    """
    cls = _av.DogkingAudioSplit
    audio_ports = [n for n, t in zip(cls.RETURN_NAMES, cls.RETURN_TYPES) if t == "AUDIO"]
    assert audio_ports == ["音频", "选区音频"]


if __name__ == "__main__":
    import inspect

    passed = failed = skipped = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            # 依赖 pytest fixture（monkeypatch 等）的用例直接运行时没法给参数，跳过
            if inspect.signature(fn).parameters:
                print(f"SKIP {name}（需要 pytest fixture）")
                skipped += 1
                continue
            # pytest 里靠 autouse fixture 清游标，直接运行时没有 fixture，手动清
            _av._MEM_STATE.clear()
            try:
                fn()
                print(f"PASS {name}")
                passed += 1
            except Exception as exc:  # noqa: BLE001
                print(f"FAIL {name}: {exc}")
                failed += 1
    print(f"\n通过 {passed} / 失败 {failed} / 跳过 {skipped}")
    sys.exit(1 if failed else 0)


# ---------------------------------------------------------------- ⑤ 帧数账本

def test_guide_alignment():
    """续接帧数一律向下对齐到 17k+5；0 保持 0（= 不续接）。"""
    assert _av.align_guide_frames(0) == 0
    assert _av.align_guide_frames(5) == 5
    assert _av.align_guide_frames(17) == 5      # 17 不是合法档位，下游会降到 5
    assert _av.align_guide_frames(22) == 22
    assert _av.align_guide_frames(39) == 39
    assert _av.align_guide_frames(40) == 39
    assert _av.align_guide_frames(56) == 56
    assert _av.align_guide_frames(100) == 90    # 90 % 17 == 5


def test_frame_plan_with_prev():
    """段 2+：生成长度 = 本段帧数 + N 再对齐；成片长度只算本段。"""
    gen, valid, crop, audio_start = _av.segment_frame_plan(6.0, 39, True)
    # 6s = 144 帧 → 对齐 17k+5 → 158；+39 = 197 → 对齐 → 209
    assert (gen, valid, crop) == (209, 144, 39)
    assert audio_start == pytest.approx(39 / 24.0)


def test_frame_plan_first_segment():
    """段 1 / 单段模式：不加前置、不裁。"""
    gen, valid, crop, audio_start = _av.segment_frame_plan(6.0, 39, False)
    assert (gen, valid, crop, audio_start) == (158, 144, 0, 0.0)


def test_frame_plan_matches_removed_math_nodes():
    """
    这套算法是原来工作流里 4 个数学节点的等价替换，数值必须一模一样，
    否则改完每段长度都变，成片接缝会全乱。

    原式：
      本段帧数 = max(5, round(t*24))       再对齐 17k+5
      生成长度 = 本段帧数 + N              再对齐 17k+5
      有效帧数 = int(t*24)
    """
    import math

    def old_align(n):
        return n + (5 - n % 17) % 17

    for duration in (6.0, 10.0, 19.9, 19.838, 0.4):
        for overlap in (0, 22, 39):
            for has_prev in (True, False):
                seg = old_align(max(5, round(duration * 24)))
                want_gen = old_align(seg + (overlap if has_prev else 0))
                want_valid = int(duration * 24)
                got = _av.segment_frame_plan(duration, overlap, has_prev)
                assert got[0] == want_gen, (duration, overlap, has_prev, got, want_gen)
                assert got[1] == want_valid
                assert got[2] == (overlap if has_prev else 0)


def test_result_carries_frame_plan():
    """帧数账本必须真的从结果里出来，下游才接得到。"""
    node = _av.DogkingAudioSplit()
    segs = _segments((1, 3, ""), (3, 5, ""))
    out = _run_at(node, segs, 2, 39)
    r = out["result"]
    assert len(r) == 24                   # 12 固定口 + 5 分辨率口 + 6 参考图口 + 1 放大倍率口
    gen, valid, crop, audio_start, overlap, has_prev = r[6:12]
    assert overlap == 39 and has_prev is True
    assert crop == 39
    assert audio_start == pytest.approx(1.625)
    assert valid == 48                     # 2 秒 × 24
    assert gen == 107                      # 48 → 对齐 56；56+39 = 95 → 对齐 107
    assert r[12:17][0] == 1024 and r[12:17][1] == 576
    assert r[12:17][2] == 2048 and r[12:17][3] == 1152
    assert "16:9" in r[16] and "2048×1152" in r[16]
    assert r[17:23] == (None,) * 6         # 没设参考图 → 6 个图片口全是 None
    assert r[23] == 2.0                     # 末尾放大倍率浮点透传


# ---------------------------------------------------------------- ⑤ 参数槽位

def test_ref_widget_is_last_widget():
    """
    「参考图数据」必须是最后一个**有 widget** 的参数，后面只允许跟 forceInput。

    为什么死守这一条（2026-11-24 实测）：ComfyUI 存盘按 widget 顺序写
    widgets_values，读盘却按 INPUT_TYPES 的参数顺序往回填 —— 连 forceInput 的
    「音频」也占一格。两边错开一位，参考图 JSON 就被塞进没有 widget 的音频槽位
    （值直接丢弃），参考图数据读到空串，表现是「一切换工作流参考图全没了」。
    """
    t = _av.DogkingAudioSplit.INPUT_TYPES()
    names = list(t["required"]) + list(t["optional"])
    assert "参考图数据" in names
    idx = names.index("参考图数据")
    tail = names[idx + 1:]
    assert tail == ["音频"], "参考图数据后面只允许放 forceInput 的音频，现在多了 %r" % (tail,)
    assert t["optional"]["音频"][1].get("forceInput") is True
