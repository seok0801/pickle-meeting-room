#!/usr/bin/env python3
"""모바일 뷰포트(390x844 · iPhone 터치) 실측 — 잠금 화면 입장 · #modeDialog 가족방 전환 · 진동 가드.

사용:
  python3 test-mobile.py                # 배포된 실서버(https://seok0801.github.io/pickle-meeting-room/)
  python3 test-mobile.py --local        # 같은 주소로 로컬 파일(index.html·app.js·styles.css)을 서빙

비밀값은 config/pickle-meeting-room-*.txt 에서만 읽고 화면에 찍지 않습니다(방 ID 접두 3자·키 길이만).
시나리오마다 새 브라우저 컨텍스트(깨끗한 localStorage)를 씁니다.
"""
import json
import mimetypes
import re
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CFG = ROOT / "config"
BASE = "https://seok0801.github.io/pickle-meeting-room/"
LOCAL = "--local" in sys.argv


def read_secret(name):
    out = {}
    for line in (CFG / name).read_text(encoding="utf-8").splitlines():
        m = re.match(r"^(\w+)=(.*)$", line.strip())
        if m:
            out[m.group(1)] = m.group(2).strip()
    return out


fam = read_secret("pickle-meeting-room-secret.txt")
ai = read_secret("pickle-meeting-room-ai-secret.txt")
results = []


def rec(name, ok, detail=""):
    results.append((name, ok, detail))
    print(("PASS " if ok else "FAIL ") + name + (("  — " + detail) if detail else ""))


def entry(page):
    return page.evaluate("window.__PMR ? window.__PMR.entry() : null")


def wait_ready(page):
    page.wait_for_function("window.__PMR && window.__PMR.ready === true", timeout=20000)


def wait_entered(page, mode, timeout=25000):
    page.wait_for_function(
        "(m) => { const e = window.__PMR.entry(); return e.entered === true && window.__PMR.mode() === m; }",
        arg=mode, timeout=timeout,
    )


def new_page(browser, rooms=None, mode=None):
    ctx = browser.new_context(
        viewport={"width": 390, "height": 844}, device_scale_factor=3,
        is_mobile=True, has_touch=True, locale="ko-KR", timezone_id="Asia/Seoul",
    )
    if LOCAL:
        def serve(route, request):
            path = request.url[len(BASE):].split("?")[0] or "index.html"
            f = HERE / path
            if not f.is_file():
                route.continue_()
                return
            ctype = mimetypes.guess_type(str(f))[0] or "text/plain"
            if f.suffix == ".js":
                ctype = "application/javascript"
            if f.suffix == ".css":
                ctype = "text/css"
            route.fulfill(status=200, body=f.read_bytes(), headers={"content-type": ctype + "; charset=utf-8"})

        ctx.route(BASE + "**", serve)
    if rooms is not None or mode is not None:
        ctx.add_init_script(
            "try { localStorage.setItem('pickle-meeting-room/rooms', %s);"
            " localStorage.setItem('pickle-meeting-room/mode', %s); } catch (e) {}"
            % (json.dumps(json.dumps(rooms if rooms is not None else {})), json.dumps(mode or "family"))
        )
    page = ctx.new_page()
    page.on("pageerror", lambda e: print("pageerror:", e))
    return ctx, page


