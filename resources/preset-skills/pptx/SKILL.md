---
name: pptx
version: 2.0.1
description: "Create, read, edit, or extract content from PowerPoint presentations (.pptx). Use for slide decks, presentation templates, slide layouts, and speaker notes when a deck is an input or the requested output."
description_zh: "创建、读取、编辑 PowerPoint 演示文稿（.pptx），或从中提取内容。涉及幻灯片文件、PPT 模板、页面布局、演讲者备注，或要求交付演示文稿时使用。"
category: document
author: ClerkBox
trigger_keywords: [PPT, pptx, PowerPoint, 幻灯片, 演示文稿, slide deck, pitch deck, speaker notes, 演讲者备注]
---

# PowerPoint presentations

## Workflow

For a new presentation, use this five-step workflow:

1. **Gather material** — collect the topic, audience, deck length, and any user-supplied source content.
2. **Ensure environment** — verify Python + `python-pptx`; install if missing.
3. **Write generator** — produce a single `generate.py` script with inline overflow safeguards.
4. **Verify** — reopen the saved deck, check its contents and layout, then regenerate any slides that need fixes.
5. **Deliver** — save the `.pptx` to the requested location and link to it.

## When to use

Use this skill for any task involving `.pptx` files:

- **Creating a new deck** — follow the five steps below.
- **Editing an existing .pptx** — follow [references/editing.md](references/editing.md). Inspect the original, edit a copy with python-pptx, then verify the saved deck against the requested changes.
- **Read-only inspection / text extraction** — run `python -m markitdown deck.pptx` directly, or use the structured-read snippet at the top of `references/editing.md`.

## Step 1 — Gather material

Ask only what is genuinely missing. Do not run mandatory multi-round clarification. The minimum context needed is:

- **Topic** — what the deck is about.
- **Audience and tone** — executive, technical, sales, training, internal review.
- **Length** — slide count target, default 6–8.
- **Source content** — paste, file path, or "use public knowledge."

If the user already gave clear instructions, skip the question round and proceed.

## Step 2 — Ensure environment

Check that Python can import `pptx`:

```bash
python -c "import pptx; print(pptx.__version__)"
```

If `pptx` is missing:

```bash
python -m pip install --quiet python-pptx
```

If Python itself is unavailable, note this to the user and suggest installing Python first. Do not attempt to silently install Python.

Use `python -m markitdown --help` to check whether MarkItDown is available for
text extraction. The structure inspection in [references/editing.md](references/editing.md)
works with python-pptx alone.

### Visual review tools

For the visual check in Step 4:

- **LibreOffice** (`soffice`) — for PPTX → PDF conversion
- **Poppler** (`pdftoppm`) — for PDF → image rendering

When a renderer is unavailable, complete the structural checks and mention the missing visual review at delivery.

## Step 3 — Write the generator

Produce a single self-contained `generate.py` in the workspace. The script must:

- Use `python-pptx` exclusively.
- Define a small palette object (one dominant, one or two supporting, one accent) chosen for the topic. Never default to generic blue unless the topic is genuinely blue-coded.
- Use a recurring visual motif across slides (e.g., side accent bar, numbered chip, soft card with subtle border).
- Set `text_frame.word_wrap = True` and `MSO_AUTO_SIZE.NONE` on text boxes, and use a per-box text budget to flag likely overflow. Preserve required content by rephrasing, resizing the box, or splitting the material across slides.
- Use editable PowerPoint charts and tables when their native features fit the data. Keep source values and labels available for verification.
- Use `Inches`, `Pt`, and `RGBColor` for measurements.
- For CJK content, set both `font.name` and the `<a:ea>` East Asian font (see `references/python_pptx_recipes.md`) and prefer Source Han Sans / Microsoft YaHei / PingFang SC.
- After building all slides, call `save_pptx(prs, path)` (defined in `references/python_pptx_skeleton.py`) instead of `prs.save(path)`. This wrapper saves the file and automatically strips the blank placeholder thumbnail that python-pptx inherits from its built-in template. **Never call `prs.save()` directly** — if you do, the file preview will show a white image instead of a text summary.

