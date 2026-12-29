"""
dogking-tools —— H3 全能参考聚合

把「海螺 H3 二采流-全能参考生视频」工作流里散落在画布上的参数节点和素材节点
收进一个节点：

    一采分辨率选择 (ResolutionSelector)   ┐
    二采放大像素 + 两条数学表达式          │
    限制参考图短边 (PrimitiveInt)          ├─►  生成参数
    视频时长 + 帧数对齐公式                │
    输入提示词 (PrimitiveStringMultiline)  ┘
    参考图 1~9：加载图像 + ResizeImagesByShorterEdge ┐
    参考音频 1~3：加载音频                          ├─►  参考素材（每个槽位独立开关）
    参考视频：Load Video (Upload)                   ┘

节点接口（干净的两段式）：
    H3 全能参考聚合（DogkingH3RefHub）     —— 无输入口，只有 1 个「参考包」输出口
    H3 输出聚合（DogkingH3RefHubOut）       —— 1 个「参考包」输入口，展开成 24 路输出：
        提示词 / 一采宽 / 一采高 / 二采宽 / 二采高 / 帧数
        参考图1~9（IMAGE）/ 参考音频1~3（AUDIO）/ 参考视频（IMAGE）/ 视频音频（AUDIO）
        参考视频（带音频）（VIDEO，画面 + 音轨打包，可直接接 SaveVideo 等 VIDEO 节点）
        续接帧（IMAGE，续接视频末尾 5/22/39 帧）/ 续接帧数（INT）/ 是否要续接（BOOLEAN）
    把前 20 路输出直接连到 `MiniMaxH3ReferenceToVideo` 的输入即可，
    「续接帧」可接 `MiniMaxH3AddGuide.image`，「续接帧数 / 是否要续接」用于下游联动。

几条硬约定
--------------------------------------------------------------------------
1. **一采 / 二采宽高** 复用数字人节点同一张 `resolution_presets.py` 搭配表：
   先选比例，再选放大倍率（2× / 1.5×），最后选二采 MP 挡位；一采、二采宽高均为 32 的倍数。
   `compute_first_pass` / `compute_second_pass` 保留给旧公式参考，节点执行走共享挡位表。
3. **帧数** 和原工作流公式完全一致：max(5, round(秒 * 24)) 再抬到 17k+5。
4. **参考图短边**：短边缩到指定像素、长边等比，**会放大也会缩小**（和已弃用的
   `ResizeImagesByShorterEdge` 行为一致，只换插值实现）；0 = 不限制。
5. **独立开关**：每个槽位（9 图 / 3 音频 / 1 视频）都有自己的启用开关。
   关掉 → 对应输出 None（下游 `MiniMaxH3ReferenceToVideo` 会跳过 None，
   不会多出参考位）。没开、没路径 → None。
6. **素材只从面板选**：聚合节点不开放外部输入口，避免端口错位、线接错；
   所有素材都在面板的槽位里选本机文件，每个槽位独立启用。
7. **参考视频解码**：按 24fps 取整段（对齐到 17k+5，最多 15.08s），解码尺寸
   直接取 `MiniMaxH3ReferenceToVideo` 内部 `adapt_canvas` 后的目标尺寸，
   不把 4K 原片整个塞进内存；没音轨的视频「视频音频」吐 None，不塞静音轨。
"""

import hashlib
import json
import math
import os
from fractions import Fraction

