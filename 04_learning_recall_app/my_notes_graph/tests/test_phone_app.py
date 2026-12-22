"""Phone behaviour of Recall in a real browser: queue order, offline postpone, layout, PDFs.

The shipped static files run against a tiny fake host, so no learner data is touched.
"""
from __future__ import annotations

import json
import mimetypes
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

sync_api = pytest.importorskip("playwright.sync_api")
ROOT = Path(__file__).resolve().parents[1]
ORIGIN = "http://127.0.0.1:18787"
CHROME = "/usr/bin/google-chrome"
PORTRAIT = {"width": 360, "height": 740}
LANDSCAPE = {"width": 780, "height": 330}


class Host:
    """In-memory stand-in for the laptop; ``down`` drops every API call."""

    def __init__(self) -> None:
        self.down = False
        self.answered: list[int] = []
        self.postponed: list[dict] = []
        self.paths: list[str] = []

    def card(self, number: int) -> dict:
        """Return one bank question whose right answer is always option 0."""
        return {"id": number, "concept_id": f"Concept {number}", "topic_folder": "Maths/Algebra",
                "source_pdf": "a.pdf", "page_num": 2, "evidence_quote": "A quoted line.",
                "cognitive_type": "INTUITION", "requires_scratchpad": 0, "difficulty_tier": 2,
                "question_md": f"Question number {number}?", "correct_index": 0,
                "options": ["right", "wrong one", "wrong two", "wrong three"],
                "explanation_md": "Because."}

    def reply(self, path: str, body: dict) -> dict:
        """Answer one API call."""
        if path == "/api/quiz/queue":
            gone = set(self.answered) | {row["quiz_id"] for row in self.postponed}
            return {"questions": [self.card(n) for n in range(1, 7) if n not in gone],
                    "lease_until": 4102444800}
        if path == "/api/sync/push_reviews":
            ids = [row["quiz_id"] for row in body["reviews"]]
            self.answered += ids
            return {"accepted": len(ids), "results": [
                {"client_id": row["client_id"], "status": "accepted"} for row in body["reviews"]]}
        if path == "/api/sync/state":
            return {"answered_ids": self.answered, "recycled_ids": [], "elo": None,
                    "postponed_ids": [row["quiz_id"] for row in self.postponed]}
        if path == "/api/quiz/postpone":
            self.postponed.append(body)
        if path == "/api/quiz/offline_deck":
            return {"questions": [self.card(n) for n in range(1, 7)], "next_after_id": None}
        if path == "/api/graph/map":
            node = {"hub": "Algebra", "answered": 0, "recent": [], "due": None, "questions": 3, "source": "a.pdf"}
            return {"server_time": 0, "links": [{"a": "a/1", "b": "a/2", "w": 0.4}], "nodes": [
                {**node, "id": f"a/{n}", "label": f"Concept {n}",
                 "members": [{"folder": "Maths/Algebra", "concept_id": f"Concept {n}"}]} for n in (1, 2, 3)]}
        if path == "/source/info":
            return {"pages": 9}
        return {}

    def handle(self, route) -> None:
        """Serve static files from disk and API calls from memory."""
        url = urlparse(route.request.url)
        self.paths.append(url.path + ("?" + url.query if url.query else ""))
        file = ROOT / "static" / ("index.html" if url.path == "/" else url.path.removeprefix("/static/"))
        if (url.path == "/" or url.path.startswith("/static/")) and file.is_file():
            kind = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
            route.fulfill(body=file.read_bytes(), content_type=kind)
        elif self.down:
            route.abort()
        elif url.path == "/source/page":
            assert parse_qs(url.query)["page"]
            route.fulfill(body=(ROOT / "static/icon-192.png").read_bytes(), content_type="image/png")
        elif url.path.startswith("/api/") or url.path == "/source/info":
            route.fulfill(json=self.reply(url.path, json.loads(route.request.post_data or "{}")))
        else:
            route.fulfill(status=404, body="")


