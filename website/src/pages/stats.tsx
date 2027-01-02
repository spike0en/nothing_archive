import React, { useEffect, useMemo, useRef, useState } from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import clsx from 'clsx';
import styles from './stats.module.css';
import {
  formatCompactCount,
  formatShortTrackingDate,
  useSiteTelemetry,
  type DailyTrafficPoint,
  type MonthlyTrafficPoint,
} from '../utils/useSiteTelemetry';
import { getTimeLag } from '../utils/time';

type TimeRange = '7d' | '30d' | '90d' | 'monthly';

interface ChartDatum {
  key: string;
  shortLabel: string;
  fullLabel: string;
  year: string;
  uniqueVisitors: number;
  pageviews: number;
  days?: number;
}

const CHART_HEIGHT = 270;
const BASE_CHART_WIDTH = 880;
const PAD_LEFT = 48;
const PAD_RIGHT = 20;
const PAD_TOP = 18;
const PAD_BOTTOM = 30;
const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const RANGE_OPTIONS: Array<{ id: TimeRange; label: string }> = [
  { id: '7d', label: '7D' },
  { id: '30d', label: '30D' },
  { id: '90d', label: '90D' },
  { id: 'monthly', label: 'Monthly' },
];

function formatDayShort(isoDay: string): string {
  const parts = isoDay.split('-');
  if (parts.length !== 3) return isoDay;
  const monthIdx = Number.parseInt(parts[1], 10) - 1;
  const dayNum = Number.parseInt(parts[2], 10);
  const monthName = MONTH_LABELS[monthIdx];
  if (!monthName || !Number.isFinite(dayNum)) return isoDay;
  return `${monthName} ${dayNum}`;
}

function formatDayFull(isoDay: string): string {
  const parts = isoDay.split('-');
  if (parts.length !== 3) return isoDay;
  const year = parts[0];
  const monthIdx = Number.parseInt(parts[1], 10) - 1;
  const dayNum = Number.parseInt(parts[2], 10);
  const monthName = MONTH_LABELS[monthIdx];
  if (!monthName || !Number.isFinite(dayNum)) return isoDay;
  return `${monthName} ${dayNum}, ${year}`;
}

function formatMonthShort(isoMonth: string): string {
  const parts = isoMonth.split('-');
  if (parts.length !== 2) return isoMonth;
  const monthIdx = Number.parseInt(parts[1], 10) - 1;
  const monthName = MONTH_LABELS[monthIdx];
  if (!monthName) return isoMonth;
  return `${monthName} '${parts[0].slice(-2)}`;
}

function formatMonthFull(isoMonth: string): string {
  const parts = isoMonth.split('-');
  if (parts.length !== 2) return isoMonth;
  const monthIdx = Number.parseInt(parts[1], 10) - 1;
  const monthName = MONTH_LABELS[monthIdx];
  if (!monthName) return isoMonth;
  return `${monthName} ${parts[0]}`;
}

interface NiceAxisScale {
  max: number;
  ticks: number[];
}

function computeNiceTicks(maxValue: number): NiceAxisScale {
  const safeMax = Math.max(1, maxValue);
  const targetSteps = 4;
  const rawStep = safeMax / targetSteps;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const normalized = rawStep / magnitude;

  let niceNormalized = 10;
  if (normalized <= 1) niceNormalized = 1;
  else if (normalized <= 2) niceNormalized = 2;
  else if (normalized <= 2.5) niceNormalized = 2.5;
  else if (normalized <= 5) niceNormalized = 5;

  const step = Math.max(1, Math.round(niceNormalized * magnitude));
  const niceMax = Math.ceil(safeMax / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= niceMax; v += step) {
    ticks.push(v);
  }
  return { max: niceMax, ticks };
}

