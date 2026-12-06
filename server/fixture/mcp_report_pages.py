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


def benchmark_section(benchmark):
    def metric(item):
        if item["status"] != "available":
            return f"Unavailable ({escape(item['reason'])})"
        return f"{item['value']} {escape(item['unit'])}"

    measures = {"precision": "Precision", "recall": "Recall", "f1": "F1",
                "accuracy": "Accuracy", "coverage": "Coverage"}
    counts = {"tp": "True positives", "fp": "False positives", "tn": "True negatives",
              "fn": "False negatives", "unusableFrameCount": "Unusable frames"}
    classes = benchmark["classes"]
    headings = "".join(f'<th scope="col">{escape(item["behavior"].capitalize())}</th>' for item in classes)
    rows = []
    for key, label in (measures | counts).items():
        values = [metric(item[key]) if key in measures else item[key] for item in classes]
        cells = "".join(f"<td>{value}</td>" for value in values)
        rows.append(f'<tr><th scope="row">{label}</th>{cells}</tr>')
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
    delays = "".join(f"<li>{escape(item['statistic'])} {metric(item['metric'])}</li>"
                     for item in benchmark["warningDelay"])
    versions = ", ".join(escape(benchmark["versions"][key]) for key in ("catalog", "model", "policy"))
    limitations = "".join(f"<li>{escape(limit)}</li>" for limit in benchmark["limitations"])
    return f"""<section aria-labelledby="benchmark"><h2 id="benchmark" tabindex="-1">Benchmark summary</h2>
<dl><dt>Dataset</dt><dd>{escape(benchmark['datasetVersion'])}</dd>
<dt>Annotation and scoring</dt><dd>{escape(benchmark['annotationVersion'])} · {escape(benchmark['scoringVersion'])}</dd>
<dt>Catalog, model and policy</dt><dd>{versions}</dd>
<dt>Method</dt><dd>{escape(benchmark['method'])}</dd>
<dt>Overall coverage</dt><dd>{metric(benchmark['overallCoverage'])}</dd>
<dt>Monitored time</dt><dd>{benchmark['monitoredHours']} hours</dd>
<dt>False warnings</dt><dd>{metric(benchmark['falseWarningsPerHour'])}</dd>
<dt>Warning delay (p95)</dt><dd>{metric(benchmark['warningDelayP95Ms'])}</dd></dl>
<ul>{delays}</ul>
{chart}
<div class="benchmark-table" role="region" aria-label="Benchmark figures" tabindex="0">
<table><caption>Benchmark figures by behavior</caption>
<thead><tr><th scope="col">Measure</th>{headings}</tr></thead>
<tbody>{"".join(rows)}</tbody></table></div>
<ul>{limitations}</ul></section>"""


def report_document(snapshot, *, printable=False):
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
    scope_text = ""
    if scope:
        date_span = scope["from"] if scope["from"] == scope["through"] else f"{scope['from']} through {scope['through']}"
        scope_text = f"<dt>Source period</dt><dd>{escape(date_span)} ({escape(scope['timeZone'])})</dd>"
    benchmark = benchmark_section(snapshot["benchmark"]) if snapshot.get("benchmark") else ""
    benchmark_link = '<li><a href="#benchmark">Benchmark summary</a></li>' if benchmark else ""
    outline = "" if printable else f"""<nav aria-label="On this report"><details open><summary>On this report</summary><ul>
<li><a href="#findings">Findings</a></li><li><a href="#methods">Methods</a></li>
<li><a href="#sources">Sources</a></li><li><a href="#limitations">Limitations</a></li>
{benchmark_link}</ul></details></nav>"""
    return f"""<dl class="report-identity"><dt>Report type</dt><dd>{KINDS[snapshot['kind']]}</dd>
{scope_text}<dt>Generated</dt><dd>{date_time(snapshot['createdAt'])}</dd>
<dt>Expires</dt><dd>{date_time(snapshot['expiresAt'])}</dd>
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


def report_page(snapshot, cursor, limit, session_marker):
    report_id = escape(snapshot["reportId"])
    back = f'<p><a href="{url(REPORTS, cursor, limit, snapshot["reportId"])}">Back to reports</a></p>'
    controls = f"""<section class="report-export" aria-label="Report export"
data-report="{report_id}" data-session="{session_marker}">
<div class="report-export-menu">
<button type="button" data-export-menu aria-haspopup="menu" aria-expanded="false"
aria-controls="report-export-formats">Export</button>
<div role="menu" aria-label="Export format" id="report-export-formats" hidden>
<button type="button" role="menuitem" tabindex="-1">Export PDF</button></div>
</div>
<p>Downloaded files stay under your control.</p>
<p role="status" data-export-status></p>
<p data-export-deadline hidden></p>
<a class="button secondary" data-export-download hidden download>Download PDF</a>
<button type="button" data-export-recover hidden></button>
</section><script src="/assets/report-export.js" defer></script>"""
    content = controls + report_document(snapshot)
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
