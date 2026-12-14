"""Accessible native HTML for the loopback Reports and Report review screens."""

from datetime import datetime
from html import escape
from urllib.parse import urlencode

from fixture.mcp_local_pages import page
from fixture.mcp_report_content import (
    KINDS, benchmark_delays, benchmark_details, benchmark_reference, benchmark_table, display_time, evidence_versions,
    figure_description, source_period,
)


REPORTS = "/account/reports"
STATUS = {
    "queued": "Queued", "processing": "Processing", "revisionRequired": "Needs revision",
    "blocked": "Publication blocked", "failed": "Generation failed", "ready": "Ready to review",
    "expired": "Expired", "withdrawn": "Withdrawn",
}
HELP = """<p>Connect a compatible external agent in Connections and authorize <strong>Author reports</strong>.
In that agent, ask for a session or personal trend report. RAFIQ checks the findings against approved evidence.
When it’s ready, select <strong>Review report</strong> here.</p>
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
    return f'<time datetime="{escape(value)}">{display_time(value)}</time>'


def summary_row(item, cursor, limit):
    job = item["job"]
    label = KINDS[item["kind"]]
    status = STATUS.get(job["state"], "Status unavailable")
    if job["state"] == "ready" and not item["reportId"]:
        status = "Report unavailable"
    guidance = {
        "revisionRequired": "Ask your external agent to correct and resubmit the draft.",
        "queued": "Check status again in Reports or your external client.",
        "processing": "Check status again in Reports or your external client.",
        "failed": "If eligible sources are available, ask your external agent for a new report.",
        "expired": "Ask your external agent for a new report using available sources.",
        "withdrawn": "Ask your external agent for a new report using available sources.",
    }.get(job["state"], "")
    if job["state"] == "blocked":
        guidance = {
            "revoked": ('Authoring access ended. Start a new authorization from your client. '
                        '<a href="/account/connections">Open Connections</a>'),
            "sourceUnavailable": "Ask your external agent for a new report using available sources.",
        }.get(job["reasonCode"], "Check report status again before requesting a new report.")
    action = ""
    if job["state"] == "ready" and item["reportId"]:
        identifier = escape(item["reportId"])
        target = url(f"{REPORTS}/{identifier}", cursor, limit)
        created = datetime.fromisoformat(item["createdAt"]).strftime("%d %b %Y, %H:%M UTC")
        action = (f'<a class="button secondary" id="report-{identifier}" href="{target}" '
                  f'aria-label="Review report · {label} · {created}">Review report</a>')
    return f"""<li class="report-row" data-job="{escape(job['jobId'])}">
<h3 tabindex="-1">{label}</h3><p><span class="report-meta">Created</span> {date_time(item['createdAt'])}</p>
<div><p data-job-state="{escape(job['state'])}">{status}</p>{f'<p class="report-meta">{guidance}</p>' if guidance else ''}</div>
<div>{action}</div></li>"""


def report_list_page(result, cursor, limit, session_marker):
    help_text = f"<details><summary>How reports work</summary>{HELP}</details>"
    if result is None:
        content = f"""<p role="alert">Couldn’t load reports. Status unavailable. Retry to check again.</p>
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
    measured, sample = figure_description(item)
    source_links = ", ".join(f'<a href="#source-{source_numbers[source]}">Source {source_numbers[source]}</a>'
                             for source in item["sourceSessionIds"])
    label = escape(item["label"])
    evidence = "".join(f"<dt>{key}</dt><dd>{escape(value)}</dd>"
                       for key, value in evidence_versions(item["provenance"]))
    return (f"""<li><strong>{label}</strong><p>{escape(measured)}</p>
<p class="report-meta">{escape(sample)}</p></li>""",
            f"""<li><strong>{label}</strong><dl>
<dt>Sources</dt><dd>{source_links}</dd>
{evidence}</dl></li>""")


