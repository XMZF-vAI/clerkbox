---
name: pdf
version: 1.0.2
description: Read, create, or modify PDF files. Use when a PDF is an input or deliverable, including text and table extraction, scanned-page OCR, PDF forms, page operations, watermarks, and password protection. Follow the document-format skill as well when converting between PDF and Word, Excel, or PowerPoint.
description_zh: 当输入或交付物包含 PDF 文件时使用。适用于 PDF 文本和表格提取、扫描件 OCR、表单填写、页面调整、水印及密码保护。与 Word、Excel 或 PowerPoint 互转时，按需结合对应格式的技能。
license: Proprietary. LICENSE.txt has complete terms
category: document
author: ClerkBox
trigger_keywords: [PDF, 便携式文档, 扫描版PDF, PDF表单, PDF水印, PDF转图片, PDF加密]
---

# Working with PDF Documents

## Choose a workflow

- **Read or extract.** Record the page count and try text extraction on the requested pages first. Keep 1-based page references with excerpts and check extracted table columns against the source. Use OCR for image-only pages and verify names and numbers against the rendered page.
- **Create or edit.** Choose a new output path unless the user asks to replace the input. Use an available font that covers the document's language and render representative pages for layout inspection.
- **Fill a form.** Read `form-filling-guide.md` first. It distinguishes interactive fields from static page layouts and gives the bundled commands. Run scripts from the PDF skill directory or use their absolute paths, and resolve input and output paths separately.
- **Advanced or large jobs.** Consult `advanced-reference.md` for rendering, alternative libraries, and memory-efficient processing. Check only the dependencies needed for the chosen workflow.

## Tool Resolution (ClerkBox desktop)

Resolve Poppler tools (`pdftotext`, `pdftoppm`, `pdfinfo`, `pdfimages`) through ClerkBox first.

1. If `$CLERKBOX_DOCUMENT_TOOLS_MANIFEST` is set, read that JSON file.
2. If `tools.poppler.disabled` is `true`, skip Poppler. Use a suitable Python library where available or explain which step could not be run.
3. Use the required executable in the directory containing `tools.poppler.managedPath` if present. The path is to a single executable, which may be a different binary from the one this step needs.
4. Otherwise find the required executable on `PATH`. Find independent utilities such as `qpdf`, `pdftk`, and Tesseract separately.

Direct Python libraries such as `pypdf`, `pdfplumber`, `reportlab`, and `pypdfium2` do not require Poppler. `pdf2image` does. The bundled render script resolves its Poppler directory from the manifest.

## Getting Started

```python
import pypdf

# Open and inspect a document
doc = pypdf.PdfReader("document.pdf")
total_pages = len(doc.pages)
print("Pages: {}".format(total_pages))

# Keep page boundaries for citations and OCR decisions.
for page_number, page in enumerate(doc.pages, start=1):
    page_text = page.extract_text() or ""
    print(f"Page {page_number}:\n{page_text}")
```

## Core Python Libraries

### pypdf — Structural Manipulation

#### Combining Multiple Documents

```python
import pypdf

output = pypdf.PdfWriter()
sources = ["doc1.pdf", "doc2.pdf", "doc3.pdf"]
for src in sources:
    rdr = pypdf.PdfReader(src)
    for pg in rdr.pages:
        output.add_page(pg)

with open("merged.pdf", "wb") as dest:
    output.write(dest)
```

#### Separating Pages Into Individual Files

```python
import pypdf

source = pypdf.PdfReader("input.pdf")
for idx, pg in enumerate(source.pages):
    single = pypdf.PdfWriter()
    single.add_page(pg)
    with open("page_{}.pdf".format(idx + 1), "wb") as dest:
        single.write(dest)
```

#### Reading Document Properties

```python
import pypdf

source = pypdf.PdfReader("document.pdf")
props = source.metadata
print("Title: {}".format(props.title))
print("Author: {}".format(props.author))
print("Subject: {}".format(props.subject))
print("Creator: {}".format(props.creator))
```

#### Changing Page Orientation

```python
import pypdf

output = pypdf.PdfWriter(clone_from="input.pdf")
output.pages[0].rotate(90)  # Rotate the first page and preserve the rest.

with open("rotated.pdf", "wb") as dest:
    output.write(dest)
```

### pdfplumber — Content Extraction

#### Retrieving Text Preserving Layout

```python
import pdfplumber

with pdfplumber.open("document.pdf") as doc:
    for pg in doc.pages:
        content = pg.extract_text()
        print(content)
```

#### Pulling Tabular Data

```python
import pdfplumber

with pdfplumber.open("document.pdf") as doc:
    for pg_idx, pg in enumerate(doc.pages):
        found_tables = pg.extract_tables()
        for tbl_idx, tbl in enumerate(found_tables):
            print("Table {} on page {}:".format(tbl_idx + 1, pg_idx + 1))
            for row in tbl:
                print(row)
```

#### Structured Table Export

```python
import pdfplumber
import pandas as pd

with pdfplumber.open("document.pdf") as doc:
    collected = []
    for pg in doc.pages:
        for tbl in pg.extract_tables():
            if tbl:
                frame = pd.DataFrame(tbl[1:], columns=tbl[0])
                collected.append(frame)

if collected:
    merged = pd.concat(collected, ignore_index=True)
    merged.to_excel("extracted_tables.xlsx", index=False)
```

### reportlab — Document Generation

#### Producing a Simple PDF

```python
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

doc = canvas.Canvas("hello.pdf", pagesize=letter)
w, h = letter

doc.drawString(100, h - 100, "Hello World!")
doc.drawString(100, h - 120, "This is a PDF created with reportlab")

doc.line(100, h - 140, 400, h - 140)

doc.save()
```

