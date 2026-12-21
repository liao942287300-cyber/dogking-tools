"""静态区域锁定 v2（防灯牌漂移，不改动其余画面、零抖动）—— 成片后处理。

v1 的问题：为了跟随几何漂移，对每一帧整体做 ECC 仿射校正，
逐帧估计误差会让整幅画面抖动。v2 改为：
  1. 不再对整帧做任何 warp，矩形区域以外的像素原样输出，零抖动、零重采样；
  2. 只把第 0 帧（锚定帧）的静态矩形区域羽化后回贴到每一帧；
  3. 回贴矩形自动向外扩 margin 像素（默认 14），用来盖住原画面里灯牌自身的小幅漂移，
     羽化边落在静止墙面上，不会露边。

用法：
  python static_bg_lock.py 输入.mp4 输出.mp4 --rect 100 190 520 205 --feather 14 --margin 14
（旧的 --warp 1 保留用于对照，默认关闭）
"""

import argparse
import os
import subprocess

import cv2
import numpy as np


def make_mask(h, w, rect, feather, margin):
    x0, y0, rw, rh = rect
    x0 = max(0, x0 - margin); y0 = max(0, y0 - margin)
    x1 = min(w, x0 + rw + margin * 2); y1 = min(h, y0 + rh + margin * 2)
    m = np.zeros((h, w), np.float32)
    m[y0:y1, x0:x1] = 1.0
    if feather > 0:
        m = cv2.GaussianBlur(m, (0, 0), feather * 0.5)
    return m[..., None]


def lock_video(src, dst, rect, feather=14.0, margin=14, anchor=0, scale=0.25, crf=16, warp_enable=False):
    cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        raise RuntimeError(f"打不开视频: {src}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    ref = None
    for _ in range(anchor + 1):
        ok, fr = cap.read()
        if not ok:
            raise RuntimeError("读不到锚定帧")
        ref = fr

    sw, sh = max(16, int(w * scale)), max(16, int(h * scale))
    x0, y0, rw, rh = rect
    rx0, ry0 = int(x0 * scale), int(y0 * scale)
    rx1, ry1 = int((x0 + rw) * scale), int((y0 + rh) * scale)

    def small_gray(im):
        g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY)
        return cv2.resize(g, (sw, sh), interpolation=cv2.INTER_AREA).astype(np.float32)

    ref_small = small_gray(ref) if warp_enable else None
    mask = make_mask(h, w, rect, feather, margin)

    ff = os.environ.get("FFMPEG_EXE") or "ffmpeg"
    cmd = [ff, "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24",
           "-s", f"{w}x{h}", "-r", f"{fps}", "-i", "-",
           "-c:v", "libx264", "-crf", str(crf), "-preset", "medium", "-pix_fmt", "yuv420p",
           "-movflags", "+faststart", dst]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)

    def emit(frame):
        proc.stdin.write(frame.tobytes())

    emit(ref)
    processed = 1
    last_warp = np.eye(2, 3, dtype=np.float32)

    while True:
        ok, fr = cap.read()
        if not ok:
            break
        aligned = fr
        if warp_enable:
            try:
                gs = small_gray(fr)
                warp = last_warp.copy()
                _, warp = cv2.findTransformECC(
                    ref_small, gs, warp, cv2.MOTION_AFFINE,
                    (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 120, 1e-4))
                last_warp = warp
                W = warp.copy(); W[0, 2] /= scale; W[1, 2] /= scale
                aligned = cv2.warpAffine(fr, W, (w, h),
                                         flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP,
                                         borderMode=cv2.BORDER_REPLICATE)
            except cv2.error:
                aligned = fr
        # 只在矩形内做羽化混合；矩形外就是原始帧字节，不动
        out = (ref.astype(np.float32) * mask + aligned.astype(np.float32) * (1.0 - mask)).clip(0, 255).astype(np.uint8)
        emit(out)
        processed += 1
        if processed % 120 == 0:
            print(f"  {processed}/{n} 帧", flush=True)

    cap.release()
    proc.stdin.close()
    proc.wait()
    return processed, w, h, fps


def mux_audio(noaudio, original, dst, ff="ffmpeg"):
    tmp = dst + ".tmp.mp4"
    os.replace(dst, tmp)
    cmd = [ff, "-y", "-loglevel", "error", "-i", tmp, "-i", original,
           "-map", "0:v:0", "-map", "1:a?", "-c:v", "copy", "-c:a", "copy",
           "-shortest", "-movflags", "+faststart", dst]
    r = subprocess.run(cmd)
    if r.returncode == 0 and os.path.exists(dst):
        os.remove(tmp)
    else:
        os.replace(tmp, dst)
        print("音频合并失败，保留无音轨版本")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src"); ap.add_argument("dst")
    ap.add_argument("--rect", nargs=4, type=int, required=True, metavar=("X", "Y", "W", "H"))
    ap.add_argument("--feather", type=float, default=14.0)
    ap.add_argument("--margin", type=int, default=14)
    ap.add_argument("--anchor", type=int, default=0)
    ap.add_argument("--scale", type=float, default=0.25)
    ap.add_argument("--crf", type=int, default=16)
    ap.add_argument("--warp", type=int, default=0)
    a = ap.parse_args()
    ff = r"C:\ffmpeg\bin\ffmpeg.exe" if os.path.exists(r"C:\ffmpeg\bin\ffmpeg.exe") else "ffmpeg"
    os.environ["FFMPEG_EXE"] = ff
    n, w, h, fps = lock_video(a.src, a.dst, tuple(a.rect), a.feather, a.margin, a.anchor, a.scale, a.crf, bool(a.warp))
    mux_audio(a.dst, a.src, a.dst, ff)
    print(f"完成: {a.dst} ({w}x{h} {fps:.2f}fps, {n}帧, warp={'on' if a.warp else 'off'})")


if __name__ == "__main__":
    main()