def benchmark_section(benchmark):
    headings, data = benchmark_table(benchmark)
    heading_cells = "".join(f'<th scope="col">{escape(heading)}</th>' for heading in headings)
    rows = []
    for label, *values in data:
        cells = "".join(f"<td>{escape(value)}</td>" for value in values)
        rows.append(f'<tr><th scope="row">{label}</th>{cells}</tr>')
    classes = benchmark["classes"]
    bars = []
    for index, item in enumerate(classes):
        behavior = escape(item["behavior"].capitalize())
        if item["recall"]["status"] == "available":
            y = index * 24 + 6
            width = 200 * item["recall"]["value"]
            bars.append(f'<text x="0" y="{y + 12}" fill="currentColor" font-size="12">{behavior}</text>'
                        f'<rect x="100" y="{y}" width="200" height="16" fill="#e6e8e4"/>'
                        f'<rect x="100" y="{y}" width="{width}" height="16" fill="#325e51"/>')
    axis_y = len(classes) * 24 + 16
    chart = (f'<figure class="benchmark-figure"><figcaption>Recall by behavior (ratio)</figcaption>'
             f'<svg class="benchmark-chart" role="img" aria-label="Recall by behavior, scale zero to one" '
             f'viewBox="0 0 300 {axis_y + 4}">{"".join(bars)}'
             f'<text x="100" y="{axis_y}" fill="currentColor" font-size="11">0</text>'
             f'<text x="300" y="{axis_y}" fill="currentColor" text-anchor="end" font-size="11">1</text>'
             '</svg></figure>') if bars else ""
    details = "".join(f"<dt>{key}</dt><dd>{escape(value)}</dd>" for key, value in benchmark_details(benchmark))
    delays = "".join(f"<li>{escape(delay)}</li>" for delay in benchmark_delays(benchmark))
    limitations = "".join(f"<li>{escape(limit)}</li>" for limit in benchmark["limitations"])
    return f"""<section aria-labelledby="benchmark"><h2 id="benchmark" tabindex="-1">Benchmark summary</h2>
<dl>{details}</dl>
<ul>{delays}</ul>
{chart}
<div class="benchmark-table" role="region" aria-label="Benchmark figures" tabindex="0">
<table><caption>Benchmark figures by behavior</caption>
<thead><tr>{heading_cells}</tr></thead>
<tbody>{"".join(rows)}</tbody></table></div>
<ul>{limitations}</ul></section>"""


def report_document(snapshot, *, printable=False, expires_at=None):
    source_numbers = {source["sessionId"]: index for index, source in enumerate(snapshot["sources"], start=1)}
    findings = []
    for index, finding in enumerate(snapshot["findings"], start=1):
        figures, evidence = zip(*(report_figure(figure, source_numbers) for figure in finding["figures"]), strict=True)
        evidence_list = f'<ol>{"".join(evidence)}</ol>'
        detail = (f"<h4>Evidence</h4>{evidence_list}" if printable else
                  f'<details><summary aria-label="Show evidence for finding {index}">Show evidence</summary>'
                  f'{evidence_list}</details>')
        findings.append(f"""<section class="report-finding" aria-labelledby="finding-{index}">
<h3 id="finding-{index}">{escape(finding['claim'])}</h3><ul class="report-figures">{"".join(figures)}</ul>
{detail}</section>""")
    sources = "".join(f"""<li id="source-{index}" tabindex="-1"><strong>{escape(source['label'])}</strong>
<dl><dt>Input revision</dt><dd>{escape(source['inputRevision'])}</dd>
<dt>Method version</dt><dd>{escape(source['methodVersion'])}</dd></dl></li>"""
                      for index, source in enumerate(snapshot["sources"], start=1))
    limits = "".join(f"<li>{escape(limit)}</li>" for limit in snapshot["limitations"])
    scope = snapshot["scope"]
    scope_text = f"<dt>Source period</dt><dd>{escape(source_period(scope))}</dd>" if scope else ""
    benchmark = benchmark_section(snapshot["benchmark"]) if snapshot.get("benchmark") else ""
    benchmark_link = '<li><a href="#benchmark">Benchmark summary</a></li>' if benchmark else ""
    outline = "" if printable else f"""<nav aria-label="On this report"><details open><summary>On this report</summary><ul>
<li><a href="#findings">Findings</a></li><li><a href="#methods">Methods</a></li>
<li><a href="#sources">Sources</a></li><li><a href="#limitations">Limitations</a></li>
{benchmark_link}</ul></details></nav>"""
    return f"""<dl class="report-identity"><dt>Report type</dt><dd>{KINDS[snapshot['kind']]}</dd>
{scope_text}<dt>Created</dt><dd>{date_time(snapshot['createdAt'])}</dd>
<dt>Expires</dt><dd>{date_time(expires_at or snapshot['expiresAt'])}</dd>
<dt>Report version</dt><dd>{escape(snapshot['version'])}</dd></dl>
<div class="report-document">
{outline}
<div>
<section aria-labelledby="findings"><h2 id="findings" tabindex="-1">Findings</h2>{"".join(findings)}</section>
<section aria-labelledby="methods"><h2 id="methods" tabindex="-1">Methods</h2>
<dl><dt>Inputs</dt><dd>{escape(snapshot['inputVersion'])}</dd>
<dt>Template</dt><dd>{escape(snapshot['templateVersion'])}</dd></dl></section>
<section aria-labelledby="sources"><h2 id="sources" tabindex="-1">Sources</h2><ol>{sources}</ol></section>
<section aria-labelledby="limitations"><h2 id="limitations" tabindex="-1">Limitations</h2><ul>{limits}</ul></section>
{benchmark}
</div></div>"""