with sync_playwright() as p:
    browser = p.chromium.launch()
    print("모드:", "로컬 파일" if LOCAL else "실서버", BASE)

    # ---------- ⓐ 잠금 화면: 방 ID·초대 키 직접 입력 → [입장] ----------
    ctx, page = new_page(browser)
    page.goto(BASE + "?t=a", wait_until="domcontentloaded")
    wait_ready(page)
    rec("ⓐ 잠금 화면 표시", page.is_visible("#lockScreen"))
    sizes = page.evaluate(
        """() => { const o = {};
          for (const id of ['lockRoom','lockKey','modeRoom','modeKey','chatText','itemTitle','pickleName']) {
            const el = document.getElementById(id); if (el) o[id] = parseFloat(getComputedStyle(el).fontSize);
          } return o; }"""
    )
    small = {k: v for k, v in sizes.items() if v < 16}
    rec("ⓐ 모바일 입력 글자 16px 이상(iOS 자동확대 차단)", not small, json.dumps(sizes, ensure_ascii=False))
    page.click("#lockRoom")
    page.wait_for_timeout(600)
    vals = page.evaluate(
        """() => ({vh: document.documentElement.style.getPropertyValue('--app-vh'),
                   top: document.documentElement.style.getPropertyValue('--app-top'),
                   dlg: document.documentElement.style.getPropertyValue('--dlg-vh'),
                   scroll: window.scrollY})"""
    )
    rec("ⓐ 잠금 화면에서 높이 변수 미기록(진동 원인 차단)",
        vals["vh"] == "" and vals["top"] == "" and vals["dlg"] == "", json.dumps(vals))
    lock_top = page.evaluate("Math.round(document.querySelector('.lock-card').getBoundingClientRect().top)")
    page.fill("#lockKey", fam["invite_key"])
    page.fill("#lockRoom", fam["room_id"])
    page.click("#btnLockEnter")
    try:
        wait_entered(page, "family")
        e = entry(page)
        rec("ⓐ 잠금화면 가족방 입장", e["entered"] and e["mode"] == "family",
            f"roomPrefix={e['roomPrefix']} keyLen={e['keyLen']} urlHasKey={e['urlHasKey']} lockCardTop={lock_top}")
        page.wait_for_timeout(600)
        rec("ⓐ 입장 뒤 앱 높이 기록", page.evaluate("document.documentElement.style.getPropertyValue('--app-vh')") != "",
            f"appH={page.evaluate('Math.round(document.getElementById(\"appRoot\").getBoundingClientRect().height)')}")
    except Exception:
        rec("ⓐ 잠금화면 가족방 입장", False, f"entry={entry(page)} status={page.text_content('#lockStatus')!r}")
        page.screenshot(path=str(HERE / "shot-a-fail.png"))
    ctx.close()

    # ---------- ⓑ 잠금 화면: 방 ID 칸에 초대 URL만 붙여넣고 초대 키는 비운 채 바로 [입장] ----------
    ctx, page = new_page(browser)
    page.goto(BASE + "?t=b", wait_until="domcontentloaded")
    wait_ready(page)
    page.fill("#lockRoom", fam["url"])
    page.fill("#lockKey", "")          # 붙여넣기 직후(자동 채우기 전) 제출되는 상황
    page.click("#btnLockEnter")
    try:
        wait_entered(page, "family")
        rec("ⓑ URL만 붙여넣고 키 칸 비운 채 입장", True, f"roomPrefix={entry(page)['roomPrefix']}")
    except Exception:
        rec("ⓑ URL만 붙여넣고 키 칸 비운 채 입장", False,
            f"entry={entry(page)} status={page.text_content('#lockStatus')!r}")
        page.screenshot(path=str(HERE / "shot-b-fail.png"))
    ctx.close()

    # ---------- ⓒ 잠금 화면: 빈 칸으로 제출 → 우리말 안내(브라우저 기본 검증에 조용히 막히지 않음) ----------
    ctx, page = new_page(browser)
    page.goto(BASE + "?t=c", wait_until="domcontentloaded")
    wait_ready(page)
    page.click("#btnLockEnter")
    page.wait_for_timeout(400)
    st = (page.text_content("#lockStatus") or "").strip()
    rec("ⓒ 빈 칸 제출 → 한국어 안내 표시", "방 ID" in st, st[:60])
    ctx.close()

    # ---------- ⓓ 관제실 → [🏠 가족] 모드 버튼 → #modeDialog → 초대 URL 통째 붙여넣기 → 전환 ----------
    ctx, page = new_page(browser, {"family": None, "ai": {"room": ai["room_id"], "key": ai["invite_key"]}}, "ai")
    page.goto(BASE + "?t=d", wait_until="domcontentloaded")
    wait_ready(page)
    try:
        wait_entered(page, "ai")
        rec("ⓓ 관제실 자동 입장", True, f"roomPrefix={entry(page)['roomPrefix']}")
    except Exception:
        rec("ⓓ 관제실 자동 입장", False, str(entry(page)))
    page.click('.mode-btn[data-mode="family"]')
    try:
        page.wait_for_selector("#modeDialog[open]", timeout=8000)
        rec("ⓓ 모드 버튼 → 접속 정보 창 열림", True,
            "autofocus=%s" % page.evaluate("document.activeElement && document.activeElement.id"))
    except Exception:
        rec("ⓓ 모드 버튼 → 접속 정보 창 열림", False, "창이 열리지 않음")
        page.screenshot(path=str(HERE / "shot-d-fail.png"))
    if page.is_visible("#modeDialog"):
        page.fill("#modeRoom", fam["url"])
        page.fill("#modeKey", "")
        page.click("#btnModeConnect")
        try:
            wait_entered(page, "family")
            e = entry(page)
            rec("ⓓ 모드창 URL 붙여넣기 → 가족방 전환", True, f"roomPrefix={e['roomPrefix']} keyLen={e['keyLen']}")
        except Exception:
            rec("ⓓ 모드창 URL 붙여넣기 → 가족방 전환", False,
                f"entry={entry(page)} dlgStatus={page.text_content('#modeDialogStatus')!r}")
            page.screenshot(path=str(HERE / "shot-d2-fail.png"))
    ctx.close()

    # ---------- ⓔ 관제실 → 모드창: 초대 키 칸에만 URL 붙여넣기 → 전환 ----------
    ctx, page = new_page(browser, {"family": None, "ai": {"room": ai["room_id"], "key": ai["invite_key"]}}, "ai")
    page.goto(BASE + "?t=e", wait_until="domcontentloaded")
    wait_ready(page)
    wait_entered(page, "ai")
    page.click('.mode-btn[data-mode="family"]')
    page.wait_for_selector("#modeDialog[open]", timeout=8000)
    page.fill("#modeKey", fam["url"])
    page.fill("#modeRoom", "")
    page.click("#btnModeConnect")
    try:
        wait_entered(page, "family")
        rec("ⓔ 키 칸에만 URL 붙여넣어도 전환", True, str(entry(page)["roomPrefix"]))
    except Exception:
        rec("ⓔ 키 칸에만 URL 붙여넣어도 전환", False,
            f"entry={entry(page)} dlgStatus={page.text_content('#modeDialogStatus')!r}")
    ctx.close()

    # ---------- ⓕ 저장된 가족방 키가 틀렸을 때(401) → 창에 오류 → 올바른 값으로 재시도 ----------
    ctx, page = new_page(
        browser,
        {"family": {"room": fam["room_id"], "key": "inv_0000000000000000"},
         "ai": {"room": ai["room_id"], "key": ai["invite_key"]}}, "ai")
    page.goto(BASE + "?t=f", wait_until="domcontentloaded")
    wait_ready(page)
    wait_entered(page, "ai")
    page.click('.mode-btn[data-mode="family"]')
    try:
        page.wait_for_selector("#modeDialog[open]", timeout=12000)
        page.wait_for_timeout(500)
        st = page.text_content("#modeDialogStatus") or ""
        rec("ⓕ 틀린 저장 키 → 창에 오류 안내", "초대 키" in st, st[:70])
        page.fill("#modeRoom", fam["room_id"])
        page.fill("#modeKey", fam["invite_key"])
        page.click("#btnModeConnect")
        try:
            wait_entered(page, "family")
            rec("ⓕ 틀린 키 뒤 올바른 키로 재입장", True, str(entry(page)["roomPrefix"]))
        except Exception:
            rec("ⓕ 틀린 키 뒤 올바른 키로 재입장", False,
                f"entry={entry(page)} status={page.text_content('#modeDialogStatus')!r}")
    except Exception:
        rec("ⓕ 틀린 저장 키 → 창에 오류 안내", False, "창이 열리지 않음")
    ctx.close()

    # ---------- ⓖ 접속 창이 열린 동안 높이 변수 미기록 ----------
    ctx, page = new_page(browser, {"family": {"room": fam["room_id"], "key": fam["invite_key"]}, "ai": None}, "family")
    page.goto(BASE + "?t=g", wait_until="domcontentloaded")
    wait_ready(page)
    wait_entered(page, "family")
    page.evaluate("for (const v of ['--app-vh','--app-top','--dlg-vh']) document.documentElement.style.removeProperty(v)")
    page.click('.mode-btn[data-mode="ai"]')
    page.wait_for_selector("#modeDialog[open]", timeout=8000)
    page.click("#modeRoom")
    page.wait_for_timeout(900)
    vals = page.evaluate(
        """() => ({vh: document.documentElement.style.getPropertyValue('--app-vh'),
                   top: document.documentElement.style.getPropertyValue('--app-top'),
                   dlg: document.documentElement.style.getPropertyValue('--dlg-vh'),
                   dlgOpen: document.getElementById('modeDialog').open,
                   dlgMax: getComputedStyle(document.querySelector('.dialog-body')).maxHeight})"""
    )
    rec("ⓖ 접속 창 열린 동안 높이 변수 미기록 + 창 높이 고정",
        vals["vh"] == "" and vals["top"] == "" and vals["dlg"] == "" and vals["dlgOpen"], json.dumps(vals))
    ctx.close()

    # ---------- ⓗ 응답 없는 네트워크(30초 지연) → 10초 뒤 명확한 오류(무한 대기 없음) ----------
    ctx, page = new_page(browser)
    page.goto(BASE + "?t=h", wait_until="domcontentloaded", timeout=60000)
    wait_ready(page)
    page.fill("#lockRoom", fam["room_id"])
    page.fill("#lockKey", fam["invite_key"])
    # 페이지 로드·입력까지 끝난 뒤에 네트워크를 30초 지연 상태로 바꿉니다(입장 확인 요청만 느려지게).
    cdp = ctx.new_cdp_session(page)
    cdp.send("Network.enable")
    cdp.send("Network.emulateNetworkConditions", {
        "offline": False, "latency": 30000, "downloadThroughput": 200000, "uploadThroughput": 200000,
    })
    t0 = __import__("time").time()
    page.click("#btnLockEnter")
    try:
        page.wait_for_function(
            "() => { const s = document.getElementById('lockStatus'); return s && /(10초 초과|시간 초과)/.test(s.textContent); }",
            timeout=25000,
        )
        elapsed = __import__("time").time() - t0
        rec("ⓗ 응답 없는 네트워크 → 10초 뒤 시간 초과 안내", 8 <= elapsed <= 16,
            f"{elapsed:.1f}s · {page.text_content('#lockStatus')!r} · "
            f"btnDisabled={page.evaluate('document.getElementById(\"btnLockEnter\").disabled')} "
            f"entered={page.evaluate('window.__PMR.entry().entered')}")
    except Exception:
        rec("ⓗ 응답 없는 네트워크 → 10초 뒤 시간 초과 안내", False,
            f"{__import__('time').time() - t0:.1f}s · status={page.text_content('#lockStatus')!r}")
    ctx.close()

    browser.close()

print("\n===== 요약 =====")
fails = [r for r in results if not r[1]]
for name, ok, detail in results:
    print(("✅ " if ok else "❌ ") + name + (("  — " + detail) if detail else ""))
print(f"\n총 {len(results)}건 · 실패 {len(fails)}건")
sys.exit(1 if fails else 0)
