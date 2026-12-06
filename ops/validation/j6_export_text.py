"""Extract text from a downloaded J6 artifact using independent readers."""

from pathlib import Path
import sys
from xml.etree import ElementTree as ET
from zipfile import ZipFile

WORD = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}


def word_text(path: Path):
    def paragraph_text(paragraph):
        return "".join(text.text or "" for text in paragraph.findall(".//w:t", WORD))

    with ZipFile(path) as document:
        root = ET.fromstring(document.read("word/document.xml"))
    body = root.find("w:body", WORD)
    for item in body:
        if item.tag == f"{{{WORD['w']}}}p":
            yield paragraph_text(item)
        elif item.tag == f"{{{WORD['w']}}}tbl":
            for row in item.findall("w:tr", WORD):
                yield " ".join(" ".join(map(paragraph_text, cell.findall("w:p", WORD)))
                               for cell in row.findall("w:tc", WORD))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    format_name, filename = sys.argv[1:]
    if format_name == "pdf":
        from pypdf import PdfReader
        print("\n".join(page.extract_text(extraction_mode="layout") for page in PdfReader(filename).pages))
    else:
        print(*word_text(Path(filename)), sep="\n")
