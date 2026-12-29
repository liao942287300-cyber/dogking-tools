"""dogking-tools 的后端接口：原生文件/文件夹选择框 + 行数/图片数预览 + 重置计数
+ PromptVault 代转（浏览器跨源调不到 PromptVault，只能由后端中转）。

PromptVault 相关接口分两批：
  · v1：pv_categories（分类下拉）
  · v2：pv_list / pv_meta / pv_thumb / pv_random（面板的分页/元数据/缩略图/随机）
"""

import asyncio
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

from aiohttp import web

_ROUTES = None
# 同一时间只允许开一个文件选择框，避免连点弹出好几个
_dialog_busy = threading.Lock()

# 各用途的对话框过滤器与标题。都写成常量，避免每个 handler 里各拼一份
# （\0 分隔的写法错一个字符就会让对话框里什么都不显示）。
FILTER_PROMPT = (
    "提示词文件\0*.txt;*.csv\0"
    "文本文件 (*.txt)\0*.txt\0"
    "CSV 文件 (*.csv)\0*.csv\0"
    "所有文件 (*.*)\0*.*\0\0"
)
TITLE_PROMPT = "选择提示词文件（txt / csv）"

FILTER_AUDIO = (
    "音频 / 视频文件\0*.wav;*.mp3;*.flac;*.ogg;*.m4a;*.aac;*.opus;*.wma;"
    "*.mp4;*.mov;*.mkv;*.webm;*.avi;*.m4v;*.flv;*.wmv;*.mpg;*.mpeg;*.ts\0"
    "音频文件\0*.wav;*.mp3;*.flac;*.ogg;*.m4a;*.aac;*.opus;*.wma\0"
    "视频文件\0*.mp4;*.mov;*.mkv;*.webm;*.avi;*.m4v;*.flv;*.wmv;*.mpg;*.mpeg;*.ts\0"
    "WAV (*.wav)\0*.wav\0"
    "MP3 (*.mp3)\0*.mp3\0"
    "所有文件 (*.*)\0*.*\0\0"
)
TITLE_AUDIO = "选择音频或视频（视频会自动取里面的音轨）"

FILTER_IMAGE = (
    "图片文件\0*.png;*.jpg;*.jpeg;*.webp;*.bmp;*.tif;*.tiff\0"
    "PNG (*.png)\0*.png\0"
    "JPEG (*.jpg;*.jpeg)\0*.jpg;*.jpeg\0"
    "所有文件 (*.*)\0*.*\0\0"
)
TITLE_IMAGE = "选择参考图（可按住 Ctrl 一次多选）"

FILTER_VIDEO = (
    "视频文件\0*.mp4;*.mov;*.mkv;*.webm;*.avi;*.m4v\0"
    "MP4 (*.mp4)\0*.mp4\0"
    "MOV (*.mov)\0*.mov\0"
    "所有文件 (*.*)\0*.*\0\0"
)
TITLE_VIDEO = "选择参考视频（mp4 / mov / mkv / webm）"

TITLE_VIDEOS = "选择分段视频（可按住 Ctrl 一次多选）"

FILTER_PROMPT_SEG = (
    "分段提示词文件\0*.json;*.txt;*.md\0"
    "JSON (*.json)\0*.json\0"
    "文本 (*.txt;*.md)\0*.txt;*.md\0"
    "所有文件 (*.*)\0*.*\0\0"
)
TITLE_PROMPT_SEG = "选择分段提示词文件（dogking-seg-prompts json）"

# 面板预览统一走 1080p / 24fps 代理：手机竖拍 4K60 直接丢给浏览器，
# 预览和拖切点都会卡；节点后面取帧也按 24fps 处理，提前统一最省事。
VIDEO_PREVIEW_LONG_EDGE = 1920
VIDEO_PREVIEW_FPS = 24
_VIDEO_PROXY_CACHE = {}


def _video_proxy_dir():
    """预览代理统一落在 input/dogking-tools/proxy/，这样 /video_file 的受限解析器
    （只认 input 内相对路径）也能放行代理文件；放 temp 目录会被越狱防护拦掉。"""
    from .nodes import _input_directory
    d = os.path.join(_input_directory(), "dogking-tools", "proxy")
    os.makedirs(d, exist_ok=True)
    return d


# 缩略图内存缓存：key = (路径, mtime, 大小, 边长)。
# 面板每次重画都会请求同一批图，不缓存的话每拖一下节点就重新解码一遍原图。
_THUMB_CACHE = {}
_THUMB_CACHE_MAX = 96


# ---------------------------------------------------------------- 文件选择框

def _ask_file_windows(filter_str=FILTER_PROMPT, title=TITLE_PROMPT, default_ext="txt"):
    """
    Windows 原生「打开文件」对话框。

    直接用 ctypes 调 comdlg32.GetOpenFileNameW —— ComfyUI 的 python_embeded
    是精简版，**不带 tkinter**，所以不能依赖它。

    @param {str} filter_str `\0` 分隔的过滤器串（见 FILTER_PROMPT / FILTER_AUDIO）
    @param {str} title 对话框标题
    @param {str} default_ext 用户没打扩展名时自动补的后缀
    @returns {str} 选中的路径；用户取消或失败返回空串
    """
    import ctypes
    from ctypes import wintypes

    class OPENFILENAMEW(ctypes.Structure):
        _fields_ = [
            ("lStructSize", wintypes.DWORD),
            ("hwndOwner", wintypes.HWND),
            ("hInstance", wintypes.HINSTANCE),
            ("lpstrFilter", wintypes.LPCWSTR),
            ("lpstrCustomFilter", wintypes.LPWSTR),
            ("nMaxCustFilter", wintypes.DWORD),
            ("nFilterIndex", wintypes.DWORD),
            ("lpstrFile", wintypes.LPWSTR),
            ("nMaxFile", wintypes.DWORD),
            ("lpstrFileTitle", wintypes.LPWSTR),
            ("nMaxFileTitle", wintypes.DWORD),
            ("lpstrInitialDir", wintypes.LPCWSTR),
            ("lpstrTitle", wintypes.LPCWSTR),
            ("Flags", wintypes.DWORD),
            ("nFileOffset", wintypes.WORD),
            ("nFileExtension", wintypes.WORD),
            ("lpstrDefExt", wintypes.LPCWSTR),
            ("lCustData", wintypes.LPARAM),
            ("lpfnHook", wintypes.LPVOID),
            ("lpTemplateName", wintypes.LPCWSTR),
            ("pvReserved", wintypes.LPVOID),
            ("dwReserved", wintypes.DWORD),
            ("FlagsEx", wintypes.DWORD),
        ]

    buf = ctypes.create_unicode_buffer(4096)
    ofn = OPENFILENAMEW()
    ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)

    # 关键：必须给对话框一个 owner 窗口，否则它会掉到任务栏里，
    # 用户得点任务栏图标才能看到 —— 表现就是「只在 Windows 底部弹」。
    # 这里拿当前前台窗口（用户刚点的浏览器）当 owner。
    user32 = ctypes.windll.user32
    hwnd = user32.GetForegroundWindow()
    if hwnd:
        try:
            user32.SetForegroundWindow(hwnd)
        except Exception:
            pass
    ofn.hwndOwner = hwnd or None

    # 过滤器要用 \0 分隔，最后再来一个 \0 收尾
    ofn.lpstrFilter = filter_str
    # 注意：wintypes.LPWSTR 就是 ctypes.c_wchar_p，
    # cast 成 POINTER(c_wchar) 会得到 LP_c_wchar，赋值时报类型不兼容。
    ofn.lpstrFile = ctypes.cast(buf, ctypes.c_wchar_p)
    ofn.nMaxFile = 4096
    ofn.lpstrTitle = title
    ofn.lpstrDefExt = default_ext or ""
    # OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR
    ofn.Flags = 0x00080000 | 0x00001000 | 0x00000800 | 0x00000008

    ok = ctypes.windll.comdlg32.GetOpenFileNameW(ctypes.byref(ofn))
    if not ok:
        # 0 = 用户点了取消，或调用失败
        return ""
    return buf.value or ""


