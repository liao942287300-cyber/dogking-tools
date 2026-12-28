# -*- coding: utf-8 -*-
"""路径解析测试：媒体路径只允许 input 目录内的相对路径，绝对/UNC/越狱一律拒绝"""
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("n", os.path.join(HERE, "nodes.py"))
n = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n)

# 注册审核要求：_resolve_path 不再放行任意绝对路径，只认 input 内相对路径。
CASES = [
    ("盘符绝对路径", r"C:\Users\demo\Downloads\a.png", False),
    ("带 BOM 绝对路径", "\ufeffC:\\Users\\demo\\a.png", False),
    ("带双引号绝对路径", '"C:\\Users\\demo\\a.png"', False),
    ("全角冒号盘符", "C：\\Users\\demo\\a.png", False),
    ("正斜杠盘符", "C:/Users/demo/a.png", False),
    ("UNC 网络共享", "\\\\nas\\share\\a.png", False),
    ("正斜杠 UNC", "//nas/share/a.png", False),
    ("根锚定路径", "/etc/passwd", False),
    ("父目录越狱", "../a.png", False),
    # 相对路径：解析到 input 目录内（独立测试环境回退到 cwd/input），结果是绝对路径
    ("相对路径", "dogking-tools/a.png", True),
    ("反斜杠相对子目录", ".\\dogking-tools\\a.png", True),
]

passed, failed = [], []
for name, raw, expect_ok in CASES:
    got = n._resolve_path(raw)
    ok = bool(got) if expect_ok else (got == "")
    (passed if ok else failed).append(name)
    print(f"{'PASS' if ok else 'FAIL'} {name:14s} -> {got!r}")

print()
print(f"通过 {len(passed)} / 失败 {len(failed)}")
if failed:
    print("失败:", failed)
    sys.exit(1)


# ---------------------------------------------------------------- 提示词文件安全解析
# 注册审核要求：提示词只能读 ComfyUI input 目录内的相对路径，禁止盘符 / UNC / 根路径 / .. 越狱。
import tempfile

_root = tempfile.mkdtemp()
os.makedirs(os.path.join(_root, "sub"), exist_ok=True)
with open(os.path.join(_root, "ok.txt"), "w", encoding="utf-8") as f:
    f.write("line1\nline2\n")
with open(os.path.join(_root, "sub", "nested.csv"), "w", encoding="utf-8") as f:
    f.write("a,b,prompt\n1,2,hi\n")
with open(os.path.join(_root, "bad.exe"), "w", encoding="utf-8") as f:
    f.write("nope")
n._INPUT_ROOT_OVERRIDE = _root

SEC_CASES = [
    ("相对 txt", "ok.txt", True),
    ("相对 csv 子目录", "sub/nested.csv", True),
    ("带引号/BOM", "\ufeff\"ok.txt\"", True),
    ("反斜杠子目录", ".\\sub\\nested.csv", True),
    ("盘符绝对路径", r"C:\Windows\win.ini", False),
    ("正斜杠盘符", "C:/Windows/win.ini", False),
    ("根锚定路径", "/etc/passwd", False),
    ("反斜杠根路径", "\\Windows\\win.ini", False),
    ("UNC 网络共享", "\\\\nas\\share\\a.txt", False),
    ("正斜杠 UNC", "//nas/share/a.txt", False),
    ("父目录越狱", "../ok.txt", False),
    ("子目录越狱", "sub/../../ok.txt", False),
    ("全角冒号盘符", "C：\\Windows\\win.ini", False),
    ("非 txt/csv 扩展名", "bad.exe", False),
]
sec_failed = []
for name, raw, expect_ok in SEC_CASES:
    real, err = n._resolve_input_file(raw)
    ok = (real is not None) if expect_ok else (real is None and bool(err))
    if not ok:
        sec_failed.append((name, real, err))
    print(f"{'PASS' if ok else 'FAIL'} [安全] {name:18s} -> {real!r} / {err!r}")

# 错误信息不能回显绝对路径或系统错误
prompts, err = n.read_prompts(r"C:\Windows\win.ini")
no_leak = (not prompts) and err and ("C:\\" not in err) and ("win.ini" not in err)
print(f"{'PASS' if no_leak else 'FAIL'} [安全] 错误不回显路径 -> {err!r}")
if not no_leak:
    sec_failed.append(("错误不回显路径", err, None))

# 符号链接指向 input 外也必须拒绝
try:
    link = os.path.join(_root, "escape.txt")
    target = os.path.join(tempfile.mkdtemp(), "secret.txt")
    with open(target, "w", encoding="utf-8") as f:
        f.write("secret")
    if not os.path.exists(link):
        os.symlink(target, link)
    real, err = n._resolve_input_file("escape.txt")
    sym_ok = real is None
    print(f"{'PASS' if sym_ok else 'FAIL'} [安全] 符号链接越狱 -> {real!r} / {err!r}")
    if not sym_ok:
        sec_failed.append(("符号链接越狱", real, err))
except OSError as e:
    print(f"SKIP [安全] 符号链接测试（当前环境无权限）：{e}")

if sec_failed:
    print("安全失败:", sec_failed)
    sys.exit(1)
print(f"安全用例通过 {len(SEC_CASES)} + 错误回显/符号链接检查")