// Fritsch-Carlson tangents prevent cubic curves from dipping below the zero baseline.
function buildMonotonePath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) {
    return `M ${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  }

  const n = points.length;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1].x - points[i].x;
    slopes.push(dx === 0 ? 0 : (points[i + 1].y - points[i].y) / dx);
  }

  const tangents: number[] = [slopes[0]];
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents.push(0);
    } else {
      tangents.push((slopes[i - 1] + slopes[i]) / 2);
    }
  }
  tangents.push(slopes[n - 2]);

  for (let i = 0; i < n - 1; i++) {
    if (slopes[i] === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / slopes[i];
      const b = tangents[i + 1] / slopes[i];
      const sum = a * a + b * b;
      if (sum > 9) {
        const scale = 3 / Math.sqrt(sum);
        tangents[i] = scale * a * slopes[i];
        tangents[i + 1] = scale * b * slopes[i];
      }
    }
  }

  let d = `M ${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const dx = (p1.x - p0.x) / 3;
    const c1x = p0.x + dx;
    const c1y = p0.y + tangents[i] * dx;
    const c2x = p1.x - dx;
    const c2y = p1.y - tangents[i + 1] * dx;
    d += ` C ${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }
  return d;
}

function deriveMonthlyFallback(daily: DailyTrafficPoint[]): MonthlyTrafficPoint[] {
  const byMonth = new Map<string, MonthlyTrafficPoint>();
  for (const point of daily) {
    const month = point.day.slice(0, 7);
    const prev = byMonth.get(month);
    if (prev) {
      prev.uniqueVisitors += point.uniqueVisitors;
      prev.pageviews += point.pageviews;
      prev.days += 1;
    } else {
      byMonth.set(month, {
        month,
        uniqueVisitors: point.uniqueVisitors,
        pageviews: point.pageviews,
        days: 1,
      });
    }
  }
  return Array.from(byMonth.values()).sort((a, b) => a.month.localeCompare(b.month));
}

function computeDeltaPercent(current: number, previous: number): string | null {
  if (previous <= 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return '0%';
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

interface TrafficChartProps {
  dailySeries: DailyTrafficPoint[];
  monthlySeries: MonthlyTrafficPoint[];
  configured: boolean;
  loading: boolean;
  error: boolean;
}

function TrafficChart({
  dailySeries,
  monthlySeries,
  configured,
  loading,
  error,
}: TrafficChartProps): React.JSX.Element {
  const [range, setRange] = useState<TimeRange>('30d');
  const [selectedYear, setSelectedYear] = useState<string>('all');
  const [showUniques, setShowUniques] = useState(true);
  const [showPageviews, setShowPageviews] = useState(true);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [canScrollHorizontally, setCanScrollHorizontally] = useState(false);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const resolvedMonthly = useMemo(() => {
    return monthlySeries.length > 0 ? monthlySeries : deriveMonthlyFallback(dailySeries);
  }, [monthlySeries, dailySeries]);

  const availableYears = useMemo(() => {
    const set = new Set<string>();
    for (const item of resolvedMonthly) {
      const year = item.month.slice(0, 4);
      if (year.length === 4) set.add(year);
    }
    return Array.from(set).sort();
  }, [resolvedMonthly]);

  const activeData = useMemo<ChartDatum[]>(() => {
    if (range === 'monthly') {
      const filtered = selectedYear === 'all'
        ? resolvedMonthly
        : resolvedMonthly.filter((m) => m.month.startsWith(`${selectedYear}-`));
      return filtered.map((m) => ({
        key: m.month,
        shortLabel: formatMonthShort(m.month),
        fullLabel: formatMonthFull(m.month),
        year: m.month.slice(0, 4),
        uniqueVisitors: m.uniqueVisitors,
        pageviews: m.pageviews,
        days: m.days,
      }));
    }

    const limit = range === '7d' ? 7 : range === '30d' ? 30 : 90;
    return dailySeries.slice(-limit).map((d) => ({
      key: d.day,
      shortLabel: formatDayShort(d.day),
      fullLabel: formatDayFull(d.day),
      year: d.day.slice(0, 4),
      uniqueVisitors: d.uniqueVisitors,
      pageviews: d.pageviews,
    }));
  }, [range, selectedYear, dailySeries, resolvedMonthly]);

  useEffect(() => {
    setHoveredIdx(null);
    const el = scrollContainerRef.current;
    if (!el) {
      setCanScrollHorizontally(false);
      return;
    }

    const syncOverflow = (scrollToEnd: boolean) => {
      const overflows = el.scrollWidth > el.clientWidth + 4;
      setCanScrollHorizontally(overflows);
      if (scrollToEnd && overflows) {
        el.scrollLeft = el.scrollWidth - el.clientWidth;
      }
    };

    syncOverflow(true);

    if (!('ResizeObserver' in window)) {
      return;
    }

    const observer = new ResizeObserver(() => syncOverflow(false));
    observer.observe(el);
    return () => observer.disconnect();
  }, [range, selectedYear, activeData.length]);

  const toggleSeries = (which: 'uniques' | 'pageviews') => {
    if (which === 'uniques') {
      if (showUniques && !showPageviews) return;
      setShowUniques((prev) => !prev);
    } else {
      if (showPageviews && !showUniques) return;
      setShowPageviews((prev) => !prev);
    }
  };

  const chartMetaSummary = useMemo(() => {
    if (activeData.length === 0) return null;
    let totalViews = 0;
    let totalUniques = 0;
    let peakItem = activeData[0];

    for (const item of activeData) {
      totalViews += item.pageviews;
      totalUniques += item.uniqueVisitors;
      const itemVal = showPageviews ? item.pageviews : item.uniqueVisitors;
      const peakVal = showPageviews ? peakItem.pageviews : peakItem.uniqueVisitors;
      if (itemVal > peakVal) {
        peakItem = item;
      }
    }

    const avgUniques = Math.round(totalUniques / activeData.length);
    return {
      totalViews,
      totalUniques,
      avgUniques,
      peakLabel: peakItem.shortLabel,
      peakValue: showPageviews ? peakItem.pageviews : peakItem.uniqueVisitors,
      peakMetric: showPageviews ? 'views' : 'uniques',
      unitLabel: range === 'monthly' ? 'month' : 'day',
    };
  }, [activeData, showPageviews, range]);

  const renderEmptyState = (badge: string, title: string, hint?: string) => (
    <div className={styles.chartEmpty}>
      <span className={styles.chartEmptyBadge}>{badge}</span>
      <p className={styles.chartEmptyTitle}>{title}</p>
      {hint && <p className={styles.chartEmptyHint}>{hint}</p>}
    </div>
  );

  let bodyContent: React.JSX.Element;

  if (!configured) {
    bodyContent = renderEmptyState(
      'STANDBY',
      'Tracking starts when STATS_ENDPOINT is connected.',
      'Set the worker URL during deployment to record daily unique visitors, pageviews, and verified anchor subsections.',
    );
  } else if (loading && activeData.length === 0) {
    bodyContent = renderEmptyState('SYNCING', 'Loading traffic stats...');
  } else if (error && activeData.length === 0) {
    bodyContent = renderEmptyState(
      'OFFLINE',
      'Stats worker is unreachable right now.',
      'Try again in a moment to load the latest traffic data.',
    );
  } else if (activeData.length === 0) {
    bodyContent = renderEmptyState(
      'CONNECTED',
      'No traffic recorded yet.',
      'Daily and monthly charts appear here automatically after the first tracked visits arrive.',
    );
  } else {
    const visibleValues: number[] = [];
    for (const point of activeData) {
      if (showUniques) visibleValues.push(point.uniqueVisitors);
      if (showPageviews) visibleValues.push(point.pageviews);
    }
    const { max: niceMax, ticks: yTicks } = computeNiceTicks(Math.max(1, ...visibleValues));

    const minSlotWidth = range === 'monthly' ? 76 : range === '7d' ? 56 : 24;
    const naturalPlotWidth = activeData.length * minSlotWidth;
    const plotWidth = Math.max(BASE_CHART_WIDTH - PAD_LEFT - PAD_RIGHT, naturalPlotWidth);
    const svgWidth = plotWidth + PAD_LEFT + PAD_RIGHT;
    // Preserve readable text height on narrow phones by allowing horizontal scroll below this floor.
    const minCanvasPx = range === '7d'
      ? Math.max(320, Math.min(520, naturalPlotWidth + PAD_LEFT + PAD_RIGHT))
      : Math.max(560, naturalPlotWidth + PAD_LEFT + PAD_RIGHT);
    const isWideSeries = svgWidth > BASE_CHART_WIDTH;

    const slotCount = activeData.length;
    const insetX = slotCount === 1 ? plotWidth / 2 : Math.min(34, Math.max(24, plotWidth / (slotCount * 2)));
    const usableWidth = Math.max(0, plotWidth - insetX * 2);
    const stepX = slotCount > 1 ? usableWidth / (slotCount - 1) : 0;
    const barWidth = slotCount === 1
      ? 26
      : Math.max(6, Math.min(range === 'monthly' ? 28 : 18, stepX * 0.46));

    const getX = (index: number): number => {
      if (slotCount === 1) return PAD_LEFT + plotWidth / 2;
      return PAD_LEFT + insetX + index * stepX;
    };

    const getY = (value: number): number => {
      return PAD_TOP + PLOT_HEIGHT - (value / niceMax) * PLOT_HEIGHT;
    };

    const uniquePoints = activeData.map((point, index) => ({
      x: getX(index),
      y: getY(point.uniqueVisitors),
    }));
    const uniqueCurvePath = buildMonotonePath(uniquePoints);
    const baselineY = PAD_TOP + PLOT_HEIGHT;
    const uniqueAreaPath = slotCount > 1
      ? `${uniqueCurvePath} L ${uniquePoints[slotCount - 1].x.toFixed(1)},${baselineY.toFixed(1)} L ${uniquePoints[0].x.toFixed(1)},${baselineY.toFixed(1)} Z`
      : '';

    const tickSpacing = range === 'monthly' ? 96 : 88;
    const maxTicks = isWideSeries
      ? Math.max(2, Math.min(slotCount, Math.floor(usableWidth / tickSpacing) + 1))
      : Math.min(slotCount, 7);
    const xTickIndices: number[] = [];
    if (slotCount <= maxTicks) {
      for (let i = 0; i < slotCount; i++) xTickIndices.push(i);
    } else {
      const stride = (slotCount - 1) / Math.max(1, maxTicks - 1);
      for (let t = 0; t < maxTicks; t++) {
        xTickIndices.push(Math.round(t * stride));
      }
    }

    const activeIdx = hoveredIdx !== null && hoveredIdx < slotCount ? hoveredIdx : null;
    const activePoint = activeIdx !== null ? activeData[activeIdx] : null;
    const prevPoint = activeIdx !== null && activeIdx > 0 ? activeData[activeIdx - 1] : null;
    // Clamp tooltip in SVG coordinate units so edges never clip on either compact or wide 90D canvases.
    const tooltipPadUnits = 92;
    const clampedXUnits = activeIdx !== null
      ? Math.max(tooltipPadUnits, Math.min(svgWidth - tooltipPadUnits, getX(activeIdx)))
      : svgWidth / 2;
    const clampedTooltipLeft = (clampedXUnits / svgWidth) * 100;
    const uniqueDelta = activePoint && prevPoint
      ? computeDeltaPercent(activePoint.uniqueVisitors, prevPoint.uniqueVisitors)
      : null;

    bodyContent = (
      <div className={styles.chartStage} onClick={() => setHoveredIdx(null)}>
        <div
          ref={scrollContainerRef}
          className={clsx(styles.chartScroll, canScrollHorizontally && styles.chartScrollable)}
        >
          <div
            className={styles.chartCanvas}
            style={{ minWidth: `${minCanvasPx}px` }}
          >
            {activePoint && activeIdx !== null && (
              <div
                className={styles.floatingTooltip}
                style={{ left: `${clampedTooltipLeft.toFixed(2)}%` }}
                role="status"
                aria-live="polite"
              >
                <div className={styles.tooltipDate}>
                  {activePoint.fullLabel}
                  {activePoint.days !== undefined && (
                    <span className={styles.tooltipSubDays}>{activePoint.days}d</span>
                  )}
                </div>
                <div className={styles.tooltipRows}>
                  {showUniques && (
                    <div className={styles.tooltipRow}>
                      <span className={clsx(styles.legendSwatch, styles.legendSwatchUnique)} aria-hidden="true" />
                      <span className={styles.tooltipLabel}>Uniques</span>
                      <strong className={styles.tooltipVal}>
                        {activePoint.uniqueVisitors.toLocaleString()}
                      </strong>
                      {uniqueDelta && (
                        <span className={styles.tooltipDelta}>{uniqueDelta}</span>
                      )}
                    </div>
                  )}
                  {showPageviews && (
                    <div className={styles.tooltipRow}>
                      <span className={clsx(styles.legendSwatch, styles.legendSwatchViews)} aria-hidden="true" />
                      <span className={styles.tooltipLabel}>Pageviews</span>
                      <strong className={styles.tooltipVal}>
                        {activePoint.pageviews.toLocaleString()}
                      </strong>
                    </div>
                  )}
                </div>
              </div>
            )}

            <svg
              viewBox={`0 0 ${svgWidth} ${CHART_HEIGHT}`}
              className={styles.trafficSvg}
              role="img"
              aria-label="Website traffic chart in IST (UTC+5:30)"
              onMouseLeave={() => setHoveredIdx(null)}
            >
              <defs>
                <linearGradient id="statsUniqueGradient" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--stats-accent)" stopOpacity="0.2" />
                  <stop offset="100%" stopColor="var(--stats-accent)" stopOpacity="0.01" />
                </linearGradient>
              </defs>

              {yTicks.map((tick) => {
                const y = getY(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={svgWidth - PAD_RIGHT}
                      y2={y}
                      className={clsx(styles.gridLine, tick === 0 && styles.gridLineBase)}
                    />
                    <text
                      x={PAD_LEFT - 10}
                      y={y + 4}
                      textAnchor="end"
                      className={styles.axisLabel}
                    >
                      {formatCompactCount(tick)}
                    </text>
                  </g>
                );
              })}

              {showUniques && uniqueAreaPath && (
                <path d={uniqueAreaPath} fill="url(#statsUniqueGradient)" />
              )}

              {activeIdx !== null && (
                <line
                  x1={getX(activeIdx)}
                  y1={PAD_TOP}
                  x2={getX(activeIdx)}
                  y2={baselineY}
                  className={styles.crosshairLine}
                />
              )}

              {showPageviews &&
                activeData.map((point, index) => {
                  const x = getX(index);
                  const barY = getY(point.pageviews);
                  const barHeight = Math.max(2, baselineY - barY);
                  const isActive = index === activeIdx;

                  return (
                    <rect
                      key={`bar-${point.key}`}
                      x={x - barWidth / 2}
                      y={barY}
                      width={barWidth}
                      height={barHeight}
                      rx={3}
                      className={clsx(styles.viewsBar, isActive && styles.viewsBarActive)}
                    />
                  );
                })}

              {showUniques && slotCount > 1 && (
                <path
                  d={uniqueCurvePath}
                  fill="none"
                  className={styles.uniqueLine}
                />
              )}

              {activeData.map((point, index) => {
                const x = getX(index);
                const y = getY(point.uniqueVisitors);
                const isActive = index === activeIdx;
                const isLatest = index === slotCount - 1;
                const hitWidth = slotCount > 1 ? Math.max(16, stepX) : Math.max(48, plotWidth * 0.4);

                return (
                  <g key={`pt-${point.key}`}>
                    {showUniques && (
                      <circle
                        cx={x}
                        cy={y}
                        r={isActive ? 5 : isLatest ? 3.5 : 2.5}
                        className={clsx(
                          styles.uniqueDot,
                          (isActive || isLatest) && styles.uniqueDotActive,
                        )}
                      />
                    )}
                    <rect
                      x={x - hitWidth / 2}
                      y={PAD_TOP}
                      width={hitWidth}
                      height={PLOT_HEIGHT}
                      fill="transparent"
                      className={styles.hitColumn}
                      tabIndex={0}
                      role="button"
                      aria-label={`${point.fullLabel}: ${point.uniqueVisitors.toLocaleString()} unique visitors, ${point.pageviews.toLocaleString()} pageviews`}
                      onPointerEnter={(event) => {
                        if (event.pointerType !== 'touch') setHoveredIdx(index);
                      }}
                      onClick={(event) => {
                        event.stopPropagation();
                        setHoveredIdx(index);
                      }}
                      onFocus={() => setHoveredIdx(index)}
                      onBlur={() => setHoveredIdx(null)}
                    />
                  </g>
                );
              })}

              {xTickIndices.map((tickIdx) => {
                const point = activeData[tickIdx];
                if (!point) return null;
                const x = getX(tickIdx);
                const anchor = slotCount === 1 || insetX >= 28
                  ? 'middle'
                  : tickIdx === 0
                    ? 'start'
                    : tickIdx === slotCount - 1
                      ? 'end'
                      : 'middle';
                return (
                  <text
                    key={`x-${point.key}`}
                    x={x}
                    y={CHART_HEIGHT - 6}
                    textAnchor={anchor}
                    className={styles.axisLabel}
                  >
                    {point.shortLabel}
                  </text>
                );
              })}
            </svg>
          </div>
        </div>

        {chartMetaSummary && (
          <div className={styles.chartFooter}>
            <span>
              Peak <strong>{formatCompactCount(chartMetaSummary.peakValue)}</strong> {chartMetaSummary.peakMetric} ({chartMetaSummary.peakLabel})
            </span>
            <span className={styles.footerDot} aria-hidden="true">·</span>
            <span>
              Avg <strong>{formatCompactCount(chartMetaSummary.avgUniques)}</strong> uniques/{chartMetaSummary.unitLabel}
            </span>
            {canScrollHorizontally && (
              <>
                <span className={styles.footerDot} aria-hidden="true">·</span>
                <span>Scroll chart horizontally to browse earlier dates</span>
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={styles.panelCard}>
      <div className={styles.chartToolbar}>
        <div className={styles.chartLegend} role="group" aria-label="Toggle chart series">
          <button
            type="button"
            className={clsx(styles.legendButton, !showUniques && styles.legendButtonMuted)}
            aria-pressed={showUniques}
            onClick={() => toggleSeries('uniques')}
            title="Toggle Unique Visitors curve (click alone to auto-scale)"
          >
            <span className={clsx(styles.legendSwatch, styles.legendSwatchUnique)} aria-hidden="true" />
            Unique Visitors
          </button>
          <button
            type="button"
            className={clsx(styles.legendButton, !showPageviews && styles.legendButtonMuted)}
            aria-pressed={showPageviews}
            onClick={() => toggleSeries('pageviews')}
            title="Toggle Pageviews bars"
          >
            <span className={clsx(styles.legendSwatch, styles.legendSwatchViews)} aria-hidden="true" />
            Pageviews
          </button>
        </div>

        <div className={styles.rangeControls}>
          {range === 'monthly' && availableYears.length > 1 && (
            <div className={styles.segmentedGroup} role="group" aria-label="Filter year">
              <button
                type="button"
                className={clsx(styles.segmentBtn, selectedYear === 'all' && styles.segmentBtnActive)}
                aria-pressed={selectedYear === 'all'}
                onClick={() => setSelectedYear('all')}
              >
                All
              </button>
              {availableYears.map((year) => (
                <button
                  key={year}
                  type="button"
                  className={clsx(styles.segmentBtn, selectedYear === year && styles.segmentBtnActive)}
                  aria-pressed={selectedYear === year}
                  onClick={() => setSelectedYear(year)}
                >
                  {year}
                </button>
              ))}
            </div>
          )}

          <div className={styles.segmentedGroup} role="group" aria-label="Select chart range">
            {RANGE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={clsx(styles.segmentBtn, range === option.id && styles.segmentBtnActive)}
                aria-pressed={range === option.id}
                onClick={() => setRange(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {bodyContent}
    </div>
  );
}

export default function StatsPage(): React.JSX.Element {
  const telemetry = useSiteTelemetry();
  const summary = telemetry.summary;
  const topPages = summary ? summary.topPages.slice(0, 10) : [];
  const topSections = summary ? summary.topSections.slice(0, 10) : [];
  const maxPageViews = Math.max(1, ...topPages.map((entry) => entry.views));
  const sumTopPages = topPages.reduce((acc, entry) => acc + entry.views, 0);
  const maxSectionViews = Math.max(1, ...topSections.map((entry) => entry.views));

  const uniqueSubLabel = summary?.trackingSince
    ? `Since ${formatShortTrackingDate(summary.trackingSince)}`
    : !telemetry.configured
      ? 'Configure STATS_ENDPOINT to enable'
      : telemetry.error
        ? 'Worker offline or unreachable'
        : 'Syncing visitor count';

  const pagesPerVisitor = summary && summary.totalUniqueVisitors > 0
    ? (summary.totalPageviews / summary.totalUniqueVisitors).toFixed(1)
    : null;

  const pageviewsSubLabel = pagesPerVisitor
    ? `${pagesPerVisitor} pages per visitor`
    : 'All-time views';

  return (
    <Layout
      title="Site Stats"
      description="Website visit counts and top pages in IST (UTC+5:30) for Nothing Archive."
    >
      <main className={clsx('container', styles.statsMain)}>
        <header className={styles.pageHeader}>
          <div className={styles.headerTopRow}>
            <h1 className={styles.pageTitle}>Site Stats</h1>
            {summary?.generatedAt && (
              <span className={styles.updatedNote} suppressHydrationWarning>
                Updated {getTimeLag(summary.generatedAt)} ago
              </span>
            )}
          </div>
        </header>

        <section className={styles.kpiGrid} aria-label="Website traffic summary">
          <article className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Unique Visitors</span>
            <strong
              className={styles.kpiValue}
              title={summary ? summary.totalUniqueVisitors.toLocaleString() : undefined}
              suppressHydrationWarning
            >
              {summary ? formatCompactCount(summary.totalUniqueVisitors) : '—'}
            </strong>
            <span className={styles.kpiSub}>{uniqueSubLabel}</span>
          </article>

          <article className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Pageviews</span>
            <strong
              className={styles.kpiValue}
              title={summary ? summary.totalPageviews.toLocaleString() : undefined}
              suppressHydrationWarning
            >
              {summary ? formatCompactCount(summary.totalPageviews) : '—'}
            </strong>
            <span className={styles.kpiSub} suppressHydrationWarning>
              {pageviewsSubLabel}
            </span>
          </article>

          <article className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Today (IST)</span>
            <strong
              className={styles.kpiValue}
              title={summary ? summary.last24hUniqueVisitors.toLocaleString() : undefined}
              suppressHydrationWarning
            >
              {summary ? formatCompactCount(summary.last24hUniqueVisitors) : '—'}
            </strong>
            <span className={styles.kpiSub}>Unique visitors · UTC+5:30</span>
          </article>
        </section>

        <section id="traffic" className={styles.sectionBlock} aria-label="Traffic trend and top pages">
          <TrafficChart
            dailySeries={summary ? summary.dailySeries : []}
            monthlySeries={summary?.monthlySeries ? summary.monthlySeries : []}
            configured={telemetry.configured}
            loading={telemetry.loading}
            error={telemetry.error}
          />

          <div className={styles.twoColGrid}>
            <div className={styles.panelCard}>
              <div className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>Top Pages (30d)</h2>
                <span className={styles.cardMeta}>{topPages.length} routes</span>
              </div>
              {topPages.length === 0 ? (
                <p className={styles.emptyListText}>
                  {telemetry.configured
                    ? 'No page traffic recorded for this window yet.'
                    : 'Connect STATS_ENDPOINT to track top routes.'}
                </p>
              ) : (
                <ul className={styles.rankList}>
                  {topPages.map((entry) => {
                    const widthPct = Math.max(4, Math.round((entry.views / maxPageViews) * 100));
                    const sharePct = sumTopPages > 0 ? Math.round((entry.views / sumTopPages) * 100) : 0;
                    return (
                      <li key={entry.path} className={styles.rankItem}>
                        <Link to={entry.path} className={styles.rankLink}>
                          <div className={styles.rankRowTop}>
                            <span className={styles.rankPath} title={entry.path}>
                              {entry.path}
                            </span>
                            <span className={styles.rankMetrics}>
                              {sharePct > 0 && (
                                <span className={styles.rankShare}>{sharePct}%</span>
                              )}
                              <span className={styles.rankCount} title={entry.views.toLocaleString()}>
                                {formatCompactCount(entry.views)}
                              </span>
                            </span>
                          </div>
                          <div className={styles.rankTrack} aria-hidden="true">
                            <div className={styles.rankFill} style={{ width: `${widthPct}%` }} />
                          </div>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className={styles.panelCard}>
              <div className={styles.cardHeader}>
                <h2 className={styles.cardTitle}>Top Hotlinked Subsections (30d)</h2>
                <span className={styles.cardMeta}>{topSections.length} anchors</span>
              </div>
              {topSections.length === 0 ? (
                <p className={styles.emptyListText}>
                  {telemetry.configured
                    ? 'Verified #anchor visits such as /docs/firmware#pong appear here automatically.'
                    : 'Connect STATS_ENDPOINT to track verified #anchor subsections.'}
                </p>
              ) : (
                <ul className={styles.rankList}>
                  {topSections.map((entry) => {
                    const key = `${entry.path}#${entry.section}`;
                    const widthPct = Math.max(4, Math.round((entry.views / maxSectionViews) * 100));
                    return (
                      <li key={key} className={styles.rankItem}>
                        <Link to={key} className={styles.rankLink}>
                          <div className={styles.rankRowTop}>
                            <span className={styles.rankPath} title={key}>
                              {entry.path}
                              <span className={styles.rankAnchor}>#{entry.section}</span>
                            </span>
                            <span className={styles.rankCount} title={entry.views.toLocaleString()}>
                              {formatCompactCount(entry.views)}
                            </span>
                          </div>
                          <div className={styles.rankTrack} aria-hidden="true">
                            <div className={clsx(styles.rankFill, styles.rankFillAccent)} style={{ width: `${widthPct}%` }} />
                          </div>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          <div className={styles.guideBlock}>
            <h2 className={styles.guideTitle}>How visits are counted</h2>
            <div className={styles.guideGrid}>
              <article className={styles.guideCard}>
                <h3 className={styles.guideCardTitle}>Unique visitors</h3>
                <p className={styles.guideCardText}>
                  Your browser counts once per day in IST (UTC+5:30).
                  Page reloads do not add another visit.
                  If two people use different devices on the same Wi-Fi, each device counts on its own.
                </p>
              </article>

              <article className={styles.guideCard}>
                <h3 className={styles.guideCardTitle}>Pageviews and links</h3>
                <p className={styles.guideCardText}>
                  Each page or section you open counts once per session.
                  A repeat visit to the same page counts again after 30 minutes.
                  Only real sections on a page appear under top subsections.
                </p>
              </article>

              <article className={styles.guideCard}>
                <h3 className={styles.guideCardTitle}>Privacy</h3>
                <p className={styles.guideCardText}>
                  This site uses no cookies and stores no IP addresses.
                  Daily visitor IDs expire after 3 days, so only daily totals remain.
                  Totals refresh every few minutes.
                  GitHub repo hits stay on{' '}
                  <a
                    href="https://hitscounter.dev/history?url=https://github.com/spike0en/nothing_archive"
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.inlineLink}
                  >
                    hitscounter.dev
                  </a>{' '}
                  (since Nov 11, 2025).
                </p>
              </article>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