def _ask_multi_windows(filter_str=FILTER_IMAGE, title=TITLE_IMAGE, max_files=6, default_ext=""):
    """
    Windows 原生「打开文件」对话框，**支持一次多选**（过滤器可指定）。

    为什么不复用 `_ask_file_windows`：多选的结果格式完全不一样 ——
    Windows 写的是 `目录\\0文件1\\0文件2\\0\\0`，`.value` 在第一个 \\0 就截断了，
    必须拿整个 buffer 再切。另外带 OFN_ALLOWMULTISELECT 时缓冲区不够会**静默丢文件**，
    所以这里给 32K。

    参考图一次要 6 张、分段视频一次要十几条，分次点、每次都重新导航到同一目录，
    实际用起来没人受得了。

    @param {str} filter_str `\\0` 分隔的过滤器串
    @param {str} title 对话框标题
    @param {int} max_files 最多收几个
    @param {str} default_ext 用户没打扩展名时自动补的后缀
    @returns {list} 选中的绝对路径，最多 `max_files` 个；取消返回空列表
    """
    import ctypes
    from ctypes import wintypes

    class OPENFILENAMEW(ctypes.Structure):
        _fields_ = [
            ("lStructSize", wintypes.DWORD),
            ("hwndOwner", wintypes.HWND),
            ("hInstance", wintypes.HINSTANCE),
            ("lpstrFilter", wintypes.LPCWSTR),
            ("lpstrCustomFilter", wintypes.LPWSTR),
            ("nMaxCustFilter", wintypes.DWORD),
            ("nFilterIndex", wintypes.DWORD),
            ("lpstrFile", wintypes.LPWSTR),
            ("nMaxFile", wintypes.DWORD),
            ("lpstrFileTitle", wintypes.LPWSTR),
            ("nMaxFileTitle", wintypes.DWORD),
            ("lpstrInitialDir", wintypes.LPCWSTR),
            ("lpstrTitle", wintypes.LPCWSTR),
            ("Flags", wintypes.DWORD),
            ("nFileOffset", wintypes.WORD),
            ("nFileExtension", wintypes.WORD),
            ("lpstrDefExt", wintypes.LPCWSTR),
            ("lCustData", wintypes.LPARAM),
            ("lpfnHook", wintypes.LPVOID),
            ("lpTemplateName", wintypes.LPCWSTR),
            ("pvReserved", wintypes.LPVOID),
            ("dwReserved", wintypes.DWORD),
            ("FlagsEx", wintypes.DWORD),
        ]

    buf = ctypes.create_unicode_buffer(32768)
    ofn = OPENFILENAMEW()
    ofn.lStructSize = ctypes.sizeof(OPENFILENAMEW)

    user32 = ctypes.windll.user32
    hwnd = user32.GetForegroundWindow()
    if hwnd:
        try:
            user32.SetForegroundWindow(hwnd)
        except Exception:
            pass
    ofn.hwndOwner = hwnd or None

    ofn.lpstrFilter = filter_str
    ofn.lpstrFile = ctypes.cast(buf, ctypes.c_wchar_p)
    ofn.nMaxFile = 32768
    ofn.lpstrTitle = title
    ofn.lpstrDefExt = default_ext or ""
    # OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR
    # | OFN_ALLOWMULTISELECT
    ofn.Flags = 0x00080000 | 0x00001000 | 0x00000800 | 0x00000008 | 0x00000200

    if not ctypes.windll.comdlg32.GetOpenFileNameW(ctypes.byref(ofn)):
        return []

    parts = [p for p in buf[:].split("\0") if p]
    if not parts:
        return []
    if len(parts) == 1:
        # 只选了一张：整条就是完整路径
        return parts[:1]
    folder, names = parts[0], parts[1:]
    picked = [os.path.join(folder, name) for name in names]
    return picked[: max(1, int(max_files))]


def _ask_images_windows(max_files=6):
    """图片多选（老接口，保留名字给 select_images 用）。"""
    return _ask_multi_windows(FILTER_IMAGE, TITLE_IMAGE, max_files)


def _ask_multi_tk(filter_str=FILTER_IMAGE, title=TITLE_IMAGE, max_files=6):
    """非 Windows 兜底：tkinter 的多选对话框（过滤器从 Win32 串里抽）。"""
    try:
        import tkinter as tk
        from tkinter import filedialog
    except Exception as e:  # noqa: BLE001
        raise RuntimeError("当前环境没有 tkinter：%s" % e)

    patterns = []
    for chunk in (filter_str or "").split("\0"):
        chunk = chunk.strip()
        if chunk.startswith("*."):
            patterns.extend(p for p in chunk.split(";") if p)

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        files = filedialog.askopenfilenames(
            title=title,
            filetypes=[("支持的文件", " ".join(dict.fromkeys(patterns)) or "*.*"), ("所有文件", "*.*")],
        )
        return list(files)[: max(1, int(max_files))]
    finally:
        try:
            root.destroy()
        except Exception:
            pass


def _ask_images_tk(max_files=6):
    """图片多选（老接口）。"""
    return _ask_multi_tk(FILTER_IMAGE, TITLE_IMAGE, max_files)


def _ask_file_tk(filter_str=FILTER_PROMPT, title=TITLE_PROMPT):
    """非 Windows 平台的兜底：有 tkinter 就用它。"""
    try:
        import tkinter as tk
        from tkinter import filedialog
    except Exception as e:
        raise RuntimeError(f"当前环境没有 tkinter：{e}")

    # tkinter 要的是 ("说明", "*.wav *.mp3") 这种形式，和 Win32 的 \0 串不同。
    # 从过滤器串里把 *.ext 抽出来，拼成一格。
    patterns = []
    for chunk in (filter_str or "").split("\0"):
        chunk = chunk.strip()
        if chunk.startswith("*.") or chunk.startswith("*."):
            patterns.extend(p for p in chunk.split(";") if p)
    filetypes = [("支持的文件", " ".join(dict.fromkeys(patterns)) or "*.*"), ("所有文件", "*.*")]

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        return filedialog.askopenfilename(title=title, filetypes=filetypes) or ""
    finally:
        try:
            root.destroy()
        except Exception:
            pass


def _ask_folder_windows():
    """
    Windows 原生「选择文件夹」对话框。

    选文件和选文件夹是两个完全不同的 API：GetOpenFileNameW 只能选文件，
    选目录必须用 shell32.SHBrowseForFolderW（BROWSEINFOW 结构体）。

    两个必须注意的点：
      1. pszDisplayName 的类型是 LPWSTR（= ctypes.c_wchar_p）。
         cast 成 POINTER(c_wchar) 会得到 LP_c_wchar，赋值时报
         「incompatible types」—— 这个坑踩过一次。
      2. SHBrowseForFolderW 返回的是 PIDL（指针）。不显式声明 restype 的话
         ctypes 按默认的 c_int 处理，64 位下高 32 位被截断，后面
         SHGetPathFromIDListW 直接读坏内存 / 崩溃。所以 restype 必须
         声明成 c_void_p，用完还要 CoTaskMemFree 释放，否则内存泄漏。

    @returns {str} 选中的文件夹路径；用户取消或失败返回空串
    """
    import ctypes
    from ctypes import wintypes

    BIF_RETURNONLYFSDIRS = 0x0001   # 只能选目录
    BIF_NEWDIALOGSTYLE = 0x0040     # 新式对话框（可拖动、可新建文件夹）

    class BROWSEINFOW(ctypes.Structure):
        _fields_ = [
            ("hwndOwner", wintypes.HWND),
            ("pidlRoot", ctypes.c_void_p),
            ("pszDisplayName", wintypes.LPWSTR),
            ("lpszTitle", wintypes.LPCWSTR),
            ("ulFlags", wintypes.UINT),
            ("lpfn", ctypes.c_void_p),
            ("lParam", wintypes.LPARAM),
            ("iImage", ctypes.c_int),
        ]

    shell32 = ctypes.windll.shell32
    shell32.SHBrowseForFolderW.restype = ctypes.c_void_p
    shell32.SHBrowseForFolderW.argtypes = [ctypes.POINTER(BROWSEINFOW)]
    shell32.SHGetPathFromIDListW.restype = wintypes.BOOL
    shell32.SHGetPathFromIDListW.argtypes = [ctypes.c_void_p, wintypes.LPWSTR]

    buf = ctypes.create_unicode_buffer(1024)
    bi = BROWSEINFOW()
    bi.hwndOwner = ctypes.windll.user32.GetForegroundWindow()
    bi.pszDisplayName = ctypes.cast(buf, ctypes.c_wchar_p)
    bi.lpszTitle = "选择图片文件夹"
    bi.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE

    pidl = shell32.SHBrowseForFolderW(ctypes.byref(bi))
    if not pidl:
        # 0 = 用户点了取消
        return ""
    try:
        path_buf = ctypes.create_unicode_buffer(1024)
        # argtypes 里声明的是 LPWSTR，显式 cast 一下，避免传数组时的类型歧义
        if not shell32.SHGetPathFromIDListW(pidl, ctypes.cast(path_buf, ctypes.c_wchar_p)):
            return ""
        return path_buf.value or ""
    finally:
        # PIDL 是 shell 分配的内存，必须还回去
        try:
            ctypes.windll.ole32.CoTaskMemFree(ctypes.c_void_p(pidl))
        except Exception:
            pass


def _ask_folder_tk():
    """非 Windows 平台的兜底：有 tkinter 就用它选目录。"""
    try:
        import tkinter as tk
        from tkinter import filedialog
    except Exception as e:
        raise RuntimeError(f"当前环境没有 tkinter：{e}")

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        return filedialog.askdirectory(title="选择图片文件夹") or ""
    finally:
        try:
            root.destroy()
        except Exception:
            pass


# ---------------------------------------------------------------- 接口实现

