import functools
import http.server
import json
import os
import socketserver
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

EDGE_PATH = os.environ.get(
    "EDGE_EXECUTABLE_PATH",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
)
ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
RENDERS_DIR = ROOT / "renders"
DATA_ROUTE = "**/data/scrapebench-data.json"
DESKTOP = {"width": 1440, "height": 900}
MOBILE = {"width": 390, "height": 844}
BASELINE_BADGE = "Baseline Catalog · 200 URLs"
DRY_RUN_BADGE = "Dry-Run Verified · 5 URLs"
FULL_BADGE = "Full 200-URL Verified · 200 URLs"


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass


def attach_guards(page, sink):
    page.on("console", lambda m: sink["console"].append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: sink["pageErrors"].append(str(e)))
    page.on("requestfailed", lambda r: sink["failedRequests"].append(r.url))


def check(checks, name, actual, expected):
    checks[name] = {"ok": actual == expected, "actual": actual, "expected": expected}


def badge_state(page):
    badge = page.locator("#modeBadge")
    return {"text": badge.inner_text().strip(), "class": badge.get_attribute("class") or ""}


def table_fit(page, table_id):
    return page.evaluate(
        """(id) => {
            const table = document.getElementById(id);
            const wrap = table.closest('.table-wrap');
            const wrapRect = wrap.getBoundingClientRect();
            const lastHeader = table.querySelector('thead th:last-child').getBoundingClientRect();
            return {
                horizontalOverflowPx: wrap.scrollWidth - wrap.clientWidth,
                lastHeaderOverflowPx: Math.round(lastHeader.right - wrapRect.right),
            };
        }""",
        table_id,
    )


def dataset_with(base, mode, completed):
    data = json.loads(json.dumps(base))
    data["mode"] = mode
    data["telemetry"]["completedUrls"] = completed
    data["telemetry"]["totalUrls"] = 200
    return data


def badge_after_load(browser, url, sink, dataset):
    page = browser.new_page(viewport=DESKTOP)
    attach_guards(page, sink)
    body = json.dumps(dataset)
    page.route(DATA_ROUTE, lambda route: route.fulfill(status=200, content_type="application/json", body=body))
    page.goto(url, wait_until="networkidle")
    page.wait_for_selector("#scorecardBody tr[data-id]")
    state = badge_state(page)
    page.close()
    return state


def main():
    RENDERS_DIR.mkdir(parents=True, exist_ok=True)
    base = json.loads((WEB_DIR / "data" / "scrapebench-data.json").read_text(encoding="utf-8"))
    sink = {"console": [], "pageErrors": [], "failedRequests": []}
    checks = {}
    measurements = {}
    report = {}
    desktop_shot = RENDERS_DIR / "scrapebench-desktop-1440x900.png"
    mobile_shot = RENDERS_DIR / "scrapebench-mobile-390x844.png"

    handler = functools.partial(QuietHandler, directory=str(WEB_DIR))
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{httpd.server_address[1]}/index.html"
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=EDGE_PATH, headless=True)
            try:
                page = browser.new_page(viewport=DESKTOP)
                attach_guards(page, sink)
                page.goto(url, wait_until="networkidle")
                page.wait_for_selector("#scorecardBody tr[data-id]")

                report["heroTitle"] = page.locator("#heroTitle").inner_text()
                initial_rows = page.locator("#scorecardBody tr[data-id]").count()
                assert initial_rows == 200, f"Expected 200 scorecard rows initially, got {initial_rows}"
                report["initialRows"] = initial_rows
                assert page.locator("#leaderboardBody tr").count() >= 4, "Leaderboard has fewer than 4 rows"
                report["shippedBadgeText"] = badge_state(page)["text"]

                for table_id in ("leaderboardTable", "scorecardTable"):
                    fit = table_fit(page, table_id)
                    measurements[table_id] = fit
                    fits = fit["horizontalOverflowPx"] <= 0 and fit["lastHeaderOverflowPx"] <= 0
                    check(checks, f"{table_id}FitsCard", fits, True)

                page.locator('.tier-btn[data-tier="standard100Usd"]').click()
                assert "$1.00/1M" in page.locator("#llmCostHeader").inner_text(), "Pricing toggle did not update header"
                page.locator('.tier-btn[data-tier="mini015Usd"]').click()

                page.fill("#searchInput", "openai")
                filtered_rows = page.locator("#scorecardBody tr[data-id]").count()
                assert 1 <= filtered_rows < initial_rows, f"Search for openai returned {filtered_rows} rows"
                report["filteredSearchRows"] = filtered_rows

                page.fill("#searchInput", "")
                page.select_option("#categoryFilter", "saas_pricing")
                pricing_rows = page.locator("#scorecardBody tr[data-id]").count()
                assert pricing_rows == 40, f"Expected 40 saas_pricing rows, got {pricing_rows}"
                report["pricingCategoryRows"] = pricing_rows
                page.click("#resetFiltersBtn")
                assert page.locator("#scorecardBody tr[data-id]").count() == 200, "Reset did not restore 200 rows"

                page.locator("#scorecardBody tr[data-id]").first.click()
                page.wait_for_selector("#detailDrawer:not(.hidden)")
                drawer_title = page.locator("#drawerTitle").inner_text().strip()
                assert drawer_title, "Drawer title is empty"
                report["drawerOpenedTitle"] = drawer_title
                page.click("#closeDrawerBtn")
                page.wait_for_selector("#detailDrawer", state="hidden")

                page.evaluate("window.scrollTo(0, 0)")
                page.screenshot(path=str(desktop_shot), full_page=False)
                page.close()

                full_state = badge_after_load(browser, url, sink, dataset_with(base, "full_batch", 200))
                dry_state = badge_after_load(browser, url, sink, dataset_with(base, "dry_run", 5))
                check(checks, "fullBatchBadgeText", full_state["text"], FULL_BADGE)
                check(checks, "fullBatchBadgeIsPass", "pill-pass" in full_state["class"], True)
                check(checks, "dryRunBadgeText", dry_state["text"], DRY_RUN_BADGE)
                check(checks, "dryRunBadgeIsPass", "pill-pass" in dry_state["class"], True)
                base_state = badge_after_load(browser, url, sink, dataset_with(base, "baseline", 0))
                check(checks, "baselineBadgeText", base_state["text"], BASELINE_BADGE)

                mpage = browser.new_page(viewport=MOBILE)
                attach_guards(mpage, sink)
                mpage.goto(url, wait_until="networkidle")
                mpage.wait_for_selector("#scorecardBody tr[data-id]")
                check(checks, "mobileRows", mpage.locator("#scorecardBody tr[data-id]").count(), 200)
                mpage.screenshot(path=str(mobile_shot), full_page=False)
                mpage.close()
            finally:
                browser.close()
    finally:
        httpd.shutdown()
        httpd.server_close()

    no_errors = not (sink["console"] or sink["pageErrors"] or sink["failedRequests"])
    ok = no_errors and all(c["ok"] for c in checks.values())
    report.update({
        "ok": ok,
        "checks": checks,
        "measurements": measurements,
        "consoleErrors": len(sink["console"]),
        "pageErrors": len(sink["pageErrors"]),
        "failedRequests": len(sink["failedRequests"]),
        "desktopScreenshot": desktop_shot.relative_to(ROOT).as_posix(),
        "mobileScreenshot": mobile_shot.relative_to(ROOT).as_posix(),
    })
    print(json.dumps(report, indent=2))
    if not ok:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
