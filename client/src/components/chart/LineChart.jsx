/**
 * =============================================================================
 * components/chart/LineChart.jsx — Small time-series line chart (plain SVG)
 * =============================================================================
 * Options:
 *   max      fixed top of the y-axis (e.g. 100 for percentages); default =
 *            a "nice" number above the highest value
 *   format   (value) → text, for axis labels + tooltip (e.g. bytes/s → "1.2 MB/s")
 * =============================================================================
 *   <LineChart
 *     points={[{ t: 1760000000000, rssMb: 120, heapUsedMb: 60 }, …]}
 *     series={[{ key: 'rssMb', label: 'Total (RSS)' }, { key: 'heapUsedMb', label: 'JS heap' }]}
 *     unit="MB"
 *     refLine={{ value: 400, label: 'PM2 restart' }}
 *     withDates   // optional: label points with the day too (multi-day ranges)
 *   />
 *
 * No chart library (the app has none): one y-axis starting at 0, 2px lines,
 * a light area under a single series, recessive grid, time labels along the
 * bottom. Hovering shows a crosshair + tooltip with every series' value at
 * that moment. A legend appears when there are 2+ series (colour is never
 * the only way to tell them apart — the tooltip names them too).
 * Series colours come from CSS variables --series-1…3 (SystemPage.module.css,
 * with their own dark-mode steps). Missing values (null) leave a gap.
 * =============================================================================
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import styles from './LineChart.module.css';

const PAD = { top: 10, right: 12, bottom: 22, left: 44 };

/** Round a maximum up to a "nice" number so the grid lines read well. */
function niceMax(v) {
  if (!(v > 0)) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

const timeLabel = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmt = (v) => (v == null ? '—' : v >= 100 ? Math.round(v).toLocaleString() : String(Math.round(v * 10) / 10));

export default function LineChart({ points, series, unit = '', refLine, height = 150, emptyText = 'Collecting data…', withDates = false, max: fixedMax, format }) {
  const fmtV = format || ((v) => `${fmt(v)}${unit ? ` ${unit}` : ''}`);
  const fmtAxis = format || fmt;
  // Multi-day views (e.g. Security events → 7 days) need the day in the labels.
  const axisLabel = withDates ? (t) => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric' }) : timeLabel;
  const tipLabel = (t) =>
    withDates
      ? new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
      : new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const wrapRef = useRef(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState(null); // index into points

  // Follow the card's width (the page is responsive).
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const geo = useMemo(() => {
    if (!width || points.length < 2) return null;
    const innerW = Math.max(10, width - PAD.left - PAD.right);
    const innerH = height - PAD.top - PAD.bottom;
    const t0 = points[0].t;
    const t1 = points[points.length - 1].t;
    let max = 0;
    for (const p of points) for (const s of series) if (p[s.key] != null && p[s.key] > max) max = p[s.key];
    if (refLine && refLine.value > max) max = refLine.value;
    const yMax = fixedMax || niceMax(max * 1.1);
    const x = (t) => PAD.left + ((t - t0) / Math.max(1, t1 - t0)) * innerW;
    const y = (v) => PAD.top + innerH - (v / yMax) * innerH;

    // One path per series; a null value starts a new segment (gap).
    const paths = series.map((s) => {
      let d = '';
      let open = false;
      for (const p of points) {
        const v = p[s.key];
        if (v == null) {
          open = false;
          continue;
        }
        d += `${open ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(v).toFixed(1)}`;
        open = true;
      }
      return d;
    });
    // Light area under a lone series (shows "volume" at a glance).
    let area = null;
    if (series.length === 1) {
      const pts = points.filter((p) => p[series[0].key] != null);
      if (pts.length > 1) {
        area = `M${x(pts[0].t)},${y(0)}${pts.map((p) => `L${x(p.t).toFixed(1)},${y(p[series[0].key]).toFixed(1)}`).join('')}L${x(pts[pts.length - 1].t)},${y(0)}Z`;
      }
    }
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
    // Time labels: first, middle, last (fewer on narrow cards). De-duplicated:
    // with only 2 points "middle" IS the first point, and drawing it twice
    // (once centred on the left edge) overlapped the first label and the
    // y-axis numbers (e.g. a chart with only 2 days of history).
    const tIdx = [...new Set(width < 360 ? [0, points.length - 1] : [0, Math.floor((points.length - 1) / 2), points.length - 1])];
    return { innerW, innerH, x, y, yMax, paths, area, ticks, tIdx };
  }, [width, height, points, series, refLine, fixedMax]);

  function onMove(e) {
    if (!geo) return;
    // Measure from the SVG's own left edge — geo.x() includes PAD.left. (The
    // hit rect starts at PAD.left, so measuring from IT put the pointer
    // PAD.left too far left: every chart showed the point before the one
    // under the mouse.)
    const rect = (e.currentTarget.ownerSVGElement || e.currentTarget).getBoundingClientRect();
    const px = e.clientX - rect.left;
    // Nearest point by time position.
    let best = 0;
    let bestD = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(geo.x(p.t) - px);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best);
  }

  const hp = hover != null ? points[hover] : null;
  const latest = points[points.length - 1];

  return (
    <div className={styles.chart}>
      {series.length > 1 && (
        <div className={styles.legend}>
          {series.map((s, i) => (
            <span key={s.key} className={styles.legendItem}>
              <span className={styles.legendSwatch} style={{ background: `var(--series-${i + 1})` }} />
              {s.label}
            </span>
          ))}
          {refLine && (
            <span className={styles.legendItem}>
              <span className={styles.legendDash} />
              {refLine.label}
            </span>
          )}
        </div>
      )}
      <div
        ref={wrapRef}
        className={styles.plot}
        style={{ height }}
        role="img"
        aria-label={
          latest
            ? `Latest: ${series.map((s) => `${s.label} ${fmtV(latest[s.key])}`).join(', ')}`
            : emptyText
        }
      >
        {!geo ? (
          <div className={styles.chartEmpty}>{emptyText}</div>
        ) : (
          <>
            <svg width={width} height={height} className={styles.svg}>
              {/* Grid + y labels */}
              {geo.ticks.map((v) => (
                <g key={v}>
                  <line x1={PAD.left} x2={PAD.left + geo.innerW} y1={geo.y(v)} y2={geo.y(v)} className={styles.grid} />
                  <text x={PAD.left - 6} y={geo.y(v)} className={styles.axisText} textAnchor="end" dominantBaseline="middle">
                    {fmtAxis(v)}
                  </text>
                </g>
              ))}
              {/* Time labels */}
              {geo.tIdx.map((i, n) => (
                <text
                  key={i}
                  x={geo.x(points[i].t)}
                  y={height - 6}
                  className={styles.axisText}
                  textAnchor={n === 0 ? 'start' : n === geo.tIdx.length - 1 ? 'end' : 'middle'}
                >
                  {axisLabel(points[i].t)}
                </text>
              ))}
              {/* Reference line (e.g. PM2's memory restart limit) */}
              {refLine && refLine.value <= geo.yMax && (
                <>
                  <line x1={PAD.left} x2={PAD.left + geo.innerW} y1={geo.y(refLine.value)} y2={geo.y(refLine.value)} className={styles.refLine} />
                  {series.length === 1 && (
                    <text x={PAD.left + geo.innerW} y={geo.y(refLine.value) - 4} className={styles.axisText} textAnchor="end">
                      {refLine.label}
                    </text>
                  )}
                </>
              )}
              {geo.area && <path d={geo.area} className={styles.area} />}
              {geo.paths.map((d, i) => (
                <path key={series[i].key} d={d} className={styles.line} style={{ stroke: `var(--series-${i + 1})` }} />
              ))}
              {/* Hover crosshair + dots */}
              {hp && (
                <g>
                  <line x1={geo.x(hp.t)} x2={geo.x(hp.t)} y1={PAD.top} y2={PAD.top + geo.innerH} className={styles.crosshair} />
                  {series.map((s, i) =>
                    hp[s.key] == null ? null : (
                      <circle key={s.key} cx={geo.x(hp.t)} cy={geo.y(hp[s.key])} r={4} className={styles.dot} style={{ fill: `var(--series-${i + 1})` }} />
                    )
                  )}
                </g>
              )}
              {/* Hit area (bigger than the lines) */}
              <rect
                x={PAD.left}
                y={0}
                width={geo.innerW}
                height={height}
                fill="transparent"
                onPointerMove={onMove}
                onPointerLeave={() => setHover(null)}
              />
            </svg>
            {hp && (
              <div
                className={styles.tooltip}
                style={{
                  left: Math.min(Math.max(geo.x(hp.t), 70), width - 70),
                }}
              >
                <div className={styles.tooltipTime}>{tipLabel(hp.t)}</div>
                {series.map((s, i) => (
                  <div key={s.key} className={styles.tooltipRow}>
                    <span className={styles.legendSwatch} style={{ background: `var(--series-${i + 1})` }} />
                    <span>{s.label}</span>
                    <strong>{fmtV(hp[s.key])}</strong>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
