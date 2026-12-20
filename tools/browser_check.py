"""Drive headless Chrome against a running chop-ui: open a URL, run steps, screenshot, and
print console messages and page errors. For checking the UI without a person at the screen.

usage: python tools/browser_check.py URL OUT.png [JS-step ...]
(CHOP_SHOT_FULL=1: screenshot the whole page; CHOP_SHOT_PHONE=1: a phone; CHOP_FAKE_MIC=file.wav: a fake audio input)
Each JS step is evaluated in the page (awaited), with a short pause after it.
"""

import asyncio
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request

import websockets


async def main(url: str, out: str, steps: list[str]) -> None:
    profile = tempfile.mkdtemp(prefix="chop-chrome-")
    chrome = subprocess.Popen([
        "google-chrome", "--headless=new", "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
        "--remote-debugging-port=9333", f"--user-data-dir={profile}", "--window-size=1500,1050",
        "--autoplay-policy=no-user-gesture-required",
        # CHOP_FAKE_MIC=file.wav: a fake audio input that plays that file once
        *([ "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
            f"--use-file-for-fake-audio-capture={os.environ['CHOP_FAKE_MIC']}%noloop"]
          if os.environ.get("CHOP_FAKE_MIC") else []),
        "about:blank",
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(50):
            try:
                tabs = json.load(urllib.request.urlopen("http://127.0.0.1:9333/json"))
                ws_url = next(t["webSocketDebuggerUrl"] for t in tabs if t["type"] == "page")
                break
            except Exception:
                time.sleep(0.2)
        async with websockets.connect(ws_url, max_size=50_000_000) as ws:
            n = 0
            logs: list[str] = []

            async def call(method, **params):
                nonlocal n
                n += 1
                my = n
                await ws.send(json.dumps({"id": my, "method": method, "params": params}))
                while True:
                    msg = json.loads(await ws.recv())
                    if msg.get("method") == "Runtime.consoleAPICalled":
                        a = msg["params"]["args"]
                        logs.append(f"console.{msg['params']['type']}: " + " ".join(str(x.get("value", x.get("description", ""))) for x in a))
                    elif msg.get("method") == "Runtime.exceptionThrown":
                        d = msg["params"]["exceptionDetails"]
                        logs.append("EXCEPTION: " + d.get("exception", {}).get("description", d.get("text", "")))
                    if msg.get("id") == my:
                        return msg.get("result", {})

            await call("Runtime.enable")
            await call("Page.enable")
            if os.environ.get("CHOP_SHOT_PHONE"):   # a phone-sized touch screen
                await call("Emulation.setDeviceMetricsOverride", width=412, height=915, deviceScaleFactor=2, mobile=True)
                await call("Emulation.setTouchEmulationEnabled", enabled=True, maxTouchPoints=5)
            else:
                await call("Emulation.setDeviceMetricsOverride", width=1500, height=1050, deviceScaleFactor=1, mobile=False)
            await call("Page.navigate", url=url)
            await asyncio.sleep(6)
            for step in steps:
                r = await call("Runtime.evaluate", expression=step, awaitPromise=True, returnByValue=True)
                val = r.get("result", {}).get("value")
                if "exceptionDetails" in r:
                    logs.append(f"STEP FAILED {step!r}: {r['exceptionDetails'].get('exception', {}).get('description')}")
                elif val is not None:
                    logs.append(f"step {step[:60]!r} -> {json.dumps(val)[:300]}")
                await asyncio.sleep(1.5)
            if os.environ.get("CHOP_SHOT_FULL"):   # the whole page, not just what fits the window
                m = await call("Page.getLayoutMetrics")
                size = m["cssContentSize"]
                shot = await call("Page.captureScreenshot", format="png", captureBeyondViewport=True,
                                  clip={"x": 0, "y": 0, "width": size["width"], "height": size["height"], "scale": 1})
            else:
                shot = await call("Page.captureScreenshot", format="png")
            with open(out, "wb") as f:
                f.write(base64.b64decode(shot["data"]))
            # drain any late console messages
            await call("Runtime.evaluate", expression="1")
            print("\n".join(logs) or "(no console output)")
    finally:
        chrome.terminate()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2], sys.argv[3:]))
