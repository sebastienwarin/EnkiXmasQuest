"""Capture PUB-03d/e from the real Team and Admin web apps on loopback only.

Requires Python Playwright, Pillow and imageio-ffmpeg (or FFMPEG in PATH).
"""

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
PREVIEW = ROOT / "tools" / "Preview-TeamAdmin.cjs"
TEAM_SIZE = (430, 932)
ADMIN_SIZE = (1600, 900)
GIF_SIZE = TEAM_SIZE
TEAM = "Équipe Rouge"


def unused_port():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        return server.getsockname()[1]


def start_preview():
    port = unused_port()
    process = subprocess.Popen(
        ["node", str(PREVIEW), str(port)], cwd=ROOT, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True,
    )
    origin = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 10
    last_error = None
    while time.monotonic() < deadline:
        if process.poll() is not None:
            output, _ = process.communicate()
            raise RuntimeError(f"Local preview exited during startup:\n{output}")
        try:
            with urllib.request.urlopen(f"{origin}/team/", timeout=1) as response:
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


def allow_loopback(route):
    parsed = urlparse(route.request.url)
    if parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "localhost", "[::1]"):
        route.continue_()
    else:
        route.abort("blockedbyclient")
        raise RuntimeError(f"Capture attempted non-local network access: {route.request.url}")


def wait_text(page, selector, text, timeout=10000):
    page.locator(selector).get_by_text(text, exact=False).wait_for(timeout=timeout)


def assert_viewport(page, size, filename):
    bounds = page.evaluate("""() => ({
      width: innerWidth, height: innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight
    })""")
    if bounds["width"] != size[0] or bounds["height"] != size[1]:
        raise RuntimeError(f"Incorrect viewport for {filename}: {bounds}")
    if bounds["scrollWidth"] > size[0]:
        raise RuntimeError(f"Horizontal overflow in {filename}: {bounds}")


def save_png(page, filename, size, required_visible=()):
    assert_viewport(page, size, filename)
    for selector in required_visible:
        bounds = page.locator(selector).bounding_box()
        if not bounds or bounds["y"] < 0 or bounds["y"] + bounds["height"] > size[1]:
            raise RuntimeError(f"Required content is clipped in {filename}: {selector} {bounds}")
    image = page.screenshot(type="png", full_page=False)
    with Image.open(io.BytesIO(image)) as decoded:
        if decoded.size != size:
            raise RuntimeError(f"Incorrect PNG dimensions for {filename}: {decoded.size}")
    (OUTPUT / filename).write_bytes(image)
    print(f"{filename} {size[0]}x{size[1]}")


def reset_fixture(page, origin):
    response = page.request.post(f"{origin}/__preview/reset")
    if not response.ok:
        raise RuntimeError(f"Could not reset disposable fixture: HTTP {response.status}")


def join_red_team(page):
    page.locator("#join").click()
    page.locator("#submission-card").wait_for(state="visible")
    page.get_by_text(TEAM, exact=False).first.wait_for()