def _import_file_to_input(path, exts, subdir, fallback_stem="media"):
    """
    把用户通过本地对话框选中的任意文件复制到 ComfyUI input/dogking-tools/<subdir>/，
    返回相对 input 目录的路径。节点/路由只允许读取 input 内的相对路径
    （见 nodes._resolve_confined），所以选择框选中的素材必须先落进 input。

    文件名做 ASCII 净化 + 内容哈希后缀，避免重名覆盖、避免脏字符越狱。
    @returns {(str, str)} 相对 input 的路径 / 错误文案（不含主机路径与 OS 错误）
    """
    from .nodes import _input_directory

    src = os.path.abspath(path)
    ext = os.path.splitext(src)[1].lower()
    if exts is not None and ext not in exts:
        return "", "Unsupported file type"
    if not os.path.isfile(src):
        return "", "File is not readable"

    base = os.path.basename(src)
    stem, ext = os.path.splitext(base)
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or fallback_stem
    try:
        digest = hashlib.sha1()
        with open(src, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 128), b""):
                digest.update(chunk)
        tag = digest.hexdigest()[:10]
    except Exception:
        return "", "File is not readable"

    root = _input_directory()
    dest_dir = os.path.join(root, "dogking-tools", subdir)
    dest = os.path.join(dest_dir, f"{stem}-{tag}{ext}")
    try:
        os.makedirs(dest_dir, exist_ok=True)
        if not os.path.isfile(dest):
            shutil.copyfile(src, dest)
    except Exception:
        return "", "Could not copy file into the ComfyUI input folder"
    rel = os.path.relpath(dest, root).replace("\\", "/")
    return rel, ""


def _rel_input(real):
    """把 input 内的绝对路径转成相对 input 的路径（回前端用，不泄露主机绝对路径）。"""
    from .nodes import _input_directory
    try:
        return os.path.relpath(real, _input_directory()).replace("\\", "/")
    except Exception:
        return os.path.basename(real)


def _import_prompt_file_to_input(path):
    """
    把用户通过本地对话框选中的提示词文件复制到 ComfyUI input/dogking-tools/prompts/，
    返回相对 input 目录的路径。节点只允许读取 input 内的相对路径（见 nodes._resolve_input_file）。
    """
    from .nodes import _PROMPT_EXTS
    return _import_file_to_input(path, _PROMPT_EXTS, "prompts", "prompts")


async def select_file(request):
    """
    弹系统原生文件选择框，把选中的 txt / csv 复制到 input/dogking-tools/prompts/
    并返回相对 input 目录的路径（节点只读取 input 内文件）。

    Windows 上放到线程池里跑 —— 实测 GetOpenFileNameW 在子线程也能正常弹窗，
    这样对话框开着的时候 ComfyUI 其他请求（进度、预览）照常响应，不会假死。
    tkinter 必须在主线程，非 Windows 只能同步调。
    """
    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"path": "", "error": "已经有一个选择框开着，先关掉它"})

    try:
        if sys.platform == "win32":
            loop = asyncio.get_running_loop()
            path = await loop.run_in_executor(None, _ask_file_windows)
        else:
            path = _ask_file_tk()
        if not path:
            return web.json_response({"path": ""})
        rel, error = _import_prompt_file_to_input(path)
        return web.json_response({"path": rel, "error": error})
    except Exception:
        return web.json_response({"path": "", "error": "File dialog failed"})
    finally:
        _dialog_busy.release()


async def select_folder(request):
    """
    弹系统原生文件夹选择框，返回选中的路径。

    和 select_file 完全同款：Windows 走线程池（对话框开着的时候
    ComfyUI 其他请求照常响应），并共用 _dialog_busy 锁 —— 连点两下
    只会弹一个框，用户不会看到一叠对话框。
    """
    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"path": "", "error": "已经有一个选择框开着，先关掉它"})

    try:
        if sys.platform == "win32":
            loop = asyncio.get_running_loop()
            path = await loop.run_in_executor(None, _ask_folder_windows)
        else:
            path = _ask_folder_tk()
        return web.json_response({"path": path or ""})
    except Exception as e:
        return web.json_response({"path": "", "error": str(e)})
    finally:
        _dialog_busy.release()


async def select_audio(request):
    """
    弹系统原生文件选择框（音频 + 视频），返回选中的路径。

    视频也可以选：后续波形 / 切片走 load_waveform 的 PyAV 分支自动抽音轨。
    和 select_file 只有过滤器不同 —— 共用 _dialog_busy，
    所以同时点「选提示词」和「选音频」也只会弹一个框。
    """
    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"path": "", "error": "已经有一个选择框开着，先关掉它"})

    try:
        if sys.platform == "win32":
            loop = asyncio.get_running_loop()
            path = await loop.run_in_executor(
                None, lambda: _ask_file_windows(FILTER_AUDIO, TITLE_AUDIO, "wav")
            )
        else:
            path = _ask_file_tk(FILTER_AUDIO, TITLE_AUDIO)
        if not path:
            return web.json_response({"path": ""})
        from .audio_split import AUDIO_EXTENSIONS, VIDEO_EXTENSIONS
        rel, error = _import_file_to_input(
            path, tuple(AUDIO_EXTENSIONS) + tuple(VIDEO_EXTENSIONS), "audio", "audio")
        return web.json_response({"path": rel, "error": error})
    except Exception:
        return web.json_response({"path": "", "error": "File dialog failed"})
    finally:
        _dialog_busy.release()


async def select_video(request):
    """弹系统原生文件选择框（只列视频），把选中文件导入 input 后返回相对路径。"""
    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"path": "", "error": "已经有一个选择框开着，先关掉它"})

    try:
        if sys.platform == "win32":
            loop = asyncio.get_running_loop()
            path = await loop.run_in_executor(
                None, lambda: _ask_file_windows(FILTER_VIDEO, TITLE_VIDEO, "mp4")
            )
        else:
            path = _ask_file_tk(FILTER_VIDEO, TITLE_VIDEO)
        if not path:
            return web.json_response({"path": ""})
        from .video_split import VIDEO_EXTENSIONS
        rel, error = _import_file_to_input(path, tuple(VIDEO_EXTENSIONS), "video", "video")
        return web.json_response({"path": rel, "error": error})
    except Exception:
        return web.json_response({"path": "", "error": "File dialog failed"})
    finally:
        _dialog_busy.release()


def _ffmpeg_exe():
    """找 ffmpeg：PATH 优先，ComfyUI 便携包常见目录兜底。"""
    candidates = [
        os.environ.get("FFMPEG_BINARY", ""),
        shutil.which("ffmpeg") or "",
        r"C:\ffmpeg\bin\ffmpeg.exe",
        os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), "ffmpeg.exe"),
    ]
    for item in candidates:
        if item and os.path.isfile(item):
            return item
    return "ffmpeg"


def _resolve_video_proxy_source(path):
    """
    _video_proxy_for 的输入解析：兼容外部相对路径，也接受已校验过的 input 内绝对路径。

    video_info / video_file 会先用 resolve_audio_path 把相对路径解析成绝对路径，
    再把结果交给 _video_proxy_for；这里不能再次调用只认相对路径的 resolve_audio_path，
    否则会一直报“找不到视频文件”并退回原片。绝对路径仍然只放行 input 目录内的视频，
    防止内部函数被误用成任意文件读取。
    """
    from .nodes import _input_directory
    from .video_split import VIDEO_EXTENSIONS, resolve_audio_path

    raw = str(path or "")
    if not raw or "\x00" in raw:
        return ""
    if not os.path.isabs(raw):
        return resolve_audio_path(raw)
    if raw.startswith(("/", "\\")):
        return ""
    root = _input_directory()
    real = os.path.realpath(raw)
    try:
        inside = os.path.commonpath([
            os.path.normcase(root), os.path.normcase(real)
        ]) == os.path.normcase(root)
    except ValueError:
        inside = False
    if not inside or not os.path.isfile(real):
        return ""
    if os.path.splitext(real)[1].lower() not in VIDEO_EXTENSIONS:
        return ""
    return real


