"""
dogking-tools —— 清执行缓存（真正释放 ComfyUI 节点输出缓存占用的内存）

解决的问题
--------------------------------------------------------------------------
ComfyUI 会把每个节点的输出留在内存里（"执行输出缓存"），方便下一次排队时
参数没变就直接复用。二采流数字人这种分段批处理工作流里，每段解码出的
IMAGE / LATENT 动辄十几 GB，这些张量跨段累积在缓存里越吃越多，导致越跑越慢。

KJNodes 的 VRAM Debug、MK 显存清理、Easy-Use 的 cleanGpuUsed 等节点都只动
显存（soft_empty_cache / gc）或自家的 TaggedCache，从来不碰 ComfyUI 的执行
输出缓存，所以对内存占用毫无效果。

这个节点的做法
--------------------------------------------------------------------------
直接找到运行中的 `execution.PromptExecutor`，清空它持有的 `CacheSet`
（execution.py 的 `PromptExecutor.caches`）：

    caches.outputs   HierarchicalCache / LRUCache / RAMPressureCache
    caches.objects   HierarchicalCache

两个缓存的数据都在 `comfy_execution.caching.BasicCache` 里：
`cache.cache`（键 -> 输出）和 `cache.subcaches`。把这两个字典清掉，张量
引用就断了，再 gc.collect() + soft_empty_cache() 把内存真正还回去。

为什么放段尾清不会弄坏当前这一段
--------------------------------------------------------------------------
同一次执行里，已经算完的上游输出还会被 `ExecutionList.execution_cache`
另外持有一份（comfy_execution/graph.py），下游取数先走这份本地副本，
所以当前这次 prompt 不受影响；被清掉的只是"跨 prompt 复用"的那份缓存。
副作用：下一个 prompt 命中不了旧缓存，所有节点从头算。

注意
--------------------------------------------------------------------------
* 本节点是输出节点，且 IS_CHANGED 返回时间戳，每次排队都必定执行。
* 必须把段尾任意一个输出（比如「分段视频合并」的画面输出）接到「触发输入」，
  节点才会排在它后面执行；不接的话会在流程一开始就执行，清不到东西。
* 访问的是 ComfyUI 私有内部结构，升级后字段变了只会打印日志跳过，不会中断流程。
"""

import ctypes
import gc
import sys
import threading
import time
import warnings
import weakref

import torch

# 通过 weakref 记住运行中的 PromptExecutor（由安装钩子登记）；gc 扫描作兜底
_EXECUTORS = []

# 是否已经在 execution.PromptExecutor 上装好登记钩子
_HOOKED = False


# ---------------------------------------------------------------- 寻找执行器

def _install_executor_hook():
    """在 execution.PromptExecutor.__init__ 上挂一层登记钩子（只装一次）。"""
    global _HOOKED
    if _HOOKED:
        return
    ex_mod = sys.modules.get("execution")
    if ex_mod is None:
        try:
            import execution as ex_mod  # noqa: F401
        except Exception:
            return
    cls = getattr(ex_mod, "PromptExecutor", None)
    if cls is None or getattr(cls, "_dogking_cache_hook", False):
        _HOOKED = True
        return
    orig_init = cls.__init__

    def patched_init(self, *args, **kwargs):
        orig_init(self, *args, **kwargs)
        try:
            _EXECUTORS[:] = [r for r in _EXECUTORS if r() is not None]
            _EXECUTORS.append(weakref.ref(self))
        except Exception:
            pass

    cls.__init__ = patched_init
    cls._dogking_cache_hook = True
    _HOOKED = True


def _find_executors():
    """返回当前存活的 PromptExecutor 实例列表（登记表 + gc 扫描去重）。"""
    _install_executor_hook()
    found = []
    seen = set()
    for ref in list(_EXECUTORS):
        obj = ref()
        if obj is not None and id(obj) not in seen:
            found.append(obj)
            seen.add(id(obj))

    ex_mod = sys.modules.get("execution")
    cls = getattr(ex_mod, "PromptExecutor", None) if ex_mod is not None else None
    if cls is not None:
        try:
            for obj in gc.get_objects():
                if id(obj) in seen:
                    continue
                try:
                    if type(obj) is cls:
                        found.append(obj)
                        seen.add(id(obj))
                        continue
                    with warnings.catch_warnings():
                        warnings.simplefilter("ignore")
                        if isinstance(obj, cls):
                            found.append(obj)
                            seen.add(id(obj))
                except Exception:
                    continue
        except Exception:
            pass
    return found


# ---------------------------------------------------------------- 估算张量占用

