"""dogking-tools —— 数字人视频分段

把一条源视频切成若干段，按段输出「参考视频帧 + 参考音频 + 帧数账本」，
给 MiniMax H3 Ref2VA 做人物/背景替换用。

和 `DogkingAudioSplit` 的关系
--------------------------------------------------------------------------
音频分段是按「时间轴」切一条音轨；这个节点是同一个思路换成视频：
`视频路径` → 解出当前段的画面和声音 → 吐出 Ref2VA 需要的参考视频、参考音频，
以及 `DogkingPrevSegmentFrames` / `DogkingVideoConcat` 要的段序号、段数、
生成长度、有效帧数、裁剪起点、音频起点、续接帧数。

输出口顺序和 `DogkingAudioSplit` **完全一致**（0~11 号口同名同类型），
12 号口从「图1」换成「参考图像」，所以两个节点可以直接互换，下游连线不用重接。

两个关键点
--------------------------------------------------------------------------
1. **只解码当前段**：用 PyAV 从关键帧 seek，只读这一段需要的帧，
   不把整条视频拉进内存。1080p 跑 60 秒也只占当前段那几十 MB。
2. **帧数账本复用 `segment_frame_plan`**：和音频分段同一套公式 ——
   本段时长对齐 17k+5、有上一段时前面多带 `续接帧数` 帧引导、成片裁掉引导帧。
   48 个数字（生成长度/有效帧数/裁剪起点/音频起点）全从这里出，避免各处算式打架。

分段规则
--------------------------------------------------------------------------
- 按 `分段秒数` 等长切（1~7 秒比较稳，最长 15 秒），最后一段不足 0.3 秒并进上一段。
- `起点秒` / `终点秒` 可以只跑视频里的一截；`终点秒` 填 0 表示到结尾。
- `输出模式`：单段 = 只出 `当前段`；顺序 = 每次出下一段（游标存在 state.json，
  和音频分段共用一套，按「节点 id + 视频文件名」隔离，换视频不会串进度）。

参考视频可以直接是母片（按时间轴切段），也可以是一堆已经切好的片段：
面板「导入分段视频」把每个片段当成一段写进 `分段数据` 的 `video` 字段，
这一段的画面/音轨就从那个文件里取。母片为空、只有片段时也能跑。

参考图由面板按段管理：分段提示词 json 里每段可以带自己的图（支持 base64 内嵌），
槽位点一下换图/删图、拖动换顺序；这里只负责按当前段把图加载成 图1~图6。
"""

import json
import math
import os

import numpy as np
import torch

try:  # 作为包被 ComfyUI 导入
    from .audio_split import (
        MAX_REFS,
        MODE_SEQUENCE,
        MODE_SINGLE,
        MODES,
        DogkingAudioSplit,
        align_guide_frames,
        build_reference_outputs,
        execution_signature,
        load_waveform,
        parse_segments,
        project_key,
        resolve_audio_path,
        resolve_prompt,
        segment_frame_plan,
        slice_audio,
        to_comfy_audio,
    )
    from .resolution_presets import (
        ALL_TIER_LABELS,
        DEFAULT_RATIO,
        DEFAULT_SCALE,
        DEFAULT_TIER,
        RATIO_NAMES,
        SCALE_LABELS,
        resolve_resolution,
    )
except ImportError:  # 独立测试环境（按文件路径加载，没有包上下文）
    from audio_split import (
        MAX_REFS,
        MODE_SEQUENCE,
        MODE_SINGLE,
        MODES,
        DogkingAudioSplit,
        align_guide_frames,
        build_reference_outputs,
        execution_signature,
        load_waveform,
        parse_segments,
        project_key,
        resolve_audio_path,
        resolve_prompt,
        segment_frame_plan,
        slice_audio,
        to_comfy_audio,
    )
    from resolution_presets import (
        ALL_TIER_LABELS,
        DEFAULT_RATIO,
        DEFAULT_SCALE,
        DEFAULT_TIER,
        RATIO_NAMES,
        SCALE_LABELS,
        resolve_resolution,
    )

FPS = 24

# 自动连续：顺序模式每跑完一段，后端发这个事件让前端排下一段。
# 和音频分段用不同事件名，两个节点同时在工作流里不会互相排队。
EVENT_VIDEO_NEXT = "dogking-tools.video.next"

# 参考图短边默认值（节点 widget「参考短边」的默认值，和前端保持一致）。
REF_SHORT_DEFAULT = 960

# 可按帧/解码的视频扩展名（面板预览与节点读盘共用）
VIDEO_EXTENSIONS = {
    ".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".mpg", ".mpeg", ".wmv", ".flv",
}

