"""WeasyPrint layout for the reviewed, immutable D18 document."""

from html import escape

from fixture.mcp_report_pages import report_document
from fixture.render import FONT


def no_external_resources(_url, *args, **kwargs):
    raise ValueError("Report documents cannot fetch external resources")


def render_report_pdf(snapshot):
    from weasyprint import HTML

    title = escape(snapshot["title"])
    document = report_document(snapshot, printable=True)
    return HTML(string=f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>{title}</title><style>
  @page {{
    size: A4; margin: 17mm 15mm 19mm; font-family: "{FONT}", sans-serif;
    @bottom-left {{ content: "RAFIQ · Private report"; color: #43554d; font-size: 8pt; }}
    @bottom-right {{ content: "Page " counter(page) " of " counter(pages); color: #43554d; font-size: 8pt; }}
  }}
  body {{ margin: 0; font: 10pt/1.4 "{FONT}", sans-serif; color: #182821; overflow-wrap: anywhere; }}
  h1 {{ font-size: 24pt; margin: 0 0 12pt; }}
  h2 {{ font-size: 15pt; border-bottom: 1pt solid #d6ded8; padding-bottom: 3pt; }}
  h3 {{ font-size: 11pt; }}
  h4 {{ font-size: 10pt; }}
  h1, h2, h3, h4, caption {{ break-after: avoid; }}
  p, dl {{ margin: 0 0 6pt; }}
  ul, ol {{ margin: 4pt 0 10pt; padding-left: 20pt; }}
  li {{ break-inside: avoid; margin-bottom: 5pt; }}
  dt {{ display: inline; font-weight: bold; margin-right: 0.5em; }}
  dd {{ display: inline; margin: 0; }}
  dd::after {{ content: ""; display: block; }}
  a {{ color: #254f45; }}
  .report-meta {{ color: #43554d; }}
  .report-identity {{ background: #eef2ef; padding: 9pt 12pt; break-inside: avoid; }}
  section[aria-labelledby="limitations"], .benchmark-figure {{ break-inside: avoid; }}
  .benchmark-figure {{ margin: 6pt 0 10pt; }}
  .benchmark-chart {{ display: block; width: 95mm; margin-top: 4pt; }}
  table {{ width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 8pt; }}
  th, td {{ border: 0.5pt solid #cbd5cd; padding: 3pt; text-align: left; }}
  th {{ background: #eef2ef; }}
  th:first-child {{ width: 30%; }}
  tr {{ break-inside: avoid; }}
  caption {{ text-align: left; font-weight: bold; padding-bottom: 3pt; }}
</style></head>
<body><h1>{title}</h1>{document}</body></html>""", url_fetcher=no_external_resources).write_pdf()
