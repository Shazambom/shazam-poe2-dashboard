import { useMemo, useState } from 'react'
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, BarChart, Bar } from 'recharts'
import { api, fmt } from '../lib/api.js'
import { useApi } from '../lib/hooks.js'
import { matching } from '../lib/search.js'
import { color, chart } from '../theme.js'
import Cur from './Cur.jsx'
import CurrencyPicker from './CurrencyPicker.jsx'
import Toggle from './Toggle.jsx'
import Wealth from './Wealth.jsx'

const EMPTY_EDGES = []
const AXIS = { fill: chart.axis, fontSize: 11 }
const TIP = { background: chart.tooltipBg, border: `1px solid ${chart.tooltipBorder}` }
const hourLabel = fmt.hourLabel

export default function MarketView({ currencies }) {
  const [pair, setPair] = useState({ a: 'divine', b: 'exalted' })
  const [q, setQ] = useState('')
  const [byValue, setByValue] = useState(false)   // false = raw turnover, true = Exalted-normalized value
  const edges = useApi(() => api.edges(), []).data ?? EMPTY_EDGES
  const top = useApi(() => api.topMarkets(byValue ? 'value' : 'activity'), [byValue]).data ?? []
  const history = useApi(() => api.history(pair.a, pair.b), [pair.a, pair.b])
  const hist = history.data

  const names = useMemo(() => Object.fromEntries((currencies?.currencies ?? []).map(c => [c.id, c.name])), [currencies])
  // one text per pair, so "div chaos" spans both names
  // real markets first, recipe rows after them (first-contact audit: All markets opened on recipe rows)
  const shown = useMemo(() => matching(edges, q, e => [`${e.from_name} ${e.to_name} ${e.from} ${e.to}`])
    .sort((a, b) => (a.kind === 'recipe') - (b.kind === 'recipe')), [edges, q])
  const digestSeries = useMemo(() => (hist?.digest ?? []).map(p => ({ t: hourLabel(p.hour), rate: p.rate, vol: p.volume_a })), [hist])
  const liveSeries = useMemo(() => (hist?.live ?? []).map(p => ({ t: hourLabel(p.fetched_at), rate: p.best_rate, stock: p.best_stock })), [hist])

  return (
    <div className="single">
      <div className="two-col">
        <div>
          <h2>Pair history</h2>
          <div className="row" style={{ marginBottom: 10 }} data-cmd="market-pair">
            <CurrencyPicker value={pair.a} onChange={id => setPair(p => ({ ...p, a: id }))} options={currencies?.currencies ?? []} placeholder="currency…" />
            <span className="muted">priced in</span>
            <CurrencyPicker value={pair.b} onChange={id => setPair(p => ({ ...p, b: id }))} options={currencies?.currencies ?? []} placeholder="currency…" />
          </div>
          <div className="chart-box">
            {history.err && !hist ? (
              <div className="notice error">{history.err}</div>
            ) : digestSeries.length === 0 && liveSeries.length === 0 ? (
              <div className="empty">No trades for this pair yet.</div>
            ) : (
              <ResponsiveContainer>
                <LineChart data={digestSeries.length ? digestSeries : liveSeries}>
                  <XAxis dataKey="t" tick={AXIS} minTickGap={40} />
                  <YAxis domain={['auto', 'auto']} tick={AXIS} width={60} tickFormatter={fmt.rate} />
                  <Tooltip contentStyle={TIP} formatter={(v) => fmt.rate(v)} />
                  <Line type="monotone" dataKey="rate" stroke={color.digest} dot={false} strokeWidth={1.5} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            )}
          </div>
          {digestSeries.length > 0 && (
            <div className="chart-box" style={{ height: 140, marginTop: 10 }}>
              <ResponsiveContainer>
                <BarChart data={digestSeries}>
                  <XAxis dataKey="t" hide />
                  <YAxis tick={AXIS} width={60} />
                  <Tooltip contentStyle={TIP} />
                  <Bar dataKey="vol" fill={color.goldDim} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        <div>
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>Busiest markets, last 24h</h2>
            <Toggle checked={byValue} onChange={setByValue}
              label={byValue ? 'value (ex)' : 'raw turnover'} />
          </div>
          {top.length === 0 ? <p className="hint">Nothing yet — the digest hasn't synced for this league.</p> : (
            <table>
              <thead><tr><th>Market</th><th className="num">{byValue ? 'Value traded' : 'Traded · 24h'}</th><th className="num">Rate</th></tr></thead>
              <tbody>
                {top.slice(0, 15).map(m => (
                  <tr key={JSON.stringify([m.a, m.b])} style={{ cursor: 'pointer' }} onClick={() => setPair({ a: m.a, b: m.b })}>
                    <td><Cur id={m.a} name={names[m.a]} /> › <Cur id={m.b} name={names[m.b]} /></td>
                    <td className="num">
                      {byValue
                        ? (m.value_ex != null ? <Wealth v={m.value_ex} cur="exalted" size={12} /> : '–')
                        : <>{fmt.compact(m.volume_a)} <Cur id={m.a} size={12} /> <span className="muted">for</span> {fmt.compact(m.volume_b)} <Cur id={m.b} size={12} /></>}
                    </td>
                    <td className="num">{fmt.rate(m.rate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <h2 style={{ marginTop: 28 }}>All markets</h2>
      <div className="row" style={{ marginBottom: 8 }}>
        <input className="btn" data-cmd="market-filter" placeholder="Filter by currency" value={q} onChange={e => setQ(e.target.value)} style={{ width: 240 }} />
      </div>
      <table>
        <thead><tr><th>From</th><th>To</th><th className="num">Rate</th><th className="num">Capacity (from units)</th><th className="num">Age</th></tr></thead>
        <tbody>
          {edges.length > 0 && shown.length === 0 && (
            <tr><td colSpan={5} className="empty small">{`No markets match "${q}".`}</td></tr>
          )}
          {shown.map(e => (
            <tr key={JSON.stringify([e.from, e.to, e.kind, e.meta?.recipe_id])}>
              <td><Cur id={e.from} name={e.from_name} text /></td>
              <td><Cur id={e.to} name={e.to_name} text />{e.kind === 'recipe' && <span className="muted" style={{ marginLeft: 6 }}>{e.meta?.name || 'Recipe'}</span>}</td>
              <td className="num">{fmt.rate(e.rate)}</td>
              <td className="num">{e.capacity_in == null ? '∞' : fmt.n(e.capacity_in)}</td>
              <td className="num muted">{fmt.age(e.age_s)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