#### Multi-Page Document Construction

```python
from reportlab.lib.pagesizes import letter
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, PageBreak
from reportlab.lib.styles import getSampleStyleSheet

template = SimpleDocTemplate("report.pdf", pagesize=letter)
styles = getSampleStyleSheet()
elements = []

elements.append(Paragraph("Report Title", styles['Title']))
elements.append(Spacer(1, 12))
elements.append(Paragraph("This is the body of the report. " * 20, styles['Normal']))
elements.append(PageBreak())

elements.append(Paragraph("Page 2", styles['Heading1']))
elements.append(Paragraph("Content for page 2", styles['Normal']))

template.build(elements)
```

#### Handling Sub/Superscripts

**IMPORTANT**: Never use Unicode subscript/superscript characters (₀₁₂₃₄₅₆₇₈₉, ⁰¹²³⁴⁵⁶⁷⁸⁹) in ReportLab PDFs. The built-in fonts do not include these glyphs, causing them to render as solid black boxes.

Instead, use ReportLab's XML markup tags in Paragraph objects:
```python
from reportlab.platypus import Paragraph
from reportlab.lib.styles import getSampleStyleSheet

styles = getSampleStyleSheet()

# Subscripts: use <sub> tag
chemical = Paragraph("H<sub>2</sub>O", styles['Normal'])

# Superscripts: use <super> tag
squared = Paragraph("x<super>2</super> + y<super>2</super>", styles['Normal'])
```

For canvas-drawn text (not Paragraph objects), manually adjust font the size and position rather than using Unicode subscripts/superscripts.

## Shell Utilities

### poppler-utils (pdftotext)

```bash
# Plain text extraction
pdftotext input.pdf output.txt

# Layout-preserving extraction
pdftotext -layout input.pdf output.txt

# Page range selection
pdftotext -f 1 -l 5 input.pdf output.txt  # Pages 1-5
```

### qpdf

```bash
# Combine documents
qpdf --empty --pages file1.pdf file2.pdf -- merged.pdf

# Extract page subsets
qpdf input.pdf --pages . 1-5 -- pages1-5.pdf
qpdf input.pdf --pages . 6-10 -- pages6-10.pdf

# Orientation adjustment
qpdf input.pdf output.pdf --rotate=+90:1  # Rotate page 1 by 90 degrees

# Decrypt protected files
qpdf --password=mypassword --decrypt encrypted.pdf decrypted.pdf
```

### pdftk (if available)

```bash
# Combine
pdftk file1.pdf file2.pdf cat output merged.pdf

# Burst into pages
pdftk input.pdf burst

# Orientation change
pdftk input.pdf rotate 1east output rotated.pdf
```

## Typical Workflows

### OCR for Scanned Documents

```python
import pypdfium2 as pdfium
import pytesseract

with pdfium.PdfDocument("scanned.pdf") as document:
    for page_number, page in enumerate(document, start=1):
        image = page.render(scale=300 / 72).to_pil()
        print(f"Page {page_number}:\n{pytesseract.image_to_string(image)}")
```

Select installed Tesseract language data that matches the scan. When the deliverable must be a searchable PDF, use an OCR tool that can embed text into the original pages and verify the resulting text layer.

### Overlaying a Watermark

```python
import pypdf

stamp = pypdf.PdfReader("watermark.pdf").pages[0]

source = pypdf.PdfReader("document.pdf")
output = pypdf.PdfWriter()

for pg in source.pages:
    pg.merge_page(stamp)
    output.add_page(pg)

with open("watermarked.pdf", "wb") as dest:
    output.write(dest)
```

### Extracting Embedded Graphics

```bash
# Using pdfimages (poppler-utils)
pdfimages -j input.pdf output_prefix

# This extracts all images as output_prefix-000.jpg, output_prefix-001.jpg, etc.
```

### Applying Password Protection

```python
import pypdf

source = pypdf.PdfReader("input.pdf")
output = pypdf.PdfWriter()

for pg in source.pages:
    output.add_page(pg)

output.encrypt("userpassword", "ownerpassword")

with open("encrypted.pdf", "wb") as dest:
    output.write(dest)
```

## Capability Matrix

| Operation | Recommended Tool | Approach |
|-----------|-----------------|----------|
| Combine documents | pypdf | `writer.add_page(page)` |
| Separate pages | pypdf | One file per page |
| Read text content | pdfplumber | `page.extract_text()` |
| Parse tables | pdfplumber | `page.extract_tables()` |
| Generate new PDFs | reportlab | Canvas or Platypus |
| CLI merging | qpdf | `qpdf --empty --pages ...` |
| Scanned document OCR | pytesseract | Render to image first |
| Form completion | pdf-lib or pypdf (see form-filling-guide.md) | See form-filling-guide.md |

## Verify the result

- Open the written PDF and confirm the expected page count, order, and rotation. Compare changed pages to the source when preserving layout matters.
- Render changed pages, especially form fields, tables, and pages with non-Latin text. Check for clipped or missing content, misplaced annotations, and font substitution.
- For text extraction, spot-check the original pages. If the user needs a searchable PDF, confirm text is extractable from the delivered PDF itself. An OCR text file alone does not add a text layer.

## Additional Resources

- Extended pypdfium2 documentation: `advanced-reference.md`
- JavaScript library details (pdf-lib): `advanced-reference.md`
- Form-filling procedures: `form-filling-guide.md`
- Error resolution guidance: `advanced-reference.md`
