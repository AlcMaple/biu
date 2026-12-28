"""在独立 Chrome 配置里跑安装包同源的测试程序；此程序只链接合成样本。"""
import http.client
import json
import mimetypes
import os
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import sync_playwright, expect

site = "https://music.alcmaple.cn"
download = "https://biu.alcmaple.cn/biu/"
local = "http://127.0.0.1:38491"
web = Path("dist/web").resolve()
live = os.environ.get("BIU_TEST_PUBLIC_STATIC") == "1"
artifacts = Path(os.environ.get("BIU_TEST_RESULTS", "dist/helper-tests"))
artifacts.mkdir(parents=True, exist_ok=True)
fixture = Path("dist/mac-helper/Fixture.app/Contents/MacOS/BiuAudioHelper")
calls, matches = [], []
start_packet = None
mode = "hit"


def serve(route):
    global start_packet
    url = urlparse(route.request.url)
    if url.netloc == "127.0.0.1:38491":
        if route.request.method == "POST":
            packet = json.loads(route.request.post_data_json["payload"])
            calls.append(packet["action"])
            if packet["action"] == "start":
                start_packet = route.request.post_data
            if mode == "offline":
                return route.abort()
        return route.continue_()
    if url.netloc == "biu.alcmaple.cn":
        if url.path == "/biu/":
            if live:
                return route.continue_()
            return route.fulfill(path="docs/release/download-page/index.html",content_type="text/html")
        if live and (url.path.endswith("downloads.json") or url.path.endswith(".yml")):
            return route.continue_()
        if url.path.endswith("downloads.json"):
            return route.fulfill(json={"total":0})
        if url.path.endswith(".yml"):
            return route.fulfill(body="version: 2.8.3")
        return route.abort()
    if url.netloc != "music.alcmaple.cn":
        return route.abort()
    if url.path == "/__biu_lyrics/netease/audio-match":
        fields = parse_qs(url.query)
        assert set(fields) == {"duration","audioFP"} and len(fields["audioFP"][0]) > 8
        matches.append(int(fields["duration"][0]))
        hits = [{"song":{"id":123,"name":"Fixture Result","artists":[{"name":"Biu"}]}}] if mode == "hit" else []
        return route.fulfill(json={"code":200,"data":{"result":hits}})
    filename = (web / (url.path.lstrip("/") or "index.html")).resolve()
    if filename.is_relative_to(web) and filename.is_file():
        if live:
            return route.continue_()
        return route.fulfill(path=str(filename),content_type=mimetypes.guess_type(filename.name)[0] or "application/octet-stream")
    return route.fulfill(json={"code":200,"data":{}})


def check_rejection(payload, origin=site, host="127.0.0.1:38491"):
    conn = http.client.HTTPConnection("127.0.0.1",38491,timeout=4)
    conn.request("POST","/v1",body=payload,headers={"Host":host,"Origin":origin,"Content-Type":"application/json"})
    response = conn.getresponse()
    assert response.status == 403 and not response.read()
    conn.close()


def launch(pw,directory):
    ctx = pw.chromium.launch_persistent_context(directory,channel="chrome",headless=True,
        viewport={"width":1320,"height":850},service_workers="block",locale="zh-CN")
    ctx.set_default_timeout(18000 if live else 6500)
    ctx.route("**/*",serve)
    ctx.add_init_script("""window.displayCalls = 0;
        if (navigator.mediaDevices) navigator.mediaDevices.getDisplayMedia = async () => {
          ++window.displayCalls;
          throw new DOMException("Test", "NotAllowedError");
        };""")
    page = ctx.pages[0]
    page.on("pageerror", lambda e: print("page error", str(e)[:100]))
    page.on("console", lambda msg: print("local connection warning") if "127.0.0.1" in msg.text else None)
    cdp=ctx.new_cdp_session(page)
    cdp.send("Browser.setPermission", {"permission":{"name":"loopback-network"}, "setting":"granted", "origin":site})
    cdp.send("Network.enable")
    cdp.on("Network.loadingFailed",lambda msg:print("reason",msg.get("blockedReason"), msg.get("corsErrorStatus")) if msg.get("corsErrorStatus") or msg.get("blockedReason") else None)
    page.on("requestfailed",lambda req:print("bridge transport error:",req.failure) if req.url.startswith(local) and req.failure != "net::ERR_ABORTED" and mode != "offline" else None)
    page.on("response",lambda resp:print("bridge response",resp.status) if resp.url.startswith(local) and resp.status>=400 else None)
    return ctx, page


def open_modal(page):
    page.get_by_role("button",name="听歌识曲",exact=True).filter(visible=True).first.click()
    expect(page.get_by_role("button",name="系统音频",exact=True)).to_be_enabled()


def listen(page):
    page.get_by_role("button",name="系统音频",exact=True).click()
    expect(page.get_by_text("正在聆听",exact=False)).to_be_visible(timeout=6000)


