"""Capture PUB-03b media; --gifs-only records continuous browser animations.

Requires Python Playwright, Pillow and imageio-ffmpeg (or FFMPEG pointing to
a full FFmpeg executable). All browser traffic is restricted to the local preview.
"""

import argparse
import base64
import hashlib
import io
import os
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "assets" / "media"
PREVIEW = ROOT / "tools" / "Preview-ControlCenter.cjs"
WIDTH = 1920
HEIGHT = 1080
GIF_WIDTH = 960
GIF_HEIGHT = 540
PAUSE_STYLES = """
*, *::before, *::after {
  animation-play-state: paused !important;
  transition: none !important;
  scroll-behavior: auto !important;
  cursor: none !important;
}
"""


def unused_port():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        return server.getsockname()[1]


def start_preview():
    port = unused_port()
    environment = os.environ.copy()
    environment["PREVIEW_SCENARIO"] = "waiting-65"
    process = subprocess.Popen(
        ["node", str(PREVIEW), str(port)],
        cwd=ROOT,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    origin = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 10
    last_error = None
    while time.monotonic() < deadline:
        if process.poll() is not None:
            output, _ = process.communicate()
            raise RuntimeError(f"Local preview exited during startup:\n{output}")
        try:
            with urllib.request.urlopen(f"{origin}/control-center/", timeout=1) as response:
                if response.status == 200:
                    return process, origin
        except (OSError, urllib.error.URLError) as error:
            last_error = error
        time.sleep(0.1)
    stop_preview(process)
    raise RuntimeError(f"Local preview did not start: {last_error}")


def stop_preview(process):
    was_running = process.poll() is None
    if was_running:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=3)
    output = process.stdout.read() if process.stdout else ""
    if not was_running and process.returncode not in (0, None):
        raise RuntimeError(f"Local preview exited unexpectedly:\n{output}")


def select_scenario(page, origin, scenario):
    response = page.request.get(f"{origin}/__preview/scenario?name={scenario}")
    if not response.ok:
        raise RuntimeError(f"Preview scenario is unavailable: {scenario}")
    page.goto(f"{origin}/control-center/", wait_until="load")
    page.evaluate("() => document.fonts.ready")


def update_scenario(page, origin, scenario):
    response = page.request.get(f"{origin}/__preview/scenario?name={scenario}")
    if not response.ok:
        raise RuntimeError(f"Preview scenario is unavailable: {scenario}: {response.text()}")