def _estimate_bytes(value, seen_storages, depth=0):
    """估算一个缓存值里所有 torch.Tensor 的存储字节数（按底层 storage 去重）。"""
    if depth > 5 or value is None:
        return 0
    try:
        if isinstance(value, torch.Tensor):
            storage = value.untyped_storage()
            key = (storage.data_ptr(), storage.nbytes())
            if key in seen_storages:
                return 0
            seen_storages.add(key)
            return int(storage.nbytes())
        if isinstance(value, dict):
            return sum(_estimate_bytes(v, seen_storages, depth + 1) for v in value.values())
        if isinstance(value, (list, tuple, set)):
            return sum(_estimate_bytes(v, seen_storages, depth + 1) for v in value)
        # CacheEntry 之类的命名元组 / 小对象：看它的 outputs 字段
        outputs = getattr(value, "outputs", None)
        if outputs is not None:
            return _estimate_bytes(outputs, seen_storages, depth + 1)
    except Exception:
        pass
    return 0


# ---------------------------------------------------------------- 清空缓存

def _clear_one_cache(cache, est_state):
    """
    递归清空一个 BasicCache（含 subcaches）里的数据字典。

    @param {object} cache BasicCache / HierarchicalCache / LRUCache / RAMPressureCache
    @param {dict} est_state {"removed": int, "bytes": int, "seen_storages": set}
    @returns {bool} 是否成功清到了这个缓存对象
    """
    touched = False
    seen_objs = set()
    stack = [cache]
    while stack:
        c = stack.pop()
        if c is None or id(c) in seen_objs:
            continue
        seen_objs.add(id(c))

        data = getattr(c, "cache", None)
        if isinstance(data, dict):
            for v in data.values():
                est_state["bytes"] += _estimate_bytes(v, est_state["seen_storages"])
            est_state["removed"] += len(data)
            data.clear()
            touched = True

        subs = getattr(c, "subcaches", None)
        if isinstance(subs, dict):
            for sc in list(subs.values()):
                stack.append(sc)
            subs.clear()
            touched = True

        # LRU / RAMPressure 的记账表：键已经不在了，顺手清掉防止越积越多
        for attr in ("timestamps", "used_generation", "children"):
            m = getattr(c, attr, None)
            if isinstance(m, dict):
                m.clear()

        # 已经结束的 prompt 的绑定（保留当前正在跑的 prompt 绑定，后续还要用）
        prompts = getattr(c, "prompts", None)
        ended = getattr(c, "ended", None)
        if isinstance(prompts, dict) and isinstance(ended, set) and ended:
            for pid in list(ended):
                prompts.pop(pid, None)
            ended.clear()
    return touched


def clear_execution_caches(clear_outputs=True, clear_objects=True):
    """
    清空所有存活执行器的执行输出缓存。

    @returns {(int, int, list)} (清掉的条目数, 估算字节数, 每个缓存对象的说明)
    """
    details = []
    total_removed = 0
    total_bytes = 0
    est_state = {"removed": 0, "bytes": 0, "seen_storages": set()}

    for ex in _find_executors():
        caches = getattr(ex, "caches", None)
        if caches is None:
            continue
        targets = []
        if clear_outputs:
            targets.append(("outputs", getattr(caches, "outputs", None)))
        if clear_objects:
            targets.append(("objects", getattr(caches, "objects", None)))
        for name, cache in targets:
            if cache is None:
                continue
            before_removed, before_bytes = est_state["removed"], est_state["bytes"]
            ok = _clear_one_cache(cache, est_state)
            got_removed = est_state["removed"] - before_removed
            got_bytes = est_state["bytes"] - before_bytes
            if ok:
                details.append("%s清 %d 条/%.1fMB" % (name, got_removed, got_bytes / (1024 * 1024)))

    total_removed = est_state["removed"]
    total_bytes = est_state["bytes"]
    return total_removed, total_bytes, details


# ---------------------------------------------------------------- 内存统计 / 工作集

def _mem_info_mb():
    """返回 (进程 RSS MB, 系统可用内存 MB)。拿不到就给 0。"""
    rss = avail = 0.0
    try:
        import psutil
        p = psutil.Process()
        rss = p.memory_info().rss / (1024 * 1024)
        avail = psutil.virtual_memory().available / (1024 * 1024)
        return rss, avail
    except Exception:
        pass
    try:
        if sys.platform == "win32":
            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]
            st = MEMORYSTATUSEX()
            st.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                avail = st.ullAvailPhys / (1024 * 1024)
    except Exception:
        pass
    return rss, avail


def _trim_own_working_set():
    """Windows：把当前进程的工作集还给系统（EmptyWorkingSet + SetProcessWorkingSetSize）。"""
    if sys.platform != "win32":
        return False
    ok = False
    try:
        psapi = ctypes.windll.psapi
        kernel32 = ctypes.windll.kernel32
        kernel32.GetCurrentProcess.restype = ctypes.c_void_p
        handle = kernel32.GetCurrentProcess()
        psapi.EmptyWorkingSet(ctypes.c_void_p(handle))
        kernel32.SetProcessWorkingSetSize(ctypes.c_void_p(-1), ctypes.c_size_t(-1), ctypes.c_size_t(-1))
        ok = True
    except Exception as e:
        print(f"[dogking-tools] 收缩工作集失败：{e}")
    return ok


