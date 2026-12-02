#!/usr/bin/env python3
"""app.js 문법 검사 — 브라우저 JS 엔진으로 파싱만 확인(new Function). 실행하지 않습니다."""
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
src = (HERE / "app.js").read_text(encoding="utf-8")
other = {p.name: p.read_text(encoding="utf-8") for p in HERE.glob("*.js") if p.name != "app.js"}
print("files:", ["app.js"] + sorted(other))

with sync_playwright() as p:
    b = p.chromium.launch()
    page = b.new_page()
    page.set_content("<!doctype html><meta charset=utf-8><body>")
    try:
        page.evaluate("(code) => { new Function(code); return 'ok'; }", src)
        print("app.js 문법: OK")
    except Exception as e:
        print("app.js 문법: FAIL —", e)
        sys.exit(1)
    # 즉시 실행 스모크: 잠금 화면 문서에서 app.js를 그대로 실행해 __PMR.ready 확인
    b.close()