class BrowserRecording:
    def __init__(self, page, directory):
        self.page = page
        self.directory = directory
        self.frames = []

    def start(self):
        self.started = time.monotonic()
        self.capture()

    def capture(self):
        image = self.page.screenshot(type="jpeg", quality=92)
        filename = f"frame-{len(self.frames):05d}.jpg"
        (self.directory / filename).write_bytes(image)
        self.frames.append((time.monotonic(), filename))

    def hold(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.capture()
            time.sleep(0.04)

    def stop(self):
        self.capture()
        if len(self.frames) < 40:
            duration = time.monotonic() - self.started
            raise RuntimeError(f"Too few browser frames: {len(self.frames)} over {duration:.2f}s")
        gaps = [b[0] - a[0] for a, b in zip(self.frames, self.frames[1:])]
        duration = self.frames[-1][0] - self.frames[0][0]
        if duration < 6 or duration > 10 or len(gaps) / duration < 10 or max(gaps) > 0.5:
            raise RuntimeError(f"GIF source is not continuous or is outside 6-10s: "
                               f"{duration:.2f}s, {len(gaps) / duration:.1f}fps, "
                               f"max gap {max(gaps):.3f}s")
        manifest = self.directory / "frames.txt"
        lines = []
        for index, (_, filename) in enumerate(self.frames):
            lines.append(f"file '{filename}'")
            interval = gaps[index] if index < len(gaps) else 0.08
            lines.append(f"duration {interval:.6f}")
        lines.append(f"file '{self.frames[-1][1]}'")
        manifest.write_text("\n".join(lines), encoding="ascii")
        print(f"Team GIF source: {len(self.frames)} frames, {duration:.2f}s, "
              f"{len(gaps) / duration:.1f}fps")
        return manifest


def ffmpeg_executable():
    executable = os.environ.get("FFMPEG") or shutil.which("ffmpeg")
    if executable:
        return executable
    try:
        import imageio_ffmpeg
    except ModuleNotFoundError as error:
        raise RuntimeError("Install imageio-ffmpeg or set FFMPEG to an FFmpeg executable") from error
    return imageio_ffmpeg.get_ffmpeg_exe()


def convert_gif(manifest):
    executable = ffmpeg_executable()
    palette = manifest.parent / "palette.png"
    target = OUTPUT / "team-ui-flow.gif"
    prefix = [executable, "-hide_banner", "-loglevel", "error", "-y", "-threads", "2",
              "-f", "concat", "-safe", "0", "-i", manifest.name]
    scaling = f"fps=12.5,scale={GIF_SIZE[0]}:{GIF_SIZE[1]}:flags=lanczos"
    subprocess.run(prefix + ["-vf", f"{scaling},palettegen=max_colors=256",
                             str(palette)], cwd=manifest.parent, check=True)
    subprocess.run(prefix + ["-i", str(palette), "-lavfi",
                             f"{scaling}[x];[x][1:v]paletteuse=dither=sierra2_4a",
                             "-loop", "0", str(target)], cwd=manifest.parent, check=True)
    with Image.open(target) as gif:
        if gif.size != GIF_SIZE or not 6 <= gif.info.get("duration", 0) * gif.n_frames / 1000 <= 10:
            raise RuntimeError(f"Incorrect GIF output: size={gif.size}, frames={gif.n_frames}")
        print(f"team-ui-flow.gif {gif.size[0]}x{gif.size[1]} {gif.n_frames} frames")


def capture_team(browser, origin):
    reset_context = browser.new_context(viewport={"width": TEAM_SIZE[0], "height": TEAM_SIZE[1]}, device_scale_factor=1,
                                        is_mobile=True, has_touch=True)
    reset_context.route("**/*", allow_loopback)
    page = reset_context.new_page()
    page.goto(f"{origin}/team/", wait_until="load")
    page.get_by_text("Les mots sont ouverts").wait_for()
    page.wait_for_timeout(450)
    page.locator("#team-select").select_option("FF0000")
    page.wait_for_timeout(200)
    save_png(page, "team-ui-select-team.png", TEAM_SIZE,
             required_visible=("#team-picker", "#team-select", "#join"))

    join_red_team(page)
    page.locator("#word").wait_for(state="visible")
    page.wait_for_timeout(450)
    save_png(page, "team-ui-enter-word.png", TEAM_SIZE,
             required_visible=("#submission-card", "#word", "#submit"))

    page.locator("#word").fill("NOEL")
    page.locator("#word-form").get_by_role("button", name="Valider le mot").click()
    page.locator("#victory").wait_for(state="visible")
    page.wait_for_timeout(800)
    save_png(page, "team-ui-success.png", TEAM_SIZE,
             required_visible=("#victory", "#victory-team", "#victory-title"))
    reset_context.close()

    response = urllib.request.urlopen(f"{origin}/__preview/reset", data=b"", timeout=3)
    response.close()
    context = browser.new_context(viewport={"width": GIF_SIZE[0], "height": GIF_SIZE[1]}, device_scale_factor=1,
                                  is_mobile=True, has_touch=True)
    context.route("**/*", allow_loopback)
    flow = context.new_page()
    with tempfile.TemporaryDirectory(prefix="enki-team-gif-") as directory:
        recording = BrowserRecording(flow, Path(directory))
        flow.goto(f"{origin}/team/", wait_until="load")
        page_word = flow.get_by_text("Les mots sont ouverts")
        page_word.wait_for()
        flow.wait_for_timeout(900)
        recording.start()
        recording.hold(1.0)
        flow.locator("#team-select").select_option("FF0000")
        recording.hold(0.45)
        flow.locator("#join").click()
        flow.locator("#submission-card").wait_for(state="visible")
        recording.hold(0.65)
        flow.locator("#word").click()
        for letter in "NOEL":
            flow.locator("#word").type(letter)
            recording.hold(0.2)
        recording.hold(0.5)
        flow.locator("#submit").click()
        flow.locator("#victory").wait_for(state="visible")
        recording.hold(2.2)
        manifest = recording.stop()
        convert_gif(manifest)
    context.close()


def capture_admin(browser, origin):
    setup_context = browser.new_context(viewport={"width": ADMIN_SIZE[0], "height": ADMIN_SIZE[1]}, device_scale_factor=1)
    setup_context.route("**/*", allow_loopback)
    setup = setup_context.new_page()
    setup_mode = setup.request.post(f"{origin}/__preview/admin-mode", data={"mode": "setup"})
    if not setup_mode.ok:
        raise RuntimeError(f"Could not select Admin setup fixture: HTTP {setup_mode.status}")
    setup.goto(f"{origin}/admin/", wait_until="load")
    setup.wait_for_function("() => !document.querySelector('#admin-login button').disabled")
    for form_id, identity in (("admin-login", "fixture-admin"), ("bridge-login", "fixture-bridge")):
        form = setup.locator(f"#{form_id}")
        form.locator('[name="identity"]').fill(identity)
        form.locator('[name="password"]').fill("disposable")
        form.locator("button").click()
        auth_id = "admin-auth" if form_id == "admin-login" else "bridge-auth"
        setup.wait_for_function(
            "(id) => document.querySelector(`#${id}`).textContent.includes('connecté')",
            arg=auth_id,
        )
    setup.wait_for_function("() => document.querySelector('#create').disabled === false")
    setup.wait_for_function("() => document.querySelector('#workflow-panel').open")
    setup.locator("#profile-physical").wait_for(state="visible")
    setup.evaluate("window.scrollTo(0, 0)")
    setup.wait_for_timeout(300)
    save_png(setup, "admin-session-setup.png", ADMIN_SIZE)
    live_mode = setup.request.post(f"{origin}/__preview/admin-mode", data={"mode": "live"})
    if not live_mode.ok:
        raise RuntimeError(f"Could not select Admin live fixture: HTTP {live_mode.status}")
    setup_context.close()

    live_context = browser.new_context(viewport={"width": ADMIN_SIZE[0], "height": ADMIN_SIZE[1]}, device_scale_factor=1)
    live_context.route("**/*", allow_loopback)
    live = live_context.new_page()
    live.goto(f"{origin}/admin/", wait_until="load")
    live.wait_for_function("() => !document.querySelector('#admin-login button').disabled")
    for form_id, identity in (("admin-login", "fixture-admin"), ("bridge-login", "fixture-bridge")):
        form = live.locator(f"#{form_id}")
        form.locator('[name="identity"]').fill(identity)
        form.locator('[name="password"]').fill("disposable")
        form.locator("button").click()
        auth_id = "admin-auth" if form_id == "admin-login" else "bridge-auth"
        live.wait_for_function(
            "(id) => document.querySelector(`#${id}`).textContent.includes('connecté')",
            arg=auth_id,
        )
    try:
        live.wait_for_function(
            "() => document.querySelector('#phase-label').textContent.includes('Championnat')",
            timeout=10000,
        )
    except Exception as error:
        state = live.evaluate("""() => ({
          phase: document.querySelector('#phase-label').textContent,
          admin: document.querySelector('#admin-auth').textContent,
          bridge: document.querySelector('#bridge-auth').textContent,
          session: document.querySelector('#session').textContent,
          journal: document.querySelector('#journal').innerText
        })""")
        raise RuntimeError(f"Admin fixture did not render: {state}") from error
    live.wait_for_timeout(300)
    race_state = live.evaluate("""() => ({
      hidden: document.querySelector('#race-panel').hidden,
      phase: document.querySelector('#phase-label').textContent,
      raceSummary: document.querySelector('#race-summary').textContent,
      adminStatus: document.querySelector('#status-admin').textContent,
      bridgeStatus: document.querySelector('#status-bridge').textContent,
      errors: document.querySelector('#journal').innerText
    })""")
    if race_state["hidden"]:
        raise RuntimeError(f"Admin chapter panel did not render: {race_state}")
    live.evaluate("window.scrollTo(0, 0)")
    live.wait_for_timeout(250)
    save_png(live, "admin-live-session.png", ADMIN_SIZE)
    live_context.close()


def main():
    OUTPUT.mkdir(parents=True, exist_ok=True)
    process, origin = start_preview()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                capture_team(browser, origin)
                capture_admin(browser, origin)
            finally:
                browser.close()
    finally:
        stop_preview(process)


if __name__ == "__main__":
    main()
