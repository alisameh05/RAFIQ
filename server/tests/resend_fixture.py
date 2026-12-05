"""Synthetic Resend mailbox at the HTTP boundary. It never connects to Resend."""

import json
from datetime import datetime, timezone
from uuid import uuid4

import httpx
from svix.webhooks import Webhook

from fixture.resend_alert import ResendAlert

RESEND_TEST_SECRET = "whsec_c3ludGhldGljLXJlc2VuZC1yZWNlaXB0cy1vbmx5"


class ResendInbox:
    def __init__(self):
        self.messages = []
        self.reply = 200
        self.http = httpx.Client(transport=httpx.MockTransport(self.receive))
        self.alert = ResendAlert(self.http, "fixture-resend-only", "RAFIQ <alerts@example.net>",
                                "RAFIQ drowsiness alert")

    def receive(self, request):
        assert str(request.url) == "https://api.resend.com/emails"
        assert request.headers["authorization"] == "Bearer fixture-resend-only"
        payload = json.loads(request.content)
        attempt = payload["tags"][0]["value"]
        assert request.headers["idempotency-key"] == f"emergency/{attempt}"
        message = {**payload, "id": str(uuid4())}
        self.messages.append(message)
        if self.reply is None:
            raise httpx.ReadTimeout("Synthetic transport lost the response")
        return httpx.Response(self.reply, json={"id": message["id"]})


def resend_receipt(client, message, event_type, occurred, *, event_id=None, corrupt_body=False):
    event = {
        "type": event_type, "created_at": occurred.isoformat(),
        "data": {"email_id": message["id"], "tags": {tag["name"]: tag["value"] for tag in message["tags"]}},
    }
    signed_at = datetime.now(timezone.utc)
    idempotency_id = event_id or f"msg_{uuid4().hex}"
    body = json.dumps(event, separators=(",", ":"))
    signature = Webhook(RESEND_TEST_SECRET).sign(idempotency_id, signed_at, body)
    return client.post("/webhooks/resend", content=body + (" " if corrupt_body else ""), headers={
        "svix-id": idempotency_id, "svix-timestamp": str(int(signed_at.timestamp())), "svix-signature": signature,
    })
