"""Native HTML for the loopback consent and connection qualification screens."""

from html import escape
import json
from urllib.parse import urlsplit

from fastapi.responses import HTMLResponse


PERMISSIONS = {
    "driving:read": ("Read driving data", "View approved session summaries, analytics and event details.",
                     "Revoke read access", "Driving data details",
                     "See eligible session times, coverage, counts and aggregate metrics with their methods. "
                     "Event details include the type, timing and severity."),
    "reports:author": ("Author reports", "Use approved evidence for a report job and submit a draft for review.",
                       "Revoke report authoring", "Report authoring details",
                       "Start a session or trend report, check its status and submit a draft using its approved "
                       "template and evidence. Review and export reports in RAFIQ."),
}
EXCLUSIONS = ("These permissions exclude media, clip links, measurement series, contacts, precise location, "
              "finished reports and other drivers’ data. Clients cannot change settings, control monitoring, "
              "enable recording, create share links or invoke Emergency Mode.")


def page(title, content, status=200, *, workspace=None, before_heading=""):
    main_class = ' class="reports-workspace"' if workspace == "Reports" else ""
    navigation = '<span>Local synthetic fixture</span>'
    if workspace:
        connections = ' aria-current="page"' if workspace == "Connections" else ""
        reports = ' aria-current="page"' if workspace == "Reports" else ""
        navigation = f"""<nav aria-label="Private workspace">
<a href="/account/connections"{connections}>Connections</a><a href="/account/reports"{reports}>Reports</a></nav>"""
    return HTMLResponse(f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)} · RAFIQ</title><link rel="stylesheet" href="/assets/mcp.css">
<script src="/assets/mcp.js" defer></script></head>
<body><a class="skip" href="#content">Skip to content</a>
<header><a href="/account/connections">RAFIQ</a>{navigation}</header>
<main id="content"{main_class} tabindex="-1">{before_heading}
<h1 tabindex="-1" data-focus>{escape(title)}</h1>{content}</main></body></html>""", status)


def sign_in_page(continuation):
    return page("Sign in", f"""
<p>Choose a synthetic driver for this local run.</p>
<form action="/sign-in" method="post">
<input type="hidden" name="continue" value="{escape(continuation)}">
<button name="driver" value="driver-a">Sign in as Driver A</button>
<button name="driver" value="driver-b">Sign in as Driver B</button>
</form>""")


def consent_page(*, row=None, client_name="", driver="", status="", error=200):
    message = f'<p role="alert" tabindex="-1" data-focus>{escape(status)}</p>' if status else ""
    if not row:
        return page("MCP authorization", message, error)
    client_host = escape(urlsplit(row["client"]).hostname or "")
    destination = escape(row["redirect"])
    details = f"""<dl>
<dt>Requesting client</dt><dd>{escape(client_name)} · {client_host}</dd>
<dt>Signed-in account</dt><dd>{escape(driver)}</dd>
<dt>Return destination</dt><dd>{destination}</dd>
</dl>"""
    if row["decision"]:
        scopes = json.loads(row["confirmed"])
        result = "Access approved" if scopes else "Request declined"
        approved = "".join(f"<li>{PERMISSIONS[scope][0]}</li>" for scope in PERMISSIONS if scope in scopes)
        skipped = ", ".join(PERMISSIONS[scope][0] for scope in row["requested"].split() if scope not in scopes)
        receipt = f"<ul>{approved}</ul>" if approved else "<p>No permissions were granted for this request.</p>"
        if approved and skipped:
            receipt += f"<p>Permissions skipped in this request: {skipped}.</p>"
        if "reports:author" in scopes:
            receipt += ("<p>Return to the client to request a session or personal trend report. "
                        "When it’s ready, open Reports in RAFIQ and select Review report.</p>")
        else:
            receipt += ('<p>This request did not grant report authoring. For setup instructions, '
                        '<a href="/account/connections">Open Connections</a> and start a new request from your client.</p>')
        return page("MCP authorization", f"""{details}
<section aria-labelledby="receipt">
<h2 id="receipt" role="status" tabindex="-1" data-focus>{result}</h2>{receipt}
<p>If the return fails, use your browser’s Back control and try returning again.</p>
<a class="button" href="/oauth/consent/{escape(row["id"])}/return">Return to client</a></section>""")
    requested = row["requested"].split()
    fields = "".join(f"""