def _video_proxy_for(path):
    """
    给面板预览生成 1080p / 24fps 代理，按 (路径, mtime, size) 缓存。

    返回 (预览路径, 是否真的转码)。源片已经 <=1920 长边且本来就是 24fps 时直接返回原文件，
    避免无意义地重编码；4K60、竖拍 60fps 这类会转成最长边 1920、24fps 的 H.264。
    """
    from .video_split import probe_video

    resolved = _resolve_video_proxy_source(path)
    if not resolved:
        raise FileNotFoundError("找不到视频文件")

    st = os.stat(resolved)
    key = (os.path.abspath(resolved), int(st.st_mtime), int(st.st_size))
    info = probe_video(resolved)
    src_w = max(1, int(info.get("width") or 1))
    src_h = max(1, int(info.get("height") or 1))
    src_fps = float(info.get("fps") or 0.0)

    # 已经满足预览规格：不转码
    if max(src_w, src_h) <= VIDEO_PREVIEW_LONG_EDGE and abs(src_fps - VIDEO_PREVIEW_FPS) < 0.01:
        return resolved, False

    digest = hashlib.md5(
        ("%s|%d|%d|%d|%d" % (key[0], key[1], key[2], VIDEO_PREVIEW_LONG_EDGE, VIDEO_PREVIEW_FPS)).encode("utf-8")
    ).hexdigest()[:16]
    proxy_dir = _video_proxy_dir()
    out_path = os.path.join(proxy_dir, digest + ".mp4")

    cached = _VIDEO_PROXY_CACHE.get(key)
    if cached and os.path.isfile(cached):
        return cached, True
    if os.path.isfile(out_path) and os.path.getsize(out_path) > 0:
        _VIDEO_PROXY_CACHE[key] = out_path
        return out_path, True

    scale = min(1.0, float(VIDEO_PREVIEW_LONG_EDGE) / float(max(src_w, src_h)))
    tw = max(2, int(round(src_w * scale / 2.0)) * 2)
    th = max(2, int(round(src_h * scale / 2.0)) * 2)

    tmp_path = out_path + ".part.mp4"
    cmd = [
        _ffmpeg_exe(), "-y", "-hide_banner", "-loglevel", "error",
        "-i", resolved,
        "-map", "0:v:0", "-map", "0:a?",
        "-vf", "scale=%d:%d:flags=lanczos,fps=%d,format=yuv420p" % (tw, th, VIDEO_PREVIEW_FPS),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
        "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart", "-r", str(VIDEO_PREVIEW_FPS),
        tmp_path,
    ]
    creationflags = 0x08000000 if sys.platform == "win32" else 0  # CREATE_NO_WINDOW
    try:
        subprocess.run(
            cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            timeout=600, creationflags=creationflags, check=True,
        )
        os.replace(tmp_path, out_path)
    except Exception:
        try:
            if os.path.isfile(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass
        raise

    _VIDEO_PROXY_CACHE[key] = out_path
    return out_path, True


async def video_info(request):
    """
    读参考视频的硬参数，面板用。面板看到的是 1080p / 24fps 的预览代理；
    原始文件名仍然返回，方便用户确认自己选的是哪一条。
    """
    body = await _read_json_body(request)
    path = str(body.get("path") or "")

    def _work():
        from .video_split import probe_video, resolve_audio_path

        resolved = resolve_audio_path(path)
        if not resolved:
            return {"ok": False, "error": "找不到视频文件（只支持 input 目录内的素材）"}
        try:
            source_info = probe_video(resolved)
        except Exception:
            return {"ok": False, "error": "这个视频读不出来"}

        proxy = resolved
        normalized = False
        try:
            proxy, normalized = _video_proxy_for(resolved)
        except Exception as e:  # noqa: BLE001
            # 预览代理不是必须的：转不出来至少还能用原片，不要把选择视频直接废掉
            print("[dogking-tools] 视频预览代理失败，使用原文件：%s" % e)

        try:
            info = probe_video(proxy)
        except Exception:  # noqa: BLE001
            proxy = resolved
            normalized = False
            info = source_info
        return {
            "ok": True,
            "duration": info["duration"],
            "source_duration": source_info["duration"],
            "width": info["width"],
            "height": info["height"],
            "fps": info["fps"],
            "has_audio": info["has_audio"],
            "name": os.path.basename(resolved),
            "path": _rel_input(resolved),
            "preview_path": _rel_input(proxy),
            "normalized": bool(normalized),
            "source_width": source_info["width"],
            "source_height": source_info["height"],
            "source_fps": source_info["fps"],
        }

    loop = asyncio.get_running_loop()
    payload = await loop.run_in_executor(None, _work)
    return web.json_response(payload)


async def video_file(request):
    """
    把本机视频当 HTTP 资源吐出去（面板 <video> 预览用）。

    query: path=<绝对路径 或 input 目录下的相对路径>
           proxy=1 时先转成最长边 1920、24fps 的代理（缓存），否则直接原文件
    返回: 二进制（FileResponse 自带 Range 支持，拖进度条才正常）
    """
    path = request.query.get("path", "")
    use_proxy = str(request.query.get("proxy", "")).lower() in ("1", "true", "yes")

    from .video_split import VIDEO_EXTENSIONS, resolve_audio_path

    resolved = resolve_audio_path(path)
    if not resolved:
        return web.json_response(
            {"ok": False, "error": "找不到视频文件（只支持 input 目录内的素材）"}, status=404
        )
    ext = os.path.splitext(resolved)[1].lower()
    if ext not in VIDEO_EXTENSIONS:
        return web.json_response(
            {"ok": False, "error": "只允许视频文件"}, status=403
        )

    if use_proxy:
        loop = asyncio.get_running_loop()
        try:
            resolved, _normalized = await loop.run_in_executor(None, _video_proxy_for, resolved)
        except Exception as e:  # noqa: BLE001
            # 代理转不出来时退回原文件，至少还能预览，不至于整块黑屏
            print("[dogking-tools] 视频代理失败，退回原文件：%s" % e)

    return web.FileResponse(resolved)


async def select_images(request):
    """
    弹系统原生文件选择框（只列图片，**支持一次多选**），返回路径列表。

    body: {"max": 6} —— 最多收几张；不传按 6 张（音频分段节点的参考图槽位数）。

    多选是这个功能的刚需：6 张图分 6 次点、每次都要重新导航到同一目录，
    实际用起来没人受得了。_dialog_busy 和音频 / 提示词选择框共用 ——
    同时点两处也只会弹一个框。
    """
    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"paths": [], "error": "已经有一个选择框开着，先关掉它"})

    try:
        body = {}
        try:
            body = await request.json()
        except Exception:
            body = {}
        if not isinstance(body, dict):
            body = {}
        try:
            limit = int(body.get("max") or 6)
        except (TypeError, ValueError):
            limit = 6
        limit = max(1, min(limit, 24))

        if sys.platform == "win32":
            loop = asyncio.get_running_loop()
            paths = await loop.run_in_executor(None, lambda: _ask_images_windows(limit))
        else:
            paths = _ask_images_tk(limit)
        from .audio_split import IMAGE_EXTENSIONS
        rels, errors = [], []
        for p in (paths or []):
            rel, error = _import_file_to_input(p, tuple(IMAGE_EXTENSIONS), "refs", "ref")
            if rel:
                rels.append(rel)
            elif error:
                errors.append(error)
        return web.json_response({"paths": rels, "error": "；".join(errors[:2])})
    except Exception:
        return web.json_response({"paths": [], "error": "File dialog failed"})
    finally:
        _dialog_busy.release()


def _upload_media_spec(kind):
    """按上传类型返回 (子目录, 文件名兜底词, 允许的扩展名集合)。"""
    kind = str(kind or "").strip().lower()
    if kind == "image":
        from .audio_split import IMAGE_EXTENSIONS
        return "refs", "ref", {str(x).lower() for x in IMAGE_EXTENSIONS}
    if kind == "audio":
        from .audio_split import AUDIO_EXTENSIONS, VIDEO_EXTENSIONS
        return "audio", "audio", {str(x).lower() for x in tuple(AUDIO_EXTENSIONS) + tuple(VIDEO_EXTENSIONS)}
    if kind == "video":
        from .video_split import VIDEO_EXTENSIONS
        return "video", "video", {str(x).lower() for x in VIDEO_EXTENSIONS}
    if kind == "prompt":
        return "prompts", "prompt", {".txt", ".csv", ".json", ".md"}
    return None


