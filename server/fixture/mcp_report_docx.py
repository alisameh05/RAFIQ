"""Native Word layout for the same immutable document reviewed in D18."""

from datetime import datetime
from io import BytesIO

from fixture.mcp_report_content import (
    KINDS, benchmark_delays, benchmark_details, benchmark_table, display_time, evidence_versions,
    figure_description, source_period,
)


def labeled_value(document, label, value):
    paragraph = document.add_paragraph()
    paragraph.add_run(f"{label}  ").bold = True
    paragraph.add_run(value)


def render_benchmark(document, benchmark):
    from docx.oxml import OxmlElement
    from docx.shared import Mm, Pt

    document.add_heading("Benchmark summary", level=1)
    for label, value in benchmark_details(benchmark):
        labeled_value(document, label, value)
    for delay in benchmark_delays(benchmark):
        document.add_paragraph(delay, style="List Bullet")

    caption = document.add_paragraph("Benchmark figures by behavior")
    caption.runs[0].bold = True
    caption.paragraph_format.keep_with_next = True
    headings, values = benchmark_table(benchmark)
    table = document.add_table(rows=0, cols=len(headings), style="Light Shading Accent 1")
    table.autofit = False
    class_count = len(headings) - 1
    widths = [Mm(35)] + [Mm(135 / class_count)] * class_count if class_count else [Mm(170)]
    for column, width in zip(table.columns, widths, strict=True):
        column.width = width
    for index, values_row in enumerate([headings, *values]):
        row = table.add_row()
        properties = row._tr.get_or_add_trPr()
        properties.append(OxmlElement("w:cantSplit"))
        if index == 0:
            properties.append(OxmlElement("w:tblHeader"))
        for column, (cell, width, value) in enumerate(zip(row.cells, widths, values_row, strict=True)):
            cell.width = width
            paragraph = cell.paragraphs[0]
            paragraph.paragraph_format.space_before = Pt(3)
            paragraph.paragraph_format.space_after = Pt(3)
            paragraph.paragraph_format.keep_with_next = index == 0
            run = paragraph.add_run(value)
            run.font.size = Pt(9)
            run.bold = index == 0 or column == 0
    for limit in benchmark["limitations"]:
        document.add_paragraph(limit, style="List Bullet")


def render_report_docx(snapshot):
    from docx import Document
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Mm, Pt

    document = Document()
    properties = document.core_properties
    properties.title, properties.author = snapshot["title"], "RAFIQ"
    properties.created = properties.modified = datetime.fromisoformat(snapshot["createdAt"])
    section = document.sections[0]
    section.page_width, section.page_height = Mm(210), Mm(297)
    section.top_margin = section.bottom_margin = section.left_margin = section.right_margin = Mm(20)
    for name in ("Normal", "Title", "Heading 1", "Heading 2", "Heading 3", "List Bullet", "Footer"):
        style = document.styles[name]
        style.font.name = "Arial"
        fonts = style.element.rPr.rFonts
        for attribute in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "cstheme"):
            fonts.attrib.pop(qn(f"w:{attribute}"), None)
    document.styles["Normal"].font.size = Pt(11)
    title = document.add_heading(snapshot["title"], level=0)
    title.paragraph_format.keep_with_next = True

    footer = section.footer.paragraphs[0]
    footer.add_run("RAFIQ · Private report   |   Page ")
    page = OxmlElement("w:fldSimple")
    page.set(qn("w:instr"), "PAGE")
    footer._p.append(page)

    labeled_value(document, "Report type", KINDS[snapshot["kind"]])
    if snapshot["scope"]:
        labeled_value(document, "Source period", source_period(snapshot["scope"]))
    labeled_value(document, "Generated", display_time(snapshot["createdAt"]))
    labeled_value(document, "Expires", display_time(snapshot["expiresAt"]))
    labeled_value(document, "Report version", snapshot["version"])

    source_numbers = {source["sessionId"]: index for index, source in enumerate(snapshot["sources"], start=1)}
    document.add_heading("Findings", level=1)
    for finding in snapshot["findings"]:
        document.add_heading(finding["claim"], level=2)
        for figure in finding["figures"]:
            paragraph = document.add_paragraph()
            paragraph.add_run(figure["label"]).bold = True
            paragraph.paragraph_format.keep_with_next = True
            measured, sample = figure_description(figure)
            document.add_paragraph(measured)
            document.add_paragraph(sample)

        document.add_heading("Evidence", level=3)
        for figure in finding["figures"]:
            paragraph = document.add_paragraph()
            paragraph.add_run(figure["label"]).bold = True
            paragraph.paragraph_format.keep_with_next = True
            source_refs = ", ".join(f"Source {source_numbers[source]}" for source in figure["sourceSessionIds"])
            labeled_value(document, "Sources", source_refs)
            for label, value in evidence_versions(figure["provenance"]):
                labeled_value(document, label, value)

    document.add_heading("Methods", level=1)
    labeled_value(document, "Inputs", snapshot["inputVersion"])
    labeled_value(document, "Template", snapshot["templateVersion"])
    document.add_heading("Sources", level=1)
    for index, source in enumerate(snapshot["sources"], start=1):
        document.add_heading(f"Source {index} · {source['label']}", level=2)
        labeled_value(document, "Input revision", source["inputRevision"])
        labeled_value(document, "Method version", source["methodVersion"])
    document.add_heading("Limitations", level=1)
    for limit in snapshot["limitations"]:
        document.add_paragraph(limit, style="List Bullet")
    if snapshot.get("benchmark"):
        render_benchmark(document, snapshot["benchmark"])

    output = BytesIO()
    document.save(output)
    return output.getvalue()