# 画面比例预设：源视频比例 = 跟随原片，其他 = 用固定整数比算画布。
ASPECT_MODES = (
    "源视频比例", "1:1", "16:9", "9:16", "4:3", "3:4",
    "21:9", "9:21", "3:2", "2:3",
)

# H3 的 latent 网格是 32 的倍数，所有画布宽高统一按这个步长对齐。
SIZE_STEP = 32

# 一采默认像素：0.7M 在 9:16 下大约落到 608×1120（32 倍数），比 0.5M 更耐二采。
ONE_SHOT_MP_DEFAULT = 0.7

# 分段秒数红线：太短切不出 5 帧，太长超出 Ref2VA 训练区间（2~15 秒）。
SEG_MIN_SECONDS = 1.0
SEG_MAX_SECONDS = 15.0

# 解出来的视频/音频缓存：一段一段跑时不用每次重读整条音轨。
_VIDEO_INFO_CACHE = {}
_AUDIO_CACHE = {}


# ---------------------------------------------------------------- 视频探测 / 解码


def _file_key(path):
    """缓存 key：路径 + 修改时间 + 大小，文件换了就自动失效。"""
    try:
        st = os.stat(path)
        return (path, int(st.st_mtime), int(st.st_size))
    except OSError:
        return (path, 0, 0)


def probe_video(path):
    """
    读视频硬参数。

    @returns {dict} `{duration, fps, width, height, has_audio}`
    @throws {ValueError} 没有视频轨 / 读不出时长
    """
    import av

    cached = _VIDEO_INFO_CACHE.get(_file_key(path))
    if cached:
        return cached

    with av.open(path) as container:
        vstream = next((s for s in container.streams if s.type == "video"), None)
        if vstream is None:
            raise ValueError("这个文件里没有视频轨：%s" % path)
        has_audio = any(s.type == "audio" for s in container.streams)
        fps = float(vstream.average_rate) if vstream.average_rate else FPS
        duration = 0.0
        if vstream.duration:
            duration = float(vstream.duration * vstream.time_base)
        elif container.duration:
            duration = float(container.duration) / 1_000_000.0
        width = int(vstream.codec_context.width or 0)
        height = int(vstream.codec_context.height or 0)

    if duration <= 0:
        raise ValueError("读不出视频时长：%s" % path)

    info = {
        "duration": duration,
        "fps": fps,
        "width": width,
        "height": height,
        "has_audio": has_audio,
    }
    _VIDEO_INFO_CACHE[_file_key(path)] = info
    return info


def _align(n, step=SIZE_STEP):
    """向上/向下取到最近的 step 倍数，最少 step。"""
    return max(int(step), int(round(float(n) / float(step))) * int(step))


def _size_by_megapixels(ar_w, ar_h, megapixels):
    """
    按目标百万像素找一组宽高都是 32 倍数、比例最接近的画布。
    不是死算一条公式：在目标宽附近扫 32 网格，像素误差和比例误差一起打分，
    0.5M / 9:16 会落到 544×960，0.5M / 16:9 会落到 960×544。
    """
    ar_w, ar_h = max(1, int(ar_w)), max(1, int(ar_h))
    ar = float(ar_w) / float(ar_h)
    target = max(0.05, float(megapixels or 0.0)) * 1_000_000.0
    ideal_w = math.sqrt(target * ar)

    low = max(SIZE_STEP, int(math.floor(ideal_w * 0.75 / SIZE_STEP)) * SIZE_STEP)
    high = max(low, int(math.ceil(ideal_w * 1.25 / SIZE_STEP)) * SIZE_STEP)
    best = None
    for width in range(low, high + SIZE_STEP, SIZE_STEP):
        height = max(SIZE_STEP, int(round((width / ar) / SIZE_STEP)) * SIZE_STEP)
        px = float(width * height)
        pixel_err = abs(math.log(px / target))
        ratio_err = abs((float(width) / float(height)) / ar - 1.0)
        if ratio_err > 0.08:
            continue
        score = pixel_err + ratio_err * 3.0
        if best is None or score < best[0]:
            best = (score, width, height)

    if best is not None:
        return best[1], best[2]

    # 极端比例兜底：至少保证 32 倍数
    width = max(SIZE_STEP, _align(ideal_w))
    height = max(SIZE_STEP, int(round((width / ar) / SIZE_STEP)) * SIZE_STEP)
    return width, height


