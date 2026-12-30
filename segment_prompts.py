# -*- coding: utf-8 -*-
"""分段提示词文件：把「每段提示词 + 每段自己的参考图」读成节点能直接吃的分段表。

和「参考视频人物替换（视频分段）」面板配合
--------------------------------------------------------------------------
出提示词时顺手落一个 `.json`，面板「导入分段提示词」读它，按片段文件名
（或段序号）自动把提示词、参考图挂到对应段上，不用再一段一段手敲。

参考图**逐段独立**：每段写自己的 `refs.images`，数量和顺序可以不一样；
图片可以直接 base64 内嵌在 json 里（`data` 或 `data:` URI），解码后落到
插件 `embedded_refs/` 缓存，按内容哈希去重，重启后仍然读得到。

文件格式（`dogking-seg-prompts`）
--------------------------------------------------------------------------
```json
{
  "format": "dogking-seg-prompts",
  "version": 1,
  "video": "H:/片源/母片.mp4",
  "fps": 24,
  "refs": {"short": 960},
  "segments": [
    {"index": 1, "name": "seg_001", "start": 0, "end": 3.81,
     "video": "seg_001.mp4", "prompt": "……",
     "refs": {"images": [
       {"slot": 1, "name": "粉发少女", "file": "ref_01.png"},
       {"slot": 2, "name": "银发少女", "data": "<base64>", "mime": "image/jpeg"}
     ]}},
    {"index": 2, "name": "seg_002", "start": 0, "end": 6.19,
     "video": "seg_002.mp4", "prompt": "……", "refs": {"images": []}}
  ]
}
```

字段约定
--------------------------------------------------------------------------
- `segments`：唯一必填。也可以直接给数组，或给面板那种 `{"segments":[...]}`。
- `start` / `end`：单母片模式 = 片内时间码；分段视频模式 = 片段内时间（通常 0 到片段时长）。
  没写 `end` 时用 `duration`；`duration` 也没有就按顺序累加。
- `video`：片段文件名或路径。写绝对路径能直接命中；只写文件名按段名匹配；
  没写就按 `index` 顺序对片段列表。
- `refs`：这一段用到的图片槽位（1~6），和提示词里的 `<Picture N>` 同一个编号。
  **从 1 开始连续时才生成段内覆盖图**（`[1]` / `[1,2]`）；槽位跳号（`[2,3]`）
  会被丢弃并给警告 —— 节点的 6 个图片口是位置口，槽位必须从 1 排。
- `refs.images[].file` / `.path`：参考图文件。能找到就返回绝对路径，
  找不到只留文件名，交给前端按名字匹配已经载入的图。

为什么解析放后端
--------------------------------------------------------------------------
1. 相对路径要按「提示词文件所在目录」解析（参考图常常和 json 放同一个文件夹）。
2. 前端拿不到本机文件是否存在的判断，只有后端 `os.path.isfile` 才准。
3. 纯 Python（不碰 torch / av），能单独跑测试。
"""

import base64
import hashlib
import json
import os
import re

# 面板上参考图槽位数。和 audio_split.MAX_REFS / 前端 MAX_REFS 一致。
MAX_PICTURES = 6

# 文件自报的格式名。写错不影响导入（只认 segments），方便以后扩展。
PROMPT_FORMAT = "dogking-seg-prompts"

# 认的分段提示词文件后缀。txt/md 也收 —— 从聊天窗口复制出来常常被存成 md。
PROMPT_EXTENSIONS = (".json", ".txt", ".md")

# 提示词文件里找参考图的候选子目录：用户常把图放在 json 旁边的 refs/ 里。
IMAGE_SUBDIRS = ("", "refs", "images", "参考图", "reference", "references")

# 片段/参考图排序时拆数字：seg_2 要排在 seg_10 前面，不能按字符串排。
_NATURAL_RE = re.compile(r"(\d+)")

# 内嵌参考图（base64）落盘的位置。放 ComfyUI 的 user 目录而不是插件目录：
# 插件更新 / 重装 / git clean 不会把 user 目录清掉，工作流里的路径更稳。
# 独立脚本/测试里没有 folder_paths 时，退回插件目录（旧位置，仍可读）。
def _default_embed_dir():
    try:
        import folder_paths

        base = folder_paths.get_user_directory()
        if base:
            return os.path.join(base, "dogking_tools", "embedded_refs")
    except Exception:  # noqa: BLE001
        pass
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "embedded_refs")