def benchmark_reference_page(benchmark, report_id, cursor, limit):
    back = url(f"{REPORTS}/{report_id}", cursor, limit) + "#benchmark"
    return page("Benchmark", f'<p><a href="{back}">Back to report</a></p>' + benchmark_section(benchmark))


def report_page(snapshot, cursor, limit, session_marker, expires_at):
    report_id = escape(snapshot["reportId"])
    back = f'<p><a href="{url(REPORTS, cursor, limit, snapshot["reportId"])}">Back to reports</a></p>'
    if reference := benchmark_reference(snapshot.get("benchmark")):
        query = {"releaseId": reference, "reportId": snapshot["reportId"], "limit": limit}
        if cursor:
            query["cursor"] = cursor
        reference = escape("/account/benchmark?" + urlencode(query))
        back += f'<p><a href="{reference}">Open benchmark release</a></p>'
    formats = (("pdf", "PDF", "PDF"), ("docx", "Word", "Word (.docx)"))
    actions = "".join(f'<button type="button" role="menuitem" tabindex="-1" data-format="{key}">Export {label}</button>'
                      for key, _, label in formats)
    rows = "".join(f"""<section aria-label="{name} export" data-export-format="{key}">
<p role="status" data-export-status></p>
<p data-export-deadline hidden></p>
<a class="button secondary" data-export-download hidden download>Download {label}</a>
<button type="button" data-export-recover hidden></button>
</section>""" for key, name, label in formats)
    controls = f"""<section class="report-export" aria-label="Report export"
data-report="{report_id}" data-session="{session_marker}" data-expires="{escape(expires_at)}">
<div class="report-export-menu">
<button type="button" data-export-menu aria-haspopup="menu" aria-expanded="false"
aria-controls="report-export-formats">Export</button>
<div role="menu" aria-label="Export format" id="report-export-formats" hidden>{actions}</div>
</div>
<p>Downloaded files stay under your control. You manage any copies you save.</p>
{rows}
</section><script src="/assets/report-export.js" defer></script>"""
    content = controls + report_document(snapshot, expires_at=expires_at)
    return page(snapshot["title"], content, workspace="Reports", before_heading=back)


def unavailable_page(status=404, terminal_state=None):
    title = {"expired": "Report expired", "withdrawn": "Report withdrawn"}.get(terminal_state, "Report unavailable")
    if terminal_state == "withdrawn":
        message = ("A required source was deleted or expired. "
                   "Ask your external agent to create a new report using available sources.")
    elif terminal_state == "expired":
        message = ("Hosted access ended for this report. "
                   "Ask your external agent to request a new report using eligible sources.")
    elif status == 503:
        message = "Report evidence is incomplete. Export is unavailable."
    else:
        message = "Return to Reports to see the reports available to you."
    return page(title, f'<p>{message}</p><p><a href="{REPORTS}">Back to reports</a></p>',
                status, workspace="Reports")
