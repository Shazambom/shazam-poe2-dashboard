import { memo, useEffect, useId, useMemo, useState } from 'react'
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import { api, fmt } from '../lib/api.js'
import { rangeLabel } from '../lib/horizonStore.js'
import { ignoredError } from '../lib/ignoredError.js'
import {
  STASH_HISTORY_RANGES,
  axisNumber,
  axisTime,
  chartPoints,
  deltaTone,
  formatSigned,
  intervalLabel,
  shortTime,
  toneColor,
  unitIndex,
} from '../lib/stashHistory.js'
import { wealthNumber } from '../lib/wealth.js'
import { chart, color } from '../theme.js'
import ChartTooltip from './ChartTooltip.jsx'
import Cur from './Cur.jsx'
import Seg from './Seg.jsx'

const AXIS = { fill: chart.axis, fontSize: 11 }
const GRID = chart.grid
const CURSOR = { stroke: chart.cursor, strokeWidth: 1, strokeDasharray: '3 3', strokeOpacity: 0.5 }
const RANGE_OPTIONS = STASH_HISTORY_RANGES.map(([label, h]) => [h, label])

// Per-segment gradient stops in theme tokens (gain when rising, loss when falling, muted when flat).
// Returns null when the whole line shares one color or has zero vertical span (objectBoundingBox safety).
function lineGradientStops(points, ySpan) {
  if (points.length < 2 || ySpan <= 0) return null
  const t0 = points[0].t
  const tSpan = points[points.length - 1].t - t0
  if (tSpan <= 0) return null
  const segs = []
  const colors = new Set()
  for (let i = 1; i < points.length; i++) {
    const c = toneColor(points[i].v - points[i - 1].v)
    colors.add(c)
    segs.push({
      id: `${points[i - 1].id}-${points[i].id}`,
      a: ((points[i - 1].t - t0) / tSpan) * 100,
      b: ((points[i].t - t0) / tSpan) * 100,
      c,
    })
  }
  if (colors.size <= 1) return null
  const stops = []
  for (const s of segs) {
    stops.push({ key: `${s.id}-a`, offset: `${s.a.toFixed(2)}%`, color: s.c })
    stops.push({ key: `${s.id}-b`, offset: `${s.b.toFixed(2)}%`, color: s.c })
  }
  return stops
}

function rowTitle(r, uIdx, unitLabel) {
  const parts = [`Qty: ${fmt.n(r.from_qty, 0)} → ${fmt.n(r.to_qty, 0)}`]
  const fp = Array.isArray(r.from_px) ? r.from_px[uIdx] : null
  const tp = Array.isArray(r.to_px) ? r.to_px[uIdx] : null
  if (fp != null && tp != null && Math.abs(fp - tp) > 1e-9) {
    parts.push(`Price: ${fmt.rate(fp)} → ${fmt.rate(tp)} ${unitLabel}`)
  } else if (fp == null && tp != null) {
    parts.push(`Price: unpriced → ${fmt.rate(tp)} ${unitLabel}`)
  } else if (fp != null && tp == null) {
    parts.push(`Price: ${fmt.rate(fp)} ${unitLabel} → unpriced`)
  }
  return parts.join(' · ')
}