try:  # 作为包被 ComfyUI 导入
    from .audio_split import (
        FPS,
        REF_MAX_SIDE,
        load_reference_image,
        load_waveform,
        resolve_audio_path,
        resolve_image_path,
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
    from .video_split import decode_frames, probe_video, tail_frames
except ImportError:  # 独立测试环境（按文件路径加载，没有包上下文）
    import sys

    _plugin_dir = os.path.dirname(os.path.abspath(__file__))
    if _plugin_dir not in sys.path:
        sys.path.insert(0, _plugin_dir)
    from audio_split import (
        FPS,
        REF_MAX_SIDE,
        load_reference_image,
        load_waveform,
        resolve_audio_path,
        resolve_image_path,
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
    from video_split import decode_frames, probe_video, tail_frames


MAX_IMAGES = 9
MAX_AUDIOS = 3

# 一采分辨率选择：选项顺序和官方 ResolutionSelector 一致，标签保持纯比例写法。
ASPECT_ORDER = ("1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9")
# 和官方 nodes_resolution.ASPECT_RATIOS 同一张表（注意：官方 1 MP 按 1024*1024 算，
# 二采公式按 1,000,000 算 —— 两套单位是原工作流就有的，别擅自统一）。
ASPECT_RATIOS = {
    "1:1": (1, 1),
    "2:3": (2, 3),
    "3:2": (3, 2),
    "3:4": (3, 4),
    "4:3": (4, 3),
    "9:16": (9, 16),
    "16:9": (16, 9),
    "21:9": (21, 9),
}

ALIGN_STEP = 32
DEFAULT_ASPECT = "16:9"
DEFAULT_ONE_MP = 0.6
DEFAULT_MULTIPLE = 32
DEFAULT_TWO_MP = 1.3
DEFAULT_SHORT_EDGE = 928
DEFAULT_SECONDS = 10.0
# 续接视频末尾取帧数：H3 引导片段只认 17k+5，面板提供 5 / 22 / 39 三档。
CONTINUE_FRAME_OPTIONS = (5, 22, 39)
DEFAULT_CONTINUE_FRAMES = 5

# MiniMax H3 参考视频：2~15 秒、24fps、帧数 17k+5；最大一档 17*21+5 = 362 帧。
REF_VIDEO_MAX_FRAMES = 362
REF_VIDEO_MIN_FRAMES = 5

# MiniMaxH3ReferenceToVideo 内部 adapt_canvas 的常量（照抄，别改）
CANVAS_MULTIPLE = 32
BASE_SHORT_EDGE = 768
MAX_PIXELS = 768 * 1344

WIDGET_NAMES = (
    "提示词", "比例", "放大倍率", "二采MP挡位",
    "参考短边", "视频时长", "配置数据",
)

_TRUE_TEXT = ("1", "true", "yes", "on", "开", "启用", "是")
_FALSE_TEXT = ("0", "false", "no", "off", "关", "停用", "否")


# ---------------------------------------------------------------- 参数公式

def compute_first_pass(aspect_ratio, megapixels, multiple=DEFAULT_MULTIPLE):
    """
    一采宽高：和官方 `ResolutionSelector` 一模一样的算式与取整。

    total = megapixels * 1024 * 1024；scale = sqrt(total / (w_ratio * h_ratio))；
    宽高各自 round(x / multiple) * multiple（round 是 Python 的银行家舍入，
    官方也是它，保持一致）。
    """
    ratio = str(aspect_ratio or DEFAULT_ASPECT).strip()
    w_ratio, h_ratio = ASPECT_RATIOS.get(ratio, ASPECT_RATIOS[DEFAULT_ASPECT])
    try:
        mp = float(megapixels)
    except (TypeError, ValueError):
        mp = DEFAULT_ONE_MP
    mp = max(0.01, min(mp, 64.0))
    try:
        step = int(multiple)
    except (TypeError, ValueError):
        step = DEFAULT_MULTIPLE
    step = max(1, min(step, 512))

    total_pixels = mp * 1024 * 1024
    scale = math.sqrt(total_pixels / (w_ratio * h_ratio))
    width = round(w_ratio * scale / step) * step
    height = round(h_ratio * scale / step) * step
    return int(max(step, width)), int(max(step, height))


def compute_second_pass(one_w, one_h, megapixels, step=ALIGN_STEP):
    """
    二采目标宽高：原工作流两条 ComfyMathExpression，原样搬过来。

        W2 = ceil( sqrt(c*1000000 * a / b) / 32 ) * 32
        H2 = ceil( ( W2 * b / a ) / 32 ) * 32

    a / b = 一采宽 / 一采高，c = 二采像素（百万）。c <= 0 → 不放大，沿用一采宽高。
    """
    a = int(one_w or 0)
    b = int(one_h or 0)
    if a <= 0 or b <= 0:
        raise ValueError("一采宽高必须是正数，当前 %sx%s" % (one_w, one_h))
    try:
        c = float(megapixels)
    except (TypeError, ValueError):
        c = 0.0
    if c <= 0:
        return a, b
    step = max(1, int(step))
    w = math.ceil(math.sqrt(c * 1_000_000 * a / b) / step) * step
    h = math.ceil((w * b / a) / step) * step
    return int(w), int(h)


def compute_length(seconds):
    """
    视频时长（秒）→ H3 帧数：max(5, round(秒*24))，再向上抬到 17k+5。

    和原工作流 `max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17` 一致；
    上限 3600 对应 `MiniMaxH3ReferenceToVideo` 的 length 上限。
    """
    try:
        sec = float(seconds)
    except (TypeError, ValueError):
        sec = DEFAULT_SECONDS
    raw = max(5, int(round(sec * FPS)))
    length = raw + (5 - (raw % 17)) % 17
    return int(max(5, min(length, 3600)))


# ---------------------------------------------------------------- 素材配置

def _as_bool(value, default=True):
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value).strip().lower()
    if text in _TRUE_TEXT:
        return True
    if text in _FALSE_TEXT:
        return False
    return default


def _norm_slot(item):
    """一张槽位配置 → {"path": str, "on": bool}。兼容纯字符串写法。
    空槽（没有 path）一律视为关闭，避免界面开关是灰关但状态文字显示「开」。"""
    if isinstance(item, dict):
        path = str(item.get("path") or "").strip()
        return {"path": path, "on": _as_bool(item.get("on"), True) if path else False}
    if isinstance(item, str):
        path = item.strip()
        return {"path": path, "on": bool(path)}
    return {"path": "", "on": False}


def normalize_continue_frames(value):
    """续接帧数只允许 5 / 22 / 39；畸形/旧值回退 5，其余落到最近一档（向下取档，不越界）。"""
    try:
        n = int(round(float(value)))
    except (TypeError, ValueError):
        return DEFAULT_CONTINUE_FRAMES
    if n <= CONTINUE_FRAME_OPTIONS[0]:
        return CONTINUE_FRAME_OPTIONS[0]
    best = CONTINUE_FRAME_OPTIONS[0]
    for opt in CONTINUE_FRAME_OPTIONS:
        if opt <= n:
            best = opt
    return best


def _norm_continuation(item, frames=None):
    """续接视频槽位配置 → {"path": str, "on": bool, "frames": 5|22|39}。"""
    if isinstance(item, dict):
        slot = _norm_slot(item)
        raw_frames = item.get("frames", frames)
    elif isinstance(item, str):
        slot = _norm_slot(item)
        raw_frames = frames
    else:
        slot = {"path": "", "on": False}
        raw_frames = frames
    slot["frames"] = normalize_continue_frames(
        DEFAULT_CONTINUE_FRAMES if raw_frames is None else raw_frames
    )
    return slot


def parse_hub_config(raw):
    """
    解析隐藏 widget `配置数据`。任何畸形输入都退化成「全部空槽 + 全关」，
    绝不抛异常 —— 老工作流没这个字段时节点必须照常能开。

    存储格式：
        {"images": [{"path": "...", "on": true}, ... 9],
         "audios": [{"path": "...", "on": true}, ... 3],
         "video": {"path": "...", "on": true},
         "continuation": {"path": "...", "on": true, "frames": 5}}
    空槽（path 为空）一律规范成 on=false；老工作流没有 continuation 字段时按「空槽、关、5 帧」处理。
    """
    data = {}
    if isinstance(raw, dict):
        data = raw
    elif isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except Exception:  # noqa: BLE001
            parsed = {}
        if isinstance(parsed, dict):
            data = parsed

    images = data.get("images") if isinstance(data.get("images"), list) else []
    audios = data.get("audios") if isinstance(data.get("audios"), list) else []
    out_images = [_norm_slot(images[i]) if i < len(images) else {"path": "", "on": False}
                  for i in range(MAX_IMAGES)]
    out_audios = [_norm_slot(audios[i]) if i < len(audios) else {"path": "", "on": False}
                  for i in range(MAX_AUDIOS)]
    return {
        "images": out_images,
        "audios": out_audios,
        "video": _norm_slot(data.get("video")),
        "continuation": _norm_continuation(data.get("continuation")),
    }


def dump_hub_config(cfg):
    """规范化配置 → 紧凑 JSON（前端和后端用同一份结构）。"""
    cont = cfg.get("continuation") or {"path": "", "on": False, "frames": DEFAULT_CONTINUE_FRAMES}
    return json.dumps({
        "images": [{"path": s["path"], "on": bool(s["on"])} for s in cfg["images"]],
        "audios": [{"path": s["path"], "on": bool(s["on"])} for s in cfg["audios"]],
        "video": {"path": cfg["video"]["path"], "on": bool(cfg["video"]["on"])},
        "continuation": {
            "path": cont["path"],
            "on": bool(cont["on"]),
            "frames": normalize_continue_frames(cont.get("frames")),
        },
    }, ensure_ascii=False, separators=(",", ":"))


# ---------------------------------------------------------------- 图片 / 视频缩放

def resize_image_tensor(image, short_edge):
    """
    外部接进来的 IMAGE（[B,H,W,3] 0~1）按短边缩放：短边 = short_edge，长边等比。

    和 `audio_split.load_reference_image` 同一套规则：不裁切、不补边、放大也做；
    长边超过 REF_MAX_SIDE(4096) 时再压一档防显存爆炸；short_edge<=0 原样返回。
    """
    if image is None:
        return None
    try:
        target = int(short_edge or 0)
    except (TypeError, ValueError):
        target = 0
    if target <= 0:
        return image
    h, w = int(image.shape[1]), int(image.shape[2])
    if w <= 0 or h <= 0:
        return image
    scale = target / float(min(w, h))
    long_side = max(w, h) * scale
    if long_side > REF_MAX_SIDE:
        scale *= REF_MAX_SIDE / float(long_side)
    if abs(scale - 1.0) <= 1e-3:
        return image
    nw = max(1, int(round(w * scale)))
    nh = max(1, int(round(h * scale)))
    import comfy.utils

    samples = image[..., :3].movedim(-1, 1)  # [B,C,H,W]
    samples = comfy.utils.common_upscale(samples, nw, nh, "lanczos", "disabled")
    return samples.movedim(1, -1)


def adapt_canvas(width, height):
    """和 `comfy_extras/nodes_minimax_h3.adapt_canvas` 同一张公式（768 短边 + 面积上限）。"""
    ratio = float(width) / float(height)
    if ratio >= 1.0:
        nom_w, nom_h = BASE_SHORT_EDGE * ratio, BASE_SHORT_EDGE
    else:
        nom_w, nom_h = BASE_SHORT_EDGE, BASE_SHORT_EDGE / ratio
    if nom_w * nom_h > MAX_PIXELS:
        s = math.sqrt(MAX_PIXELS / (nom_w * nom_h))
        nom_w, nom_h = nom_w * s, nom_h * s
    return (max(CANVAS_MULTIPLE, round(nom_w / CANVAS_MULTIPLE) * CANVAS_MULTIPLE),
            max(CANVAS_MULTIPLE, round(nom_h / CANVAS_MULTIPLE) * CANVAS_MULTIPLE))


def reference_video_decode_size(width, height):
    """
    参考视频帧解码尺寸：和 `MiniMaxH3ReferenceToVideo.execute` 内部对 ref_videos
    的处理一致 —— 先按 adapt_canvas 算目标画布；源片比画布还小时只对齐到 32 的倍数，
    不放大。提前按这个尺寸解码，下游拿到的像素和它自己 resize 的结果一样，
    但内存只占最终大小。
    """
    w = max(1, int(width or 0))
    h = max(1, int(height or 0))
    cw, ch = adapt_canvas(w, h)
    if w * h < cw * ch:
        cw = max(CANVAS_MULTIPLE, round(w / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
        ch = max(CANVAS_MULTIPLE, round(h / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
    return int(cw), int(ch)


def ref_video_frame_count(duration):
    """
    参考视频取多少帧：24fps 对齐到 17k+5，向上取整（片尾最多多重复几帧末帧），
    封顶 362 帧（≈15.08 秒，模型支持 2~15s）。
    """
    try:
        dur = float(duration or 0.0)
    except (TypeError, ValueError):
        dur = 0.0
    if dur <= 0:
        return REF_VIDEO_MIN_FRAMES
    n = max(REF_VIDEO_MIN_FRAMES, int(round(dur * FPS)))
    n = min(n, REF_VIDEO_MAX_FRAMES)
    while n % 17 != 5 and n < REF_VIDEO_MAX_FRAMES:
        n += 1
    return int(n)


# ---------------------------------------------------------------- 节点

# 聚合节点 → 输出聚合节点 之间的内部传递类型。两边字符串必须完全一致，
# ComfyUI 才允许连线；实际传的是 Python tuple（20 个值），不会编码成 JSON。
HUB_BUNDLE_TYPE = "DOGKING_H3_HUB"

# 参考包里装 24 个原始值：
#   20 个基础值（参数 + 9 图 + 3 音频 + 参考视频画面 + 参考视频音频）
#   + 3 个续接值（续接帧 IMAGE 或 None + 续接帧数 INT + 是否要续接 BOOLEAN）
#   + 1 个放大倍率透传值（FLOAT：2.0 / 1.5）
BASE_BUNDLE_SIZE = 6 + MAX_IMAGES + MAX_AUDIOS + 2
BUNDLE_SIZE = BASE_BUNDLE_SIZE + 3 + 1

OUTPUT_TYPES = (
    ("STRING", "INT", "INT", "INT", "INT", "INT")
    + ("IMAGE",) * MAX_IMAGES
    + ("AUDIO",) * MAX_AUDIOS
    + ("IMAGE", "AUDIO")
    + ("VIDEO",)
    + ("IMAGE", "INT", "BOOLEAN")
    + ("FLOAT",)
)

OUTPUT_NAMES = (
    ("提示词", "一采宽", "一采高", "二采宽", "二采高", "帧数")
    + tuple("参考图%d" % (i + 1) for i in range(MAX_IMAGES))
    + tuple("参考音频%d" % (i + 1) for i in range(MAX_AUDIOS))
    + ("参考视频", "视频音频", "参考视频（带音频）")
    + ("续接帧", "续接帧数", "是否要续接", "放大倍率")
)

TOTAL_OUTPUTS = len(OUTPUT_NAMES)


def build_video_output(frames, audio=None):
    """
    把参考视频画面张量 + 可选音轨打包成 ComfyUI 原生 VIDEO 对象
    （和 CreateVideo 节点产出物一致，可直接接 SaveVideo / 任何 VIDEO 输入节点）。
    frames 为 None 时返回 None。
    """
    if frames is None:
        return None
    try:
        from comfy_api.latest import InputImpl, Types
    except Exception as e:  # noqa: BLE001
        raise ValueError("当前 ComfyUI 环境无法创建 VIDEO 输出（comfy_api 不可用）：%s" % e)
    if not (isinstance(audio, dict) and audio.get("waveform") is not None):
        audio = None
    return InputImpl.VideoFromComponents(
        Types.VideoComponents(images=frames, audio=audio, frame_rate=Fraction(FPS))
    )


class DogkingH3RefHub:
    """H3 全能参考聚合：面板选素材 + 参数，只吐 1 个「参考包」输出口。"""

    @classmethod
    def INPUT_TYPES(cls):
        # 不开放任何输入口：素材都在面板槽位里选本机文件，避免端口错位与误接线。
        return {
            "required": {
                "提示词": ("STRING", {
                    "default": "",
                    "multiline": True,
                    "dynamicPrompts": False,
                    "tooltip": "直接连到 MiniMaxH3ReferenceToVideo 的 prompt；<Picture i> / <Video k> / <Audio j> 按启用顺序编号",
                }),
                "比例": (RATIO_NAMES, {
                    "default": DEFAULT_RATIO,
                    "tooltip": "一采/二采比例；切换后「二采MP挡位」只保留该倍率与比例下的搭配",
                }),
                "放大倍率": (SCALE_LABELS, {
                    "default": DEFAULT_SCALE,
                    "tooltip": "1.5× 或 2×；二采宽高 = 一采宽高 × 倍率，宽高均为 32 的倍数",
                }),
                "二采MP挡位": (ALL_TIER_LABELS, {
                    "default": DEFAULT_TIER,
                    "tooltip": "按当前倍率与比例过滤后的二采像素挡位；一采/二采精确宽高由共享挡位表给出",
                }),
                "参考短边": ("INT", {
                    "default": DEFAULT_SHORT_EDGE, "min": 0, "max": 8192, "step": 32,
                    "tooltip": "参考图（9 个槽位）短边缩到这个像素、长边等比，会放大也会缩小；0 = 不限制。默认 928",
                }),
                "视频时长": ("FLOAT", {
                    "default": DEFAULT_SECONDS, "min": 0.2, "max": 150.0, "step": 0.05,
                    "tooltip": "生成视频时长（秒）→ 自动换算成 24fps、17k+5 对齐的帧数（如 10 秒 → 243 帧）",
                }),
                # 下面这个由面板写入，节点上不显示
                "配置数据": ("STRING", {
                    "default": "",
                    "multiline": False,
                    "tooltip": "内部字段：面板写的 9 图 / 3 音频 / 参考视频 / 续接视频（路径、启停开关、续接帧数）的 JSON",
                }),
            },
        }

    RETURN_TYPES = (HUB_BUNDLE_TYPE,)
    RETURN_NAMES = ("参考包",)
    FUNCTION = "aggregate"
    CATEGORY = "dogking-tools"
    DESCRIPTION = (
        "H3 全能参考聚合：一采/二采分辨率采用比例 + 放大倍率 + 二采MP挡位快速选择器 + 参考图短边 + 视频时长帧数 + 提示词，"
        "外加 9 个参考图槽位、3 个参考音频槽位、1 个参考视频槽位、1 个续接视频槽位（点槽位选本机文件）。"
        "每个槽位都有独立启用开关（关掉该路输出为 None）；续接视频可设末尾取 5 / 22 / 39 帧并带独立续接开关。"
        "节点本身只有 1 个「参考包」输出口；"
        "把「参考包」接到「H3 输出聚合」节点即可展开成 20 路基础输出 + 1 路带音轨的 VIDEO + "
        "3 路续接输出 + 1 路放大倍率浮点透传，基础输出接 MiniMaxH3ReferenceToVideo，VIDEO 输出可接 SaveVideo 等视频节点。"
    )

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        """
        把配置里的文件 mtime/size 拼进指纹：外面换了同名文件也会重新执行，
        其余情况让 ComfyUI 正常走缓存。
        """
        raw = str(kwargs.get("配置数据") or "")
        parts = [raw]
        try:
            cfg = parse_hub_config(raw)
            paths = [s["path"] for s in cfg["images"]] + [s["path"] for s in cfg["audios"]]
            paths.append(cfg["video"]["path"])
            paths.append(cfg["continuation"]["path"])
            for p in paths:
                if not p:
                    continue
                resolved = resolve_image_path(p) or resolve_audio_path(p)
                if resolved and os.path.isfile(resolved):
                    st = os.stat(resolved)
                    parts.append("%s|%d|%d" % (resolved, st.st_mtime_ns, st.st_size))
                else:
                    parts.append(p + "|missing")
        except Exception:  # noqa: BLE001
            pass
        return hashlib.md5("\n".join(parts).encode("utf-8", "ignore")).hexdigest()

    def aggregate(self, 提示词="", 比例=DEFAULT_RATIO, 放大倍率=DEFAULT_SCALE,
                  二采MP挡位=DEFAULT_TIER, 参考短边=DEFAULT_SHORT_EDGE,
                  视频时长=DEFAULT_SECONDS, 配置数据=""):
        # ---------- 生成参数 ----------
        res_row = resolve_resolution(放大倍率, 比例, 二采MP挡位)
        one_w, one_h = int(res_row["one_w"]), int(res_row["one_h"])
        two_w, two_h = int(res_row["two_w"]), int(res_row["two_h"])
        length = compute_length(视频时长)

        try:
            short_edge = max(0, min(int(参考短边), 8192))
        except (TypeError, ValueError):
            short_edge = DEFAULT_SHORT_EDGE

        cfg = parse_hub_config(配置数据)
        prompt = "" if 提示词 is None else str(提示词)

        # ---------- 参考图 1~9 ----------
        image_outs = []
        enabled_images = 0
        for i in range(MAX_IMAGES):
            slot = cfg["images"][i]
            label = "参考图%d" % (i + 1)
            if not slot["on"] or not slot["path"]:
                image_outs.append(None)
                continue
            tensor, info = load_reference_image(slot["path"], short_edge)
            if tensor is None:
                raise ValueError("%s 读取失败（%s）：%s" % (label, slot["path"], info))
            image_outs.append(tensor)
            enabled_images += 1

        # ---------- 参考音频 1~3 ----------
        audio_outs = []
        enabled_audios = 0
        for i in range(MAX_AUDIOS):
            slot = cfg["audios"][i]
            label = "参考音频%d" % (i + 1)
            if not slot["on"] or not slot["path"]:
                audio_outs.append(None)
                continue
            resolved = resolve_audio_path(slot["path"])
            if not resolved:
                raise ValueError("%s 找不到文件：%s" % (label, slot["path"]))
            try:
                waveform, rate = load_waveform(resolved)
            except Exception as e:  # noqa: BLE001
                raise ValueError("%s 解码失败（%s）：%s" % (label, slot["path"], e))
            audio_outs.append(to_comfy_audio(waveform, rate))
            enabled_audios += 1

        # ---------- 参考视频 ----------
        vcfg = cfg["video"]
        v_frames = None
        v_audio = None
        video_note = "关"
        if vcfg["on"]:
            if vcfg["path"]:
                resolved = resolve_audio_path(vcfg["path"])
                if not resolved:
                    raise ValueError("参考视频找不到文件：%s" % vcfg["path"])
                try:
                    info = probe_video(resolved)
                    tw, th = reference_video_decode_size(info.get("width"), info.get("height"))
                    count = ref_video_frame_count(info.get("duration"))
                    v_frames = decode_frames(resolved, 0.0, count, (tw, th))
                except Exception as e:  # noqa: BLE001
                    raise ValueError("参考视频读取失败（%s）：%s" % (vcfg["path"], e))
                if info.get("has_audio"):
                    try:
                        waveform, rate = load_waveform(resolved)
                        v_audio = to_comfy_audio(waveform, rate)
                    except Exception as e:  # noqa: BLE001
                        print("[dogking-tools] H3 全能参考聚合：参考视频音轨解码失败，视频音频按无音轨处理（%s）" % e)
                video_note = "文件 %d 帧 %d×%d%s" % (
                    int(v_frames.shape[0]), tw, th, " + 音轨" if v_audio is not None else "（无音轨）")
            else:
                video_note = "关（未选素材）"

        # ---------- 续接视频（末尾取 5 / 22 / 39 帧给 AddGuide） ----------
        ccfg = cfg["continuation"]
        cont_frames = None
        cont_count = 0
        cont_will = False
        cont_note = "关"
        if ccfg["on"]:
            if ccfg["path"]:
                resolved = resolve_audio_path(ccfg["path"])
                if not resolved:
                    raise ValueError("续接视频找不到文件：%s" % ccfg["path"])
                count = normalize_continue_frames(ccfg.get("frames"))
                try:
                    info = probe_video(resolved)
                    tw, th = reference_video_decode_size(info.get("width"), info.get("height"))
                    cont_frames = tail_frames(resolved, info.get("duration"), count, (tw, th))
                except Exception as e:  # noqa: BLE001
                    raise ValueError("续接视频读取失败（%s）：%s" % (ccfg["path"], e))
                if cont_frames is None:
                    raise ValueError("续接视频读取失败（%s）：未解到画面帧" % ccfg["path"])
                cont_count = int(count)
                cont_will = True
                cont_note = "末尾 %d 帧 %d×%d" % (cont_count, tw, th)
            else:
                cont_note = "关（未选素材）"

        status = (
            "[dogking-tools] H3 全能参考聚合：一采 %d×%d（%.2fMP）· 二采 %d×%d（%.2fMP）"
            " · 比例 %s · 倍率 %s · 挡位 %s · 帧数 %d（%.2fs）"
            " · 参考短边 %d · 参考图 %d/9 · 参考音频 %d/3 · 参考视频 %s · 续接 %s"
        ) % (
            one_w, one_h, one_w * one_h / 1048576.0,
            two_w, two_h, two_w * two_h / 1000000.0,
            res_row["ratio"], res_row["scale"], res_row["tier"],
            length, length / float(FPS), short_edge,
            enabled_images, enabled_audios, video_note, cont_note,
        )
        print(status)

        payload = (
            (prompt, one_w, one_h, two_w, two_h, length)
            + tuple(image_outs)
            + tuple(audio_outs)
            + (v_frames, v_audio)
            + (cont_frames, cont_count, cont_will)
            + (float(res_row["scale_value"]),)
        )
        # 单输出口：把 24 个值打成内部 tuple 传给 DogkingH3RefHubOut。
        return {"ui": {"dk_hub_status": [status]}, "result": (payload,)}


class DogkingH3RefHubOut:
    """H3 输出聚合：1 个「参考包」输入，展开成 20 路基础输出 + 1 路带音轨 VIDEO + 3 路续接输出。"""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "参考包": (HUB_BUNDLE_TYPE, {
                    "tooltip": "连接 H3 全能参考聚合 的唯一输出口；这个节点负责把参考包拆成 25 路输出（含带音轨 VIDEO、续接输出与放大倍率）",
                }),
            },
        }

    RETURN_TYPES = OUTPUT_TYPES
    RETURN_NAMES = OUTPUT_NAMES
    FUNCTION = "split"
    CATEGORY = "dogking-tools"
    DESCRIPTION = (
        "H3 输出聚合：接「H3 全能参考聚合」的单个「参考包」输出口，把 提示词 / 一采宽高 / 二采宽高 / 帧数 / "
        "参考图1~9 / 参考音频1~3 / 参考视频 / 视频音频 全部拆出来，直接接 MiniMaxH3ReferenceToVideo；"
        "另给 1 路「参考视频（带音频）」VIDEO 输出（画面 + 音轨打包，可接 SaveVideo 或任意 VIDEO 输入节点），"
        "以及「续接帧」IMAGE（续接视频末尾 5/22/39 帧，可接 MiniMaxH3AddGuide.image）、"
        "「续接帧数」INT（续接关闭或未选素材时为 0）、「是否要续接」BOOLEAN（续接开关开且已选续接视频时为 True）、"
        "以及末尾「放大倍率」FLOAT（透传当前倍率数值 2.0 / 1.5，可直接接 Scale 输入）。"
    )

    def split(self, 参考包=None):
        if isinstance(参考包, dict) and "outputs" in 参考包:
            参考包 = 参考包["outputs"]
        if not isinstance(参考包, (tuple, list)):
            raise ValueError(
                "H3 输出聚合 的「参考包」输入不是 H3 全能参考聚合 的输出：%r" % (type(参考包).__name__,)
            )
        values = tuple(参考包)
        if len(values) != BUNDLE_SIZE:
            raise ValueError(
                "H3 输出聚合 收到 %d 个值，预期 %d 个（请连接 H3 全能参考聚合 的「参考包」输出口）"
                % (len(values), BUNDLE_SIZE)
            )
        base_values = values[:BASE_BUNDLE_SIZE]
        cont_values = values[BASE_BUNDLE_SIZE:BASE_BUNDLE_SIZE + 3]
        scale_value = values[-1]
        video_obj = build_video_output(base_values[-2], base_values[-1])
        return base_values + (video_obj,) + cont_values + (scale_value,)


NODE_CLASS_MAPPINGS = {
    "DogkingH3RefHub": DogkingH3RefHub,
    "DogkingH3RefHubOut": DogkingH3RefHubOut,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "DogkingH3RefHub": "H3 全能参考聚合（dogking-tools）",
    "DogkingH3RefHubOut": "H3 输出聚合（dogking-tools）",
}