EMBED_DIR = _default_embed_dir()
EMBED_PREFIX = "embedded_refs/"
EMBED_MAX_BYTES = 40 * 1024 * 1024   # 单张解码后上限，防手滑塞个 200MB 进来
_MIME_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
}
_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".bmp")


def save_embedded_image(value, mime="", name="", warnings=None):
    """
    把 base64 / data URI 存成插件目录下的缓存图，返回绝对路径。

    支持两种写法：
      · `"data": "iVBORw0KGgo..."`（配合 `"mime": "image/png"`）
      · `"file": "data:image/jpeg;base64,/9j/4AAQ..."`

    为什么要落盘而不是留在内存：节点执行时只认路径（`参考图数据`、
    `分段数据` 里都是路径），重启 ComfyUI 后也要能再读。按内容哈希命名，
    同一张图重复导入不会堆出一堆副本。

    @returns {str} 绝对路径；失败返回空串
    """
    text = str(value or "").strip()
    if not text:
        return ""

    ext = ""
    payload = text
    if text.lower().startswith("data:"):
        header, _, payload = text.partition(",")
        meta = header[5:]                     # image/png;base64
        parts = [p.strip().lower() for p in meta.split(";")]
        mime = mime or parts[0]
        if "base64" not in parts:
            if warnings is not None:
                warnings.append("内嵌参考图不是 base64 编码，已跳过")
            return ""
    if not mime:
        lower = os.path.splitext(str(name or ""))[1].lower()
        ext = lower if lower in _IMAGE_EXTS else ".png"
    else:
        ext = _MIME_EXT.get(str(mime).lower(), "")

    payload = re.sub(r"\s+", "", payload)
    try:
        raw = base64.b64decode(payload, validate=False)
    except Exception as e:  # noqa: BLE001
        if warnings is not None:
            warnings.append("内嵌参考图解不开：%s" % e)
        return ""
    if not raw:
        if warnings is not None:
            warnings.append("内嵌参考图是空数据，已跳过")
        return ""
    if len(raw) > EMBED_MAX_BYTES:
        if warnings is not None:
            warnings.append("内嵌参考图超过 %dMB，已跳过" % (EMBED_MAX_BYTES // (1024 * 1024)))
        return ""

    if not ext:
        # 没给 mime 时按文件头猜，猜不出按 png
        if raw.startswith(b"\xff\xd8\xff"):
            ext = ".jpg"
        elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
            ext = ".webp"
        else:
            ext = ".png"

    digest = hashlib.sha1(raw).hexdigest()[:20]
    folder = EMBED_DIR
    try:
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, digest + ext)
        if not os.path.isfile(path):
            tmp = path + ".tmp"
            with open(tmp, "wb") as fh:
                fh.write(raw)
            os.replace(tmp, path)
        return os.path.abspath(path)
    except OSError as e:
        if warnings is not None:
            warnings.append("内嵌参考图存盘失败：%s" % e)
        return ""


def natural_key(text):
    """
    自然排序 key：`seg_2.mp4` < `seg_10.mp4`。

    @param {str} text 文件名或路径
    @returns {list} 可直接给 sorted(key=...) 用
    """
    parts = _NATURAL_RE.split(str(text or ""))
    return [int(part) if part.isdigit() else part.lower() for part in parts]


def list_media(folder, extensions, limit=200, recursive=False):
    """
    列目录里的媒体文件，按文件名自然排序。

    @param {str} folder 目录绝对路径
    @param {tuple} extensions 允许的后缀（小写，带点）
    @param {int} limit 最多返回几个
    @param {bool} recursive 是否连子目录一起列
    @returns {list} 绝对路径列表
    """
    folder = str(folder or "").strip().strip('"')
    if not folder or not os.path.isdir(folder):
        return []

    wanted = tuple(str(ext).lower() for ext in extensions)
    found = []
    if recursive:
        for root, _dirs, files in os.walk(folder):
            for name in files:
                if os.path.splitext(name)[1].lower() in wanted:
                    found.append(os.path.join(root, name))
    else:
        for name in os.listdir(folder):
            if os.path.splitext(name)[1].lower() in wanted:
                path = os.path.join(folder, name)
                if os.path.isfile(path):
                    found.append(path)
    found.sort(key=lambda p: natural_key(os.path.basename(p)))
    return found[: max(1, int(limit))]


def read_text(path):
    """
    读文本文件，依次试 utf-8-sig / gbk / utf-16。

    中文 Windows 上记事本存的 json 经常是 gbk 或带 BOM 的 utf-8，
    只按 utf-8 读会直接抛 UnicodeDecodeError，用户看到的就是「文件打不开」。

    @throws {ValueError} 三种编码都读不出来
    """
    errors = []
    for enc in ("utf-8-sig", "gbk", "utf-16"):
        try:
            with open(path, "r", encoding=enc) as handle:
                return handle.read()
        except (UnicodeDecodeError, UnicodeError) as e:
            errors.append("%s: %s" % (enc, e))
        except OSError:
            raise ValueError("读不了文件")
    raise ValueError("文件编码读不出来（试过 utf-8 / gbk / utf-16）")


def extract_json(text):
    """
    从文本里挖出 JSON。三种写法都认：

    1. 整份就是 JSON
    2. Markdown 里的 ```json ... ``` 代码块（聊天窗口复制出来的常见）
    3. JSON 前后带说明文字 —— 取最外层 `{` 到最后一个 `}`

    @throws {ValueError} 实在挖不出来
    """
    text = str(text or "").strip().lstrip("\ufeff")
    if not text:
        raise ValueError("文件是空的")

    try:
        return json.loads(text)
    except Exception:
        pass

    # ```json ... ``` / ``` ... ```
    for match in re.finditer(r"```(?:json|JSON)?\s*([\s\S]*?)```", text):
        body = match.group(1).strip()
        try:
            return json.loads(body)
        except Exception:
            continue

    # 最外层大括号 / 中括号
    for left, right in (("{", "}"), ("[", "]")):
        start = text.find(left)
        end = text.rfind(right)
        if start >= 0 and end > start:
            try:
                return json.loads(text[start:end + 1])
            except Exception:
                continue

    raise ValueError("这份文件里找不到能解析的 JSON（需要 {\"segments\": [...]} 结构）")


def _to_float(value, default=None):
    """宽松转 float：空值 / 非数字返回 default，不抛异常。"""
    if value is None or value == "":
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _to_int(value, default=None):
    """宽松转 int。"""
    number = _to_float(value, None)
    if number is None:
        return default
    try:
        return int(round(number))
    except (TypeError, ValueError):
        return default


def resolve_asset(path, base_dir="", subdirs=IMAGE_SUBDIRS):
    """
    把提示词文件里的参考图/片段路径解析成 input 目录内的相对路径；无法安全解析时返回空串。

    安全约束：提示词文件可以来自上传，不能拿它探测宿主任意路径是否存在。
      · 只接受相对路径，经 nodes._resolve_confined 在 ComfyUI input 内解析（禁止盘符/UNC/..）
      · 只允许相对提示词文件所在目录（及其 refs / images 等子目录）查找
      · 返回值永远是相对 input 的 POSIX 路径，绝不回传主机绝对路径
      · 插件自己生成的内嵌参考图用 `embedded_refs/<hash>.png` 令牌，不暴露缓存绝对路径
    """
    text = str(path or "").strip().strip('"').strip("'").replace("\\", "/")
    if not text or "\x00" in text or ":" in text or text.startswith("/"):
        return ""

    # base64 内嵌图落盘后的令牌：只认 EMBED_DIR 下的纯文件名
    if text.startswith(EMBED_PREFIX):
        name = text[len(EMBED_PREFIX):]
        if not name or "/" in name or name in (".", ".."):
            return ""
        try:
            embed_root = os.path.realpath(EMBED_DIR)
            candidate = os.path.realpath(os.path.join(embed_root, name))
            if os.path.commonpath([
                os.path.normcase(embed_root), os.path.normcase(candidate)
            ]) == os.path.normcase(embed_root) and os.path.isfile(candidate):
                return EMBED_PREFIX + os.path.basename(candidate)
        except (OSError, ValueError):
            return ""
        return ""

    try:
        from .nodes import _input_directory, _resolve_confined
    except ImportError:
        from nodes import _input_directory, _resolve_confined

    root = _input_directory()
    base_rel = ""
    if base_dir:
        try:
            base_real = os.path.realpath(base_dir)
            if os.path.commonpath([
                os.path.normcase(root), os.path.normcase(base_real)
            ]) != os.path.normcase(root):
                return ""
            base_rel = os.path.relpath(base_real, root).replace("\\", "/")
        except (OSError, ValueError):
            return ""
        if base_rel == ".":
            base_rel = ""

    for sub in subdirs or ("",):
        pieces = []
        if base_rel:
            pieces.append(base_rel)
        if sub:
            pieces.append(str(sub).strip("/\\"))
        pieces.append(text)
        rel = "/".join(p for p in pieces if p)
        real, _err = _resolve_confined(rel)
        if real and os.path.isfile(real):
            try:
                rel_out = os.path.relpath(real, root).replace("\\", "/")
            except ValueError:
                continue
            return rel_out
    return ""


def _stem(text):
    """文件名去目录、去扩展名、转小写，用来做「按名字匹配」。"""
    base = os.path.basename(str(text or "").strip().strip('"'))
    return os.path.splitext(base)[0].strip().lower()


def _looks_like_image_ref(text):
    """
    判断 `refs` 里这一条是「图片」还是「全局槽位号」。

    容易混的两种情况：
      · `["a.png", "b.png"]` → 段自己的图
      · `[1, 2]` / `["1", "<Picture 2>"]` → 选全局槽位
    """
    value = str(text or "").strip()
    if not value:
        return False
    if value.lower().startswith("data:"):
        return True
    if "/" in value or "\\" in value:
        return True
    return os.path.splitext(value)[1].lower() in _IMAGE_EXTS


def _last_number(text):
    """取字符串里最后一组数字：`seg_003` → 3，`#2` → 2，没有就 None。"""
    groups = _NATURAL_RE.findall(str(text or ""))
    if not groups:
        return None
    try:
        return int(groups[-1])
    except (TypeError, ValueError):
        return None


def _normalize_pictures(raw, warnings=None):
    """
    把 refs / pictures 块收敛成 `[{"slot","path","name","exists"}]`。

    写的三种都认：
      · `[{"slot":1,"name":"粉发","file":"ref1.png"}]`
      · `[{"slot":1,"name":"粉发","data":"iVBOR...","mime":"image/png"}]`
      · `["ref1.png", "ref2.png"]`（按出现顺序当 1、2…）
      · `{"images": [...]}`（带 short）

    `file` 直接写 `data:image/png;base64,...` 也认，内部转存成文件路径。
    """
    if raw is None:
        return []
    if isinstance(raw, list):
        block = {"images": raw}
    elif isinstance(raw, dict):
        block = raw
    else:
        return []

    entries = block.get("images")
    if not isinstance(entries, (list, tuple)):
        entries = []

    out = []
    for i, item in enumerate(entries):
        slot = i + 1
        path = ""
        name = ""
        data = ""
        mime = ""
        if isinstance(item, dict):
            slot = _to_int(item.get("slot") or item.get("index") or item.get("picture"), i + 1)
            path = str(item.get("path") or item.get("file") or item.get("image") or "").strip()
            name = str(item.get("name") or item.get("role") or item.get("label") or "").strip()
            data = str(item.get("data") or item.get("base64") or "").strip()
            mime = str(item.get("mime") or item.get("type") or "").strip()
        else:
            path = str(item or "").strip()
        if not (1 <= slot <= MAX_PICTURES):
            slot = i + 1

        embedded = ""
        if data:
            embedded = save_embedded_image(data, mime=mime, name=name, warnings=warnings)
        elif path.lower().startswith("data:"):
            embedded = save_embedded_image(path, mime=mime, name=name, warnings=warnings)
        embedded_abs = ""
        if embedded:
            embedded_abs = embedded
            path = EMBED_PREFIX + os.path.basename(embedded)

        out.append({
            "slot": slot,
            "path": path,
            "name": name,
            "_embedded_abs": embedded_abs,
        })
    return out



def normalize_prompt_data(raw, base_dir="", source=""):
    """
    把 JSON 洗成节点要的结构。

    @param {dict|list} raw `extract_json` 的结果
    @param {str} base_dir 提示词文件所在目录（解析相对路径用）
    @param {str} source 文件路径（回给前端显示）
    @returns {dict} `{format, version, video, fps, refs, segments, warnings}`
    @throws {ValueError} `segments` 缺失或全空
    """
    warnings = []

    if isinstance(raw, list):
        data = {"segments": raw}
    elif isinstance(raw, dict):
        data = raw
    else:
        raise ValueError("JSON 顶层要是对象或数组")

    segments_raw = data.get("segments")
    if not isinstance(segments_raw, (list, tuple)) or not segments_raw:
        raise ValueError("文件里没有 segments（分段提示词至少要有一段）")

    pictures = _normalize_pictures(data.get("refs") or data.get("pictures"), warnings)
    pictures_out = []
    for pic in pictures:
        if pic.get("_embedded_abs"):
            resolved = EMBED_PREFIX + os.path.basename(pic["_embedded_abs"]) if os.path.isfile(pic["_embedded_abs"]) else ""
        else:
            resolved = resolve_asset(pic["path"], base_dir) if pic["path"] else ""
        exists = bool(resolved)
        if pic["path"] and not exists:
            warnings.append("参考图 %d 找不到或路径不允许" % pic["slot"])
        pictures_out.append({
            "slot": pic["slot"],
            "path": resolved if exists else "",
            "name": pic["name"] or (os.path.basename(resolved) if exists else "图%d" % pic["slot"]),
            "exists": exists,
        })

    # 槽位 → 图，给「段内 refs」查
    slot_map = {}
    for pic in pictures_out:
        if pic["path"] and pic["slot"] not in slot_map:
            slot_map[pic["slot"]] = pic["path"]

    refs_block = data.get("refs") if isinstance(data.get("refs"), dict) else {}
    short = _to_int(refs_block.get("short") if "short" in refs_block else refs_block.get("short_edge"), None)

    video = str(data.get("video") or data.get("source") or "").strip()
    video_resolved = resolve_asset(video, base_dir) if video else ""
    video_exists = bool(video_resolved)
    if video and not video_exists:
        # 母片不在本机是常事（片子可能在另一台机器上剪的），不算错误
        warnings.append("母片路径不存在或不允许，已忽略")

    cursor = 0.0
    out = []
    for i, item in enumerate(segments_raw):
        if not isinstance(item, dict):
            continue

        prompt = str(item.get("prompt") or item.get("text") or "").strip()
        name = str(item.get("name") or item.get("label") or "").strip()
        clip = str(item.get("video") or item.get("clip") or item.get("file") or "").strip()
        index = _to_int(item.get("index") or item.get("no") or item.get("id"), i + 1)
        if index < 1:
            index = i + 1

        start = _to_float(item.get("start"), None)
        if start is None:
            start = cursor
        end = _to_float(item.get("end"), None)
        if end is None:
            duration = _to_float(item.get("duration") or item.get("seconds"), None)
            if duration is None:
                duration = _to_float(item.get("length"), 0.0)
            end = start + max(0.0, duration or 0.0)
        if end < start:
            end = start

        duration = end - start
        if duration <= 0:
            warnings.append("第 %d 段没有有效的开始/结束时间" % (i + 1))
        cursor = max(cursor, end)

        # refs 有两种写法：
        #   A. 段自己的参考图：`refs: [{"slot":1,"file":"a.png"}, ...]` / `refs: ["a.png"]`
        #      / `refs: {"images":[...]}`（可以带 data 内嵌图）
        #   B. 旧写法选全局槽位：`refs: [1,2]`
        # 用户要的是「严格按段加载、每段数量和位置独立」，所以 A 一律当段内独立图，
        # 不再回退全局；B 只有从 1 连续才有效（位置口不能跳号）。
        refs_raw = item.get("refs") or item.get("pictures") or []
        refs = []
        refs_strict = False
        own_pics = []

        if isinstance(refs_raw, dict):
            refs_strict = True
            own_pics = _normalize_pictures(refs_raw, warnings)
        elif isinstance(refs_raw, (list, tuple)):
            for entry in refs_raw:
                if isinstance(entry, dict):
                    refs_strict = True
                    break
                if isinstance(entry, str) and _looks_like_image_ref(entry):
                    refs_strict = True
                    break
            if refs_strict:
                own_pics = _normalize_pictures(refs_raw, warnings)

        if not refs_strict:
            if isinstance(refs_raw, (int, str)):
                refs_raw = [refs_raw]
            if isinstance(refs_raw, (list, tuple)):
                for entry in refs_raw:
                    number = _to_int(entry, None)
                    if number is None and isinstance(entry, str):
                        number = _last_number(entry)
                    if number and 1 <= number <= MAX_PICTURES and number not in refs:
                        refs.append(number)
            refs.sort()

        # `images` 字段（老写法 / 手写）也当段内独立图，和 refs 二选一，refs 优先。
        images_raw = item.get("images") or []
        if isinstance(images_raw, str):
            images_raw = [images_raw]
        if not own_pics and isinstance(images_raw, (list, tuple)) and images_raw:
            own_pics = _normalize_pictures(images_raw, warnings)
            refs_strict = bool(own_pics)

        own_images = []
        own_slots = []
        for pic in sorted(own_pics, key=lambda p: p["slot"]):
            text = pic["path"]
            if not text:
                continue
            if pic.get("_embedded_abs"):
                resolved = EMBED_PREFIX + os.path.basename(pic["_embedded_abs"]) if os.path.isfile(pic["_embedded_abs"]) else ""
            else:
                resolved = resolve_asset(text, base_dir)
            if not resolved:
                warnings.append("第 %d 段的参考图找不到或路径不允许（图%d）" % (i + 1, pic["slot"]))
                continue
            if resolved not in own_images:
                own_images.append(resolved)
                own_slots.append(pic["slot"])
        own_images = own_images[:MAX_PICTURES]
        own_slots = own_slots[:MAX_PICTURES]

        if own_slots and own_slots != list(range(1, len(own_slots) + 1)):
            warnings.append(
                "第 %d 段的参考图槽位不是从 1 连续（%s），已按书写顺序排成图1…图%d"
                % (i + 1, ",".join(str(n) for n in own_slots), len(own_images))
            )
            refs = list(range(1, len(own_images) + 1))
        elif own_slots:
            refs = own_slots

        # 旧写法（选全局槽位）：只有从 1 连续才当段内覆盖。
        ref_images = []
        contiguous = False
        if refs_strict:
            ref_images = own_images
            contiguous = True
        elif refs:
            contiguous = refs[0] == 1 and all(refs[k] == k + 1 for k in range(len(refs)))
            if contiguous:
                missing = [n for n in refs if n not in slot_map]
                ref_images = [slot_map[n] for n in refs if n in slot_map]
                if missing:
                    warnings.append(
                        "第 %d 段引用的图 %s 在 refs.images 里没有文件，改回用全局参考图"
                        % (i + 1, ", ".join("图%d" % n for n in missing))
                    )
                    contiguous = False
                    ref_images = []
            else:
                warnings.append(
                    "第 %d 段的参考图槽位不是从 1 连续（%s），不能当段内覆盖，按全局参考图走"
                    % (i + 1, ",".join(str(n) for n in refs))
                )

        out.append({
            "index": index,
            "name": name,
            "start": round(start, 3),
            "end": round(end, 3),
            "duration": round(max(0.0, duration), 3),
            "video": clip,
            "resolved_video": resolve_asset(clip, base_dir) if clip else "",
            "prompt": prompt,
            "refs": refs,
            "images": own_images,
            "ref_images": ref_images if contiguous else [],
            "override": bool(contiguous),
            "refs_strict": bool(refs_strict),
        })

    if not out:
        raise ValueError("segments 里没有一条能用的记录（每段至少要有 prompt 或时间）")

    # 保持文件里的书写顺序：分段视频模式靠顺序匹配片段，重排会整条错位。
    order = [seg["index"] for seg in out]
    if order != sorted(order):
        warnings.append("段 index 不是递增的，导入时按文件顺序匹配，不按 index 数字")

    return {
        "format": PROMPT_FORMAT,
        "version": _to_int(data.get("version"), 1) or 1,
        "source": str(source or ""),
        "video": {
            "path": video_resolved if video_exists else "",
            "exists": video_exists,
        } if video else None,
        "fps": _to_float(data.get("fps"), 24.0) or 24.0,
        "refs": {
            "short": short,
            "images": pictures_out,
        },
        # 有任意一段写了自己的参考图 → 前端不再把全局参考图铺给这些段
        "refs_strict": any(seg.get("refs_strict") for seg in out),
        "segments": out,
        "warnings": warnings,
    }


_SEGMENT_PROMPT_EXTS = {".json", ".txt", ".csv", ".md"}


def load_prompt_file(path):
    """
    读一份分段提示词文件（仅限 ComfyUI input 目录内的相对路径）。

    注册审核要求：不能借提示词路径读取主机任意文件，也不能回显路径 / OS 错误
    （会泄露某路径是否存在）。路径走 nodes._resolve_confined 受限解析。

    @param {str} path 相对 input 目录的相对路径
    @returns {dict} 见 `normalize_prompt_data`
    @throws {ValueError} 文件不存在 / 越界 / 读不出 / JSON 不合法 / 没有分段
    """
    try:
        from .nodes import _input_directory, _resolve_confined
    except ImportError:
        from nodes import _input_directory, _resolve_confined
    raw_path = str(path or "").strip()
    real, _err = _resolve_confined(raw_path, _SEGMENT_PROMPT_EXTS)
    if not real or not os.path.isfile(real):
        raise ValueError("找不到分段提示词文件（只支持 input 目录内的 json/txt/csv/md）")
    rel_source = os.path.relpath(real, _input_directory()).replace("\\", "/")

    raw = extract_json(read_text(real))
    data = normalize_prompt_data(raw, base_dir=os.path.dirname(real), source=rel_source)
    if not data.get("name"):
        data["name"] = os.path.basename(real)
    return data


def match_clips(segments, clips):
    """
    把提示词里写的片段名，对到「导入分段视频」拿到的文件列表上。

    匹配优先级：
      ① 绝对/相对路径真的存在
      ② 文件名（去后缀、小写）完全相同
      ③ 文件名里的最后一组数字和片段一致（`seg_003` ↔ `003.mp4`）
      ④ 没写 video 的，按 index 对第 index 个片段
      ⑤ 还是对不上就按顺序对第 i 个片段（放在最后，不抢前四条）

    @param {list} segments `normalize_prompt_data` 出来的段
    @param {list} clips `[{"path","name"}]`
    @returns {list} 警告文本
    """
    warnings = []
    clips = [c for c in (clips or []) if isinstance(c, dict) and c.get("path")]
    if not clips:
        return warnings

    by_stem = {}
    by_number = {}
    for clip in clips:
        stem = _stem(clip.get("name") or clip["path"])
        by_stem.setdefault(stem, clip)
        number = _last_number(stem)
        if number is not None:
            by_number.setdefault(number, clip)

    for i, seg in enumerate(segments):
        explicit = str(seg.get("resolved_video") or seg.get("video") or "").strip()
        hit = None
        how = ""

        if explicit:
            norm_explicit = os.path.normcase(explicit.replace("\\", "/").strip("/"))
            norm_resolved = os.path.normcase(resolve_asset(explicit, "").strip("/")) if resolve_asset(explicit, "") else ""
            for clip in clips:
                norm_clip = os.path.normcase(str(clip.get("path") or "").replace("\\", "/").strip("/"))
                if norm_clip and norm_clip in (norm_explicit, norm_resolved):
                    hit = clip
                    how = "路径"
                    break
        if explicit and hit is None:
            stem = _stem(explicit)
            if stem in by_stem:
                hit = by_stem[stem]
                how = "文件名"
            else:
                number = _last_number(stem)
                if number is not None and number in by_number:
                    hit = by_number[number]
                    how = "编号"

        if hit is None:
            index = _to_int(seg.get("index"), i + 1) or (i + 1)
            if 1 <= index <= len(clips) and not explicit:
                hit = clips[index - 1]
                how = "段序号"
            elif 0 <= i < len(clips):
                hit = clips[i]
                how = "顺序"

        if hit is None:
            seg["resolved_video"] = ""
            seg["match"] = ""
            warnings.append("第 %d 段对不上片段：%s" % (i + 1, explicit or "(没写 video)"))
            continue

        seg["resolved_video"] = hit["path"]
        seg["match"] = how
        if hit.get("name"):
            seg["name"] = seg.get("name") or hit["name"]

    return warnings
