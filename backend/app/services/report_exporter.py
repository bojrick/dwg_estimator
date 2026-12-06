import base64
from datetime import datetime, timezone
import io
import re
import struct
from typing import Any, List, Optional, Tuple

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (
    Image as RLImage,
    PageBreak,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

MAX_CANVAS_PNG_BYTES = 8 * 1024 * 1024  # 8 MB cap


class PayloadTooLargeError(ValueError):
    """Raised when uploaded PNG snapshot exceeds 8 MB."""


class ReportMetricItem(BaseModel):
    label: str
    value: str


class ReportLineItem(BaseModel):
    category: str = ""
    item: str
    qty: float = 0.0
    unit: str = ""
    rate: float = 0.0
    amount: Optional[float] = None


class ReportTableSection(BaseModel):
    title: str
    headers: List[str] = Field(default_factory=list)
    rows: List[List[Any]] = Field(default_factory=list)


class ReportLegendItem(BaseModel):
    label: str
    color: str


class ReportSheetTab(BaseModel):
    sheet_name: str
    line_items: List[ReportLineItem] = Field(default_factory=list)


class ReportExportPayload(BaseModel):
    plan_name: str = "Plan Takeoff"
    project_name: str = ""
    sheet_name: str = "Sheet 1"
    discipline: str = "Architectural"
    currency: str = "₹"
    notes: str = ""
    summary_metrics: List[ReportMetricItem] = Field(default_factory=list)
    line_items: List[ReportLineItem] = Field(default_factory=list)
    schedules: List[ReportTableSection] = Field(default_factory=list)
    material_orders: List[ReportTableSection] = Field(default_factory=list)
    per_sheet_tabs: List[ReportSheetTab] = Field(default_factory=list)
    legend_items: List[ReportLegendItem] = Field(default_factory=list)
    canvas_png_base64: Optional[str] = None


def decode_canvas_png(raw: Optional[str]) -> Optional[bytes]:
    if not raw or not raw.strip():
        return None
    s = raw.strip()
    if s.startswith("data:image/png;base64,"):
        s = s[len("data:image/png;base64,") :]
    elif "," in s and s.startswith("data:"):
        raise ValueError("Only PNG data URLs are supported")
    if len(s) > 12_000_000:
        raise PayloadTooLargeError("Canvas PNG snapshot exceeds 8 MB limit")
    try:
        data = base64.b64decode(s, validate=True)
    except Exception as exc:
        raise ValueError("Invalid base64 PNG payload") from exc
    if len(data) > MAX_CANVAS_PNG_BYTES:
        raise PayloadTooLargeError("Canvas PNG snapshot exceeds 8 MB limit")
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("Payload is not a valid PNG image")
    return data


def _png_dimensions(png_bytes: bytes) -> Tuple[int, int]:
    if len(png_bytes) >= 24 and png_bytes[12:16] == b"IHDR":
        w, h = struct.unpack(">II", png_bytes[16:24])
        if w > 0 and h > 0:
            return w, h
    return 1200, 800


def _sanitize_sheet_name(name: str, used: set) -> str:
    clean = re.sub(r"[\[\]:*?/\\]", " ", (name or "Sheet").strip())
    clean = re.sub(r"\s+", " ", clean).strip() or "Sheet"
    base = clean[:31]
    candidate = base
    idx = 2
    while candidate.lower() in used:
        suffix = f" ({idx})"
        candidate = f"{base[: 31 - len(suffix)]}{suffix}"
        idx += 1
    used.add(candidate.lower())
    return candidate


def _auto_fit_columns(ws, min_width: int = 10, max_width: int = 48) -> None:
    for col_cells in ws.columns:
        max_len = 0
        col_letter = get_column_letter(col_cells[0].column)
        for cell in col_cells:
            val = "" if cell.value is None else str(cell.value)
            if val.startswith("="):
                val = "1,234,567.89"
            max_len = max(max_len, len(val))
        ws.column_dimensions[col_letter].width = max(min_width, min(max_width, max_len + 4))


def _write_line_items_sheet(ws, items: List[ReportLineItem], currency: str) -> int:
    header_fill = PatternFill(start_color="18181B", end_color="18181B", fill_type="solid")
    header_font = Font(bold=True, color="FFFFFF", size=10)
    total_fill = PatternFill(start_color="FEF3C7", end_color="FEF3C7", fill_type="solid")
    bold_font = Font(bold=True, size=10)
    money_fmt = f'"{currency}"#,##0.00'

    headers = ["Category", "Item", "Qty", "Unit", "Rate", "Amount"]
    ws.append(headers)
    for col_idx in range(1, len(headers) + 1):
        c = ws.cell(row=1, column=col_idx)
        c.fill = header_fill
        c.font = header_font
        c.alignment = Alignment(horizontal="right" if col_idx in (3, 5, 6) else "left", vertical="center")
    ws.row_dimensions[1].height = 22
    ws.freeze_panes = "A2"

    for item in items:
        r = ws.max_row + 1
        ws.append([item.category, item.item, round(float(item.qty), 3), item.unit, round(float(item.rate), 2), f"=C{r}*E{r}"])
        ws.cell(row=r, column=3).number_format = "#,##0.##"
        ws.cell(row=r, column=5).number_format = money_fmt
        ws.cell(row=r, column=6).number_format = money_fmt

    last_data_row = ws.max_row
    total_row = last_data_row + 1
    ws.cell(row=total_row, column=1, value="Grand Total").font = bold_font
    ws.cell(row=total_row, column=2, value=f"{len(items)} line items").font = bold_font
    amt_cell = ws.cell(
        row=total_row,
        column=6,
        value=f"=SUM(F2:F{last_data_row})" if last_data_row >= 2 else 0,
    )
    amt_cell.font = bold_font
    amt_cell.number_format = money_fmt
    for col_idx in range(1, 7):
        ws.cell(row=total_row, column=col_idx).fill = total_fill
    _auto_fit_columns(ws)
    return total_row


def _write_table_sections_sheet(ws, sections: List[ReportTableSection]) -> None:
    header_fill = PatternFill(start_color="18181B", end_color="18181B", fill_type="solid")
    header_font = Font(bold=True, color="FFFFFF", size=10)
    title_font = Font(bold=True, size=11, color="18181B")
    ws.freeze_panes = "A2"

    for sec in sections:
        if ws.max_row > 1 or ws.cell(1, 1).value is not None:
            ws.append([])
        t_row = ws.max_row + 1 if ws.cell(1, 1).value is not None else 1
        ws.cell(row=t_row, column=1, value=sec.title).font = title_font
        if sec.headers:
            ws.append(sec.headers)
            h_row = ws.max_row
            for c_idx in range(1, len(sec.headers) + 1):
                c = ws.cell(row=h_row, column=c_idx)
                c.fill = header_fill
                c.font = header_font
        for row in sec.rows:
            ws.append(row)
    _auto_fit_columns(ws)


def build_boq_xlsx(payload: ReportExportPayload) -> bytes:
    wb = Workbook()
    used_names = set()

    # 1. Summary tab
    ws_sum = wb.active
    ws_sum.title = _sanitize_sheet_name("Summary", used_names)
    title_fill = PatternFill(start_color="18181B", end_color="18181B", fill_type="solid")
    title_font = Font(bold=True, color="FBBF24", size=13)
    label_font = Font(bold=True, size=10, color="3F3F46")
    money_fmt = f'"{payload.currency}"#,##0.00'

    ws_sum.cell(1, 1, f"{payload.plan_name} — {payload.discipline} BOQ Summary").font = title_font
    ws_sum.cell(1, 1).fill = title_fill
    ws_sum.cell(1, 2).fill = title_fill
    ws_sum.row_dimensions[1].height = 26
    ws_sum.freeze_panes = "A2"

    meta_rows = [
        ("Project", payload.project_name or "-"),
        ("Plan", payload.plan_name),
        ("Sheet", payload.sheet_name),
        ("Discipline", payload.discipline),
        ("Currency", payload.currency),
        ("Exported (UTC)", datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")),
    ]
    if payload.notes:
        meta_rows.append(("Estimator Notes", payload.notes))

    for k, v in meta_rows:
        r = ws_sum.max_row + 1
        ws_sum.cell(r, 1, k).font = label_font
        ws_sum.cell(r, 2, v)

    if payload.summary_metrics:
        ws_sum.append([])
        hdr_row = ws_sum.max_row + 1
        ws_sum.cell(hdr_row, 1, "Key Metric").font = Font(bold=True, color="FFFFFF", size=10)
        ws_sum.cell(hdr_row, 1).fill = title_fill
        ws_sum.cell(hdr_row, 2, "Value").font = Font(bold=True, color="FFFFFF", size=10)
        ws_sum.cell(hdr_row, 2).fill = title_fill
        for m in payload.summary_metrics:
            ws_sum.append([m.label, m.value])

    # 2. Line Items tab
    ws_items = wb.create_sheet(_sanitize_sheet_name("Line Items", used_names))
    total_row = _write_line_items_sheet(ws_items, payload.line_items, payload.currency)

    # Link Grand Total on Summary tab directly to Line Items!F{total_row}
    ws_sum.append([])
    gt_row = ws_sum.max_row + 1
    ws_sum.cell(gt_row, 1, "BOQ Grand Total").font = Font(bold=True, size=11)
    gt_val = ws_sum.cell(gt_row, 2, f"='Line Items'!F{total_row}")
    gt_val.font = Font(bold=True, size=11)
    gt_val.number_format = money_fmt
    _auto_fit_columns(ws_sum, min_width=18, max_width=64)

    # 3. Schedules tab
    if payload.schedules:
        ws_sched = wb.create_sheet(_sanitize_sheet_name("Schedules", used_names))
        _write_table_sections_sheet(ws_sched, payload.schedules)

    # 4. Material Orders tab
    if payload.material_orders:
        ws_orders = wb.create_sheet(_sanitize_sheet_name("Material Orders", used_names))
        _write_table_sections_sheet(ws_orders, payload.material_orders)

    # 5. Per-sheet tabs when combined
    for sh in payload.per_sheet_tabs:
        ws_sh = wb.create_sheet(_sanitize_sheet_name(sh.sheet_name, used_names))
        _write_line_items_sheet(ws_sh, sh.line_items, payload.currency)

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _hex_to_rl_color(hex_col: str):
    c = (hex_col or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{6}", c):
        return colors.HexColor(c)
    return colors.HexColor("#f59e0b")


def build_takeoff_pdf(payload: ReportExportPayload) -> bytes:
    png_bytes = decode_canvas_png(payload.canvas_png_base64)
    buf = io.BytesIO()
    page_size = landscape(A4)
    margin = 12 * mm
    doc = SimpleDocTemplate(
        buf,
        pagesize=page_size,
        leftMargin=margin,
        rightMargin=margin,
        topMargin=margin,
        bottomMargin=margin,
    )
    styles = getSampleStyleSheet()
    avail_w = page_size[0] - 2 * margin
    story: List[Any] = []

    # Page 1: Header + Visual CAD Snapshot + Color Legend + Notes
    title_text = f"<b>{payload.plan_name}</b> — {payload.discipline} Visual Takeoff"
    story.append(Paragraph(title_text, styles["Heading2"]))
    meta_line = (
        f"Project: {payload.project_name or '-'} &nbsp;|&nbsp; "
        f"Sheet: {payload.sheet_name} &nbsp;|&nbsp; "
        f"Currency: {payload.currency}"
    )
    story.append(Paragraph(meta_line, styles["Normal"]))
    story.append(Spacer(1, 4 * mm))

    if png_bytes:
        pw, ph = _png_dimensions(png_bytes)
        max_img_w = avail_w
        max_img_h = 115 * mm
        scale = min(max_img_w / pw, max_img_h / ph)
        img = RLImage(io.BytesIO(png_bytes), width=pw * scale, height=ph * scale)
        story.append(img)
        story.append(Spacer(1, 4 * mm))

    if payload.legend_items:
        legend_cells = []
        legend_styles = [
            ("FONTSIZE", (0, 0), (-1, -1), 8),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("BOX", (0, 0), (-1, -1), 0.5, colors.HexColor("#d4d4d8")),
            ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#fafafa")),
            ("TOPPADDING", (0, 0), (-1, -1), 3),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
        ]
        row_cells: List[Any] = []
        cols_per_row = 4
        for idx, item in enumerate(payload.legend_items):
            col_idx = (idx % cols_per_row) * 2
            row_idx = idx // cols_per_row
            row_cells.extend(["", item.label])
            legend_styles.append(("BACKGROUND", (col_idx, row_idx), (col_idx, row_idx), _hex_to_rl_color(item.color)))
            if len(row_cells) == cols_per_row * 2:
                legend_cells.append(row_cells)
                row_cells = []
        if row_cells:
            while len(row_cells) < cols_per_row * 2:
                row_cells.append("")
            legend_cells.append(row_cells)
        col_widths = []
        pair_w = avail_w / cols_per_row
        for _ in range(cols_per_row):
            col_widths.extend([6 * mm, pair_w - 6 * mm])
        lt = Table(legend_cells, colWidths=col_widths)
        lt.setStyle(TableStyle(legend_styles))
        story.append(Paragraph("<b>Overlay Legend</b>", styles["Heading4"]))
        story.append(lt)
        story.append(Spacer(1, 3 * mm))

    if payload.notes:
        story.append(Paragraph(f"<b>Estimator Notes:</b> {payload.notes}", styles["Normal"]))

    # Page 2+: BOQ Line Items, Schedules & Material Orders
    story.append(PageBreak())
    story.append(Paragraph(f"<b>{payload.discipline} Bill of Quantities</b>", styles["Heading2"]))

    if payload.summary_metrics:
        m_rows = [[m.label, m.value] for m in payload.summary_metrics]
        mt = Table(m_rows, colWidths=[65 * mm, avail_w - 65 * mm])
        mt.setStyle(
            TableStyle(
                [
                    ("FONTSIZE", (0, 0), (-1, -1), 9),
                    ("FONTNAME", (0, 0), (0, -1), "Helvetica-Bold"),
                    ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#d4d4d8")),
                    ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f4f4f5")),
                ]
            )
        )
        story.append(mt)
        story.append(Spacer(1, 4 * mm))

    boq_rows: List[List[Any]] = [["Category", "Item", "Qty", "Unit", "Rate", "Amount"]]
    grand_total = 0.0
    for li in payload.line_items:
        amt = li.amount if li.amount is not None else li.qty * li.rate
        grand_total += amt
        boq_rows.append(
            [
                li.category,
                Paragraph(li.item, styles["Normal"]),
                f"{li.qty:,.2f}",
                li.unit,
                f"{payload.currency}{li.rate:,.2f}",
                f"{payload.currency}{amt:,.2f}",
            ]
        )
    boq_rows.append(
        ["Grand Total", f"{len(payload.line_items)} items", "", "", "", f"{payload.currency}{grand_total:,.2f}"]
    )
    boq_widths = [38 * mm, avail_w - 134 * mm, 22 * mm, 16 * mm, 28 * mm, 30 * mm]
    bt = Table(boq_rows, colWidths=boq_widths, repeatRows=1)
    bt.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#18181b")),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                ("FONTSIZE", (0, 0), (-1, -1), 8.5),
                ("ALIGN", (2, 0), (2, -1), "RIGHT"),
                ("ALIGN", (4, 0), (5, -1), "RIGHT"),
                ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#d4d4d8")),
                ("BACKGROUND", (0, -1), (-1, -1), colors.HexColor("#fef3c7")),
                ("FONTNAME", (0, -1), (-1, -1), "Helvetica-Bold"),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ]
        )
    )
    story.append(bt)

    for sec in [*payload.schedules, *payload.material_orders]:
        story.append(Spacer(1, 5 * mm))
        story.append(Paragraph(f"<b>{sec.title}</b>", styles["Heading4"]))
        if not sec.headers and not sec.rows:
            continue
        t_rows = ([sec.headers] if sec.headers else []) + [[str(c) for c in r] for r in sec.rows]
        ncols = max(len(r) for r in t_rows)
        col_w = [avail_w / ncols] * ncols
        st = Table(t_rows, colWidths=col_w, repeatRows=1 if sec.headers else 0)
        st.setStyle(
            TableStyle(
                [
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#27272a")),
                    ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                    ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
                    ("FONTSIZE", (0, 0), (-1, -1), 8),
                    ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#d4d4d8")),
                ]
            )
        )
        story.append(st)

    doc.build(story)
    return buf.getvalue()
