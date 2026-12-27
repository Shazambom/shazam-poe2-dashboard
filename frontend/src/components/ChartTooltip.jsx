import 'react'

// Dark, elevated Recharts tooltip matching the app surfaces (shared by InflationView & StashTrendPanel).
export default function ChartTooltip({ active, payload, label, labelFmt, valueFmt, nameFmt }) {
  if (!active || !payload || !payload.length) return null
  const rows = payload.filter(p => p.value != null).sort((a, b) => b.value - a.value)
  if (!rows.length) return null
  return (
    <div className="chart-tip">
      <div className="chart-tip-label">{labelFmt ? labelFmt(label) : label}</div>
      {rows.map(p => (
        <div key={p.dataKey} className="chart-tip-row">
          <span className="chart-tip-dot" style={{ background: p.color }} />
          <span className="chart-tip-name">{nameFmt ? nameFmt(p.dataKey) : p.name}</span>
          <span className="chart-tip-val">{valueFmt ? valueFmt(p.value) : p.value}</span>
        </div>
      ))}
    </div>
  )
}