def wait_for_state(page, condition, description, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if page.evaluate(condition):
            return
        page.wait_for_timeout(50)
    raise TimeoutError(f"Rendered state was not reached: {description}")


def assert_capture_bounds(page, filename):
    bounds = page.evaluate("""() => ({
      width: innerWidth,
      height: innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight
    })""")
    if bounds["width"] != WIDTH or bounds["height"] != HEIGHT:
        raise RuntimeError(f"Incorrect viewport for {filename}: {bounds}")
    if bounds["scrollWidth"] > WIDTH or bounds["scrollHeight"] > HEIGHT:
        raise RuntimeError(f"Content overflows {filename}: {bounds}")


def screenshot_bytes(page, frozen=False):
    style = None
    if frozen:
        page_origin = urlparse(page.url)
        style = page.add_style_tag(url=f"{page_origin.scheme}://{page_origin.netloc}/__preview/capture.css")
    try:
        page.mouse.move(0, 0)
        return page.screenshot(type="png")
    finally:
        if style:
            style.evaluate("(element) => element.remove()")


def save_png(page, filename, scenario, expectation):
    wait_for_state(page, expectation, scenario)
    assert_capture_bounds(page, filename)
    image = screenshot_bytes(page, frozen=True)
    with Image.open(io.BytesIO(image)) as decoded:
        if decoded.size != (WIDTH, HEIGHT):
            raise RuntimeError(f"Incorrect PNG dimensions for {filename}: {decoded.size}")
    (OUTPUT / filename).write_bytes(image)
    print(f"{filename} {WIDTH}x{HEIGHT} scenario={scenario}")


class BrowserRecording:
    def __init__(self, page, directory):
        self.page = page
        self.directory = directory
        self.frames = []
        self.session = page.context.new_cdp_session(page)

    def start(self):
        self.session.on("Page.screencastFrame", self.receive_frame)
        self.session.send("Page.startScreencast", {
            "format": "jpeg", "quality": 95,
            "maxWidth": GIF_WIDTH, "maxHeight": GIF_HEIGHT, "everyNthFrame": 1,
        })
        wait_for_state(self.page, "() => true", "recording")
        self.page.wait_for_timeout(100)

    def receive_frame(self, event):
        timestamp = event["metadata"]["timestamp"]
        if not self.frames or timestamp - self.frames[-1][0] >= 0.06:
            filename = f"frame-{len(self.frames):05d}.jpg"
            (self.directory / filename).write_bytes(base64.b64decode(event["data"]))
            self.frames.append((timestamp, filename))
        self.session.send("Page.screencastFrameAck", {"sessionId": event["sessionId"]})

    def stop(self, speed=1):
        self.session.send("Page.stopScreencast")
        self.session.remove_listener("Page.screencastFrame", self.receive_frame)
        self.session.detach()
        if len(self.frames) < 40:
            raise RuntimeError(f"Too few continuous browser frames: {len(self.frames)}")
        gaps = [b[0] - a[0] for a, b in zip(self.frames, self.frames[1:])]
        duration = self.frames[-1][0] - self.frames[0][0]
        if len(gaps) / duration < 10 or max(gaps) > 0.5:
            raise RuntimeError(f"Browser recording is not continuous: fps={len(gaps) / duration:.1f}, max gap={max(gaps):.3f}s")
        print(f"Browser source: {len(self.frames)} frames, {duration:.2f}s, {len(gaps) / duration:.1f}fps, max gap={max(gaps):.3f}s")
        manifest = self.directory / "frames.txt"
        lines = []
        for index, (_, filename) in enumerate(self.frames):
            lines.append(f"file '{filename}'")
            interval = gaps[index] if index < len(gaps) else 0.08
            lines.append(f"duration {interval / speed:.6f}")
        lines.append(f"file '{self.frames[-1][1]}'")
        manifest.write_text("\n".join(lines), encoding="ascii")
        return manifest


def ffmpeg_executable():
    executable = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if executable:
        return executable
    try:
        import imageio_ffmpeg
    except ModuleNotFoundError as error:
        raise RuntimeError("Install imageio-ffmpeg or set FFMPEG to a full FFmpeg executable") from error
    return imageio_ffmpeg.get_ffmpeg_exe()


def convert_recording(manifest, filename):
    executable = ffmpeg_executable()
    palette = manifest.parent / "palette.png"
    target = manifest.parent / filename
    timing = "fps=12.5"
    common = [executable, "-hide_banner", "-loglevel", "error", "-y", "-threads", "2",
              "-f", "concat", "-safe", "0", "-i", manifest.name]
    commands = [
        common + ["-vf", f"{timing},palettegen=max_colors=256:reserve_transparent=1:stats_mode=full",
                  "-frames:v", "1", str(palette)],
        common + ["-i", str(palette), "-filter_complex",
                  f"[0:v]{timing}[frames];[frames][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle",
                  "-gifflags", "+offsetting+transdiff", "-loop", "0", str(target)],
    ]
    for command in commands:
        result = subprocess.run(command, cwd=manifest.parent, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f"FFmpeg conversion failed for {filename}:\n{result.stderr}")
    with Image.open(target) as image:
        if image.size != (GIF_WIDTH, GIF_HEIGHT):
            raise RuntimeError(f"Incorrect GIF dimensions: {image.size}")
        frames = image.n_frames
        duration = 0
        for frame in range(frames):
            image.seek(frame)
            duration += image.info.get("duration", 0)
        limits = (8000, 12000) if filename == "sleigh-race-flow.gif" else (
            (7000, 10000) if filename == "finale-climax.gif" else (5000, 7500))
        if not limits[0] <= duration <= limits[1]:
            raise RuntimeError(f"Unexpected GIF duration for {filename}: {duration}ms")
    print(f"{filename}: {GIF_WIDTH}x{GIF_HEIGHT}, {duration / 1000:.2f}s, 12.5fps, {frames} frames, {target.stat().st_size} bytes")
    return target.read_bytes()


def verify_race_layout(page):
    assert_capture_bounds(page, "race animation")
    page.evaluate("""async () => {
      const checks = await import('/__preview/race-visual.mjs');
      return checks.verifyRaceLayout();
    }""")


def play_word_success(page, origin):
    page.wait_for_timeout(500)
    update_scenario(page, origin, "victory-1")
    wait_for_state(page, "() => !document.querySelector('#victory-spotlight').hidden",
                   "live word victory")
    wait_for_state(page, "() => document.querySelector('#victory-spotlight').hidden && "
                   "document.querySelectorAll('.team-card.complete').length === 1",
                   "word victory finished", timeout=7)
    page.wait_for_timeout(600)


def play_race(page, origin):
    verify_race_layout(page)
    page.wait_for_timeout(450)
    update_scenario(page, origin, "capture-race-ready")
    wait_for_state(page, "() => document.querySelector('#race-section').dataset.state === 'READY'", "ready duel")
    page.wait_for_timeout(450)
    update_scenario(page, origin, "capture-race-0")
    wait_for_state(page, "() => document.querySelector('#race-section').dataset.starting === 'true'", "live start signal")
    page.wait_for_timeout(700)
    for step in range(1, 15):
        update_scenario(page, origin, f"capture-race-{step}")
        response = page.request.get(f"{origin}/api/quest/public/snapshot")
        if not response.ok:
            raise RuntimeError("Capture race snapshot unavailable")
        lanes = response.json()["race"]["duel"]["lanes"]
        expected = [lane["progress"] for lane in lanes]
        wait_for_state(page, f"() => document.querySelector('#race-section').dataset.view === 'B' && "
                       f"JSON.stringify(Array.from(document.querySelector('#race-lanes').children, "
                       f"lane => Number(lane.dataset.progress))) === '{expected}'.replaceAll(' ', '')",
                       f"race progress step {step}")
        page.wait_for_timeout(60)
        motion = page.evaluate("""() => Array.from(document.querySelectorAll('.race-traveller'), element => ({
          left: element.getBoundingClientRect().left,
          moving: element.getAnimations().some(animation =>
            animation.playState === 'running' && animation.effect.getTiming().duration === 360)
        }))""")
        if not any(lane["moving"] for lane in motion):
            raise RuntimeError(f"Race step {step} did not use the official movement animation")
        page.wait_for_timeout(100)
        later = page.evaluate("() => Array.from(document.querySelectorAll('.race-traveller'), element => element.getBoundingClientRect().left)")
        if not any(lane["moving"] and later[index] > lane["left"] + 1 for index, lane in enumerate(motion)):
            raise RuntimeError(f"Race step {step} did not visibly interpolate")
        page.wait_for_timeout(290)
    verify_race_layout(page)
    update_scenario(page, origin, "capture-race-finished")
    wait_for_state(page, "() => document.querySelector('#race-section').dataset.celebrating === 'ten'",
                   "official race victory")
    page.wait_for_timeout(1800)
    verify_race_layout(page)
    page.evaluate("""async () => {
      const checks = await import('/__preview/race-visual.mjs');
      return checks.verifyRaceResult('ten');
    }""")


def play_finale(page, origin):
    page.wait_for_timeout(500)
    update_scenario(page, origin, "capture-final-countdown")
    for digit in (3, 2, 1):
        wait_for_state(page, f"() => document.querySelector('#final-countdown').textContent.trim() === '{digit}'",
                       f"official countdown {digit}", timeout=12 if digit == 3 else 2)
    wait_for_state(page, "() => document.querySelector('#final-section').dataset.countdown === 'waiting'",
                   "official countdown deadline", timeout=2)
    update_scenario(page, origin, "capture-final-photo")
    wait_for_state(page, "() => document.querySelector('#final-section').dataset.effect === 'climax'",
                   "live PHOTO climax")
    if not page.evaluate("""() => document.querySelector('.final-firework i').getAnimations()
      .some(animation => animation.animationName === 'final-firework' && animation.playState === 'running')"""):
        raise RuntimeError("Live PHOTO did not animate the official fireworks")
    page.wait_for_timeout(2000)
    update_scenario(page, origin, "capture-final-tree")
    wait_for_state(page, "() => document.querySelector('#final-section').dataset.stage === 'TREE' && "
                   "document.querySelectorAll('#final-lights > *').length === 70 && "
                   "document.querySelector('#final-heading-one').textContent === 'JOYEUX NOËL ENKI !'",
                   "illuminated Christmas tree")
    page.wait_for_timeout(2500)
    assert_capture_bounds(page, "finale animation")


def capture_gifs(context, origin):
    pending = {}
    sequences = [
        ("team-word-success.gif", "qr-10", "() => document.querySelector('#validated').textContent === '0/10'",
         play_word_success, 1),
        ("sleigh-race-flow.gif", "capture-race-preparing",
         "() => document.querySelector('#race-section').dataset.state === 'PREPARING'", play_race, 1),
        ("finale-climax.gif", "capture-final-orientation",
         "() => document.querySelector('#final-buddy-count').textContent === '69'", play_finale, 1.6),
    ]
    for filename, scenario, condition, play, speed in sequences:
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        try:
            select_scenario(page, origin, scenario)
            wait_for_state(page, condition, scenario)
            page.wait_for_timeout(1000)
            assert_capture_bounds(page, filename)
            with tempfile.TemporaryDirectory(prefix="enki-animation-") as temporary:
                recording = BrowserRecording(page, Path(temporary))
                recording.start()
                try:
                    play(page, origin)
                finally:
                    manifest = recording.stop(speed)
                if errors:
                    raise RuntimeError(f"Control Center browser errors: {errors}")
                pending[filename] = convert_recording(manifest, filename)
        finally:
            page.close()
    for filename, image in pending.items():
        (OUTPUT / filename).write_bytes(image)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gifs-only", action="store_true", help="Replace only the three animated GIFs")
    arguments = parser.parse_args()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    png_hashes = {file: hashlib.sha256(file.read_bytes()).digest() for file in OUTPUT.glob("*.png")}
    preview = None
    try:
        preview, origin = start_preview()
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            context = browser.new_context(
                viewport={"width": WIDTH, "height": HEIGHT},
                device_scale_factor=1,
            )

            def local_only(route):
                request_url = urlparse(route.request.url)
                preview_url = urlparse(origin)
                if request_url.scheme == "http" and request_url.netloc == preview_url.netloc and request_url.path == "/__preview/capture.css":
                    route.fulfill(status=200, content_type="text/css", body=PAUSE_STYLES)
                elif request_url.scheme == "http" and request_url.netloc == preview_url.netloc:
                    route.continue_()
                else:
                    route.abort()

            context.route("**/*", local_only)

            if arguments.gifs_only:
                capture_gifs(context, origin)
                context.close()
                return

            page = context.new_page()
            select_scenario(page, origin, "waiting-65")
            save_png(
                page,
                "registration-waiting.png",
                "waiting-65 (65 registered, 63 online)",
                "() => document.querySelector('#registered').textContent.trim() === '65'",
            )

            select_scenario(page, origin, "victory-5")
            save_png(
                page,
                "challenge1-ranking.png",
                "victory-5 (five teams validated in the word challenge)",
                "() => document.querySelectorAll('.team-card.complete').length === 5",
            )

            select_scenario(page, origin, "race-10-preparing")
            save_png(
                page,
                "duel-prep.png",
                "race-10-preparing (first matchup, PREPARING)",
                "() => document.querySelector('#race-section').dataset.view === 'A' && document.querySelector('#race-section').dataset.state === 'PREPARING'",
            )

            select_scenario(page, origin, "race-scene-final")
            save_png(
                page,
                "championship-ranking.png",
                "race-scene-final (official championship standings and podium)",
                "() => document.querySelector('#race-section').dataset.view === 'D' && document.querySelector('#race-standing-title').textContent === 'Classement final'",
            )
            if page.locator("#race-standings > *").count() != 10 or page.locator("#race-podium > *").count() != 3:
                raise RuntimeError("The championship screenshot does not show all standings and podium places")

            select_scenario(page, origin, "qr-10")
            wait_for_state(
                page,
                "() => document.querySelector('#validated').textContent.trim() === '0/10'",
                "word challenge baseline",
            )
            response = page.request.get(f"{origin}/__preview/scenario?name=victory-1")
            if not response.ok:
                raise RuntimeError("The team word success transition is unavailable")
            wait_for_state(
                page,
                "() => !document.querySelector('#victory-spotlight').hidden && "
                "document.querySelector('#victory-spotlight').textContent.includes('Mot secret trouvé !')",
                "team word success spotlight",
            )
            page.wait_for_timeout(450)
            assert_capture_bounds(page, "team-word-success.png")
            success_png = screenshot_bytes(page, frozen=True)
            with Image.open(io.BytesIO(success_png)) as decoded:
                if decoded.size != (WIDTH, HEIGHT):
                    raise RuntimeError(f"Incorrect PNG dimensions for team-word-success.png: {decoded.size}")
            (OUTPUT / "team-word-success.png").write_bytes(success_png)
            print("team-word-success.png 1920x1080 scenario=qr-10 -> victory-1 (success spotlight)")

            page.close()
            capture_gifs(context, origin)
            context.close()
    finally:
        if preview:
            stop_preview(preview)
        if arguments.gifs_only:
            for file, expected in png_hashes.items():
                if hashlib.sha256(file.read_bytes()).digest() != expected:
                    raise RuntimeError(f"PNG unexpectedly changed: {file.name}")


if __name__ == "__main__":
    main()