def run(pw,profile,link):
    global mode, page
    ctx,page=launch(pw,profile)
    print("browser",ctx.browser.version if ctx.browser else "persistent")
    print("assets:", "public HTTPS" if live else "local build", "audio: synthetic, matching: fixture")
    page.emulate_media(color_scheme="dark")
    page.goto(download+"#mac-helper")
    expect(page.locator("#mac-helper a[download]")).to_have_count(1)
    page.screenshot(path=str(artifacts/"download.png"),full_page=True)
    page.set_viewport_size({"width":375,"height":812})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.set_viewport_size({"width":1320,"height":850})
    page.goto(site+"/")
    open_modal(page)
    expect(page.get_by_role("link",name="前往下载")).to_have_attribute("href",download+"#mac-helper")
    page.wait_for_timeout(300)
    page.get_by_role("dialog").screenshot(path=str(artifacts/"notice.png"))
    if not live:
        page.get_by_role("button",name="关闭助手推荐").click()
        expect(page.get_by_role("link",name="前往下载")).to_have_count(0)
        expect(page.get_by_role("button",name="系统音频",exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.get_by_role("dialog")).to_have_count(0)
    open_modal(page)
    expect(page.get_by_role("link",name="前往下载")).to_have_count(0)
    page.reload()
    open_modal(page)
    expect(page.get_by_role("link",name="前往下载")).to_have_count(0)
    assert not calls
    print("notice once; no helper probes; download responsive")
    page.get_by_role("button",name="系统音频",exact=True).click()
    assert page.evaluate("window.displayCalls")==1
    page.goto("about:blank")
    # 预授权只作用于独立测试配置，用户自己的授权状态保持原样。
    page.goto(link)
    expect(page.get_by_role("button",name="连接助手")).to_be_visible()
    assert not page.evaluate("location.hash")
    page.get_by_role("button",name="连接助手").click()
    expect(page.get_by_text("已连接，可以开始识曲了")).to_be_visible()
    print("pair ok; invitation cleared")
    page.get_by_role("link",name="打开 Biu 网页版").click()
    open_modal(page)
    listen(page)
    page.get_by_role("button",name="停止",exact=True).click()
    page.wait_for_timeout(450)
    assert not matches and "stop" in calls
    assert start_packet
    check_rejection(start_packet)
    check_rejection(start_packet,origin="https://example.invalid")
    check_rejection(start_packet,host="example.invalid")
    check_rejection("{}")
    print("manual stop ok, replay / wrong Origin / wrong Host / missing signature rejected")
    page.reload()
    open_modal(page)
    listen(page)
    expect(page.get_by_text("Fixture Result",exact=True).first).to_be_visible(timeout=12000)
    assert matches==[3,6] and page.evaluate("window.displayCalls")==0
    print("signed native audio fingerprints 3/6s; result rendered; zero display prompts")
    ctx.close()
    ctx,page=launch(pw,profile)
    page.goto(site+"/")
    open_modal(page)
    listen(page)
    page.reload()
    page.wait_for_timeout(800)
    print("browser restart + pagehide ok")
    matches.clear()
    mode="miss"
    open_modal(page)
    listen(page)
    expect(page.get_by_text("曲库未匹配到歌曲",exact=False)).to_be_visible(timeout=22500)
    assert matches==[3,6,9,12,12],matches
    assert page.evaluate("window.displayCalls")==0
    print("15s full window",matches)
    mode="offline"
    page.reload()
    open_modal(page)
    page.get_by_role("button",name="系统音频",exact=True).click()
    fallback=page.get_by_role("button",name="改用浏览器共享",exact=True)
    expect(fallback).to_be_visible()
    assert page.evaluate("window.displayCalls")==0
    fallback.click()
    assert page.evaluate("window.displayCalls")==1
    print("offline: explicit browser fallback only")
    ctx.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory, sync_playwright() as pw:
        log=artifacts/"fixture.log"
        with log.open("w") as f:
            process = subprocess.Popen([fixture],stdout=subprocess.PIPE,stderr=f,text=True)
            try:
                import select
                assert select.select([process.stdout],[],[],10)[0], "fixture did not start"
                link=process.stdout.readline().strip()
                assert link.startswith(site+"/#biu-mac-pair="), "fixture invite missing"
                run(pw,directory,link)
            except BaseException:
                print("operations:",calls)
                if "page" in globals() and not page.is_closed():
                    print("visible:", page.locator("body").inner_text()[-400:])
                    page.screenshot(path=str(artifacts/"failure.png"))
                raise
            finally:
                process.terminate()
                process.wait(timeout=5)
        markers=log.read_text()
        assert markers.count("fixture:start")==markers.count("fixture:stop")==4
        print("4/4 sessions stopped")
