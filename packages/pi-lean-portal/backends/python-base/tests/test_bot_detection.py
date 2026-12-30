"""
Tests for ``pi_browser_bridge.bot_detection``.

Pure-logic unit tests for ``check_bot_detection()`` that do NOT require
a Playwright browser to be installed.  Uses mock page objects.
"""

from typing import Any

from conftest import run_async
from pi_browser_bridge import check_bot_detection
from pi_browser_bridge.bot_detection import check_bot_error_message


class _MockPage:
    """Simplified Playwright page mock that only supports title() and evaluate()."""

    def __init__(
        self,
        title: str = "",
        body_text: str = "",
        html: str = "",
    ):
        self._title = title
        self._body_text = body_text
        self._html = html

    async def title(self) -> str:
        return self._title

    async def evaluate(self, expression: str, *args: Any) -> str:
        # Simple expression recognition for the signals we test
        if "body?.innerText" in expression:
            return self._body_text
        if "documentElement?.innerHTML" in expression:
            return self._html
        return ""


class TestCheckBotDetection:
    """Tests for check_bot_detection() with mock pages."""

    def test_normal_page_not_detected(self) -> None:
        """A normal page with no bot signals returns False."""
        page = _MockPage(title="Example Domain", body_text="Welcome to Example")
        assert run_async(check_bot_detection(page)) == False

    def test_cloudflare_in_title(self) -> None:
        """'cloudflare' in the title triggers bot detection."""
        page = _MockPage(title="Just a moment... | Cloudflare")
        assert run_async(check_bot_detection(page)) == True

    def test_verify_human_in_title(self) -> None:
        """'verify you are human' in the title triggers bot detection."""
        page = _MockPage(title="Verify you are human")
        assert run_async(check_bot_detection(page)) == True

    def test_captcha_in_title_not_detected(self) -> None:
        """'captcha' in the title does NOT trigger bot detection.

        Single-word signals like 'captcha' are deliberately excluded
        to avoid false positives on legitimate pages that mention
        CAPTCHAs in passing (e.g. Wikipedia, tech blogs).
        """
        page = _MockPage(title="CAPTCHA Challenge")
        assert run_async(check_bot_detection(page)) == False

    def test_akamai_reference_in_body(self) -> None:
        """Akamai-style reference codes in body trigger bot detection."""
        page = _MockPage(
            title="Error",
            body_text="Access denied. Reference #18.abc.def",
        )
        assert run_async(check_bot_detection(page)) == True

    def test_recaptcha_in_html(self) -> None:
        """'recaptcha' in HTML triggers bot detection."""
        page = _MockPage(
            title="Form",
            body_text="Submit the form",
            html='<div><script src="recaptcha/api.js"></script></div>',
        )
        assert run_async(check_bot_detection(page)) == True

    def test_exception_during_title_safe(self) -> None:
        """If title() raises, bot detection still checks body and HTML."""

        class _BrokenPage:
            async def title(self) -> str:
                raise RuntimeError("broken")

            async def evaluate(self, expression: str, *args: Any) -> str:
                if "body?.innerText" in expression:
                    return "you have been blocked"
                if "documentElement?.innerHTML" in expression:
                    return ""
                return ""

        assert run_async(check_bot_detection(_BrokenPage())) == True

    def test_exception_during_evaluate_safe(self) -> None:
        """If evaluate() raises, bot detection returns False gracefully."""

        class _BrokenEvalPage:
            async def title(self) -> str:
                return "Normal Page"

            async def evaluate(self, expression: str, *args: Any) -> str:
                raise RuntimeError("evaluate failed")

        assert run_async(check_bot_detection(_BrokenEvalPage())) == False


class TestBotErrorMessage:
    """Tests for error-message keyword matching."""

    def test_matches_case_insensitively(self) -> None:
        assert check_bot_error_message("Request BLOCKED by edge") == True
        assert check_bot_error_message("CLOUDFLARE challenge") == True

    def test_ignores_unrelated_errors(self) -> None:
        assert check_bot_error_message("net::ERR_CONNECTION_RESET") == False
        assert check_bot_error_message("") == False
