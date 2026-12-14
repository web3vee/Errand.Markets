'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';

type Day = { day: string; posted: number; filled: number };
type Labels = { title: string; posted: string; filled: string; fillRate: string; day: string; showTable: string; empty: string };

const PAD = { top: 16, right: 72, bottom: 28, left: 36 };

/** 0, then a round step so there are 3–5 gridlines. */
function ticks(max: number): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((s) => s * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(Math.round(v));
  if (out[out.length - 1]! < max) out.push(out[out.length - 1]! + Math.round(step));
  return out;
}

/**
 * Errands posted vs filled per day (docs/architecture/16). Emphasis form: filled in the accent, posted
 * as grey context. Crosshair + tooltip on hover or arrow keys, a legend, end labels and a table view.
 */
export function FillChart({ data, locale, labels }: { data: Day[]; locale: string; labels: Labels }) {
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  // Draw at the real width (not a scaled drawing), so text and marks keep their size on a phone.
  const [W, setW] = useState(720);
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => { if (e) setW(Math.max(280, Math.round(e.contentRect.width))); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 480 ? 200 : 240;
  const id = useId();
  const dayFmt = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }), [locale]);
  const longFmt = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }), [locale]);
  const pct = useMemo(() => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }), [locale]);
  const num = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const asDate = (d: string) => new Date(`${d}T00:00:00Z`);

  const total = data.reduce((s, d) => s + d.posted, 0);
  const yTicks = ticks(Math.max(...data.map((d) => d.posted), 0));
  const yMax = yTicks[yTicks.length - 1]!;
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (data.length <= 1 ? iw / 2 : (i / (data.length - 1)) * iw);
  const y = (v: number) => PAD.top + ih - (v / yMax) * ih;
  const path = (k: 'posted' | 'filled') => data.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[k]).toFixed(1)}`).join('');

  // End labels: name each line where it ends, nudged apart when they would touch.
  const last = data[data.length - 1];
  let endPosted = last ? y(last.posted) : 0;
  let endFilled = last ? y(last.filled) : 0;
  if (Math.abs(endPosted - endFilled) < 14) {
    const mid = (endPosted + endFilled) / 2;
    endPosted = mid - 7;
    endFilled = mid + 7;
  }

  const xLabels = data.length ? [...new Set([0, Math.floor((data.length - 1) / 2), data.length - 1])] : [];

  function pick(clientX: number) {
    const svg = svgRef.current;
    if (!svg || !data.length) return;
    const r = svg.getBoundingClientRect();
    const vx = ((clientX - r.left) / r.width) * W;
    const i = data.length <= 1 ? 0 : Math.round(((vx - PAD.left) / iw) * (data.length - 1));
    setHover(Math.max(0, Math.min(data.length - 1, i)));
  }

  const h = hover !== null ? data[hover] : null;
  const tipLeftPct = hover !== null ? (x(hover) / W) * 100 : 0;

  return (
    <figure className="m-0" aria-labelledby={`${id}-t`}>
      <figcaption className="flex flex-wrap items-baseline justify-between gap-3">
        <span id={`${id}-t`} className="text-h3 text-ink">{labels.title}</span>
        <span className="flex items-center gap-4 text-small text-ink-2" aria-hidden="true">
          <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4 rounded-full" style={{ background: 'var(--chart-emphasis)' }} />{labels.filled}</span>
          <span className="flex items-center gap-1.5"><span className="inline-block h-0.5 w-4 rounded-full" style={{ background: 'var(--chart-context)' }} />{labels.posted}</span>
        </span>
      </figcaption>
      {total === 0 ? <p className="mt-4 text-small text-ink-2">{labels.empty}</p> : (
        <div ref={boxRef} className="relative mt-3">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            className="block h-auto w-full touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-focus"
            role="img"
            aria-label={labels.title}
            tabIndex={0}
            onPointerMove={(e) => pick(e.clientX)}
            onPointerDown={(e) => pick(e.clientX)}
            onPointerLeave={() => setHover(null)}
            onBlur={() => setHover(null)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                setHover((p) => Math.max(0, Math.min(data.length - 1, (p ?? (e.key === 'ArrowRight' ? -1 : data.length)) + (e.key === 'ArrowRight' ? 1 : -1))));
              } else if (e.key === 'Escape') setHover(null);
            }}
          >
            {yTicks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} stroke="var(--line)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                <text x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--ink-3)" className="tabular-nums">{num.format(t)}</text>
              </g>
            ))}
            {xLabels.map((i) => (
              <text key={i} x={x(i)} y={H - 8} textAnchor={i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle'} fontSize={11} fill="var(--ink-3)">{dayFmt.format(asDate(data[i]!.day))}</text>
            ))}
            <path d={path('posted')} fill="none" stroke="var(--chart-context)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            <path d={path('filled')} fill="none" stroke="var(--chart-emphasis)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            {last && (
              <>
                <text x={x(data.length - 1) + 8} y={endFilled} dy="0.32em" fontSize={12} fill="var(--ink)" fontWeight={600}>{labels.filled}</text>
                <text x={x(data.length - 1) + 8} y={endPosted} dy="0.32em" fontSize={12} fill="var(--ink-2)">{labels.posted}</text>
              </>
            )}
            {h && hover !== null && (
              <g pointerEvents="none">
                <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + ih} stroke="var(--line-strong)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                <circle cx={x(hover)} cy={y(h.posted)} r={4} fill="var(--chart-context)" stroke="var(--surface)" strokeWidth={2} />
                <circle cx={x(hover)} cy={y(h.filled)} r={4} fill="var(--chart-emphasis)" stroke="var(--surface)" strokeWidth={2} />
              </g>
            )}
          </svg>
          {h && (
            <div
              role="status"
              className="pointer-events-none absolute top-0 z-10 min-w-40 rounded-md border border-line bg-surface px-3 py-2 text-small shadow-sm"
              style={{ left: `${tipLeftPct}%`, transform: `translateX(${tipLeftPct > 50 ? 'calc(-100% - 12px)' : '12px'})` }}
            >
              <p className="font-medium text-ink">{longFmt.format(asDate(h.day))}</p>
              <p className="mt-1 flex items-center justify-between gap-4 text-ink-2">
                <span className="flex items-center gap-1.5"><span className="inline-block size-2 rounded-full" style={{ background: 'var(--chart-emphasis)' }} />{labels.filled}</span>
                <span className="tabular-nums text-ink">{num.format(h.filled)}</span>
              </p>
              <p className="flex items-center justify-between gap-4 text-ink-2">
                <span className="flex items-center gap-1.5"><span className="inline-block size-2 rounded-full" style={{ background: 'var(--chart-context)' }} />{labels.posted}</span>
                <span className="tabular-nums text-ink">{num.format(h.posted)}</span>
              </p>
              <p className="flex items-center justify-between gap-4 text-ink-2">
                <span>{labels.fillRate}</span>
                <span className="tabular-nums text-ink">{h.posted ? pct.format(h.filled / h.posted) : '—'}</span>
              </p>
            </div>
          )}
        </div>
      )}
      <details className="mt-3 text-small">
        <summary className="text-ink-2 underline underline-offset-4 hover:text-ink">{labels.showTable}</summary>
        <div className="mt-2 max-h-72 overflow-auto">
          <table className="w-full border-collapse text-left">
            <thead className="text-ink-3">
              <tr className="border-b border-line">
                <th scope="col" className="py-1.5 pr-3 font-medium">{labels.day}</th>
                <th scope="col" className="py-1.5 pr-3 text-right font-medium">{labels.posted}</th>
                <th scope="col" className="py-1.5 pr-3 text-right font-medium">{labels.filled}</th>
                <th scope="col" className="py-1.5 text-right font-medium">{labels.fillRate}</th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-ink">
              {data.map((d) => (
                <tr key={d.day} className="border-b border-line">
                  <th scope="row" className="py-1.5 pr-3 font-normal">{longFmt.format(asDate(d.day))}</th>
                  <td className="py-1.5 pr-3 text-right">{num.format(d.posted)}</td>
                  <td className="py-1.5 pr-3 text-right">{num.format(d.filled)}</td>
                  <td className="py-1.5 text-right">{d.posted ? pct.format(d.filled / d.posted) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
