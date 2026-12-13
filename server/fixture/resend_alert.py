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
        location_text = f"{MAP_LABEL}\n{map_url}" if map_url else LOCATION_UNAVAILABLE
        location_html = (
            f'<a href="{escape(map_url, quote=True)}" style="text-decoration:underline">{MAP_LABEL}</a>'
            if map_url else LOCATION_UNAVAILABLE
        )
        html = (
            '<!doctype html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width, initial-scale=1">'
            '</head><body style="margin:0"><main style="box-sizing:border-box;max-width:32rem;'
            'margin:0 auto;padding:1rem;font:1rem/1.5 system-ui,sans-serif;'
            'overflow-wrap:anywhere;word-wrap:break-word">'
            f'<p style="margin:0 0 1rem">{escape(message)}</p>'
            f'<p style="margin:0">{location_html}</p></main></body></html>'
        )
        response = self.client.post(
            RESEND_API,
            headers={"Authorization": f"Bearer {self.api_key}", "Idempotency-Key": f"emergency/{attempt_id}"},
            json={
                "from": self.sender,
                "to": [destination],
                "subject": self.subject,
                "html": html,
                "text": f"{message}\n\n{location_text}",
                "tags": [{"name": "rafiq_attempt", "value": str(attempt_id)}],
            },
            follow_redirects=False,
            timeout=self.timeout,
        )
        if response.status_code in (400, 401, 403, 404, 422, 429):
            raise ResendRejected
        response.raise_for_status()
        return UUID(response.json()["id"])
