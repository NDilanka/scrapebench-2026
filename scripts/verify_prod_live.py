import json
from pathlib import Path
from playwright.sync_api import sync_playwright

EDGE_PATH = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
ROOT = Path(__file__).resolve().parent.parent
RENDERS_DIR = ROOT / "renders"
OUTPUT_SCREENSHOT = RENDERS_DIR / "scrapebench-prod-live-1440x900.png"
PROD_URL = "https://scrapebench-2026.vercel.app/"


def main():
    console_errors = []
    page_errors = []
    failed_requests = []
    runtime_contextdev_requests = []

    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=EDGE_PATH, headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})

        page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        page.on("requestfailed", lambda r: failed_requests.append(r.url))
        page.on("request", lambda r: runtime_contextdev_requests.append(r.url) if "api.context.dev" in r.url.lower() else None)

        page.goto(PROD_URL, wait_until="networkidle")
        page.wait_for_selector("#scorecardBody tr[data-id]")

        badge_text = page.locator("#modeBadge").inner_text().strip()
        pass_rate_text = page.locator("#kpiTopPassRate").inner_text().strip()
        scorecard_rows = page.locator("#scorecardBody tr[data-id]").count()
        leaderboard_rows = page.locator("#leaderboardBody tr").count()

        # Test search filter
        search_input = page.locator("#searchInput")
        search_input.fill("openai")
        page.wait_for_timeout(300)
        filtered_rows = page.locator("#scorecardBody tr[data-id]").count()

        # Test clicking first row to open detail drawer
        page.locator("#scorecardBody tr[data-id]").first.click()
        page.wait_for_selector("#detailDrawer:not(.hidden)")
        drawer_title = page.locator("#drawerTitle").inner_text().strip()
        page.click("#closeDrawerBtn")
        page.wait_for_selector("#detailDrawer", state="hidden")

        # Clear search
        search_input.fill("")
        page.wait_for_timeout(300)

        # Scroll to top and save screenshot
        page.evaluate("window.scrollTo(0, 0)")
        Path(OUTPUT_SCREENSHOT).parent.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=OUTPUT_SCREENSHOT, full_page=False)

        browser.close()

    result = {
        "ok": len(console_errors) == 0 and len(page_errors) == 0 and len(failed_requests) == 0 and len(runtime_contextdev_requests) == 0,
        "prodUrl": PROD_URL,
        "badgeText": badge_text,
        "topPassRate": pass_rate_text,
        "scorecardRows": scorecard_rows,
        "leaderboardRows": leaderboard_rows,
        "filteredSearchRows": filtered_rows,
        "drawerTitle": drawer_title,
        "consoleErrors": len(console_errors),
        "pageErrors": len(page_errors),
        "failedRequests": len(failed_requests),
        "runtimeContextDevRequests": len(runtime_contextdev_requests),
        "screenshotPath": str(OUTPUT_SCREENSHOT),
    }
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
