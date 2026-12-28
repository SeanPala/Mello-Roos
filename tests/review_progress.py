"""Run with python3 tests/review_progress.py on macOS/Linux after dotnet build web.
Uses a temporary library and fake PDF/model tools. No API key or network service needed.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4


def exercise(base):
    def call(path, data=None, run=None):
        headers = {"Content-Type": "application/json"}
        if run:
            headers["X-Extraction-Run"] = run
        request = Request(base + path, None if data is None else json.dumps(data).encode(), headers)
        try:
            response = urlopen(request, timeout=10)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.loads(response.read() or b"{}")

    def start(run, name="waiting.pdf"):
        return call("/api/cfd-review/library", {"relativePath": name, "directPath": True}, run)

    def wait(run, text):
        for _ in range(100):
            status, body = call(f"/api/extract/{run}/progress")
            if status == 200 and text in body["step"]:
                return body["history"]
            time.sleep(.05)
        raise AssertionError((text, status, body))

    def cancel(run, pending):
        assert call(f"/api/extract/{run}/cancel", {})[0] == 202
        assert pending.result(timeout=3)[0] == 499
        assert call(f"/api/extract/{run}/progress")[0] == 404

    with ThreadPoolExecutor(2) as pool:
        first, second = str(uuid4()), str(uuid4())
        active = pool.submit(start, first)
        history = wait(first, "Tesseract")
        assert "Page 1 of 1" in history[-1]["step"]
        assert any("Rendering" in h["step"] for h in history)
        assert call(f"/api/extract/{first}/progress?after={len(history)}")[1]["history"] == []
        assert start(first)[0] == 409
        queued = pool.submit(start, second)
        wait(second, "available extractor")
        cancel(second, queued)
        cancel(first, active)
        status, error = start(str(uuid4()), "text.pdf")
        assert status == 422 and "rate limit" in error["error"], error
        assert "Waiting for" in error["error"] and "private" not in error["error"]


if __name__ == "__main__":
    web = Path(__file__).resolve().parents[1] / "web"
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        (root / "waiting.pdf").write_text("scan")
        (root / "text.pdf").write_text("text")
        for name, body in {
            "pdfinfo": "echo 'Pages: 1'",
            "pdftotext": 'if grep -q text "$6"; then echo "special tax ' + "a"*400 + '"; fi',
            "pdftoppm": 'for prefix do :; done; touch "$prefix-1.png"',
            "tesseract": "exec sleep 15",
            "model": "echo private rate_limit >&2; exit 1",
        }.items():
            tool = root / name
            tool.write_text("#!/bin/sh\n" + body + "\n")
            tool.chmod(0o700)
        env = dict(os.environ, PATH=folder + os.pathsep + os.environ["PATH"],
                   MELLOROOS_RMA_LIBRARY_ROOT=folder, MELLOROOS_BAML_PATH=str(root / "model"),
                   MELLOROOS_WEB_REQUIRE_LOGIN="false", MELLOROOS_WEB_BEHIND_LOCAL_PROXY="false",
                   OPENAI_API_KEY="test")
        with subprocess.Popen(["dotnet", "bin/Debug/net10.0/MelloRoos.Web.dll",
                               "--urls", "http://127.0.0.1:0"], env=env, cwd=web,
                              stdout=subprocess.PIPE, text=True) as server:
            try:
                address = next(line.split("Now listening on: ")[1].strip()
                               for line in server.stdout if "Now listening on:" in line)
                exercise(address)
                print("Review progress checks passed")
            finally:
                server.terminate()
