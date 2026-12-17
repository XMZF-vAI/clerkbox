---
name: xlsx
version: 1.0.2
description: Read, create, edit, or validate spreadsheet files such as XLSX, XLSM, CSV, and TSV. Use the skill for workbook formulas, formatting, charts, data cleaning, or analysis of an existing spreadsheet. For a table embedded in another deliverable, use that deliverable's skill unless the user also requests a spreadsheet file.
description_zh: 读取、创建、编辑或校验 XLSX、XLSM、CSV、TSV 等电子表格文件。适用于工作簿公式、格式、图表、数据清洗和现有电子表格的分析。嵌入其他交付物的表格按该格式处理，单独需要电子表格文件时再用此技能。
license: Proprietary. LICENSE.txt has complete terms
category: document
author: ClerkBox
trigger_keywords: [Excel, xlsx, xlsm, csv, tsv, 电子表格, 工作簿, 数据透视表, 电子工作表]
---

# Spreadsheet Creation, Editing, and Analysis

You have access to multiple tools and workflows for working with `.xlsx` files — from reading and analysing data, through programmatic creation and editing, to formula recalculation and error checking.

## Tooling Primer

| Library | Best for |
|---------|----------|
| **pandas** | Bulk data manipulation, statistical analysis, and conversion between CSV and XLSX |
| **openpyxl** | Cell-level formatting, Excel formulas, charts, conditional formatting |

For CSV and TSV, verify delimiter, encoding, headers, and types for values such as leading-zero identifiers. These formats store data only. Use a workbook when the result needs formulas, charts, or more than one sheet.

## Use formulas for values that should update

Use workbook formulas for totals, ratios, and other results that should update when inputs change. Normalize or clean raw inputs in Python where necessary. A static export requested by the user can contain final values.

```python
# ── WRONG — baking Python results into cells ──
total = df['Sales'].sum()
ws['B10'] = total          # static 5000

growth = (df.iloc[-1]['Revenue'] - df.iloc[0]['Revenue']) / df.iloc[0]['Revenue']
ws['C5'] = growth          # static 0.15

avg = sum(vals) / len(vals)
ws['D20'] = avg            # static 42.5
```

```python
# ── RIGHT — let Excel do the maths ──
ws['B10'] = '=SUM(B2:B9)'
ws['C5']  = '=(C4-C2)/C2'
ws['D20'] = '=AVERAGE(D2:D19)'
```

## Step-by-Step Workflow

1. **Pick a library** — pandas for data; openpyxl for formatting / formulas.
2. **Inspect the source** before editing. Identify target sheets, input cells, formulas, styles, and workbook features that must survive the edit.
3. **Modify** the requested range. Keep the user's sheet names, headers, and formula requirements. For a new workbook users must fill in, identify editable cells.
4. **Save** to a new file unless the user requests overwriting the source.
5. **Recalculate** (mandatory when formulas are present):
   ```bash
   python "<xlsx-skill-dir>/scripts/recalc.py" "<output.xlsx>"
   ```
6. **Inspect the JSON output** and fix any errors:
   - `status: "errors_found"` → see `error_summary` for types and locations.
   - `error` → recalculation could not be verified. Report the cause and which checks remain unverified.
   - Common errors: `#REF!` (bad reference), `#DIV/0!` (zero denominator), `#VALUE!` (type mismatch), `#NAME?` (unknown function).

## Reading & Analysing Data

```python
import pandas as pd

df = pd.read_excel('file.xlsx')                        # first sheet
sheets = pd.read_excel('file.xlsx', sheet_name=None)   # all sheets → dict

df.head(); df.info(); df.describe()                    # quick overview

df.to_excel('result.xlsx', index=False)                # write back
```

## Building New Workbooks

```python
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment

wb = Workbook()
ws = wb.active

ws.append(['Sales', 'Units'])
ws.append([100, 4])
ws.append([150, 6])
ws.append(['Total', '=SUM(B2:B3)'])

ws['A1'].font = Font(bold=True, color='FF0000')
ws['A1'].fill = PatternFill('solid', start_color='FFFF00')
ws['A1'].alignment = Alignment(horizontal='center')
ws.column_dimensions['A'].width = 20

wb.save('output.xlsx')
```

## Modifying Existing Files

```python
from openpyxl import load_workbook

wb = load_workbook('existing.xlsx')
ws = wb.active                           # or wb['SheetName']

for name in wb.sheetnames:
    print("Sheet: {}".format(name))

ws['A1'] = 'Updated'
wb.save('modified.xlsx')
```

## Formula Recalculation

Workbooks saved by openpyxl store formula definitions without computed values. Use the bundled helper on an output copy because LibreOffice can rewrite workbook parts in place. If the file depends on macros, external links, or Excel-only features, preserve the original and use an engine that supports those features for final verification.

```bash
python "<xlsx-skill-dir>/scripts/recalc.py" "<excel_file>" [timeout_seconds]
```