def decode_frames(path, start_time, count, target_size=None):
    """
    从 start_time 起按 24fps 取 count 帧。

    源片不是 24fps 时按时间戳重采样（同一帧可能被取两次，这是有意的：
    Ref2VA 只认 24fps 时间轴的帧）。片尾不够就重复最后一帧。

    @returns {torch.Tensor} `[N,H,W,3]`，float32 0~1
    """
    import av

    if count <= 0:
        raise ValueError("要取的帧数是 0")

    targets = [start_time + i / float(FPS) for i in range(count)]
    frames = []
    last_image = None
    index = 0
    converted = 0

    with av.open(path) as container:
        vstream = next((s for s in container.streams if s.type == "video"), None)
        if vstream is None:
            raise ValueError("这个文件里没有视频轨")

        width = int(vstream.codec_context.width or 0)
        height = int(vstream.codec_context.height or 0)
        if target_size:
            tw = max(SIZE_STEP, int(target_size[0]))
            th = max(SIZE_STEP, int(target_size[1]))
        else:
            tw, th = _align(width), _align(height)

        # 从目标时间往前找关键帧，避免从头解码
        try:
            container.seek(int(max(0.0, start_time) * 1_000_000), any_frame=False, backward=True)
        except Exception:
            container.seek(0)

        for frame in container.decode(vstream):
            pts = frame.pts
            ft = float(pts * frame.time_base) if pts is not None else None

            # 跳过关键帧之前的画面
            if ft is not None and ft < start_time - 0.5 / FPS:
                continue

            # 一帧可能要顶好几个目标时间（源帧率 < 24 或 seek 不稳）
            while index < count and (ft is None or ft >= targets[index] - 0.5 / FPS):
                try:
                    img = frame.reformat(width=tw, height=th, format="rgb24").to_ndarray()
                except Exception:
                    img = frame.to_ndarray(format="rgb24")
                    if img.shape[1] != tw or img.shape[0] != th:
                        t = torch.from_numpy(img).permute(2, 0, 1).float().unsqueeze(0)
                        t = torch.nn.functional.interpolate(
                            t, size=(th, tw), mode="bilinear", align_corners=False
                        )
                        img = t[0].permute(1, 2, 0).clamp(0, 255).byte().numpy()
                frames.append(img)
                last_image = img
                index += 1
                converted += 1

            if index >= count:
                break

    if not frames:
        raise ValueError("从 %.2f 秒开始没有解到画面：%s" % (start_time, path))

    # 片尾不够：重复最后一帧补齐，保持 Ref2VA 的帧数账本不变
    while index < count and last_image is not None:
        frames.append(last_image)
        index += 1

    batch = torch.from_numpy(np.stack(frames)).float().div_(255.0)
    return batch


def frame_source_plan(start, overlap, has_prev, gen_length):
    """
    算「前置引导帧从哪来」。**必须和 `segment_frame_plan` 的账本对上。**

    母片切段时前置帧就在同一文件里（段起点之前那 N 帧）。但「导入分段视频」
    的每一段是独立文件、起点 0，文件里根本没有前置帧 —— 这时从**上一段片段的
    尾部**借同样几帧补上（片段本来就是从母片顺着切出来的，那几帧就是真实前置）。

    @param {float} start 段起点（片段内秒）
    @param {int} overlap 续接帧数（已对齐 17k+5）
    @param {bool} has_prev 是否有上一段
    @param {int} gen_length 生成长度（含引导帧）
    @returns {(int, float, int)} (要向上一段借的帧数, 本片段内解码起点, 本片段内解码帧数)
    """
    if not has_prev or overlap <= 0:
        return 0, max(0.0, float(start)), int(gen_length)

    start_frame = int(round(max(0.0, float(start)) * FPS))
    pre_need = max(0, int(overlap) - start_frame)
    if pre_need <= 0:
        return 0, max(0.0, float(start) - float(overlap) / FPS), int(gen_length)
    return pre_need, 0.0, max(1, int(gen_length) - pre_need)


def tail_frames(path, end_time, count, target_size=None):
    """
    取某个文件 `end_time` 之前的最后 `count` 帧（补前置引导用）。

    解码器在片尾不够时会重复末帧，所以短片段也能凑够帧数，不会缺帧。
    读不出来返回 None —— 调用方退回「整段从片段头取」，不中断执行。

    @returns {torch.Tensor|None} `[count,H,W,3]`
    """
    if not path or count <= 0:
        return None
    try:
        start = max(0.0, float(end_time) - float(count) / FPS)
        return decode_frames(path, start, int(count), target_size)
    except Exception as e:  # noqa: BLE001
        print("[dogking-tools] 参考视频分段：取上一段末帧失败，改用整段从头取（%s）" % e)
        return None


