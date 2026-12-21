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


# ---------------------------------------------------------------- Manager 同款 /free 两个功能

def _find_prompt_queue():
    """拿运行中的 ComfyUI PromptServer.prompt_queue（主循环处理 /free 标志用的队列）。"""
    try:
        from server import PromptServer
        inst = getattr(PromptServer, "instance", None)
        q = getattr(inst, "prompt_queue", None)
        if q is not None and hasattr(q, "set_flag"):
            return q
    except Exception:
        pass
    return None


def _fallback_manager_free(unload_models=True, free_memory=False):
    """拿不到 prompt_queue 时的兜底：在节点内直接做等价动作。"""
    details = []
    if free_memory:
        removed, est_bytes, cache_details = clear_execution_caches(True, True)
        details.append("outputs/objects 清 %d 条/%.1fMB" % (removed, est_bytes / (1024 * 1024)))
        details.extend(cache_details)
    gc.collect()
    try:
        import comfy.model_management as mm
        if unload_models:
            mm.unload_all_models()
            details.append("unload_all_models")
        mm.soft_empty_cache()
    except Exception as e:
        details.append("comfy 回收失败:%s" % e)
    _trim_own_working_set()
    gc.collect()
    return "；".join(details) if details else "已执行"


def _request_manager_free(unload_models=True, free_memory=False):
    """
    复刻 ComfyUI Manager 两个吸尘器按钮：走 /free 同一套 prompt_queue 标志，
    由 ComfyUI 主循环在当前 prompt 结束后执行（卸载模型 / executor.reset / gc / empty_cache）。

    @returns {(bool, str)} (是否走队列, 报告)
    """
    q = _find_prompt_queue()
    if q is not None:
        if unload_models:
            q.set_flag("unload_models", True)
        if free_memory:
            q.set_flag("free_memory", True)
        flags = []
        if unload_models:
            flags.append("unload_models")
        if free_memory:
            flags.append("free_memory")
        return True, "已提交主循环标志 %s（/free 同款，当前 prompt 结束后执行）" % "+".join(flags)

    # 兜底模式
    report = _fallback_manager_free(unload_models, free_memory)
    return False, "未找到 prompt_queue，已在节点内直接执行：" + report


class DogkingManagerCleanup:
    """
    ComfyUI Manager 两个清理按钮二合一：
      模式=卸载模型             → /free {"unload_models": true}，只卸载模型
      模式=释放模型与节点缓存   → /free {"unload_models": true, "free_memory": true}，卸载模型 + 清节点执行缓存
    两个动作都通过 prompt_queue 标志交给 ComfyUI 主循环，在当前 prompt 结束后执行。
    """

    MODE_UNLOAD = "卸载模型"
    MODE_FREE = "释放模型与节点缓存"

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "模式": ([cls.MODE_UNLOAD, cls.MODE_FREE], {
                    "default": cls.MODE_FREE,
                    "tooltip": "卸载模型 = Manager 第一个按钮；释放模型与节点缓存 = Manager 第二个按钮（多清 execution 节点缓存）",
                }),
            },
            "optional": {
                "触发输入": ("*", {
                    "tooltip": "把段尾任意输出接过来，确保节点在流程末尾执行；实际清理由主循环在当前 prompt 结束后完成",
                }),
            },
        }

    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("报告",)
    FUNCTION = "run"
    CATEGORY = "dogking-tools"
    OUTPUT_NODE = True
    DESCRIPTION = "同 ComfyUI Manager 两个清理按钮：选「卸载模型」只卸模型；选「释放模型与节点缓存」卸模型+清节点执行缓存+释放显存/内存"

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return time.time()

    def run(self, 模式=None, **kwargs):
        if 模式 is None:
            模式 = self.MODE_FREE
        _ = kwargs.get("触发输入")
        free_memory = (模式 == self.MODE_FREE)
        rss_before, avail_before = _mem_info_mb()
        queued, msg = _request_manager_free(unload_models=True, free_memory=free_memory)
        if not queued:
            rss_after, avail_after = _mem_info_mb()
            msg += " | 进程内存 %.1f→%.1f MB，系统可用 %.1f→%.1f MB" % (
                rss_before, rss_after, avail_before, avail_after)
        label = "释放模型与节点缓存" if free_memory else "卸载模型"
        report = "%s：%s" % (label, msg)
        print("[dogking-tools] " + report)
        return (report,)


NODE_CLASS_MAPPINGS = {
    "DogkingManagerCleanup": DogkingManagerCleanup,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "DogkingManagerCleanup": "清理模型与缓存（dogking-tools）",
}

# 插件加载时就把登记钩子装上（此时 prompt_worker 线程通常还没启动）
try:
    _install_executor_hook()
except Exception:
    pass