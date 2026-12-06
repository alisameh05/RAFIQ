"""Accessible native HTML for the loopback Reports and Report review screens."""

from datetime import datetime
from html import escape
from urllib.parse import urlencode

from fixture.mcp_local_pages import page


REPORTS = "/account/reports"
KINDS = {"session": "Session report", "personalTrend": "Personal trend report"}
STATUS = {
    "queued": "Queued", "processing": "Processing", "revisionRequired": "Needs revision",
    "blocked": "Publication blocked", "failed": "Generation failed", "ready": "Ready to review",
    "expired": "Expired", "withdrawn": "Withdrawn",
}
HELP = """<p>Connect a compatible external agent in Connections and authorize <strong>Author reports</strong>.
In that agent, ask for a session or personal trend report. RAFIQ checks the findings against approved evidence.
Return here to review the report when it’s ready.</p>
<p>To correct a draft or request a new version, ask the agent in the external client.</p>
<p><a href="/account/connections">Open Connections</a></p>"""


def url(path, cursor=None, limit=25, focus=None):
    query = {}
    if cursor:
        query["cursor"] = cursor
    if limit != 25:
        query["limit"] = limit
    if focus:
        query["focus"] = focus
    return escape(path + ("?" + urlencode(query) if query else ""))


def date_time(value):
    return f'<time datetime="{escape(value)}">{datetime.fromisoformat(value):%d %b %Y, %H:%M} UTC</time>'


def summary_row(item, cursor, limit):
    job = item["job"]
    label = KINDS[item["kind"]]
    status = STATUS[job["state"]]
    guidance = {
        "revisionRequired": "Ask your external agent to correct and resubmit the draft.",
        "failed": "Ask your external agent for a new report.",
        "expired": "Request a new report from eligible sources.",
        "withdrawn": "Request a new report from eligible sources.",
    }.get(job["state"], "")
    if job["state"] == "blocked":
        guidance = ('<a href="/account/connections">Open Connections</a> to renew authoring access.'
                    if job["reasonCode"] == "revoked" else "Ask for a new report using eligible sources.")
    action = ""
    if item["reportId"]:
        identifier = escape(item["reportId"])
        target = url(f"{REPORTS}/{identifier}", cursor, limit)
        created = datetime.fromisoformat(item["createdAt"]).strftime("%d %b %Y, %H:%M UTC")
        action = (f'<a class="button secondary" id="report-{identifier}" href="{target}" '
                  f'aria-label="Review report · {label} · {created}">Review report</a>')
    return f"""<li class="report-row" data-job="{escape(job['jobId'])}">
<h3 tabindex="-1">{label}</h3><p><span class="report-meta">Created</span> {date_time(item['createdAt'])}</p>
<div><p data-job-state>{status}</p>{f'<p class="report-meta">{guidance}</p>' if guidance else ''}</div>
<div>{action}</div></li>"""


def report_list_page(result, cursor, limit, session_marker):
    help_text = f"<details><summary>How reports work</summary>{HELP}</details>"
    if result is None:
        content = f"""<p role="alert">Couldn’t load reports.</p>
<p><a href="{url(REPORTS, limit=limit)}">Retry</a></p>"""
    elif not result["items"]:
        help_text = ""
        content = (f'<h2 id="report-list-heading">No reports available</h2>{HELP}'
                   f'<p><a href="{url(REPORTS, limit=limit)}">Refresh reports</a></p>')
    else:
        rows = "".join(summary_row(item, cursor, limit) for item in result["items"])
        next_page = (f'<a class="button secondary" data-report-next href="{url(REPORTS, result["nextCursor"], limit)}">'
                     "Load more reports</a>" if result["nextCursor"] else "")
        first = f'<a href="{url(REPORTS, limit=limit)}">Back to first page</a>' if cursor else ""
        content = f"""<h2 id="report-list-heading" tabindex="-1">Report history</h2>
<ol class="report-list" role="list" data-report-list="{session_marker}">{rows}</ol>
<p role="status" data-report-status></p>
<div class="actions" data-report-paging>{next_page}</div>
<div class="actions"><a href="{url(REPORTS, cursor, limit)}" data-report-refresh>Refresh reports</a>{first}</div>"""
    return page("Reports", help_text + content, 200 if result is not None else 400, workspace="Reports")