# ---------------------------------------------------------------- 音频


def load_audio(path, info):
    """整条音轨读一次并缓存；没有音轨就生成同长静音（替换任务照样能跑）。"""
    cached = _AUDIO_CACHE.get(_file_key(path))
    if cached:
        return cached

    if info.get("has_audio"):
        try:
            waveform, rate = load_waveform(path)
            audio = to_comfy_audio(waveform, rate)
        except Exception as e:  # noqa: BLE001
            print("[dogking-tools] 视频分段：音轨解码失败，改用静音（%s）" % e)
            audio = None
        if audio is not None:
            _AUDIO_CACHE[_file_key(path)] = audio
            return audio

    seconds = max(0.5, float(info.get("duration") or 0.0))
    silence = torch.zeros(1, 2, int(round(seconds * 44100)))
    audio = {"waveform": silence, "sample_rate": 44100}
    _AUDIO_CACHE[_file_key(path)] = audio
    return audio


def fit_audio(audio, seconds):
    """
    把 AUDIO 裁/补到指定秒数。

    为什么要补：一段 5 秒的源片，生成长度会被 17k+5 抬到 5.875 秒，
    参考视频按生成长度取帧，音轨也得同长，不然音画时间轴对不上。
    """
    import torch.nn.functional as F

    rate = int(audio["sample_rate"])
    want = max(1, int(round(float(seconds) * rate)))
    waveform = audio["waveform"]
    have = int(waveform.shape[-1])
    if have > want:
        waveform = waveform[..., :want]
    elif have < want:
        waveform = F.pad(waveform, (0, want - have))
    return {"waveform": waveform, "sample_rate": rate}


def concat_audio_parts(parts):
    """
    把多条 AUDIO 首尾拼成一条（分段视频模式的「选区音频」要用）。

    片段的采样率可能不一致（不同设备录的），统一按第一条的采样率线性重采样再拼。
    一条都没有时返回 None，让调用方自己兜底。
    """
    import torch
    import torch.nn.functional as F

    kept = [p for p in (parts or []) if isinstance(p, dict) and p.get("waveform") is not None]
    if not kept:
        return None

    rate = int(kept[0]["sample_rate"] or 44100)
    waves = []
    for part in kept:
        wave = part["waveform"]
        src = int(part["sample_rate"] or rate)
        if src != rate and wave.shape[-1] > 1:
            want = max(1, int(round(wave.shape[-1] * float(rate) / float(src))))
            # waveform 是 [1,C,L]，interpolate 按 (N,C,L) 处理就行
            wave = F.interpolate(wave, size=want, mode="linear", align_corners=False)
        waves.append(wave)
    return {"waveform": torch.cat(waves, dim=-1), "sample_rate": rate}


# ---------------------------------------------------------------- 分段表


def build_segments(duration, start_sec, end_sec, seg_seconds):
    """
    按固定秒数等长切段。

    @returns {list} `[{"start": float, "end": float, "prompt": ""}]`
    """
    start = max(0.0, min(float(duration) - 1.0 / FPS, float(start_sec or 0.0)))
    end = float(end_sec or 0.0)
    if end <= 0:
        end = float(duration)
    end = max(start + 1.0 / FPS, min(float(duration), end))

    seg_seconds = max(SEG_MIN_SECONDS, min(SEG_MAX_SECONDS, float(seg_seconds or 5.0)))
    segments = []
    t = start
    while t < end - 1e-6:
        e = min(end, t + seg_seconds)
        segments.append({"start": t, "end": e, "prompt": ""})
        t = e

    # 最后一段太短（不足 0.3 秒）并进上一段：少于 5 帧 Ref2VA 会直接报错
    if len(segments) >= 2 and (segments[-1]["end"] - segments[-1]["start"]) < 0.3:
        segments[-2]["end"] = segments[-1]["end"]
        segments.pop()
    return segments


# ---------------------------------------------------------------- 节点


def _clip_seconds(path, fallback=0.0):
    """读片段时长；读不出来退回 fallback（多半是文件刚被移走）。"""
    try:
        return max(0.0, float(probe_video(path)["duration"]))
    except Exception:  # noqa: BLE001
        return float(fallback or 0.0)