@pytest.fixture(scope="module")
def browser() -> Iterator:
    """One headless Chrome for the module."""
    if not Path(CHROME).exists():
        pytest.skip("google-chrome is not installed")
    with sync_api.sync_playwright() as playwright:
        chrome = playwright.chromium.launch(executable_path=CHROME, args=["--no-sandbox"])
        yield chrome
        chrome.close()


@pytest.fixture
def phone(browser) -> Iterator:
    """An app-like page on the Bank tab, plus its fake host."""
    context = browser.new_context(viewport=PORTRAIT, has_touch=True, is_mobile=True,
                                  service_workers="block",
                                  user_agent="Mozilla/5.0 (Linux; Android 13) RecallApp/2")
    host, page = Host(), context.new_page()
    page.route("**/*", host.handle)
    page.goto(ORIGIN + "/")
    page.locator("nav button[data-p=bank]").click()
    page.locator("#bankcard .opt").first.wait_for()
    yield page, host
    context.close()


def shown(page) -> int:
    """Return the id of the question on screen."""
    return int(page.locator("#bankcard .bankcard").get_attribute("data-quiz"))


def test_rating_a_card_never_skips_the_next_one(phone) -> None:
    page, host = phone
    seen = []
    for _ in range(4):
        seen.append(shown(page))
        page.locator("#bankcard .opt[data-index='0']").click()
        page.locator(".flowbtn[data-flow='3']").click()
        page.locator('.nextq').wait_for()
        page.wait_for_timeout(500)
        page.locator(".nextq").click()
        page.wait_for_timeout(150)
    assert seen == [1, 2, 3, 4]
    assert sorted(host.answered) == [1, 2, 3, 4]


def test_card_answered_elsewhere_is_replaced_not_frozen(phone) -> None:
    page, host = phone
    host.answered.append(shown(page))
    page.evaluate("bank.autoSync(false, false)")
    page.wait_for_timeout(400)
    assert shown(page) == 2
    page.locator("#bankcard .opt[data-index='0']").click()
    assert page.locator(".flowbtn").count() == 5


def test_offline_postpone_is_sent_after_reconnect(phone) -> None:
    page, host = phone
    host.down = True
    page.locator(".postpone").click()
    page.wait_for_timeout(600)
    assert host.postponed == []
    host.down = False
    page.evaluate("bank.autoSync(false, false)")
    page.wait_for_timeout(600)
    assert [row["quiz_id"] for row in host.postponed] == [1]
    assert 23 < host.postponed[0]["hours"] <= 24


def test_offline_warning_disappears_after_reconnect(phone) -> None:
    page, host = phone
    host.down = True
    page.evaluate("bank.loadQueue()")
    page.wait_for_timeout(600)
    assert "Can’t reach your laptop" in page.locator("#banknotice").inner_text()
    host.down = False
    page.evaluate("bank.autoSync(false, false)")
    page.wait_for_timeout(600)
    assert page.locator("#banknotice").inner_text() == ""


@pytest.mark.parametrize("size", [PORTRAIT, LANDSCAPE], ids=["portrait", "landscape"])
def test_question_and_navigation_fit_the_screen(phone, size) -> None:
    page, _host = phone
    page.set_viewport_size(size)
    page.wait_for_timeout(200)
    assert page.evaluate("document.documentElement.scrollWidth") <= size["width"]
    question = page.locator("#bankcard .qq").bounding_box()
    assert question["y"] + question["height"] < size["height"], "question starts below the fold"
    for name in ("bank", "quiz", "games", "progress"):
        box = page.locator(f"nav button[data-p={name}]").bounding_box()
        assert box["x"] >= 0 and box["x"] + box["width"] <= size["width"]
        assert box["y"] + box["height"] <= size["height"] and box["height"] >= 40


def test_rotation_keeps_the_answered_card(phone) -> None:
    page, _host = phone
    page.locator("#bankcard .opt[data-index='1']").click()
    page.set_viewport_size(LANDSCAPE)
    assert page.locator(".explain .verdict").is_visible() and shown(page) == 1