**What it does:**
- Deploys a LibreOffice Basic macro (first run only)
- Invokes LibreOffice headless to recalculate every formula
- Scans all cells for Excel error markers
- Emits structured JSON

The helper requires `openpyxl` and LibreOffice. It respects the ClerkBox Document Tools configuration through `scripts/office/soffice.py`, using an active managed path before `PATH` and reporting a disabled installation without trying another LibreOffice executable.

### Interpreting the Output

```json
{
  "status": "success",
  "total_errors": 0,
  "total_formulas": 42,
  "error_summary": {}
}
```

When `status` is `"errors_found"`, `error_summary` lists each error type with count and cell locations (up to 20 per type). Read the JSON even if the process exits successfully. Check that key formulas remained intact and their cached values match known inputs. An error-free scan cannot detect a valid formula that references the wrong cells.

---

# Output Quality Standards

## General — All Workbooks

| Area | Requirement |
|------|-------------|
| **Typography** | Use a single professional typeface (Arial, Times New Roman, …) throughout, unless the user specifies otherwise |
| **Error-free delivery** | Zero formula errors — no `#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A`, `#NAME?` |
| **Template fidelity** | When editing an existing file, study and replicate its formatting conventions exactly; never impose a different style on an already-patterned workbook |

## Financial Models

### Colour Conventions (override only when the user or template says otherwise)

| Element | RGB | Hex | Meaning |
|---------|-----|-----|---------|
| Blue text | `(0,0,255)` | `#0000FF` | Hard-coded inputs / scenario toggles |
| Black text | `(0,0,0)` | `#000000` | All formulas and calculated values |
| Green text | `(0,128,0)` | `#008000` | Cross-sheet references within the same workbook |
| Red text | `(255,0,0)` | `#FF0000` | External links to other files |
| Yellow fill | `(255,255,0)` | `#FFFF00` | Key assumptions or cells requiring review |

### Number Formatting

| Data Type | Excel Format Code | Display Example | Notes |
|-----------|-------------------|-----------------|-------|
| Calendar years | _(plain text)_ | `2024` | Never `2,024` — no thousands separator |
| Currency | `$#,##0` | `$1,250` | Always label units in headers, e.g. _Revenue ($mm)_ |
| Zero values | `$#,##0;($#,##0);-` | `-` | Custom three-section format |
| Percentages | `0.0%` | `12.5%` | One decimal place |
| Multiples | `0.0x` | `3.2x` | For EV/EBITDA, P/E, etc. |
| Negatives | `(#,##0)` | `(123)` | Parenthesised, never `-123` |

### Formula Best Practices

- **Centralise assumptions** — growth rates, margins, multiples belong in labelled assumption cells; formulas should reference those cells, not embed literals.
  ```
  =B5*(1+$B$6)   ✓
  =B5*1.05        ✗
  ```
- **Prevent errors** — verify references, check range boundaries, confirm consistent formulas across projection periods, test edge cases.
- **No circular references** — unless explicitly designed and documented.
- **Document hard-codes** — add a cell comment or adjacent note:
  `Source: Company 10-K, FY2024, Page 45, Revenue Note, [SEC EDGAR URL]`

## Formula Verification Checklist

- Spot-check 2–3 references before building the full model.
- Confirm column mapping (column 64 → BL, not BK).
- Check row and column offsets against actual workbook coordinates. With the normal `header=0` and no skipped rows, DataFrame index 0 maps to Excel row 2.
- Guard against `NaN` — use `pd.notna()`.
- Test far-right columns (FY data often sits in column 50+).
- Handle multiple matches — search all occurrences, not just the first.

### Testing Strategy

1. Validate formulas on a small range first.
2. Verify every referenced cell exists.
3. Include zero, negative, and very large values.

## Code Style

When generating Python that manipulates spreadsheets:
- Keep code concise — no verbose names, no gratuitous comments.
- Skip unnecessary `print()` calls.

For the workbook itself:
- Comment cells that contain complex formulas or key assumptions.
- Cite data sources for every hard-coded figure.
- Add section headers and notes for major model blocks.

## Library Tips

### openpyxl

- Indices are **1-based** — `(row=1, column=1)` is cell A1.
- `data_only=True` reads cached values; **warning:** saving afterward strips all formulas permanently.
- Load `.xlsm` with `keep_vba=True` and save with the same extension. Check for unsupported objects such as shapes or slicers before using openpyxl to write an existing workbook.
- Write merged cells through their top-left anchor. Verify dependent formulas and ranges after inserting or deleting rows or columns.
- For large files: `read_only=True` (reading) or `write_only=True` (writing).
- Formulas are stored as strings and require `scripts/recalc.py` to populate values.

### pandas

- Specify dtypes to avoid inference surprises: `pd.read_excel('f.xlsx', dtype={'id': str})`.
- Limit columns on large files: `usecols=['A', 'C', 'E']`.
- Parse dates explicitly: `parse_dates=['date_column']`.