def clamp_segments(segments, duration, master_path=""):
    """
    把段夹进「它自己那条片」的时长里，丢掉碎段。

    · 有 `video` 的段：片段自己的时长说了算，起点/终点都是**片段内时间**；
      没写终点就按整条片段算。
    · 没 `video` 的段：还是按母片时长夹。

    多片段模式**不按 start 排序**：每段起点都是 0，排序会把导入顺序打乱，
    而导入顺序就是片段顺序。
    """
    out = []
    for seg in segments or []:
        own = str(seg.get("video") or "").strip()
        clip = resolve_audio_path(own) if own else ""
        limit = _clip_seconds(clip) if clip else float(duration or 0.0)
        if limit <= 0:
            continue
        try:
            start = float(seg.get("start") or 0.0)
            end = float(seg.get("end") or 0.0)
        except (TypeError, ValueError):
            continue
        if clip and end <= start:
            start, end = 0.0, limit
        start = max(0.0, min(limit, start))
        end = max(0.0, min(limit, end))
        if end - start <= 1.0 / FPS:
            continue
        out.append({
            "start": start,
            "end": end,
            "prompt": str(seg.get("prompt") or "").strip(),
            "images": list(seg.get("images") or [])[:MAX_REFS],
            "strict_refs": bool(seg.get("strict_refs") or seg.get("refs_strict") or seg.get("strict")),
            "video": clip,
            "name": str(seg.get("name") or "").strip(),
        })

    if not any(seg["video"] for seg in out):
        out.sort(key=lambda s: (s["start"], s["end"]))
    return out


def fallback_segments(duration, seconds=5.0):
    """没有分段数据时（比如第一次加载），按 5 秒等分，保证节点能跑。"""
    raw = build_segments(duration, 0.0, 0.0, seconds)
    for seg in raw:
        seg.setdefault("prompt", "")
        seg.setdefault("images", [])
        seg.setdefault("video", "")
        seg.setdefault("name", "")
    return raw


def segments_from_clips(raw):
    """
    从「分段视频数据」重建分段：一个片段一段、整条片段。

    这是兜底：面板没写成功 `分段数据`（或者老工作流只有片段列表）时，
    只要片段列表在，节点照样能按段跑。
    """
    data = {}
    try:
        data = json.loads(str(raw or "").strip() or "{}")
    except Exception:  # noqa: BLE001
        data = {}
    videos = data.get("videos") if isinstance(data, dict) else data
    if not isinstance(videos, (list, tuple)):
        return []

    out = []
    for item in videos:
        if isinstance(item, dict):
            path = resolve_audio_path(item.get("path") or item.get("file") or "")
            name = str(item.get("name") or "").strip() or os.path.basename(path)
            seconds = item.get("duration")
        else:
            path = resolve_audio_path(item)
            name = os.path.basename(path)
            seconds = None
        if not path:
            continue
        length = _clip_seconds(path, seconds if seconds else 0.0)
        if length <= 0:
            continue
        out.append({
            "start": 0.0,
            "end": length,
            "prompt": "",
            "images": [],
            "video": path,
            "name": name,
        })
    return out


