import { apiUrl, getStoredSession } from '../../../auth';

export interface ReportMetricItem {
  label: string;
  value: string;
}

export interface ReportLineItem {
  category: string;
  item: string;
  qty: number;
  unit: string;
  rate: number;
  amount?: number;
}

export interface ReportTableSection {
  title: string;
  headers: string[];
  rows: (string | number)[][];
}

export interface ReportLegendItem {
  label: string;
  color: string;
}

export interface ReportSheetTab {
  sheet_name: string;
  line_items: ReportLineItem[];
}

export interface ReportExportPayload {
  plan_name: string;
  project_name?: string;
  sheet_name: string;
  discipline: string;
  currency: string;
  notes?: string;
  summary_metrics: ReportMetricItem[];
  line_items: ReportLineItem[];
  schedules?: ReportTableSection[];
  material_orders?: ReportTableSection[];
  per_sheet_tabs?: ReportSheetTab[];
  legend_items?: ReportLegendItem[];
  canvas_png_base64?: string | null;
}

/**
 * Call backend /api/reports/export-xlsx or /api/reports/export-pdf and download file.
 */
export async function exportTakeoffReport(
  format: 'xlsx' | 'pdf',
  payload: ReportExportPayload,
  filenameBase: string
): Promise<void> {
  const token = getStoredSession()?.access_token;
  if (!token) {
    throw new Error('Sign in required to export Excel (.xlsx) or Takeoff PDF reports');
  }

  const endpoint = format === 'xlsx' ? '/api/reports/export-xlsx' : '/api/reports/export-pdf';
  const res = await fetch(apiUrl(endpoint), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `Failed to export ${format.toUpperCase()} report`);
  }

  const blob = await res.blob();
  const safeBase =
    (filenameBase || 'takeoff_report').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') ||
    'takeoff_report';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeBase}.${format}`;
  a.click();
  URL.revokeObjectURL(url);
}
