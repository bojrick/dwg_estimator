import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Layers,
} from 'lucide-react';
import { ExportMenuButton } from '../estimators/shared/EstimatorWorkstationShell';
import {
  exportTakeoffReport,
  ReportExportPayload,
  ReportLineItem,
  ReportSheetTab,
} from '../estimators/shared/reportExport';
import {
  computeMasterProjectBoq,
  DEFAULT_TENDER_MARKUPS,
  detectMajorityCurrency,
  DISCIPLINE_META,
  loadMasterBoqPrefs,
  MasterBoqDiscipline,
  MasterBoqRow,
  saveMasterBoqPrefs,
  TenderMarkups,
} from './masterBoqMath';

export interface ProjectMasterBoqViewProps {
  projectName: string;
  authFetch: (path: string, init?: RequestInit) => Promise<Response>;
  onBack: () => void;
  onOpenEstimator: (planId: number, discipline: MasterBoqDiscipline) => void;
  showToast: (msg: string) => void;
}

const formatMoney = (amount: number, currency: string) =>
  `${currency}${amount.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatDateShort = (iso?: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

const csvCell = (val: string | number) => {
  const s = String(val ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const ProjectMasterBoqView: React.FC<ProjectMasterBoqViewProps> = ({
  projectName,
  authFetch,
  onBack,
  onOpenEstimator,
  showToast,
}) => {
  const [rows, setRows] = useState<MasterBoqRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  const initialPrefs = useMemo(() => loadMasterBoqPrefs(projectName), [projectName]);
  const [markups, setMarkups] = useState<TenderMarkups>(
    initialPrefs?.markups ?? DEFAULT_TENDER_MARKUPS
  );
  const [excludedRowIds, setExcludedRowIds] = useState<Set<string>>(
    () => new Set(initialPrefs?.excludedRowIds ?? [])
  );
  const [selectedCurrency, setSelectedCurrency] = useState<string | undefined>(
    initialPrefs?.activeCurrency
  );
  const [allowMismatchedCurrency, setAllowMismatchedCurrency] = useState<boolean>(
    initialPrefs?.allowMismatchedCurrency ?? false
  );
  const [expandedDisciplines, setExpandedDisciplines] = useState<Set<MasterBoqDiscipline>>(
    () => new Set()
  );

  // Reload saved preferences when project changes
  useEffect(() => {
    const prefs = loadMasterBoqPrefs(projectName);
    setMarkups(prefs?.markups ?? DEFAULT_TENDER_MARKUPS);
    setExcludedRowIds(new Set(prefs?.excludedRowIds ?? []));
    setSelectedCurrency(prefs?.activeCurrency);
    setAllowMismatchedCurrency(prefs?.allowMismatchedCurrency ?? false);
  }, [projectName]);

  // Persist preferences when user changes markups, exclusions, or currency overrides
  useEffect(() => {
    saveMasterBoqPrefs(projectName, {
      markups,
      excludedRowIds: Array.from(excludedRowIds),
      activeCurrency: selectedCurrency,
      allowMismatchedCurrency,
    });
  }, [projectName, markups, excludedRowIds, selectedCurrency, allowMismatchedCurrency]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    authFetch(`/api/projects/${encodeURIComponent(projectName)}/master-boq`)
      .then(async (res) => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.detail || 'Failed to load project Master BOQ');
        }
        return res.json();
      })
      .then((data) => {
        if (cancelled) return;
        const fetchedRows: MasterBoqRow[] = Array.isArray(data?.rows) ? data.rows : [];
        setRows(fetchedRows);
        if (!selectedCurrency) {
          setSelectedCurrency(detectMajorityCurrency(fetchedRows));
        }
      })
      .catch((err: any) => {
        if (!cancelled) setLoadError(err?.message || 'Failed to load project Master BOQ');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectName, authFetch]);

  const includedRowIds = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      if (r.is_estimated && !excludedRowIds.has(r.row_id)) {
        set.add(r.row_id);
      }
    }
    return set;
  }, [rows, excludedRowIds]);

  const boq = useMemo(
    () =>
      computeMasterProjectBoq(rows, includedRowIds, markups, {
        activeCurrency: selectedCurrency,
        allowMismatchedCurrency,
      }),
    [rows, includedRowIds, markups, selectedCurrency, allowMismatchedCurrency]
  );

  const mismatchedSet = useMemo(() => new Set(boq.mismatchedRowIds), [boq.mismatchedRowIds]);
  const estimatedRows = useMemo(() => rows.filter((r) => r.is_estimated), [rows]);
  const allEstimatedSelected =
    estimatedRows.length > 0 && estimatedRows.every((r) => includedRowIds.has(r.row_id));

  const toggleRow = (rowId: string) => {
    setExcludedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allEstimatedSelected) {
      setExcludedRowIds(new Set(estimatedRows.map((r) => r.row_id)));
    } else {
      setExcludedRowIds(new Set());
    }
  };

  const toggleDisciplineExpand = (disc: MasterBoqDiscipline) => {
    setExpandedDisciplines((prev) => {
      const next = new Set(prev);
      if (next.has(disc)) next.delete(disc);
      else next.add(disc);
      return next;
    });
  };

  const handleMarkupChange = (field: keyof TenderMarkups, rawVal: string) => {
    const parsed = rawVal === '' ? 0 : Math.max(0, Math.min(200, Number(rawVal) || 0));
    setMarkups((prev) => ({ ...prev, [field]: parsed }));
  };

  const activeTotalMarkups = round2Sum(boq.overheadAmount, boq.contingencyAmount, boq.taxAmount);

  const contributingRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          r.is_estimated &&
          includedRowIds.has(r.row_id) &&
          (allowMismatchedCurrency || !mismatchedSet.has(r.row_id))
      ),
    [rows, includedRowIds, allowMismatchedCurrency, mismatchedSet]
  );

  const handleExportCsv = () => {
    const lines: string[] = [
      ['Project', projectName].map(csvCell).join(','),
      ['Currency', boq.activeCurrency].map(csvCell).join(','),
      '',
      ['Section', 'Discipline', 'Plan', 'Sheets', 'Cost', 'Share %'].map(csvCell).join(','),
    ];

    for (const grp of boq.disciplineGroups) {
      if (grp.rows.length === 0) continue;
      lines.push(
        ['Discipline Summary', grp.label, `${grp.includedCount} included`, '', grp.totalCost, `${grp.sharePct}%`]
          .map(csvCell)
          .join(',')
      );
    }

    lines.push('');
    for (const row of contributingRows) {
      const label =
        DISCIPLINE_META.find((d) => d.discipline === row.discipline)?.label || row.discipline;
      lines.push(
        ['Plan Row', label, row.plan_name, row.sheet_count, row.total_cost, ''].map(csvCell).join(',')
      );
    }

    lines.push('');
    lines.push(['Summary', 'Direct trade subtotal', '', '', boq.directSubtotal, ''].map(csvCell).join(','));
    lines.push(['Summary', `Overhead (${markups.overheadPct}%)`, '', '', boq.overheadAmount, ''].map(csvCell).join(','));
    lines.push(['Summary', `Contingency (${markups.contingencyPct}%)`, '', '', boq.contingencyAmount, ''].map(csvCell).join(','));
    lines.push(['Summary', 'Pre-tax subtotal', '', '', boq.preTaxSubtotal, ''].map(csvCell).join(','));
    lines.push(['Summary', `Tax / GST (${markups.taxPct}%)`, '', '', boq.taxAmount, ''].map(csvCell).join(','));
    lines.push(['Summary', 'Grand tender total', '', '', boq.grandTotal, ''].map(csvCell).join(','));

    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const safeBase = projectName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'project';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeBase}_master_boq.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported Master BOQ CSV');
  };

  const handleExportReport = async (format: 'xlsx' | 'pdf') => {
    const lineItems: ReportLineItem[] = [
      ...contributingRows.map((row) => ({
        category:
          DISCIPLINE_META.find((d) => d.discipline === row.discipline)?.label || row.discipline,
        item: `${row.plan_name} (${row.sheet_count} ${row.sheet_count === 1 ? 'sheet' : 'sheets'})`,
        qty: 1,
        unit: 'LS',
        rate: row.total_cost,
      })),
      ...(boq.overheadAmount > 0
        ? [
            {
              category: 'Markups',
              item: `Overhead (${markups.overheadPct}% on direct subtotal)`,
              qty: 1,
              unit: 'LS',
              rate: boq.overheadAmount,
            },
          ]
        : []),
      ...(boq.contingencyAmount > 0
        ? [
            {
              category: 'Markups',
              item: `Contingency (${markups.contingencyPct}% on direct subtotal)`,
              qty: 1,
              unit: 'LS',
              rate: boq.contingencyAmount,
            },
          ]
        : []),
      ...(boq.taxAmount > 0
        ? [
            {
              category: 'Tax',
              item: `Tax / GST (${markups.taxPct}% on pre-tax subtotal)`,
              qty: 1,
              unit: 'LS',
              rate: boq.taxAmount,
            },
          ]
        : []),
    ];

    const perSheetTabs: ReportSheetTab[] = boq.disciplineGroups
      .filter((g) => g.includedCount > 0)
      .map((g) => ({
        sheet_name: g.label,
        line_items: g.rows
          .filter(
            (r) =>
              r.is_estimated &&
              includedRowIds.has(r.row_id) &&
              (allowMismatchedCurrency || !mismatchedSet.has(r.row_id))
          )
          .map((r) => ({
            category: g.label,
            item: r.plan_name,
            qty: r.sheet_count || 1,
            unit: 'sheet',
            rate: r.sheet_count > 0 ? Math.round((r.total_cost / r.sheet_count) * 100) / 100 : r.total_cost,
            amount: r.total_cost,
          })),
      }));

    const payload: ReportExportPayload = {
      plan_name: projectName,
      project_name: projectName,
      sheet_name: 'All Trades',
      discipline: 'Master BOQ',
      currency: boq.activeCurrency,
      notes: `Overhead ${markups.overheadPct}%, Contingency ${markups.contingencyPct}%, Tax/GST ${markups.taxPct}%. Coverage: ${boq.estimatedPlanCount}/${boq.totalPlanCount} plans estimated.`,
      summary_metrics: [
        { label: 'Direct Trade Subtotal', value: formatMoney(boq.directSubtotal, boq.activeCurrency) },
        {
          label: `Overhead (${markups.overheadPct}%)`,
          value: formatMoney(boq.overheadAmount, boq.activeCurrency),
        },
        {
          label: `Contingency (${markups.contingencyPct}%)`,
          value: formatMoney(boq.contingencyAmount, boq.activeCurrency),
        },
        {
          label: `Tax / GST (${markups.taxPct}%)`,
          value: formatMoney(boq.taxAmount, boq.activeCurrency),
        },
        { label: 'Grand Tender Total', value: formatMoney(boq.grandTotal, boq.activeCurrency) },
        { label: 'Coverage', value: `${boq.estimatedPlanCount} / ${boq.totalPlanCount} plans` },
      ],
      line_items: lineItems,
      schedules: [
        {
          title: 'Discipline Breakdown',
          headers: ['Discipline', 'Included Plans', 'Subtotal', 'Share %'],
          rows: boq.disciplineGroups
            .filter((g) => g.rows.length > 0)
            .map((g) => [g.label, g.includedCount, g.totalCost, `${g.sharePct}%`]),
        },
        {
          title: 'Plan Coverage',
          headers: ['Plan', 'Discipline', 'Status', 'Sheets', 'Currency', 'Total Cost'],
          rows: rows.map((r) => [
            r.plan_name,
            DISCIPLINE_META.find((d) => d.discipline === r.discipline)?.label || r.discipline,
            !r.is_estimated
              ? 'Not estimated yet'
              : includedRowIds.has(r.row_id)
              ? 'Included'
              : 'Excluded',
            r.sheet_count,
            r.currency || '—',
            r.total_cost,
          ]),
        },
      ],
      per_sheet_tabs: perSheetTabs,
      canvas_png_base64: null,
    };

    setIsExporting(true);
    try {
      await exportTakeoffReport(format, payload, `${projectName}_master_boq`);
      showToast(`Exported Master BOQ ${format.toUpperCase()}`);
    } catch (err: any) {
      showToast(err?.message || `Failed to export ${format.toUpperCase()}`);
    } finally {
      setIsExporting(false);
    }
  };

  const activeGroups = boq.disciplineGroups.filter((g) => g.totalCost > 0);

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-zinc-950/95 backdrop-blur px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[36px] px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-white/[0.08] text-xs text-zinc-200 inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Back to project</span>
            <span className="sm:hidden">Back</span>
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <h1 className="text-sm sm:text-base font-medium text-zinc-100 truncate">
                {projectName}
              </h1>
              <span className="hidden sm:inline-block px-2 py-0.5 rounded-md text-[11px] bg-zinc-900 border border-white/[0.08] text-zinc-400 shrink-0">
                Master BOQ
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {boq.detectedCurrencies.length > 1 ? (
            <select
              aria-label="Active rollup currency"
              value={boq.activeCurrency}
              onChange={(e) => setSelectedCurrency(e.target.value)}
              className="min-h-[36px] px-2.5 py-1 rounded-lg bg-zinc-900 border border-white/[0.08] text-xs text-zinc-200 focus:outline-none focus:border-amber-400/60"
            >
              {boq.detectedCurrencies.map((c) => (
                <option key={c} value={c}>
                  Currency: {c}
                </option>
              ))}
            </select>
          ) : (
            <span className="px-2.5 py-1.5 rounded-lg bg-zinc-900 border border-white/[0.08] text-xs font-mono text-zinc-300">
              {boq.activeCurrency}
            </span>
          )}

          <ExportMenuButton
            onExportCsv={handleExportCsv}
            onExportXlsx={() => handleExportReport('xlsx')}
            onExportPdf={() => handleExportReport('pdf')}
            isExporting={isExporting}
          />
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 space-y-6">
        {loading ? (
          <div className="rounded-xl bg-zinc-900 border border-white/[0.08] p-8 text-center text-sm text-zinc-400">
            Loading project estimates…
          </div>
        ) : loadError ? (
          <div className="rounded-xl bg-zinc-900 border border-rose-500/30 p-6 text-sm text-rose-300">
            {loadError}
          </div>
        ) : (
          <>
            {/* Currency Mismatch Banner */}
            {boq.hasCurrencyMismatch && (
              <div className="rounded-xl bg-amber-500/10 border border-amber-400/30 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-xs text-amber-200">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-medium text-amber-300">
                      Mixed currencies detected ({boq.detectedCurrencies.join(', ')})
                    </p>
                    <p className="text-amber-200/80 mt-0.5">
                      {allowMismatchedCurrency
                        ? `Including ${boq.mismatchedRowIds.length} row(s) with another currency directly into ${boq.activeCurrency} totals.`
                        : `${boq.mismatchedRowIds.length} row(s) not in ${boq.activeCurrency} are excluded from totals to prevent mixing currencies. Switch currency above or align estimates in their estimators.`}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setAllowMismatchedCurrency((v) => !v)}
                  className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-amber-400/30 text-xs text-amber-300 shrink-0 self-start sm:self-center"
                >
                  {allowMismatchedCurrency ? 'Exclude mismatched' : 'Include anyway'}
                </button>
              </div>
            )}

            {/* KPI Strip */}
            <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="rounded-xl bg-zinc-900 border border-white/[0.08] p-4">
                <p className="text-xs text-zinc-400">Direct trade subtotal</p>
                <p className="text-xl font-medium text-zinc-100 tabular-nums mt-1.5">
                  {formatMoney(boq.directSubtotal, boq.activeCurrency)}
                </p>
                <p className="text-xs text-zinc-500 mt-1 tabular-nums">
                  {boq.includedEstimatedCount} included {boq.includedEstimatedCount === 1 ? 'trade' : 'trades'}
                </p>
              </div>

              <div className="rounded-xl bg-zinc-900 border border-white/[0.08] p-4">
                <p className="text-xs text-zinc-400">Markups &amp; tax</p>
                <p className="text-xl font-medium text-zinc-100 tabular-nums mt-1.5">
                  {formatMoney(activeTotalMarkups, boq.activeCurrency)}
                </p>
                <p className="text-xs text-zinc-500 mt-1 tabular-nums">
                  OH {markups.overheadPct}% + Cont {markups.contingencyPct}% + Tax {markups.taxPct}%
                </p>
              </div>

              <div className="rounded-xl bg-zinc-900 border border-amber-400/25 p-4">
                <p className="text-xs text-zinc-400">Grand tender total</p>
                <p className="text-xl font-medium text-amber-400 tabular-nums mt-1.5">
                  {formatMoney(boq.grandTotal, boq.activeCurrency)}
                </p>
                <p className="text-xs text-zinc-500 mt-1 tabular-nums">
                  Pre-tax {formatMoney(boq.preTaxSubtotal, boq.activeCurrency)}
                </p>
              </div>

              <div className="rounded-xl bg-zinc-900 border border-white/[0.08] p-4">
                <p className="text-xs text-zinc-400">Plan coverage</p>
                <p className="text-xl font-medium text-zinc-100 tabular-nums mt-1.5">
                  {boq.estimatedPlanCount} / {boq.totalPlanCount} plans
                </p>
                <p className="text-xs text-zinc-500 mt-1">
                  {boq.estimatedPlanCount === boq.totalPlanCount && boq.totalPlanCount > 0
                    ? 'All project plans estimated'
                    : 'Plans estimated in project'}
                </p>
              </div>
            </section>

            {/* Discipline Breakdown + Horizontal Share Bar */}
            <section className="rounded-xl bg-zinc-900 border border-white/[0.08] p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-zinc-400" />
                  <h2 className="text-sm font-medium text-zinc-100">Discipline breakdown</h2>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  {boq.disciplineGroups
                    .filter((g) => g.rows.length > 0)
                    .map((g) => (
                      <div key={g.discipline} className="inline-flex items-center gap-1.5 text-xs text-zinc-400">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: g.color }}
                        />
                        <span>{g.label}</span>
                        <span className="font-mono tabular-nums text-zinc-300">{g.sharePct}%</span>
                      </div>
                    ))}
                </div>
              </div>

              {/* Stacked Share Bar */}
              <div className="h-3 w-full rounded-full bg-zinc-950 border border-white/[0.06] overflow-hidden flex">
                {activeGroups.length === 0 ? (
                  <div className="w-full h-full bg-zinc-800/50" />
                ) : (
                  activeGroups.map((g) => (
                    <div
                      key={g.discipline}
                      style={{ width: `${g.sharePct}%`, backgroundColor: g.color }}
                      title={`${g.label}: ${formatMoney(g.totalCost, boq.activeCurrency)} (${g.sharePct}%)`}
                      className="h-full transition-all duration-200"
                    />
                  ))
                )}
              </div>

              {/* Discipline Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-white/[0.08] text-zinc-400">
                      <th className="py-2.5 pr-4 font-medium">Discipline</th>
                      <th className="py-2.5 px-3 font-medium text-right">Included</th>
                      <th className="py-2.5 px-3 font-medium text-right">Share</th>
                      <th className="py-2.5 pl-3 font-medium text-right">Subtotal</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {boq.disciplineGroups.map((grp) => {
                      const isExpanded = expandedDisciplines.has(grp.discipline);
                      const hasRows = grp.rows.length > 0;
                      return (
                        <React.Fragment key={grp.discipline}>
                          <tr
                            onClick={() => hasRows && toggleDisciplineExpand(grp.discipline)}
                            className={hasRows ? 'cursor-pointer hover:bg-zinc-800/40' : 'opacity-60'}
                          >
                            <td className="py-2.5 pr-4">
                              <div className="flex items-center gap-2">
                                {hasRows ? (
                                  isExpanded ? (
                                    <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
                                  ) : (
                                    <ChevronRight className="w-3.5 h-3.5 text-zinc-400" />
                                  )
                                ) : (
                                  <span className="w-3.5 h-3.5 inline-block" />
                                )}
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{ backgroundColor: grp.color }}
                                />
                                <span className="font-medium text-zinc-200">{grp.label}</span>
                              </div>
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums text-zinc-400">
                              {grp.includedCount} / {grp.rows.length}
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums text-zinc-300 font-mono">
                              {grp.sharePct.toFixed(1)}%
                            </td>
                            <td className="py-2.5 pl-3 text-right tabular-nums font-medium text-zinc-100">
                              {formatMoney(grp.totalCost, boq.activeCurrency)}
                            </td>
                          </tr>

                          {isExpanded &&
                            grp.rows.map((r) => (
                              <tr key={r.row_id} className="bg-zinc-950/60 text-zinc-400">
                                <td className="py-2 pr-4 pl-9">
                                  <div className="flex items-center gap-2">
                                    <span className="text-zinc-300">{r.plan_name}</span>
                                    {r.sheet_count > 1 && (
                                      <span className="text-[11px] font-mono text-zinc-500">
                                        {r.sheet_count} sheets
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="py-2 px-3 text-right">
                                  {!r.is_estimated
                                    ? 'Not estimated'
                                    : includedRowIds.has(r.row_id)
                                    ? 'Included'
                                    : 'Excluded'}
                                </td>
                                <td className="py-2 px-3 text-right font-mono">
                                  {r.currency || '—'}
                                </td>
                                <td className="py-2 pl-3 text-right tabular-nums text-zinc-300">
                                  {r.is_estimated
                                    ? formatMoney(r.total_cost, r.currency || boq.activeCurrency)
                                    : '—'}
                                </td>
                              </tr>
                            ))}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Plan Coverage & Selection Table */}
            <section className="rounded-xl bg-zinc-900 border border-white/[0.08] p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium text-zinc-100">Plan coverage &amp; selection</h2>
                {estimatedRows.length > 0 && (
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    className="text-xs text-zinc-400 hover:text-zinc-200 transition-colors"
                  >
                    {allEstimatedSelected ? 'Deselect all' : 'Select all estimated'}
                  </button>
                )}
              </div>

              {rows.length === 0 ? (
                <p className="text-xs text-zinc-400 py-4">
                  No plans found in this project yet.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-white/[0.08] text-zinc-400">
                        <th className="py-2.5 pr-3 w-8">
                          <input
                            type="checkbox"
                            aria-label="Select all estimated plans"
                            checked={allEstimatedSelected}
                            disabled={estimatedRows.length === 0}
                            onChange={toggleSelectAll}
                            className="rounded border-zinc-700 bg-zinc-950 text-amber-400 focus:ring-amber-400/50"
                          />
                        </th>
                        <th className="py-2.5 pr-4 font-medium">Plan</th>
                        <th className="py-2.5 px-3 font-medium">Discipline</th>
                        <th className="py-2.5 px-3 font-medium text-right">Sheets</th>
                        <th className="py-2.5 px-3 font-medium">Last saved</th>
                        <th className="py-2.5 px-3 font-medium text-right">Estimated cost</th>
                        <th className="py-2.5 pl-3 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/[0.06]">
                      {rows.map((row) => {
                        const meta =
                          DISCIPLINE_META.find((d) => d.discipline === row.discipline) ||
                          DISCIPLINE_META[1];
                        const isChecked = row.is_estimated && includedRowIds.has(row.row_id);
                        const isMismatched =
                          row.is_estimated && !allowMismatchedCurrency && mismatchedSet.has(row.row_id);
                        return (
                          <tr key={row.row_id} className="hover:bg-zinc-800/30">
                            <td className="py-2.5 pr-3">
                              <input
                                type="checkbox"
                                aria-label={`Include ${row.plan_name} (${meta.label})`}
                                checked={isChecked}
                                disabled={!row.is_estimated}
                                onChange={() => toggleRow(row.row_id)}
                                className="rounded border-zinc-700 bg-zinc-950 text-amber-400 focus:ring-amber-400/50 disabled:opacity-30"
                              />
                            </td>
                            <td className="py-2.5 pr-4 font-medium text-zinc-100">
                              {row.plan_name}
                            </td>
                            <td className="py-2.5 px-3">
                              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-zinc-950 border border-white/[0.08] text-zinc-300">
                                <span
                                  className="w-1.5 h-1.5 rounded-full"
                                  style={{ backgroundColor: meta.color }}
                                />
                                {meta.label}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums text-zinc-400 font-mono">
                              {row.is_estimated ? row.sheet_count : '—'}
                            </td>
                            <td className="py-2.5 px-3 text-zinc-400 tabular-nums">
                              {formatDateShort(row.updated_at)}
                            </td>
                            <td className="py-2.5 px-3 text-right tabular-nums">
                              {!row.is_estimated ? (
                                <span className="px-2 py-0.5 rounded-md bg-zinc-950 border border-white/[0.06] text-zinc-500">
                                  Not estimated yet
                                </span>
                              ) : isMismatched ? (
                                <span className="text-amber-300/90" title="Excluded due to currency mismatch">
                                  {formatMoney(row.total_cost, row.currency || '')} (mismatch)
                                </span>
                              ) : (
                                <span className={isChecked ? 'text-zinc-100 font-medium' : 'text-zinc-500 line-through'}>
                                  {formatMoney(row.total_cost, row.currency || boq.activeCurrency)}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 pl-3 text-right">
                              <button
                                type="button"
                                onClick={() => onOpenEstimator(row.plan_id, row.discipline)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-950 hover:bg-zinc-800 border border-white/[0.08] text-zinc-200 transition-colors"
                              >
                                <span>Open estimator</span>
                                <ArrowUpRight className="w-3 h-3 text-zinc-400" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Tender Markups Footer */}
            <section className="rounded-xl bg-zinc-900 border border-white/[0.08] p-5">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 flex-1">
                  <label className="block space-y-1.5">
                    <span className="text-xs text-zinc-400">Overhead % (on direct)</span>
                    <input
                      type="number"
                      min={0}
                      max={200}
                      step={0.5}
                      value={markups.overheadPct}
                      onChange={(e) => handleMarkupChange('overheadPct', e.target.value)}
                      className="w-full min-h-[38px] px-3 py-1.5 rounded-lg bg-zinc-950 border border-white/[0.08] focus:border-amber-400/60 text-sm text-zinc-100 tabular-nums focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1.5">
                    <span className="text-xs text-zinc-400">Contingency % (on direct)</span>
                    <input
                      type="number"
                      min={0}
                      max={200}
                      step={0.5}
                      value={markups.contingencyPct}
                      onChange={(e) => handleMarkupChange('contingencyPct', e.target.value)}
                      className="w-full min-h-[38px] px-3 py-1.5 rounded-lg bg-zinc-950 border border-white/[0.08] focus:border-amber-400/60 text-sm text-zinc-100 tabular-nums focus:outline-none"
                    />
                  </label>
                  <label className="block space-y-1.5">
                    <span className="text-xs text-zinc-400">Tax / GST % (on pre-tax)</span>
                    <input
                      type="number"
                      min={0}
                      max={200}
                      step={0.5}
                      value={markups.taxPct}
                      onChange={(e) => handleMarkupChange('taxPct', e.target.value)}
                      className="w-full min-h-[38px] px-3 py-1.5 rounded-lg bg-zinc-950 border border-white/[0.08] focus:border-amber-400/60 text-sm text-zinc-100 tabular-nums focus:outline-none"
                    />
                  </label>
                </div>

                <div className="min-w-[260px] space-y-1.5 text-xs border-t lg:border-t-0 lg:border-l border-white/[0.08] pt-4 lg:pt-0 lg:pl-6">
                  <div className="flex justify-between gap-4 text-zinc-400">
                    <span>Direct trade subtotal</span>
                    <span className="tabular-nums text-zinc-200">
                      {formatMoney(boq.directSubtotal, boq.activeCurrency)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-4 text-zinc-400">
                    <span>Overhead ({markups.overheadPct}%)</span>
                    <span className="tabular-nums text-zinc-200">
                      {formatMoney(boq.overheadAmount, boq.activeCurrency)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-4 text-zinc-400">
                    <span>Contingency ({markups.contingencyPct}%)</span>
                    <span className="tabular-nums text-zinc-200">
                      {formatMoney(boq.contingencyAmount, boq.activeCurrency)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-4 text-zinc-400">
                    <span>Tax / GST ({markups.taxPct}%)</span>
                    <span className="tabular-nums text-zinc-200">
                      {formatMoney(boq.taxAmount, boq.activeCurrency)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-4 pt-2 border-t border-white/[0.08] text-sm font-medium">
                    <span className="text-zinc-200">Grand tender total</span>
                    <span className="tabular-nums text-amber-400">
                      {formatMoney(boq.grandTotal, boq.activeCurrency)}
                    </span>
                  </div>
                </div>
              </div>
            </section>
          </>
        )}
      </main>
    </div>
  );
};

function round2Sum(...vals: number[]) {
  return Math.round((vals.reduce((a, b) => a + b, 0) + Number.EPSILON) * 100) / 100;
}