function StashTrendPanel({ rawPoints, unit, unitName, hours, onChangeHours }) {
  const uid = useId()
  const gradId = `st-line-${uid.replace(/:/g, '')}`
  const [selectedId, setSelectedId] = useState(null)
  const [diffByKey, setDiffByKey] = useState(() => ({}))
  const points = useMemo(() => chartPoints(rawPoints, unit), [rawPoints, unit])

  // `selectedId === null` compares the full selected time period (first -> latest snapshot).
  // Stepping with `<` or clicking a chart point drills into a single sync step.
  const selectedIdx = useMemo(() => {
    if (points.length < 2 || selectedId == null) return -1
    const idx = points.findIndex(p => p.id === selectedId)
    return idx >= 1 ? idx : -1
  }, [points, selectedId])

  const inStepMode = selectedIdx >= 1
  const prevPt = points.length >= 2 ? (inStepMode ? points[selectedIdx - 1] : points[0]) : null
  const selPt = points.length >= 2 ? (inStepMode ? points[selectedIdx] : points[points.length - 1]) : null
  const fromId = prevPt?.id ?? null
  const toId = selPt?.id ?? null
  const diffKey = fromId != null && toId != null ? `${fromId}:${toId}` : null
  const entry = diffKey ? diffByKey[diffKey] : undefined
  const diff = entry?.data ?? null
  const diffError = Boolean(entry?.error)
  const loading = Boolean(diffKey && entry === undefined)
  const uIdx = unitIndex(unit)
  const unitLabel = unitName || unit

  useEffect(() => {
    if (!diffKey || fromId == null || toId == null || entry !== undefined) return
    let live = true
    api.stashHistoryDiff(fromId, toId)
      .then(d => {
        if (!live) return
        setDiffByKey(prev => {
          const next = { ...prev, [diffKey]: { data: d, error: false } }
          const keys = Object.keys(next)
          if (keys.length > 40) delete next[keys[0]]
          return next
        })
      })
      .catch(() => {
        ignoredError('load stash history diff')
        if (!live) return
        setDiffByKey(prev => ({ ...prev, [diffKey]: { data: null, error: true } }))
      })
    return () => { live = false }
  }, [diffKey, fromId, toId, entry])

  const handleRangeChange = (nextHours) => {
    setSelectedId(null)
    onChangeHours(nextHours)
  }

  const step = (dir) => {
    if (points.length < 2) return
    if (!inStepMode) {
      if (dir < 0 && points.length > 2) setSelectedId(points[points.length - 1].id)
      return
    }
    const next = selectedIdx + dir
    if (next >= points.length) {
      setSelectedId(null)
    } else if (next >= 1) {
      setSelectedId(points[next].id)
    }
  }

  const onChartClick = (state) => {
    const raw = state?.activeTooltipIndex
    if (raw == null || (typeof raw === 'string' && !raw.trim())) return
    const idx = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isInteger(idx) || idx < 0 || idx >= points.length) return
    const targetIdx = idx === 0 && points.length >= 2 ? 1 : idx
    if (targetIdx >= 1) setSelectedId(points[targetIdx].id)
  }

  const xTickFmt = (t) => axisTime(t, hours)
  const ySpan = useMemo(() => {
    if (points.length < 2) return 0
    let lo = Infinity
    let hi = -Infinity
    for (const p of points) {
      if (p.v < lo) lo = p.v
      if (p.v > hi) hi = p.v
    }
    return hi - lo
  }, [points])
  const totalDelta = diff?.delta?.[uIdx] ?? null
  const rows = useMemo(() => {
    const raw = diff?.rows || []
    return raw
      .filter(r => r.delta_qty !== 0 || (r.delta?.[uIdx] != null && Math.abs(r.delta[uIdx]) >= 1e-9))
      .sort((a, b) => Math.abs(b.delta?.[uIdx] ?? 0) - Math.abs(a.delta?.[uIdx] ?? 0))
  }, [diff, uIdx])
  const hasChart = points.length >= 2
  const windowColor = hasChart ? toneColor(points[points.length - 1].v - points[0].v) : color.gold
  const intervalColor = prevPt && selPt ? toneColor(selPt.v - prevPt.v) : windowColor
  const gradStops = useMemo(() => lineGradientStops(points, ySpan), [points, ySpan])
  const lineStroke = gradStops ? `url(#${gradId})` : windowColor

  return (
    <section id="stash-trend-panel" className="stash-trend" aria-label="Stash value history details">
      <div className="stash-trend-chart">
        <div className="stash-trend-head">
          <Seg value={hours} options={RANGE_OPTIONS} onChange={handleRangeChange} title="History time window" />
          <span className="stash-trend-unit muted">
            <Cur id={unit} text size={14} />
          </span>
        </div>
        <div className="stash-trend-plot">
          {!hasChart ? (
            <div className="stash-trend-empty muted">
              Not enough snapshots in the last {rangeLabel(hours)} yet. Switch to a wider range above.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={136}>
              <LineChart data={points} margin={{ top: 6, right: 12, bottom: 2, left: 2 }} onClick={onChartClick}>
                {gradStops && (
                  <defs>
                    <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="0%">
                      {gradStops.map((s) => (
                        <stop key={s.key} offset={s.offset} stopColor={s.color} />
                      ))}
                    </linearGradient>
                  </defs>
                )}
                <CartesianGrid stroke={GRID} strokeDasharray="2 4" vertical={false} />
                <XAxis
                  dataKey="t"
                  type="number"
                  scale="time"
                  domain={['dataMin', 'dataMax']}
                  tick={AXIS}
                  axisLine={{ stroke: GRID }}
                  tickLine={false}
                  tickFormatter={xTickFmt}
                  minTickGap={40}
                />
                <YAxis
                  domain={['auto', 'auto']}
                  tick={AXIS}
                  width={46}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={v => axisNumber(v, ySpan)}
                />
                <Tooltip
                  cursor={CURSOR}
                  content={
                    <ChartTooltip
                      labelFmt={t => shortTime(t)}
                      nameFmt={() => unitLabel}
                      valueFmt={v => wealthNumber(v)}
                    />
                  }
                />
                {inStepMode && prevPt && selPt && (
                  <ReferenceArea x1={prevPt.t} x2={selPt.t} fill={intervalColor} fillOpacity={0.12} strokeOpacity={0} />
                )}
                {inStepMode && selPt && <ReferenceLine x={selPt.t} stroke={chart.refLine} strokeDasharray="3 3" />}
                <Line
                  type="linear"
                  dataKey="v"
                  name={unitLabel}
                  stroke={lineStroke}
                  strokeWidth={2}
                  dot={false}
                  activeDot={{ r: 4, strokeWidth: 2, stroke: color.panel, fill: intervalColor }}
                  isAnimationActive={false}
                />
                {prevPt && (
                  <ReferenceDot
                    x={prevPt.t}
                    y={prevPt.v}
                    r={3}
                    fill={intervalColor}
                    stroke={color.panel}
                    strokeWidth={1.5}
                  />
                )}
                {selPt && (
                  <ReferenceDot
                    x={selPt.t}
                    y={selPt.v}
                    r={4}
                    fill={intervalColor}
                    stroke={color.panel}
                    strokeWidth={2}
                  />
                )}
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      <div className="stash-trend-diff">
        <div className="stash-diff-head">
          <div className="stash-steppers">
            <button
              type="button"
              className="stash-step-btn"
              aria-label="Previous snapshot"
              disabled={points.length <= 2 || (inStepMode && selectedIdx <= 1)}
              onClick={() => step(-1)}
            >
              <svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="M8.5 3.5 5 7l3.5 3.5" />
              </svg>
            </button>
            <button
              type="button"
              className="stash-step-btn"
              aria-label="Next snapshot"
              disabled={!inStepMode}
              onClick={() => step(1)}
            >
              <svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <path d="M5.5 3.5 9 7l-3.5 3.5" />
              </svg>
            </button>
            {inStepMode && (
              <button
                type="button"
                className="stash-step-all"
                title={`Show full ${rangeLabel(hours)} change`}
                onClick={() => setSelectedId(null)}
              >
                All
              </button>
            )}
          </div>
          <span className="stash-diff-range muted">
            {prevPt && selPt ? intervalLabel(prevPt.t, selPt.t) : '—'}
          </span>
          <span className={`stash-diff-total num ${deltaTone(totalDelta)}`}>
            {formatSigned(totalDelta)} <Cur id={unit} size={14} />
          </span>
        </div>

        <div className="stash-diff-body">
          {!hasChart ? (
            <div className="stash-diff-empty muted">Select a wider range to inspect snapshot changes</div>
          ) : loading ? (
            <div className="stash-diff-empty muted">Loading breakdown…</div>
          ) : diffError ? (
            <div className="stash-diff-empty muted">Could not load breakdown</div>
          ) : rows.length === 0 ? (
            <div className="stash-diff-empty muted">{inStepMode ? 'No change in this step' : `No change in ${rangeLabel(hours)}`}</div>
          ) : (
            <table className="stash-diff-table">
              <thead>
                <tr>
                  <th>Item</th>
                  <th className="num">Value</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => {
                  const val = r.delta?.[uIdx]
                  return (
                    <tr key={r.currency} title={rowTitle(r, uIdx, unitLabel)}>
                      <td className="stash-diff-item">
                        <span className="stash-diff-item-wrap">
                          <Cur id={r.currency} text size={18} />
                          {r.delta_qty !== 0 && (
                            <span className={`stash-diff-qty num ${deltaTone(r.delta_qty)}`}>
                              {r.delta_qty > 0 ? '+' : ''}{fmt.n(r.delta_qty, 0)}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className={`num ${deltaTone(val)}`}>
                        {formatSigned(val)} <Cur id={unit} size={13} />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="stash-diff-foot">
          <span>Total change</span>
          <span className={`num ${deltaTone(totalDelta)}`}>
            {formatSigned(totalDelta)} <Cur id={unit} size={14} />
          </span>
        </div>
      </div>
    </section>
  )
}

export default memo(StashTrendPanel)