def _schedule_deferred_release(trim_working_set=True, delay=2.0):
    """
    节点跑完这一刻，本轮 prompt 的 ExecutionList 还握着本次运行产出的引用，
    大张量要等本次 prompt 结束才真正释放。延迟一点再 gc + 收缩工作集，
    把这一轮结束后释放的内存也还回系统（只做纯 Python/系统调用，不碰 CUDA）。
    """
    def _run():
        try:
            gc.collect()
            if trim_working_set:
                _trim_own_working_set()
        except Exception:
            pass

    t = threading.Timer(delay, _run)
    t.daemon = True
    t.start()


# ---------------------------------------------------------------- 节点

class DogkingClearExecCache:
    """
    清执行缓存：真正清空 ComfyUI 的节点输出缓存（跨段累积的 IMAGE / LATENT 张量）。
    """

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "清输出缓存": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "清空执行器的 outputs 缓存（节点输出的 IMAGE / LATENT 等张量都在这里）",
                }),
                "清对象缓存": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "清空执行器的 objects 缓存（对象的内部缓存）",
                }),
                "卸载模型": ("BOOLEAN", {
                    "default": False,
                    "tooltip": "顺便把模型从显存/内存卸掉（下次排队会重新加载，按需开启）",
                }),
                "收缩工作集": ("BOOLEAN", {
                    "default": True,
                    "tooltip": "Windows 下把本进程占用的物理内存还给系统（需要管理员权限时自动跳过）",
                }),
            },
            "optional": {
                "触发输入": ("*", {
                    "tooltip": "把段尾任意输出（比如分段视频合并的画面输出）接过来，节点才会排在它后面执行",
                }),
            },
        }

    RETURN_TYPES = ("FLOAT", "INT", "STRING")
    RETURN_NAMES = ("估算释放_MB", "清掉条目", "报告")
    FUNCTION = "clear_cache"
    CATEGORY = "dogking-tools"
    OUTPUT_NODE = True
    DESCRIPTION = "真正清空 ComfyUI 执行输出缓存（节点输出缓存），释放跨段累积的 IMAGE / LATENT 张量内存"

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        # 返回时间戳：保证每次排队都真的执行，不会被缓存跳过
        return time.time()

    def clear_cache(self, 清输出缓存=True, 清对象缓存=True, 卸载模型=False, 收缩工作集=True, **kwargs):
        _ = kwargs.get("触发输入")   # 只用来建立依赖顺序，用完即放
        rss_before, avail_before = _mem_info_mb()

        removed, est_bytes, details = clear_execution_caches(清输出缓存, 清对象缓存)

        # 断开引用后回收：Python 堆 -> 显存缓存 -> 工作集
        gc.collect()
        try:
            import comfy.model_management as mm
            if 卸载模型:
                mm.unload_all_models()
            mm.soft_empty_cache()
        except Exception as e:
            details.append("comfy 内存回收调用失败:%s" % e)
        if 收缩工作集:
            _trim_own_working_set()
        gc.collect()

        rss_after, avail_after = _mem_info_mb()
        freed_mb = max(0.0, (rss_before - rss_after))
        est_mb = est_bytes / (1024 * 1024)

        if not details:
            detail_text = "未找到执行器或缓存本来就是空的"
        else:
            detail_text = "；".join(details)

        lines = [
            "清执行缓存：%s" % detail_text,
            "估算清掉张量 %.1f MB（%d 条缓存）" % (est_mb, removed),
            "进程内存 %.1f MB -> %.1f MB（-%.1f MB）" % (rss_before, rss_after, freed_mb),
            "系统可用内存 %.1f MB -> %.1f MB（+%.1f MB）" % (
                avail_before, avail_after, avail_after - avail_before),
        ]
        report = "\n".join(lines)
        print("[dogking-tools] " + report.replace("\n", " | "))
        # 本轮 prompt 结束后再做一次回收 + 收缩工作集（大张量这时才真正释放）
        _schedule_deferred_release(收缩工作集, delay=2.0)
        return (est_mb, int(removed), report)


NODE_CLASS_MAPPINGS = {
    "DogkingClearExecCache": DogkingClearExecCache,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "DogkingClearExecCache": "清执行缓存（dogking-tools）",
}

# 插件加载时就把登记钩子装上（此时 prompt_worker 线程通常还没启动）
try:
    _install_executor_hook()
except Exception:
    pass