<div class="permission">
<label><input type="checkbox" name="scope" value="{scope}" aria-describedby="description-{index}">{label}</label>
<p id="description-{index}">{description}</p>
<details><summary>{summary}</summary><p>{explanation}</p></details>
</div>""" for index, (scope, (label, description, _, summary, explanation)) in enumerate(PERMISSIONS.items())
        if scope in requested)
    return page("MCP authorization", f"""{details}{message}
<form method="post" id="consent"><input type="hidden" name="attempt" value="{row['attempt']}">
<fieldset><legend>Choose permissions</legend>{fields}</fieldset>
<h2>Always private</h2><p>{EXCLUSIONS}</p>
<p>You can revoke each permission in <a href="/account/connections">Connections</a>.</p>
<p>Select a permission to allow access, or decline.</p>
<p role="status" id="decision-status"></p>
<a href="/oauth/consent/{escape(row["id"])}" id="resolve-decision" hidden>Check decision status</a>
<div class="actions">
<button name="decision" value="allow" disabled>Allow selected permissions</button>
<button class="secondary" name="decision" value="decline">Decline</button>
</div></form>""", error)


def connections_page(endpoint, driver, drivers, clients, grants, revoked=None):
    grouped = {}
    for grant in grants:
        grouped.setdefault(grant["client"], {})[grant["scope"]] = grant["id"]
    cards = []
    for client, active in grouped.items():
        name = escape(clients[client].name)
        hostname = escape(urlsplit(client).hostname or "")
        permissions = []
        for scope, (label, description, action, _, _) in PERMISSIONS.items():
            state = "Active" if scope in active else "No active grant"
            revoke = ""
            if scope in active:
                grant = escape(active[scope])
                revoke = f"""
<button class="secondary" type="button" data-revoke="{grant}"
  aria-label="{action} for {name} ({hostname})">{action}</button>
<dialog id="{grant}" aria-labelledby="title-{grant}">
<h2 id="title-{grant}">{action}?</h2>
<p>{name} will lose this permission immediately.</p>
<p role="status" data-revoke-status></p>
<form action="/account/connections/{grant}/revoke" method="post" class="actions">
<button type="button" class="secondary" data-cancel autofocus>Cancel</button>
<button type="submit">{action}</button></form></dialog>"""
            surviving = ' tabindex="-1" data-focus aria-describedby="revocation-status"' if (
                revoked and revoked[0] == client and scope in active) else ""
            permissions.append(f"""<div class="permission"><h4{surviving}>{label}</h4><p>{description}</p>
<p>{state}</p>{revoke}</div>""")
        cards.append(f'<article><h3>{name}</h3><p>{hostname}</p>{"".join(permissions)}</article>')
    client_list = "".join(cards) or "<p>No MCP clients have access.</p>"
    status = ""
    if revoked:
        status = (f'<p role="status" id="revocation-status">{PERMISSIONS[revoked[1]][0]} '
                  f'revoked for {escape(clients[revoked[0]].name)}.</p>')
    group_focus = ' tabindex="-1" data-focus aria-describedby="revocation-status"' if (
        revoked and revoked[0] not in grouped) else ""
    other = "".join(f'<button class="secondary" name="driver" value="{key}">Switch to {name}</button>'
                    for key, name in drivers.items() if name != driver)
    return page("Connections", f"""
<p>Signed in as {escape(driver)}</p>
<section aria-labelledby="clients"><h2 id="clients"{group_focus}>MCP clients</h2>
<p><code id="endpoint">{escape(endpoint)}</code></p>
<button type="button" id="copy-endpoint">Copy endpoint</button>
<p role="status" id="copy-status"></p>
<details><summary>Setup instructions</summary><ol>
<li>Add the endpoint as a remote Streamable HTTP server in a compatible client on this PC.</li>
<li>Start authorization from that client and sign in to RAFIQ.</li>
<li>For reports, select <strong>Author reports</strong>. Read driving data is a separate permission.</li>
</ol><p>{EXCLUSIONS}</p></details>
<p>If access expires or you revoke it, start a new authorization from your client.</p>
{status}{client_list}</section>
<form action="/sign-in" method="post"><input type="hidden" name="continue" value="/account/connections">
{other}</form>""", workspace="Connections")