Use a descriptive filename and save it to the requested location, or to the current working directory when no location is specified.

A ready-to-adapt template lives at `references/python_pptx_skeleton.py`. Common patterns (cover, two-column, stat callout, comparison, timeline, closing) live at `references/python_pptx_recipes.md`.

## Step 4 — Execute & self-correct

Run the generator:

```bash
python generate.py
```

1. **Open the saved file** with `pptx.Presentation(output_path)`. Confirm the
   slide count and order. Check that text, charts, and tables intended to be
   visible fit within the slide boundary.
2. **Check content** with MarkItDown or the inspection snippet in
   [references/editing.md](references/editing.md). Verify required text, source
   figures, and speaker notes where requested. Remove leftover placeholders.
3. **Inspect rendered slides** when LibreOffice and Poppler are available.
   Review the cover and each layout used, with particular attention to dense
   slides and changed slides. Review every slide for short, external-facing,
   or high-stakes decks. Check overflow, unintended overlaps, font substitution,
   contrast, and readability, then re-render slides you fix. If rendering is
   unavailable, report the limitation after completing the structural checks.

## Step 5 — Deliver

Link to the final `.pptx`. Mention any required check that could not be completed.

## Design quick reference

One dominant color (60–70% weight), one or two support tones, one sharp accent. Commit to a motif: side accent bar, numbered chip, framed image, or recurring data card. Keep heading font and body font distinct. Default safe pairs:

- Latin: Calibri / Calibri Light, Arial / Arial Narrow, Georgia / Calibri.
- CJK: Microsoft YaHei / Microsoft YaHei Light, Source Han Sans Bold / Source Han Sans Regular, PingFang SC Semibold / PingFang SC Regular.

Avoid AI-slop patterns: thin accent lines under titles, fully centered body text, identical 2×2 card grids on every slide, pure-color circular pseudo-icons, generic gradient blobs, orphan CJK characters at line ends, dense bullet slides without any visual structure.

## python-pptx essentials

```python
from pptx import Presentation
from pptx.util import Inches, Pt, Emu
from pptx.dml.color import RGBColor
from pptx.enum.text import MSO_AUTO_SIZE, PP_ALIGN
from pptx.enum.shapes import MSO_SHAPE

prs = Presentation()
prs.slide_width = Inches(13.333)
prs.slide_height = Inches(7.5)

slide = prs.slides.add_slide(prs.slide_layouts[6])  # blank

tb = slide.shapes.add_textbox(Inches(0.6), Inches(0.5), Inches(12.1), Inches(1.1))
tf = tb.text_frame
tf.word_wrap = True
tf.auto_size = MSO_AUTO_SIZE.NONE
p = tf.paragraphs[0]
p.alignment = PP_ALIGN.LEFT
r = p.add_run()
r.text = "Slide title"
r.font.name = "Calibri"
r.font.size = Pt(36)
r.font.bold = True
r.font.color.rgb = RGBColor(0x1E, 0x27, 0x61)

save_pptx(prs, "Your-Topic-Name.pptx")  # 根据主题命名，存到当前工作目录
```

> `save_pptx(prs, path)` 定义在 `references/python_pptx_skeleton.py`，生成脚本中必须复制该函数。禁止直接调用 `prs.save()`。

The correct import for `RGBColor` is `from pptx.dml.color import RGBColor`. Use `MSO_AUTO_SIZE.NONE` + `word_wrap=True` to keep text boxes the size you defined, then enforce length budgets in the script itself.

## References

- `references/python_pptx_skeleton.py` — a working starter generator with palette, motif, cover, content, stat-callout, and closing slides.
- `references/python_pptx_recipes.md` — copy-paste recipes: two-column, comparison, timeline, stat grid, chart, CJK typography.
- `references/editing.md` — inspect, modify, and verify existing `.pptx` files.
