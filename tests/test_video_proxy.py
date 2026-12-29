# -*- coding: utf-8 -*-
"""视频预览代理路径解析的回归测试。"""

import importlib
import os
import sys
import types

import pytest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG_NAME = "dk_video_proxy_test_pkg"


def _load_modules():
    if PKG_NAME not in sys.modules:
        pkg = types.ModuleType(PKG_NAME)
        pkg.__path__ = [HERE]
        sys.modules[PKG_NAME] = pkg
    server = importlib.import_module(PKG_NAME + ".server")
    nodes = importlib.import_module(PKG_NAME + ".nodes")
    audio_split = importlib.import_module(PKG_NAME + ".audio_split")
    video_split = importlib.import_module(PKG_NAME + ".video_split")
    return server, nodes, audio_split, video_split


def test_video_proxy_accepts_resolved_absolute_input_path(tmp_path):
    server, nodes, audio_split, video_split = _load_modules()
    old_root = nodes._INPUT_ROOT_OVERRIDE
    old_probe = video_split.probe_video
    nodes._INPUT_ROOT_OVERRIDE = str(tmp_path)
    try:
        folder = tmp_path / "dogking-tools" / "video"
        folder.mkdir(parents=True)
        clip = folder / "clip.mp4"
        clip.write_bytes(b"fake-video")
        rel_path = "dogking-tools/video/clip.mp4"
        resolved = audio_split.resolve_audio_path(rel_path)
        assert resolved and os.path.isabs(resolved)

        # 安全边界不变：外部解析器仍然只认 input 内相对路径
        assert audio_split.resolve_audio_path(resolved) == ""

        video_split.probe_video = lambda _p: {"width": 1920, "height": 1080, "fps": 24.0}
        # 路由传入的是已经解析好的绝对路径，不能再被二次解析拒绝
        preview, normalized = server._video_proxy_for(resolved)
        assert normalized is False
        assert os.path.normcase(preview) == os.path.normcase(os.path.realpath(str(clip)))

        # 直接传相对路径也保持兼容
        preview_rel, normalized_rel = server._video_proxy_for(rel_path)
        assert normalized_rel is False
        assert os.path.normcase(preview_rel) == os.path.normcase(os.path.realpath(str(clip)))
    finally:
        nodes._INPUT_ROOT_OVERRIDE = old_root
        video_split.probe_video = old_probe


def test_video_proxy_rejects_absolute_path_outside_input(tmp_path):
    server, nodes, _audio_split, _video_split = _load_modules()
    old_root = nodes._INPUT_ROOT_OVERRIDE
    input_root = tmp_path / "input"
    input_root.mkdir()
    outside = tmp_path / "outside.mp4"
    outside.write_bytes(b"fake-video")
    nodes._INPUT_ROOT_OVERRIDE = str(input_root)
    try:
        with pytest.raises(FileNotFoundError):
            server._video_proxy_for(str(outside))

        inside_audio = input_root / "voice.wav"
        inside_audio.write_bytes(b"fake-audio")
        with pytest.raises(FileNotFoundError):
            server._video_proxy_for(str(inside_audio))
    finally:
        nodes._INPUT_ROOT_OVERRIDE = old_root