class DogkingVideoSplit:
    """
    参考视频人物替换：面板里载入视频、拖切点、逐段写提示词/换参考图，
    节点按段吐出 Ref2VA 的参考视频帧、参考音频、6 张参考图和帧数账本。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "视频路径": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "母片绝对路径，或放进 ComfyUI/input 后填文件名；只用「导入分段视频」时不填也行",
                }),
                "输出模式": (MODES, {
                    "default": MODE_SEQUENCE,
                    "tooltip": "单段 = 只出「当前段」；顺序 = 每次出下一段，跑完自动归零（改切点会重置）",
                }),
                "自动连续": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "顺序模式下每跑完一段自动排下一段，直到全部跑完；"
                               "面板上「↺ 回到第 1 段」「跳到」控制从哪段开始",
                }),
                "当前段": ("INT", {
                    "default": 1, "min": 1, "max": 999, "step": 1,
                    "tooltip": "单段模式下生效；顺序模式忽略它",
                }),
                "续接开关": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "打开 = 使用上一段末帧续接；关闭时「续接帧数」会隐藏，联动判断输出 False",
                }),
                "续接帧数": ("INT", {
                    "default": 5, "min": 0, "max": 96, "step": 1,
                    "tooltip": "段间重叠帧数（24fps）。自动对齐到 17k+5（5 / 22 / 39…）。0 = 不续接",
                }),
                "比例": (RATIO_NAMES, {
                    "default": DEFAULT_RATIO,
                    "tooltip": "生成画布比例；切换后「二采MP挡位」只保留该倍率与比例下的搭配",
                }),
                "放大倍率": (SCALE_LABELS, {
                    "default": DEFAULT_SCALE,
                    "tooltip": "1.5× 或 2×；二采宽高 = 一采宽高 × 倍率，宽高均为 32 的倍数",
                }),
                "二采MP挡位": (ALL_TIER_LABELS, {
                    "default": DEFAULT_TIER,
                    "tooltip": "按当前倍率与比例过滤后的二采像素挡位；档位包含一采 / 二采实际宽高",
                }),
                # 下面四个由面板写入，节点上不显示
                "分段数据": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "内部字段：面板写的切点/每段提示词/每段参考图",
                }),
                "参考图数据": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "内部字段：{short:1024, images:[路径…]}",
                }),
                "全局提示词": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "内部字段：面板里的全局提示词，某段自己写了就用段内的",
                }),
                "分段视频数据": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "内部字段：面板「导入分段视频」拿到的片段列表（{videos:[…]}）",
                }),
                "参考短边": ("INT", {
                    "default": REF_SHORT_DEFAULT, "min": 0, "max": 8192, "step": 32,
                    "tooltip": "参考图（图1~图6）的短边像素：短边缩到这个值、长边等比；0 = 原图。默认 960",
                }),
                "参考视频像素": ("FLOAT", {
                    "default": 0.0, "min": 0.0, "max": 16.0, "step": 0.01, "round": 0.01,
                    "tooltip": "参考视频帧解码的目标像素（百万），独立于一采画布；"
                               "0 = 跟随当前一采尺寸，不额外限制。宽高按 32 对齐",
                }),
            },
            "hidden": {"unique_id": "UNIQUE_ID"},
        }

    RETURN_TYPES = (
        "AUDIO", "STRING", "INT", "INT", "FLOAT", "AUDIO",
        "INT", "INT", "INT", "FLOAT", "INT", "IMAGE",
    ) + ("INT", "INT", "FLOAT", "BOOLEAN") + ("IMAGE",) * MAX_REFS + ("FLOAT",)
    RETURN_NAMES = (
        "音频", "提示词", "段序号", "段数", "本段时长", "选区音频",
        "生成长度", "有效帧数", "裁剪起点", "音频起点", "续接帧数", "参考视频帧",
        "一采宽", "一采高", "二采像素", "联动判断",
    ) + tuple("图%d" % (i + 1) for i in range(MAX_REFS)) + ("放大倍率",)
    FUNCTION = "split"
    CATEGORY = "dogking-tools"
    DESCRIPTION = (
        "参考视频人物替换：面板内完成载入视频、拖切点、逐段配提示词和最多 6 张参考图；"
        "也支持「导入分段视频」（一堆切好的片段，一段一个文件）+「导入分段提示词」"
        "（按片段名自动挂上提示词和参考图）；"
        "节点按段吐出参考视频帧/参考音频/6 个图片口和帧数账本，"
        "分辨率采用与数字人节点一致的「比例 + 放大倍率 + 二采MP挡位」快速选择器（宽高固定 32 对齐）；"
        "「参考视频像素」单独限制参考视频帧的解码尺寸（0 = 跟随一采）；"
        "「参考短边」（默认 960）控制图1~图6 的短边；顺序模式支持自动连续（每跑完一段自动排下一段）；"
        "「续接开关」联动上一段末帧节点，「二采像素」输出口透传当前挡位对应的二采目标像素数，"
        "末尾「放大倍率」输出口透传当前选择的倍率浮点数（2.0 / 1.5）。"
    )

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        # 顺序模式的游标是外部状态，输入没变也必须重新执行
        return float("nan")

    def split(self, 视频路径, 输出模式, 自动连续, 当前段, 续接开关, 续接帧数,
              比例=DEFAULT_RATIO, 放大倍率=DEFAULT_SCALE, 二采MP挡位=DEFAULT_TIER,
              分段数据="", 参考图数据="", 全局提示词="",
              分段视频数据="", 参考短边=REF_SHORT_DEFAULT, 参考视频像素=0.0,
              unique_id=None):
        key = str(unique_id or "0")

        master = resolve_audio_path(视频路径)
        master_info = None
        if master:
            try:
                master_info = probe_video(master)
            except Exception as e:  # noqa: BLE001
                print("[dogking-tools] 参考视频分段：母片读不出来，改用片段列表（%s）" % e)
                master = ""
        master_seconds = float(master_info["duration"]) if master_info else 0.0

        # 分段表三种来源，依次兜底：面板写的分段数据 → 片段列表 → 母片 5 秒等分
        segments = clamp_segments(
            parse_segments(分段数据, keep_video=True), master_seconds, master
        )
        if not segments:
            segments = segments_from_clips(分段视频数据)
        if not segments and master_seconds > 0:
            segments = fallback_segments(master_seconds, 5.0)
        if not segments:
            raise ValueError(
                "没有视频：点面板上的「选择视频」或「导入分段视频」，"
                "或把视频放进 ComfyUI/input 后填文件名"
            )
        total = len(segments)

        # 画布按母片算；只有片段时按第一段片段算
        ref_path = master or segments[0]["video"]
        ref_info = master_info
        if ref_info is None:
            try:
                ref_info = probe_video(ref_path)
            except Exception as e:  # noqa: BLE001
                raise ValueError("这一段没有可读的视频文件：%s" % e)
        res_row = resolve_resolution(放大倍率, 比例, 二采MP挡位)
        one_w = int(res_row["one_w"])
        one_h = int(res_row["one_h"])
        two_w = int(res_row["two_w"])
        two_h = int(res_row["two_h"])
        one_mp = res_row["one_pixels"] / 1_000_000.0
        two_mp_value = res_row["two_pixels"] / 1_000_000.0
        ratio_note = res_row["ratio"]
        scale_note = res_row["scale"]
        tier_note = res_row["tier"]
        # 参考视频解码尺寸独立于一采画布：0 = 跟随一采（直接用当前挡位一采尺寸）
        try:
            ref_mp = float(参考视频像素 or 0.0)
        except (TypeError, ValueError):
            ref_mp = 0.0
        follows_one = ref_mp <= 0
        if follows_one:
            ref_w, ref_h = one_w, one_h
        else:
            ref_w, ref_h = _size_by_megapixels(one_w, one_h, ref_mp)

        if 输出模式 == MODE_SINGLE:
            index = max(1, min(int(当前段), total)) - 1
            out_total = 1
            more = False
        else:
            # 和音频分段共用 state.json；key 带视频文件名，换项目不会串进度
            index, more = DogkingAudioSplit._next_index(
                [project_key(key, ref_path), key], segments, total
            )
            out_total = total

        segment = segments[index]
        seg_path = segment["video"] or master
        if not seg_path:
            raise ValueError("第 %d 段没有视频文件" % (index + 1))
        seg_info = probe_video(seg_path)

        switch_on = bool(续接开关)
        overlap = align_guide_frames(续接帧数) if switch_on else 0
        has_prev = bool(switch_on and index > 0 and out_total != 1)
        lead = (overlap / float(FPS)) if has_prev else 0.0

        duration = max(0.0, float(segment["end"]) - float(segment["start"]))
        gen_length, valid_frames, crop_start, audio_start = segment_frame_plan(
            duration, overlap, has_prev
        )
        if valid_frames < 5:
            raise ValueError(
                "第 %d 段只有 %.2f 秒（%d 帧），Ref2VA 至少要 5 帧；把这段拉长一点"
                % (index + 1, duration, valid_frames)
            )

        # 参考视频：正常情况下从「本段起点 - 引导帧」开始取，和音轨的 lead 完全对齐。
        # 分段视频模式的片段起点是 0，文件里没有前置帧 —— 从上一段片段的尾部借。
        pre_need, decode_start, decode_count = frame_source_plan(
            segment["start"], overlap, has_prev, gen_length
        )
        frames = None
        if pre_need > 0:
            prev = segments[index - 1]
            prev_path = prev["video"] or master
            pre = tail_frames(prev_path, float(prev["end"]), pre_need, (ref_w, ref_h))
            if pre is not None:
                cur = decode_frames(seg_path, decode_start, decode_count, (ref_w, ref_h))
                frames = torch.cat([pre, cur], dim=0)
        if frames is None:
            frames = decode_frames(seg_path, decode_start, gen_length, (ref_w, ref_h))
        if frames.shape[0] > gen_length:
            frames = frames[:gen_length]
        elif frames.shape[0] < gen_length:
            pad = frames[-1:].repeat(gen_length - frames.shape[0], 1, 1, 1)
            frames = torch.cat([frames, pad], dim=0)

        # 音轨同理：借了前置画面就要借对应的前置声音，否则引导段音画不同步
        clip_audio = load_audio(seg_path, seg_info)
        segment_audio = None
        if pre_need > 0:
            prev = segments[index - 1]
            prev_path = prev["video"] or master
            try:
                prev_info = probe_video(prev_path)
                prev_audio = slice_audio(
                    load_audio(prev_path, prev_info),
                    max(0.0, float(prev["end"]) - pre_need / float(FPS)),
                    float(prev["end"]),
                )
                cur_audio = slice_audio(clip_audio, 0.0, decode_count / float(FPS))
                segment_audio = concat_audio_parts([prev_audio, cur_audio])
            except Exception as e:  # noqa: BLE001
                print("[dogking-tools] 参考视频分段：前置音频借不到，改用本片段音轨（%s）" % e)
        if segment_audio is None:
            segment_audio = slice_audio(clip_audio, decode_start, decode_start + gen_length / float(FPS))
        segment_audio = fit_audio(segment_audio, gen_length / float(FPS))

        # 选区音频 = 所有段合起来那一截，给「分段视频合并」最后压成片用。
        # 分段视频模式每段来自不同文件，得逐段切片再拼。
        parts = []
        for seg in segments:
            clip = seg["video"] or master
            if not clip:
                continue
            try:
                parts.append(
                    slice_audio(load_audio(clip, probe_video(clip)), seg["start"], seg["end"])
                )
            except Exception as e:  # noqa: BLE001
                print("[dogking-tools] 参考视频分段：第 %.2f 秒那段音频切不出来（%s）" % (seg["start"], e))
        full_audio = concat_audio_parts(parts) or load_audio(seg_path, seg_info)

        prompt = resolve_prompt(segment, 全局提示词)
        try:
            short_edge = max(0, min(int(参考短边), 8192))
        except (TypeError, ValueError):
            short_edge = REF_SHORT_DEFAULT
        ref_outs, ref_note, _ref_sizes = build_reference_outputs(
            segment, 参考图数据, short_override=short_edge
        )

        # 自动连续：告诉前端还要不要排下一段（和音频分段同一个机制，事件名不同）
        auto_next = 自动连续
        if isinstance(auto_next, str):
            auto_next = auto_next.strip().lower() not in ("", "false", "0", "off", "no")
        sig = execution_signature(master or segments[0].get("video") or "", segments)
        try:
            from server import PromptServer

            PromptServer.instance.send_sync(EVENT_VIDEO_NEXT, {
                "node": key,
                "index": index + 1,
                "total": total,
                "should_continue": bool(more and auto_next),
            })
        except Exception:  # noqa: BLE001
            pass

        clip_note = ""
        if segment["video"]:
            clip_note = " · 片段 %s" % (os.path.basename(segment["video"]) or segment.get("name") or "")

        status = "第 %d/%d 段（%.2f–%.2f 秒）%s%s%s · 参考视频 %d 帧 / 生成 %d 帧 / 留 %d 帧 · 分辨率 %s · 倍率 %s · 挡位 %s · 一采 %d×%d（%.3fM）· 二采 %d×%d（%.3fM）· 参考视频像素 %.2fM%s · 参考视频 %d×%d · 参考短边 %d%s" % (
            index + 1, total, segment["start"], segment["end"],
            clip_note,
            " · 本段独立提示词" if segment.get("prompt") else "",
            (" · 续接 %d 帧" % overlap) if has_prev else "",
            int(frames.shape[0]), gen_length, valid_frames,
            ratio_note, scale_note, tier_note,
            one_w, one_h, one_mp, two_w, two_h, two_mp_value,
            ref_mp, "（跟随一采）" if follows_one else "", ref_w, ref_h, short_edge,
            " · 续接关闭" if not switch_on else "",
        )
        if 输出模式 != MODE_SINGLE:
            status += " · 自动连续 %s" % ("开" if auto_next else "关")
        status += ref_note
        print("[dogking-tools] 参考视频分段：%s" % status)

        return {
            "ui": {
                "dogking_status": [status],
                "dogking_index": [index + 1],
                # 项目指纹：前端自动连续排队前比对它，界面换过项目/重新分段就不排
                "dogking_sig": [sig],
            },
            "result": (
                segment_audio, prompt, index + 1, out_total, duration, full_audio,
                gen_length, valid_frames, crop_start, audio_start, overlap, frames,
                one_w, one_h, two_mp_value,
                # 联动判断只反映「续接开关」本身：这里不能带上 has_prev，
                # 否则第 1 段永远输出 False，上一段末帧节点会把"没有上一段"
                # 误报成"续接开关关闭"。有没有上一段交给那个节点按段号自己判断。
                bool(switch_on),
            ) + tuple(ref_outs) + (float(res_row["scale_value"]),),
        }


NODE_CLASS_MAPPINGS = {
    "DogkingVideoSplit": DogkingVideoSplit,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "DogkingVideoSplit": "H3 参考视频人物替换（dogking-tools）",
}
