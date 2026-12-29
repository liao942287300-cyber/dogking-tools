# -*- coding: utf-8 -*-
"""浏览器上传入口 /dogking-tools/upload_media 的回归测试。"""

import asyncio
import importlib
import os
import sys
import types

import aiohttp
from aiohttp import FormData, web
from aiohttp.test_utils import TestClient, TestServer

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG_NAME = "dk_upload_media_test_pkg"


def _load_modules():
    if PKG_NAME not in sys.modules:
        pkg = types.ModuleType(PKG_NAME)
        pkg.__path__ = [HERE]
        sys.modules[PKG_NAME] = pkg
    server = importlib.import_module(PKG_NAME + ".server")
    nodes = importlib.import_module(PKG_NAME + ".nodes")
    return server, nodes


async def _with_client(fn):
    server, nodes = _load_modules()
    app = web.Application()
    app.router.add_post("/dogking-tools/upload_media", server.upload_media)
    async with TestClient(TestServer(app)) as client:
        await fn(client, server)


def _post_upload(client, kind, filename, payload, probe=False):
    form = FormData()
    form.add_field("file", payload, filename=filename, content_type="application/octet-stream")
    url = f"/dogking-tools/upload_media?kind={kind}"
    if probe:
        url += "&probe=1"
    return client.post(url, data=form)


def test_upload_image_streams_to_input_and_cleans_name(tmp_path):
    server, nodes = _load_modules()
    old = nodes._INPUT_ROOT_OVERRIDE
    nodes._INPUT_ROOT_OVERRIDE = str(tmp_path)
    try:
        async def case(client, _server):
            raw = b"\x89PNG\r\n\x1a\nfake-png-bytes"
            resp = await _post_upload(client, "image", "参考 图../evil.PNG", raw)
            assert resp.status == 200
            data = await resp.json()
            assert data["ok"] is True
            assert data["name"] == "evil.PNG"
            assert data["path"].startswith("dogking-tools/refs/")
            assert ".." not in data["path"].split("/")
            saved = tmp_path / data["path"]
            assert saved.read_bytes() == raw
            # 同内容重复上传复用同一个文件，不产生副本
            resp2 = await _post_upload(client, "image", "evil.PNG", raw)
            data2 = await resp2.json()
            assert data2["path"] == data["path"]
            assert len(list((tmp_path / "dogking-tools" / "refs").iterdir())) == 1

        asyncio.run(_with_client(case))
    finally:
        nodes._INPUT_ROOT_OVERRIDE = old


def test_upload_rejects_wrong_extension_and_unknown_kind(tmp_path):
    server, nodes = _load_modules()
    old = nodes._INPUT_ROOT_OVERRIDE
    nodes._INPUT_ROOT_OVERRIDE = str(tmp_path)
    try:
        async def case(client, _server):
            resp = await _post_upload(client, "image", "evil.exe", b"MZ")
            assert resp.status == 400
            data = await resp.json()
            assert data["ok"] is False and "文件类型" in data["error"]

            resp2 = await _post_upload(client, "unknown", "a.png", b"x")
            assert resp2.status == 400
            data2 = await resp2.json()
            assert data2["ok"] is False and "kind" in data2["error"]

        asyncio.run(_with_client(case))
    finally:
        nodes._INPUT_ROOT_OVERRIDE = old


def test_upload_prompt_and_audio_to_their_folders(tmp_path):
    server, nodes = _load_modules()
    old = nodes._INPUT_ROOT_OVERRIDE
    nodes._INPUT_ROOT_OVERRIDE = str(tmp_path)
    try:
        async def case(client, _server):
            resp = await _post_upload(client, "prompt", "seg.json", b'{"segments": []}')
            assert resp.status == 200
            data = await resp.json()
            assert data["path"].startswith("dogking-tools/prompts/")
            assert (tmp_path / data["path"]).read_bytes() == b'{"segments": []}'

            resp2 = await _post_upload(client, "audio", "voice.wav", b"RIFFfake")
            assert resp2.status == 200
            data2 = await resp2.json()
            assert data2["path"].startswith("dogking-tools/audio/")
            assert (tmp_path / data2["path"]).read_bytes() == b"RIFFfake"

        asyncio.run(_with_client(case))
    finally:
        nodes._INPUT_ROOT_OVERRIDE = old