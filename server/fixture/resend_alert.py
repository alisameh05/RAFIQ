"""Resend transport and X01 email for an authorized emergency attempt."""

from dataclasses import dataclass
from datetime import datetime, timezone
from html import escape
from uuid import UUID

import httpx

from fixture.emergency_contacts import MESSAGE_TEMPLATE

RESEND_API = "https://api.resend.com/emails"
MAP_LABEL = "Open location in maps"
LOCATION_UNAVAILABLE = "Location unavailable."


def alert_message(name: str, observed_at: datetime) -> str:
    observed = observed_at.astimezone(timezone.utc).isoformat(timespec="seconds")
    return MESSAGE_TEMPLATE.replace("[time]", observed).replace("[driver name]", name)


# Email readers cannot load the app stylesheet. Inline the X01 message-body
# palette and use the canonical canvas, ink and cyan-soft in dark mode.
EMAIL_STYLE = """
<meta name="color-scheme" content="light dark">
<style>
@media (min-width:512px) { main { padding:16px 24px !important } }
@media (prefers-color-scheme:dark) {
  body, main { background:#0E100F !important; color:#FFFCE1 !important }
  a { color:#6BD8EA !important }
}
</style>"""


def alert_bodies(message: str, map_url: str | None) -> tuple[str, str]:
    location_html = location_text = LOCATION_UNAVAILABLE
    if map_url:
        location_text = f"{MAP_LABEL}\n{map_url}"
        location_html = (
            f'<a href="{escape(map_url, quote=True)}" '
            f'style="color:#174EA6;text-decoration:underline">{MAP_LABEL}</a>'
        )
    html = (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'{EMAIL_STYLE}</head><body style="margin:0;background:#F9F9F6;color:#202522">'
        '<main style="box-sizing:border-box;max-width:512px;margin:0 auto;padding:16px;'
        'background:#F9F9F6;color:#202522;font:400 16px/1.5 Arimo,Arial,sans-serif;text-align:left;'
        'overflow-wrap:anywhere;word-wrap:break-word">'
        f'<p style="margin:0 0 9px">{escape(message)}</p>'
        f'<p style="margin:0">{location_html}</p></main></body></html>'
    )
    return html, f"{message}\n\n{location_text}"


class ResendRejected(Exception):
    """Resend rejected the submission before accepting an email."""


@dataclass(frozen=True, repr=False)
class ResendAlert:
    client: httpx.Client
    api_key: str
    sender: str
    subject: str
    timeout: float = 5.0

    def send(self, *, attempt_id: UUID, destination: str, name: str,
             observed_at: datetime, map_url: str | None) -> UUID:
        message = alert_message(name, observed_at)
        html, text = alert_bodies(message, map_url)
        response = self.deliver(
            idempotency_key=f"emergency/{attempt_id}", destination=destination, subject=self.subject,
            html=html, text=text, tags={"rafiq_attempt": str(attempt_id)},
        )
        if response.status_code in (400, 401, 403, 404, 422, 429):
            raise ResendRejected
        response.raise_for_status()
        return UUID(response.json()["id"])

    def deliver(self, *, idempotency_key: str, destination: str, subject: str, html: str, text: str,
                tags: dict[str, str]) -> httpx.Response:
        """Submit one email to one destination and return the provider response unread."""
        return self.client.post(
            RESEND_API,
            headers={"Authorization": f"Bearer {self.api_key}", "Idempotency-Key": idempotency_key},
            json={
                "from": self.sender,
                "to": [destination],
                "subject": subject,
                "html": html,
                "text": text,
                "tags": [{"name": name, "value": value} for name, value in tags.items()],
            },
            follow_redirects=False,
            timeout=self.timeout,
        )