def report_figure(item, source_numbers):
    figure = item["metric"]
    provenance = item["provenance"]
    value = figure["value"]
    unit = figure["unit"]
    value_text = str(int(value)) if unit in {"count", "ms"} else str(value)
    source_links = ", ".join(f'<a href="#source-{source_numbers[source]}">Source {source_numbers[source]}</a>'
                             for source in item["sourceSessionIds"])
    label = escape(item["label"])
    denominator = (f" Denominator {figure['denominator']} {escape(item['denominatorUnit'])}."
                   if figure["denominator"] is not None else "")
    sample = f"Observation unit {escape(provenance['observationUnit'])}. Sample size {figure['sampleSize']}."
    return (f"""<li><strong>{label}</strong><p>{value_text} {escape(unit)}. {escape(item['method'])}</p>
<p class="report-meta">{sample}{denominator}</p></li>""",
            f"""<li><strong>{label}</strong><dl>
<dt>Sources</dt><dd>{source_links}</dd>
<dt>Method version</dt><dd>{escape(provenance['methodVersion'])}</dd>
<dt>Analysis version</dt><dd>{escape(provenance['analysisVersion'])}</dd>
<dt>Input revision</dt><dd>{escape(provenance['inputRevision'])}</dd></dl></li>""")


def report_page(snapshot, cursor, limit):
    report_id = snapshot["reportId"]
    source_numbers = {source["sessionId"]: index for index, source in enumerate(snapshot["sources"], start=1)}
    findings = []
    for index, finding in enumerate(snapshot["findings"], start=1):
        figures, evidence = zip(*(report_figure(figure, source_numbers) for figure in finding["figures"]), strict=True)
        findings.append(f"""<section class="report-finding" aria-labelledby="finding-{index}">
<h3 id="finding-{index}">{escape(finding['claim'])}</h3><ul class="report-figures">{"".join(figures)}</ul>
<details><summary aria-label="Show evidence for finding {index}">Show evidence</summary>
<ol>{"".join(evidence)}</ol></details></section>""")
    sources = "".join(f"""<li id="source-{index}" tabindex="-1"><strong>{escape(source['label'])}</strong>
<dl><dt>Input revision</dt><dd>{escape(source['inputRevision'])}</dd>
<dt>Method version</dt><dd>{escape(source['methodVersion'])}</dd></dl></li>"""
                      for index, source in enumerate(snapshot["sources"], start=1))
    limits = "".join(f"<li>{escape(limit)}</li>" for limit in snapshot["limitations"])
    scope = snapshot["scope"]
    scope_text = ""
    if scope:
        date_span = scope["from"] if scope["from"] == scope["through"] else f"{scope['from']} through {scope['through']}"
        scope_text = f"<dt>Source period</dt><dd>{escape(date_span)} ({escape(scope['timeZone'])})</dd>"
    back = f'<p><a href="{url(REPORTS, cursor, limit, report_id)}">Back to reports</a></p>'
    content = f"""<dl class="report-identity"><dt>Report type</dt><dd>{KINDS[snapshot['kind']]}</dd>
{scope_text}<dt>Generated</dt><dd>{date_time(snapshot['createdAt'])}</dd>
<dt>Expires</dt><dd>{date_time(snapshot['expiresAt'])}</dd>
<dt>Report version</dt><dd>{escape(snapshot['version'])}</dd></dl>
<div class="report-document">
<nav aria-label="On this report"><details open><summary>On this report</summary><ul>
<li><a href="#findings">Findings</a></li><li><a href="#methods">Methods</a></li>
<li><a href="#sources">Sources</a></li><li><a href="#limitations">Limitations</a></li>
</ul></details></nav>
<div>
<section aria-labelledby="findings"><h2 id="findings" tabindex="-1">Findings</h2>{"".join(findings)}</section>
<section aria-labelledby="methods"><h2 id="methods" tabindex="-1">Methods</h2>
<dl><dt>Inputs</dt><dd>{escape(snapshot['inputVersion'])}</dd>
<dt>Template</dt><dd>{escape(snapshot['templateVersion'])}</dd></dl></section>
<section aria-labelledby="sources"><h2 id="sources" tabindex="-1">Sources</h2><ol>{sources}</ol></section>
<section aria-labelledby="limitations"><h2 id="limitations" tabindex="-1">Limitations</h2><ul>{limits}</ul></section>
</div></div>"""
    return page(snapshot["title"], content, workspace="Reports", before_heading=back)


def unavailable_page(status=404, terminal_state=None):
    title = {"expired": "Report expired", "withdrawn": "Report withdrawn"}.get(terminal_state, "Report unavailable")
    if terminal_state:
        message = "Ask your external agent to request a new report using eligible sources."
    elif status == 503:
        message = "Report evidence is incomplete. Export is unavailable."
    else:
        message = "Return to Reports to see the reports available to you."
    return page(title, f'<p>{message}</p><p><a href="{REPORTS}">Back to reports</a></p>',
                status, workspace="Reports")