def _clean_upload_stem(filename, fallback_stem):
    base = str(filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    stem, ext = os.path.splitext(base)
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or fallback_stem
    return stem, ext.lower()


async def upload_media(request):
    """
    浏览器 <input type="file"> 上传入口（multipart/form-data）。

    query: kind=image|audio|video|prompt, probe=1（仅视频需要，上传后顺手探测时长）
    form : file=<File>

    走 request.multipart() 流式落盘，不整包读进内存；因此视频不受
    ComfyUI --max-upload-size（默认 100MB）的整请求上限约束。
    文件按扩展名校验后保存到 input/dogking-tools/<子目录>/，返回 input 相对路径。
    """
    from .nodes import _input_directory

    kind = str(request.query.get("kind") or "").strip().lower()
    probe = str(request.query.get("probe") or "").strip().lower() in ("1", "true", "yes", "on")
    spec = _upload_media_spec(kind) if kind else None
    if kind and spec is None:
        return web.json_response({"ok": False, "error": "缺少或无效的 kind"}, status=400)
    subdir, fallback_stem, exts = spec or ("", "", set())

    tmp_path = ""
    dest_path = ""
    try:
        try:
            reader = await request.multipart()
        except Exception:
            return web.json_response({"ok": False, "error": "不是有效的上传请求"}, status=400)

        root = _input_directory()
        dest_dir = os.path.join(root, "dogking-tools", subdir)

        while True:
            part = await reader.next()
            if part is None:
                break
            if part.name != "file":
                # kind 也允许通过表单字段传（query 优先）；其它字段直接读掉。
                if part.name == "kind":
                    val = (await part.text()).strip().lower()
                    if not kind and val:
                        kind = val
                        spec = _upload_media_spec(kind)
                        if spec is None:
                            return web.json_response({"ok": False, "error": "缺少或无效的 kind"}, status=400)
                        subdir, fallback_stem, exts = spec
                        dest_dir = os.path.join(root, "dogking-tools", subdir)
                else:
                    try:
                        await part.text()
                    except Exception:
                        pass
                continue

            raw_name = str(part.filename or "")
            # 有些客户端/测试工具会按 URL 规则转义 multipart 文件名，这里先还原再做 basename。
            raw_name = urllib.parse.unquote(raw_name)
            original_name = raw_name.replace("\\", "/").rsplit("/", 1)[-1]
            if not original_name:
                return web.json_response({"ok": False, "error": "缺少文件名"}, status=400)
            if spec is None:
                return web.json_response({"ok": False, "error": "缺少或无效的 kind"}, status=400)
            stem, ext = _clean_upload_stem(original_name, fallback_stem)
            if ext not in exts:
                return web.json_response({"ok": False, "error": "不支持的文件类型"}, status=400)

            os.makedirs(dest_dir, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(prefix=".dogking-upload-", dir=dest_dir)
            digest = hashlib.sha1()
            size = 0
            with os.fdopen(fd, "wb") as f:
                while True:
                    chunk = await part.read_chunk(1024 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
                    digest.update(chunk)
                    size += len(chunk)

            if size <= 0:
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
                tmp_path = ""
                return web.json_response({"ok": False, "error": "文件是空的"}, status=400)

            tag = digest.hexdigest()[:10]
            dest_path = os.path.join(dest_dir, f"{stem}-{tag}{ext}")
            if os.path.isfile(dest_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
                tmp_path = ""
            else:
                os.replace(tmp_path, dest_path)
                tmp_path = ""

            rel = os.path.relpath(dest_path, root).replace("\\", "/")
            payload = {"ok": True, "path": rel, "name": original_name}
            if probe and kind == "video":
                def _probe():
                    from .video_split import probe_video
                    return probe_video(dest_path)

                try:
                    info = await asyncio.get_running_loop().run_in_executor(None, _probe)
                    payload.update({
                        "duration": round(float(info.get("duration") or 0.0), 3),
                        "fps": round(float(info.get("fps") or 0.0), 3),
                        "width": int(info.get("width") or 0),
                        "height": int(info.get("height") or 0),
                        "has_audio": bool(info.get("has_audio")),
                    })
                except Exception:
                    return web.json_response({"ok": False, "error": "这个视频读不出来"}, status=400)
            return web.json_response(payload)

        return web.json_response({"ok": False, "error": "没有收到文件"}, status=400)
    except Exception:
        return web.json_response({"ok": False, "error": "上传失败"}, status=500)
    finally:
        if tmp_path:
            try:
                os.remove(tmp_path)
            except OSError:
                pass


async def import_videos(request):
    """
    分段视频导入：一次多选文件，或选一个文件夹把里面的视频全列出来。

    body: {"mode": "files"|"folder", "max": 240}
    返回: {"ok": true, "mode": ..., "folder": ..., "clips": [...], "errors": [...]}
          clips 每项 = {path, name, duration, fps, width, height, has_audio}

    为什么由后端探测时长：面板要立刻把每个片段铺成一段（时间轴、段清单都要用），
    浏览器 `<video>` 一条条 loadedmetadata 太慢，而且 4K60 的片段浏览器未必解得了。
    """
    body = await _read_json_body(request)
    mode = str(body.get("mode") or "files").lower()
    try:
        limit = int(body.get("max") or 240)
    except (TypeError, ValueError):
        limit = 240
    limit = max(1, min(limit, 240))

    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"ok": False, "error": "已经有一个选择框开着，先关掉它", "clips": []})

    try:
        from .segment_prompts import list_media
        from .video_split import VIDEO_EXTENSIONS

        if mode == "folder":
            if sys.platform == "win32":
                loop = asyncio.get_running_loop()
                folder = await loop.run_in_executor(None, _ask_folder_windows)
            else:
                folder = _ask_folder_tk()
            if not folder:
                return web.json_response({"ok": True, "mode": mode, "folder": "", "clips": [], "errors": []})
            paths = list_media(folder, tuple(sorted(VIDEO_EXTENSIONS)), limit)
        else:
            folder = ""
            if sys.platform == "win32":
                loop = asyncio.get_running_loop()
                paths = await loop.run_in_executor(
                    None, lambda: _ask_multi_windows(FILTER_VIDEO, TITLE_VIDEOS, limit, "mp4")
                )
            else:
                paths = _ask_multi_tk(FILTER_VIDEO, TITLE_VIDEOS, limit)
            paths = [p for p in (paths or []) if os.path.splitext(p)[1].lower() in VIDEO_EXTENSIONS]

        if not paths:
            return web.json_response({"ok": True, "mode": mode, "folder": folder, "clips": [], "errors": []})

        # 按文件名自然排序：seg_2 要排在 seg_10 前面，顺序就是段顺序
        from .segment_prompts import natural_key
        paths.sort(key=lambda p: natural_key(os.path.basename(p)))

        def _probe(items):
            from .video_split import probe_video, VIDEO_EXTENSIONS as _VE

            clips, errors = [], []
            for path in items:
                rel, imp_err = _import_file_to_input(path, tuple(_VE), "video", "clip")
                if not rel:
                    errors.append("%s：%s" % (os.path.basename(path), imp_err or "导入失败"))
                    continue
                try:
                    info = probe_video(path)
                except Exception:
                    errors.append("%s：读不出来" % os.path.basename(path))
                    continue
                clips.append({
                    "path": rel,
                    "name": os.path.basename(path),
                    "duration": round(float(info.get("duration") or 0.0), 3),
                    "fps": round(float(info.get("fps") or 0.0), 3),
                    "width": int(info.get("width") or 0),
                    "height": int(info.get("height") or 0),
                    "has_audio": bool(info.get("has_audio")),
                })
            return clips, errors

        loop = asyncio.get_running_loop()
        clips, errors = await loop.run_in_executor(None, _probe, paths)
        return web.json_response({
            "ok": True, "mode": mode, "folder": os.path.basename(folder) if folder else "",
            "clips": clips, "errors": errors,
        })
    except Exception:
        return web.json_response({"ok": False, "error": "导入分段视频失败", "clips": []})
    finally:
        _dialog_busy.release()


async def import_refs(request):
    """
    参考图批量导入：多选图片，或选一个文件夹把里面的图按名字顺序收进来。

    body: {"mode": "files"|"folder", "max": 6}
    返回: {"ok": true, "paths": [...], "folder": ...}

    多选是刚需：6 张图分 6 次点、每次都要重新导航到同一目录，实际没法用。
    """
    body = await _read_json_body(request)
    mode = str(body.get("mode") or "files").lower()
    try:
        limit = int(body.get("max") or 6)
    except (TypeError, ValueError):
        limit = 6
    limit = max(1, min(limit, 24))

    global _dialog_busy
    if not _dialog_busy.acquire(blocking=False):
        return web.json_response({"ok": False, "error": "已经有一个选择框开着，先关掉它", "paths": []})

    try:
        from .audio_split import IMAGE_EXTENSIONS
        from .segment_prompts import list_media, natural_key

        if mode == "folder":
            if sys.platform == "win32":
                loop = asyncio.get_running_loop()
                folder = await loop.run_in_executor(None, _ask_folder_windows)
            else:
                folder = _ask_folder_tk()
            if not folder:
                return web.json_response({"ok": True, "mode": mode, "folder": "", "paths": []})
            paths = list_media(folder, IMAGE_EXTENSIONS, limit)
        else:
            folder = ""
            if sys.platform == "win32":
                loop = asyncio.get_running_loop()
                paths = await loop.run_in_executor(None, lambda: _ask_multi_windows(FILTER_IMAGE, TITLE_IMAGE, limit))
            else:
                paths = _ask_multi_tk(FILTER_IMAGE, TITLE_IMAGE, limit)
            paths = [p for p in (paths or []) if os.path.splitext(p)[1].lower() in IMAGE_EXTENSIONS]

        paths.sort(key=lambda p: natural_key(os.path.basename(p)))
        rels = []
        for p in paths[:limit]:
            rel, _err = _import_file_to_input(p, tuple(IMAGE_EXTENSIONS), "refs", "ref")
            if rel:
                rels.append(rel)
        return web.json_response({"ok": True, "mode": mode, "folder": "", "paths": rels})
    except Exception:
        return web.json_response({"ok": False, "error": "导入参考图失败", "paths": []})
    finally:
        _dialog_busy.release()


async def import_prompt_file(request):
    """
    读「分段提示词文件」，顺手把每段的片段对上已经导入的分段视频。

    body: {"path": "", "clips": ["...mp4", ...]}
          path 留空 → 弹文件选择框
    返回: 解析结果（`segment_prompts.normalize_prompt_data` 的结构）+ ok
    """
    body = await _read_json_body(request)
    path = str(body.get("path") or "").strip()
    clips_in = body.get("clips")
    if not isinstance(clips_in, (list, tuple)):
        clips_in = []

    if not path:
        global _dialog_busy
        if not _dialog_busy.acquire(blocking=False):
            return web.json_response({"ok": False, "error": "已经有一个选择框开着，先关掉它"})
        try:
            if sys.platform == "win32":
                loop = asyncio.get_running_loop()
                path = await loop.run_in_executor(
                    None, lambda: _ask_file_windows(FILTER_PROMPT_SEG, TITLE_PROMPT_SEG, "json")
                )
            else:
                path = _ask_file_tk(FILTER_PROMPT_SEG, TITLE_PROMPT_SEG)
        except Exception:
            return web.json_response({"ok": False, "error": "File dialog failed"})
        finally:
            _dialog_busy.release()
        if not path:
            return web.json_response({"ok": True, "canceled": True})
        # 选择框选中的是主机任意位置的文件 → 先导入 input，节点只读 input 内相对路径
        rel, imp_err = _import_file_to_input(
            path, {".json", ".txt", ".csv", ".md"}, "prompts", "seg-prompts")
        if not rel:
            return web.json_response({"ok": False, "error": imp_err or "导入提示词文件失败"})
        path = rel

    def _work():
        from . import segment_prompts

        data = segment_prompts.load_prompt_file(path)
        clips = []
        for item in clips_in:
            if isinstance(item, dict):
                clip_path = str(item.get("path") or "").strip()
                clip_name = str(item.get("name") or "").strip()
            else:
                clip_path = str(item or "").strip()
                clip_name = ""
            if clip_path:
                clips.append({"path": clip_path, "name": clip_name or os.path.basename(clip_path)})
        warnings = segment_prompts.match_clips(data["segments"], clips)
        data["warnings"] = list(data.get("warnings") or []) + warnings
        data["clips"] = clips
        return data

    try:
        loop = asyncio.get_running_loop()
        payload = await loop.run_in_executor(None, _work)
    except ValueError:
        return web.json_response(
            {"ok": False, "error": "分段提示词文件读不出来（只支持 input 目录内的 json/txt/csv/md）"})
    except Exception:
        return web.json_response({"ok": False, "error": "读不了这个文件"})

    payload["ok"] = True
    payload["path"] = path
    return web.json_response(payload)


async def audio_peaks(request):
    """
    解码音频并返回画波形用的峰值数组。

    body: {"path": "D:/a.wav", "buckets": 1200}
    返回: {"ok": true, "duration": 32.08, "sampleRate": 44100,
           "peaks": [0.0, 0.31, ...], "name": "a.wav", "path": "解析后的绝对路径"}
          失败 {"ok": false, "error": "..."}

    为什么由后端解码：浏览器解码各家格式行为不一致（mp3 时长有偏差、m4a 依赖系统编解码器），
    而后端本来就要用同一套波形去切音频 —— **画的和切的是同一份数据**，
    不会出现「波形上看着 5 秒、切出来 4.7 秒」。buckets 是画布取样点数，前端按宽度传。

    解码放在线程池：一两分钟的音频读盘 + 计算要几百毫秒，同步跑会卡住
    ComfyUI 的事件循环（进度条不动、界面假死）。
    """
    body = await _read_json_body(request)
    path = str(body.get("path") or "")
    try:
        buckets = int(body.get("buckets") or 1200)
    except (TypeError, ValueError):
        buckets = 1200
    buckets = max(64, min(buckets, 8000))

    def _work():
        from .audio_split import compute_peaks, resolve_audio_path

        resolved = resolve_audio_path(path)
        if not resolved:
            return {"ok": False, "error": "找不到音频文件（只支持 input 目录内的素材）"}
        try:
            duration, rate, peaks, raw = compute_peaks(resolved, buckets)
        except Exception:
            return {"ok": False, "error": "这个音频读不出来"}
        return {
            "ok": True,
            "duration": duration,
            "sampleRate": rate,
            "peaks": peaks,
            "rawPeak": raw,
            "name": os.path.basename(resolved),
            "path": _rel_input(resolved),
        }

    loop = asyncio.get_running_loop()
    payload = await loop.run_in_executor(None, _work)
    return web.json_response(payload)


async def audio_file(request):
    """
    把本机音频/视频文件当 HTTP 资源吐出去（面板试听用）。

    query: path=<绝对路径 或 input 目录下的相对路径>
    返回: 二进制（aiohttp 的 FileResponse 自带 Range 支持，拖进度条才正常）

    视频文件不会直接把原文件吐给 <audio>（mkv / avi / 部分 mov 浏览器根本播不了），
    而是先用 PyAV 解出音轨、缓存成 WAV 再返回 —— 和画波形用的是同一份解码结果，
    时间轴完全一致。

    为什么必须代理：面板里的 <audio> 拿不到本地文件路径，
    `file://` 在浏览器里也被拦；上传到 input 的可以用 /view，
    但从系统选择框选的是任意位置的绝对路径，只能由后端读出来转发。

    安全：只放行音频/视频扩展名。这个接口只服务本机用户，但限制一下能少一堆误用
    （比如手滑把 .bat 的路径传进来）。
    """
    path = request.query.get("path", "")

    from .audio_split import (
        AUDIO_EXTENSIONS, VIDEO_EXTENSIONS, ensure_audio_preview, resolve_audio_path,
    )

    resolved = resolve_audio_path(path)
    if not resolved:
        return web.json_response(
            {"ok": False, "error": "找不到音频/视频文件（只支持 input 目录内的素材）"}, status=404
        )

    ext = os.path.splitext(resolved)[1].lower()
    is_video = ext in VIDEO_EXTENSIONS
    if ext not in AUDIO_EXTENSIONS and not is_video:
        return web.json_response({"ok": False, "error": "只允许音频/视频文件"}, status=403)

    if is_video:
        # 抽音轨可能要解码整条视频 → 放线程池，别卡住事件循环
        loop = asyncio.get_running_loop()
        try:
            resolved = await loop.run_in_executor(None, ensure_audio_preview, resolved)
        except Exception:
            return web.json_response(
                {"ok": False, "error": "抽不出视频里的音轨"}, status=422
            )

    # FileResponse 会自己处理 Range / ETag / Content-Length
    return web.FileResponse(resolved)


def _thumb_bytes(path, size=192):
    """
    生成缩略图字节（JPEG）。失败返回 None。

    为什么服务端做：参考图可能是 6000×4000、20MB 的相机原图，面板上只画 56px。
    让浏览器去下原图，6 个槽位就是 100MB 的解码量，拖一下节点卡三秒。
    缓存按 (路径, mtime, 大小) 做 key —— 用户在外面换了同名文件时 mtime 会变，
    不会一直拿旧图。
    """
    import io

    try:
        stat = os.stat(path)
        key = (path, stat.st_mtime_ns, stat.st_size, int(size))
    except OSError:
        return None

    hit = _THUMB_CACHE.get(key)
    if hit:
        return hit

    try:
        from PIL import Image

        img = Image.open(path).convert("RGB")
        img.thumbnail((int(size), int(size)), Image.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=82)
        data = buf.getvalue()
    except Exception:  # noqa: BLE001
        return None

    if len(_THUMB_CACHE) > _THUMB_CACHE_MAX:
        _THUMB_CACHE.clear()
    _THUMB_CACHE[key] = data
    return data


async def image_file(request):
    """
    把本机图片当 HTTP 资源吐出去（面板缩略图 / 预览用）。

    query: path=<绝对路径 或 input 目录下的相对路径>
           thumb=1 → 返回 192px 的 JPEG 缩略图，不传就返回原图
    返回: 二进制

    和 audio_file 同款理由：面板里拿不到本地路径，`file://` 又被浏览器拦，
    从系统选择框选的是任意位置的绝对路径，只能由后端读出来转发。
    安全上只放行图片扩展名。
    """
    path = request.query.get("path", "")
    want_thumb = request.query.get("thumb", "") not in ("", "0", "false", "no")

    from .audio_split import IMAGE_EXTENSIONS, resolve_image_path

    resolved = resolve_image_path(path)
    if not resolved:
        return web.json_response(
            {"ok": False, "error": "找不到图片（只支持 input 目录内的素材）"}, status=404
        )

    ext = os.path.splitext(resolved)[1].lower()
    if ext not in IMAGE_EXTENSIONS:
        return web.json_response(
            {"ok": False, "error": "只允许图片文件"}, status=403
        )

    if want_thumb:
        loop = asyncio.get_running_loop()
        data = await loop.run_in_executor(None, _thumb_bytes, resolved)
        if data:
            return web.Response(
                body=data,
                content_type="image/jpeg",
                headers={"Cache-Control": "max-age=300"},
            )

    # FileResponse 会自己处理 Range / ETag / Content-Length
    return web.FileResponse(resolved)


async def image_info(request):
    """
    读参考图的原始宽高，给「H3 全能参考聚合」面板显示「原图 → 缩后尺寸」用。

    body: {"path": "D:/a.png"}
    返回: {"ok": true, "width": 1200, "height": 800, "name": "a.png", "path": 解析后的绝对路径}
          失败 {"ok": false, "error": "..."}

    为什么不让浏览器读 naturalWidth：面板缩略图走的是 192px 的 thumb，
    拿不到原图尺寸；直接下原图又可能是 20MB 的相机原图，9 个槽位会把面板拖卡。
    """
    body = await _read_json_body(request)
    path = str(body.get("path") or "")

    def _work():
        from .audio_split import IMAGE_EXTENSIONS, resolve_image_path

        resolved = resolve_image_path(path)
        if not resolved:
            return {"ok": False, "error": "找不到图片（只支持 input 目录内的素材）"}
        ext = os.path.splitext(resolved)[1].lower()
        if ext not in IMAGE_EXTENSIONS:
            return {"ok": False, "error": "不是图片文件"}
        try:
            from PIL import Image

            with Image.open(resolved) as img:
                width, height = img.size
        except Exception:
            return {"ok": False, "error": "读不出来"}
        return {
            "ok": True,
            "width": int(width),
            "height": int(height),
            "name": os.path.basename(resolved),
            "path": _rel_input(resolved),
        }

    loop = asyncio.get_running_loop()
    payload = await loop.run_in_executor(None, _work)
    return web.json_response(payload)


async def list_images(request):
    """
    返回文件夹里的图片数量和前几个文件名，前端用来显示「共 N 张」。

    body: {"folder": "D:/pics", "sort": "数字升序"}
    返回: {"total": 120, "preview": [...], "error": null}
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}

    folder = body.get("folder", "")
    sort_mode = body.get("sort", "")

    from .nodes import SORT_NUMERIC, count_images
    return web.json_response(count_images(folder, sort_mode or SORT_NUMERIC))


async def count(request):
    """返回文件行数，前端用来在节点上显示「共 N 条」。只读 input 目录内提示词文件，错误不回显路径/OS 文本。"""
    try:
        body = await request.json()
    except Exception:
        body = {}
    # body 是字符串 / 数组 / 数字时 .get 会 AttributeError 变成 500，
    # 和 list_images 一样先收敛成 dict（畸形请求当没填路径处理）
    if not isinstance(body, dict):
        body = {}
    path = body.get("path", "")

    from .nodes import count_lines
    payload = count_lines(path)
    # 对外只返回行数和通用错误（不含路径与系统错误）
    return web.json_response({
        "total": int(payload.get("total") or 0),
        "error": payload.get("error") or None,
    })


async def resolution_presets(request):
    """音频分段节点快速分辨率选择器的数据：比例 → 二采MP挡位 → 一采/二采尺寸。"""
    from .resolution_presets import table_payload
    return web.json_response(table_payload())


async def reset(request):
    """
    清掉某个节点的计数，或者把计数设到指定位置。

    前端两种按钮都用它：
      - 「重置计数」/「↺ 回到第 1 段」：不带 index，等价于 index=0
      - 音频分段的「跳到第 N 段」：带 index = N-1（顺序游标是 0 起的下一条下标）

    节点从来没有执行过时 state.json 里没有它的记录 —— 这种情况等同于
    「计数本来就是 0」，直接返回成功，前端不必弹错误框。
    body 里不带 node 时表示清空全部记录。

    三个坑（都踩过）：
      1. 请求体畸形时绝不能落到「清空全部」分支 —— 否则任何一个坏请求
         都会把所有节点的进度抹掉。畸形请求一律当「没做事」返回成功。
      2. 读-改-写必须和 nodes.load() 共用 _state_lock。不然会出现
         load 读(index=3) → reset 写 0 → load 写回 4，重置被静默吞掉：
         界面提示「已重置」，下次却仍从下一行开始。
      3. index 要显式校验。前端传个 "abc" 或负数时不能用默认值把人家
         辛苦跑出来的进度悄悄清成 0 —— 宁可报错让用户看见。
    """
    try:
        body = await request.json()
    except Exception:
        # 畸形请求不能当成「清空全部」，当没做事处理
        return web.json_response({"ok": True})

    # 同上：body 不是对象（列表 / 字符串 / 数字）也当畸形请求
    if not isinstance(body, dict):
        return web.json_response({"ok": True})

    raw_node = body.get("node", "")
    if raw_node is None:
        # 显式传 null 也当畸形请求 —— 宁可不做事，也不能误清空全部
        return web.json_response({"ok": True})
    node = str(raw_node).strip()

    # 没给 index 就当 0（老的「重置计数」调用方都不带这个字段）
    target = 0
    if "index" in body:
        raw_index = body.get("index")
        try:
            target = int(raw_index)
        except (TypeError, ValueError):
            return web.json_response({"ok": False, "error": "index 必须是整数"})
        if target < 0:
            return web.json_response({"ok": False, "error": "index 不能是负数"})

    from .nodes import _load_state, _save_state, _state_lock, set_index_all

    if node:
        # 项目隔离后游标在「节点|音频」键下，裸 key 也可能还在 —— 全部一起清
        # （2026-11-20 前只清裸 key，「回到第 1 段」按了等于没按）
        changed = set_index_all(node, target)      # 自带锁 + 脏数据保护
    else:
        with _state_lock:
            _save_state({})

    if node:
        return web.json_response({"ok": True, "index": target, "changed": changed})
    return web.json_response({"ok": True, "all": True})


# ---------------------------------------------------------------- PromptVault

async def _read_json_body(request):
    """
    读请求体并收敛成 dict。

    畸形请求（字符串 / 数组 / 数字 / 空 body）一律当「什么都没填」处理 ——
    否则 body.get 会 AttributeError 变成 500，前端只能看到「服务器错误」。
    """
    try:
        body = await request.json()
    except Exception:
        return {}
    if not isinstance(body, dict):
        return {}
    return body


def _filters_from_body(kind, body):
    """
    把请求体里的筛选字段翻译成 pv_store.get_slim 的关键字参数。

    三种 kind 的筛选维度完全不同（图片按分类 id，资产按分类名 + 项目，词库按类型），
    所以集中在这里翻译，避免每个 handler 各写一遍、字段名写错一个就静默失效。
    """
    k = str(kind or "").strip().lower()
    if k in ("asset", "assets"):
        return {
            "category": str(body.get("category") or ""),
            "project": str(body.get("project") or ""),
        }
    if k in ("text", "loras", "edits", "system-prompts", "system_prompts"):
        return {"text_type": str(body.get("textType") or "loras")}
    return {"category_id": str(body.get("categoryId") or "")}


async def pv_categories(request):
    """
    返回 PromptVault 的分类路径列表，前端用来填「分类」下拉框。

    为什么不让前端直接调 PromptVault：那边的服务只监听 127.0.0.1，而且
    刻意不发 Access-Control-Allow-Origin（防止任意网页读到本地数据），
    浏览器会拦掉跨源响应。所以只能由 ComfyUI 后端代转一次。

    body: {"addr": "127.0.0.1:8766", "kind": "image"|"asset"}
          （addr 留空 = 自动发现 8765-8775；kind 缺省 = image，向后兼容）
    返回: {"ok": true, "categories": [{"path","id","level","parentPath"}]}
          kind=asset 时额外有 "projects": ["角色", ..., "未分项目"]
          连不上时 {"ok": false, "error": "PromptVault 未运行（试过 8765-8775）..."}
    """
    body = await _read_json_body(request)
    addr = body.get("addr", "")
    kind = str(body.get("kind") or "image").strip().lower()

    loop = asyncio.get_running_loop()

    if kind in ("asset", "assets"):
        from . import pv_client
        # 资产图的分类/项目是从资产列表聚合出来的（桥接口没有单独的列表接口）
        result = await loop.run_in_executor(None, pv_client.asset_facet_choices, addr)
        return web.json_response(result)

    # kind=image 的行为与改造前**完全一致**，只是 build_category_paths 多给了 parentPath
    from .pv_client import list_category_paths

    # 网络请求最长 3 秒，绝不能放在事件循环里同步跑，否则 ComfyUI 整个假死
    result = await loop.run_in_executor(None, list_category_paths, addr)
    return web.json_response(result)


# ---------------------------------------------------------------- PromptVault v2
#
# 下面 4 个接口是面板（web/js/lib/*）用的数据入口。
#
# 铁律：**所有网络调用必须走 loop.run_in_executor**。
# urllib 是同步阻塞的，直接 await 一个同步函数会让 aiohttp 的事件循环停住 ——
# 表现是「点开面板的瞬间整个 ComfyUI 界面假死，进度条都不动」。
# 这和现有 pv_categories 的写法保持一致。

async def pv_list(request):
    """
    分页列表（面板的主数据源）。

    body: {"addr":"", "kind":"image"|"asset"|"text",
           "categoryId":"", "category":"", "project":"", "textType":"loras",
           "q":"", "page":1, "pageSize":40, "refresh":false}
    返回: {"ok":true, "total":9328, "page":1, "pageSize":40, "pages":234,
           "addr":"http://127.0.0.1:8765", "tookMs":12, "items":[...]}

    items 字段按 kind 精简（image: id/name/categoryId/width/height），
    **不含 positive/negative/params 长文本** —— 那些由 pv_meta 按 id 单独取。
    """
    body = await _read_json_body(request)
    addr = str(body.get("addr") or "")
    kind = str(body.get("kind") or "image")
    q = str(body.get("q") or "")
    page_no = body.get("page", 1)
    page_size = body.get("pageSize", 40)
    refresh = bool(body.get("refresh"))
    filters = _filters_from_body(kind, body)

    def _work():
        from . import pv_client, pv_store

        started = time.perf_counter()
        items, err = pv_store.get_slim(kind, addr, refresh=refresh, **filters)
        if err:
            return {"ok": False, "error": err}

        haystack = None
        if q.strip():
            # 图片的 positive/negative/params 不在精简列表里，搜索要单独拿全文
            haystack, hay_err = pv_store.search_haystack(kind, addr, **filters)
            if hay_err:
                return {"ok": False, "error": hay_err}

        result = pv_store.page(items, q, page_no, page_size, haystack=haystack)
        return {
            "ok": True,
            "total": result["total"],
            "page": result["page"],
            "pageSize": result["pageSize"],
            "pages": result["pages"],
            "addr": pv_client.resolve_base(addr) or "",
            "tookMs": int((time.perf_counter() - started) * 1000),
            "items": result["items"],
        }

    loop = asyncio.get_running_loop()
    payload = await loop.run_in_executor(None, _work)
    return web.json_response(payload)


async def pv_meta(request):
    """
    按 id 批量取完整元数据（执行阶段用：工作流里存的是 id 清单）。

    body: {"addr":"", "kind":"image"|"asset"|"text", "ids":["a1","a2"], "textType":"loras"}
    返回: {"ok":true, "items":[完整元数据...], "missing":["已失效的 id"]}

    missing 里的 id 是 PromptVault 里已经不存在的（用户删了图），
    节点据此跳过并提示，**不是错误**。
    """
    body = await _read_json_body(request)
    addr = str(body.get("addr") or "")
    kind = str(body.get("kind") or "image")
    ids = body.get("ids")
    if not isinstance(ids, list):
        ids = []
    text_type = str(body.get("textType") or "loras")

    def _work():
        from . import pv_store

        k = kind.strip().lower()
        if k in ("asset", "assets"):
            return pv_store.lookup_assets(addr, ids)
        if k in ("text", "loras", "edits", "system-prompts", "system_prompts"):
            return pv_store.lookup_text(addr, text_type, ids)
        return pv_store.lookup_images(addr, ids)

    loop = asyncio.get_running_loop()
    items, missing, err = await loop.run_in_executor(None, _work)
    if err:
        return web.json_response({"ok": False, "error": err, "items": [], "missing": []})
    return web.json_response({"ok": True, "items": items or [], "missing": missing or []})


async def pv_thumb(request):
    """
    缩略图 / 原图代理（前端直接当 <img src> 用，所以是 GET）。

    为什么必须走后端代理：PromptVault 只监听回环且刻意不发 CORS 头，
    浏览器里 <img src="http://127.0.0.1:8765/..."> 会被拦掉。

    query: id=<id>&kind=image|asset&size=thumb|full
    返回: 二进制 + 透传的 Content-Type + Cache-Control: public, max-age=600
          失败 404（前端 img.onerror 换占位块）/ 503（PromptVault 没开）

    注意必须用 web.Response(body=...) 而不是 json_response —— 后者会把
    bytes 当 JSON 序列化，图片直接变成一串数字。
    """
    item_id = request.query.get("id", "")
    kind = request.query.get("kind", "image")
    size = request.query.get("size", "thumb")
    addr = request.query.get("addr", "")

    def _work():
        from . import pv_store
        return pv_store.thumb(kind, addr, item_id, size)

    loop = asyncio.get_running_loop()
    data, mime, err = await loop.run_in_executor(None, _work)

    if err or not data:
        message = err or "图片不存在"
        # PromptVault 没开是「服务不可用」，不是「这张图不存在」——
        # 区分开，前端才能决定是提示用户开 PromptVault 还是画占位块
        status = 503 if "未运行" in message else 404
        return web.json_response({"ok": False, "error": message}, status=status)

    return web.Response(
        body=data,
        content_type=mime or "application/octet-stream",
        headers={"Cache-Control": "public, max-age=600"},
    )


async def pv_random(request):
    """
    从**当前筛选下的全部记录**里随机抽 N 个不重复 id。

    body: {"addr":"", "kind":"image", "categoryId":"", "category":"", "project":"",
           "textType":"loras", "q":"", "n":4, "exclude":["a1"]}
    返回: {"ok":true, "ids":["x9","x3"], "total":17726}

    为什么必须放后端：随机范围是「当前筛选下全部 N 张」，
    而前端手里只有当前页 40 张 —— 在 40 张里抽，用户两次就发现「随机总是这几个」。
    """
    body = await _read_json_body(request)
    addr = str(body.get("addr") or "")
    kind = str(body.get("kind") or "image")
    q = str(body.get("q") or "")
    n = body.get("n", 1)
    exclude = body.get("exclude")
    if not isinstance(exclude, list):
        exclude = []
    filters = _filters_from_body(kind, body)

    def _work():
        from . import pv_store
        return pv_store.sample_random(kind, addr, n=n, exclude=exclude, q=q, **filters)

    loop = asyncio.get_running_loop()
    ids, total, err = await loop.run_in_executor(None, _work)
    if err:
        return web.json_response({"ok": False, "error": err, "ids": [], "total": 0})
    return web.json_response({"ok": True, "ids": ids or [], "total": total})


# ---------------------------------------------------------------- 注册

def register_routes():
    """
    把上面这些接口挂到 ComfyUI 的 aiohttp 路由表上。

    ComfyUI 正常启动时 PromptServer.instance 一定存在；但加载顺序或测试环境下
    它可能是 None，这时返回 False，由调用方决定要不要重试。

    @returns {bool} 是否注册成功
    """
    global _ROUTES
    try:
        from server import PromptServer
        _ROUTES = PromptServer.instance.routes
    except Exception:
        _ROUTES = None

    if _ROUTES is None:
        return False

    _ROUTES.post("/dogking-tools/select_file")(select_file)
    _ROUTES.post("/dogking-tools/select_folder")(select_folder)
    # 音频分段节点用：选音频 + 波形峰值
    _ROUTES.post("/dogking-tools/select_audio")(select_audio)
    _ROUTES.post("/dogking-tools/audio_peaks")(audio_peaks)
    _ROUTES.get("/dogking-tools/audio_file")(audio_file)
    # 参考视频分段节点用：选视频 + 视频参数 + 预览代理
    _ROUTES.post("/dogking-tools/select_video")(select_video)
    _ROUTES.post("/dogking-tools/import_videos")(import_videos)
    _ROUTES.post("/dogking-tools/video_info")(video_info)
    _ROUTES.get("/dogking-tools/video_file")(video_file)
    # 参考图：多选对话框 + 缩略图/原图代理
    _ROUTES.post("/dogking-tools/select_images")(select_images)
    # 浏览器 <input type="file"> 上传入口（三端面板共用，流式落盘）
    _ROUTES.post("/dogking-tools/upload_media")(upload_media)
    _ROUTES.post("/dogking-tools/import_refs")(import_refs)
    _ROUTES.get("/dogking-tools/image_file")(image_file)
    # H3 全能参考聚合面板用：读参考图原始宽高（不下载原图）
    _ROUTES.post("/dogking-tools/image_info")(image_info)
    # 分段提示词文件：读文件 + 按片段名匹配提示词/参考图
    _ROUTES.post("/dogking-tools/import_prompt_file")(import_prompt_file)
    _ROUTES.post("/dogking-tools/count")(count)
    _ROUTES.post("/dogking-tools/list_images")(list_images)
    _ROUTES.get("/dogking-tools/resolution_presets")(resolution_presets)
    _ROUTES.post("/dogking-tools/reset")(reset)
    _ROUTES.post("/dogking-tools/pv_categories")(pv_categories)
    # v2 面板数据接口（4 条）。pv_thumb 是 GET —— 前端要能直接当 <img src> 用
    _ROUTES.post("/dogking-tools/pv_list")(pv_list)
    _ROUTES.post("/dogking-tools/pv_meta")(pv_meta)
    _ROUTES.post("/dogking-tools/pv_random")(pv_random)
    _ROUTES.get("/dogking-tools/pv_thumb")(pv_thumb)
    return True


def register_routes_async(retries=40, interval=1.0):
    """PromptServer 还没就绪时，后台等它起来再注册。"""
    def _worker():
        for _ in range(retries):
            time.sleep(interval)
            if register_routes():
                print("[dogking-tools] 后端接口已延迟注册成功")
                return
        print("[dogking-tools] 后端接口注册失败：PromptServer 一直没就绪")

    threading.Thread(target=_worker, daemon=True).start()