def test_app_opens_a_source_as_page_images(phone) -> None:
    page, host = phone
    page.locator(".banksource").click()
    page.locator("#pdfdrawer.open #pdfimage").wait_for()
    assert "9" in page.locator("#pdfcount").inner_text()
    page.locator("#pdfnext").click()
    page.wait_for_timeout(200)
    asked = [parse_qs(urlparse(p).query)["page"][0] for p in host.paths if p.startswith("/source/page")]
    assert asked[:2] == ["2", "3"]
    assert page.evaluate("recallBack()") is True
    assert page.locator("#pdfdrawer.open").count() == 0


def test_last_tab_is_restored_after_a_reload(phone) -> None:
    page, _host = phone
    page.locator("nav button[data-p=games]").click()
    page.reload()
    page.wait_for_timeout(300)
    assert page.locator("nav button.on").get_attribute("data-p") == "games"


def test_android_wrapper_survives_rotation_and_supports_dialogs() -> None:
    manifest = (ROOT / "android-local/AndroidManifest.xml").read_text(encoding="utf-8")
    study = (ROOT / "android-local/Study.java").read_text(encoding="utf-8")
    job = (ROOT / "android-local/SyncJob.java").read_text(encoding="utf-8")
    changes = manifest.split('android:configChanges="')[1].split('"')[0].split("|")
    assert {"orientation", "screenSize", "smallestScreenSize", "screenLayout"} <= set(changes)
    assert "setWebChromeClient" in study  # without one, confirm() silently returns false
    assert "old.destroy()" in study
    assert "NETWORK_TYPE_ANY" in job


def test_map_changes_with_each_answer_even_offline(phone) -> None:
    page, host = phone
    look = "(() => { const s = recallMap.state, n = s.byId.get('a/1'); return [recallMap.stateOf(n), n.x, n.y]; })()"
    page.wait_for_function("recallMap.state.nodes.length === 3")
    before = page.evaluate(look)
    assert before[0] == "fresh"
    host.down = True
    page.locator("#bankcard .opt[data-index='1']").click()
    page.locator(".flowbtn[data-flow='3']").click()
    page.wait_for_function("recallMap.stateOf(recallMap.state.byId.get('a/1')) === 'weak'")
    page.locator("nav button[data-p=progress]").click()
    assert "Weak 1" in page.locator("#graphchips").inner_text()
    assert "Concept 1" in page.locator("#topics").inner_text()
    page.wait_for_timeout(1500)
    after = page.evaluate(look)
    assert abs(after[1] - before[1]) < 60 and abs(after[2] - before[2]) < 60, "dots must stay where they were"


def test_tapping_a_dot_opens_details_and_practises_that_concept(phone) -> None:
    page, host = phone
    page.wait_for_function("recallMap.state.nodes.length === 3")
    page.locator("nav button[data-p=progress]").click()
    page.wait_for_timeout(300)
    for size in (PORTRAIT, LANDSCAPE):
        page.set_viewport_size(size)
        page.wait_for_timeout(300)
        spot = page.evaluate("""(() => { recallMap.pick(null); const s = recallMap.state, n = s.byId.get('a/2'),
            r = document.querySelector('#gcanvas').getBoundingClientRect();
            return [r.left + n.x * s.view.k * s.view.sx + s.view.x + r.width / 2,
                    r.top + n.y * s.view.k * s.view.sy + s.view.y + r.height / 2]; })()""")
        page.touchscreen.tap(*spot)
        assert "Concept 2" in page.locator("#graphsheet").inner_text()
    page.locator("#graphfull").click()
    assert page.evaluate("recallBack()") is True, "Back closes the full-screen map first"
    page.locator("#graphsheet .pri").click()
    page.wait_for_timeout(500)
    asked = [path for path in host.paths if path.startswith("/api/quiz/queue")][-1]
    assert "concept_id=Concept%202" in asked and "folder=Maths%2FAlgebra" in asked
