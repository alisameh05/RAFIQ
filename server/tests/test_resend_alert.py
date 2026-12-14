import json
from datetime import datetime, timezone
from uuid import UUID

import httpx

from fixture.resend_alert import ResendAlert


def test_resend_receives_the_fixed_multipart_alert_once():
    requests = []
    message_id = UUID("defb5728-614b-41d9-b3cf-57bd18d29643")

    def receive(request):
        requests.append(request)
        return httpx.Response(200, json={"id": str(message_id)})

    attempt_id = UUID("d862b73c-d4f1-4acc-90f3-8978c85c578b")
    with httpx.Client(transport=httpx.MockTransport(receive)) as http:
        alert = ResendAlert(http, "fixture-key", "RAFIQ <alerts@example.net>", "RAFIQ drowsiness alert")
        receipt = alert.send(
            attempt_id=attempt_id, destination="recipient@example.net", name="A <Synthetic> Driver",
            observed_at=datetime(2026, 12, 5, 12, 1, 2, tzinfo=timezone.utc), map_url=None,
        )
    assert receipt == message_id
    request, = requests
    assert request.method == "POST"
    assert str(request.url) == "https://api.resend.com/emails"
    assert request.headers["authorization"] == "Bearer fixture-key"
    assert request.headers["idempotency-key"] == f"emergency/{attempt_id}"
    payload = json.loads(request.content)
    assert payload["from"] == "RAFIQ <alerts@example.net>"
    assert payload["to"] == ["recipient@example.net"]
    assert payload["subject"] == "RAFIQ drowsiness alert"
    assert payload["tags"] == [{"name": "rafiq_attempt", "value": str(attempt_id)}]
    assert payload["text"] == (
        "RAFIQ observed sustained signs of drowsiness for A <Synthetic> Driver at 2026-12-05T12:01:02+00:00. "
        "Please call A <Synthetic> Driver to check on them.\n\nLocation unavailable."
    )
    assert payload["html"].count("A &lt;Synthetic&gt; Driver") == 2
    assert "Location unavailable." in payload["html"]
    assert "<a " not in payload["html"]

def test_x01_permitted_location_is_readable_in_both_email_alternatives():
    requests = []

    def receive(request):
        requests.append(request)
        return httpx.Response(200, json={"id": "defb5728-614b-41d9-b3cf-57bd18d29643"})

    location = "https://example.com/map?a=1&b=2"
    with httpx.Client(transport=httpx.MockTransport(receive)) as http:
        alert = ResendAlert(http, "fixture-key", "alerts@example.net", "RAFIQ drowsiness alert")
        alert.send(
            attempt_id=UUID("d862b73c-d4f1-4acc-90f3-8978c85c578b"),
            destination="recipient@example.net", name="Test Driver",
            observed_at=datetime(2026, 12, 5, 12, 1, 2, tzinfo=timezone.utc), map_url=location,
        )

    payload = json.loads(requests[0].content)
    alert_text = (
        "RAFIQ observed sustained signs of drowsiness for Test Driver at 2026-12-05T12:01:02+00:00. "
        "Please call Test Driver to check on them."
    )
    assert payload["text"] == f"{alert_text}\n\nOpen location in maps\n{location}"
    html = payload["html"]
    assert html.index(alert_text) < html.index("Open location in maps")
    assert 'href="https://example.com/map?a=1&amp;b=2"' in html
    assert "text-decoration:underline" in html
    assert "Location unavailable." not in html
    assert "prefers-color-scheme:dark" in html
    assert "overflow-wrap:anywhere" in html
