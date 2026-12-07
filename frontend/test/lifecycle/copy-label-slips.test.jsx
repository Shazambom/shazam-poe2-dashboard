import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import { installApiMock, DEFAULT_CURRENCIES } from './setup.js'
import MoversView from '../../src/components/MoversView.jsx'
import ModFamily from '../../src/components/ModFamily.jsx'
import StashView from '../../src/components/StashView.jsx'
import { loadIcons } from '../../src/lib/icons.js'
import { useStatus } from '../../src/lib/statusStore.js'
import { STASH_UNITS } from '../../src/lib/wealth.js'

const ALL_STASH_CURRENCIES = {
  ...DEFAULT_CURRENCIES,
  currencies: [
    ...DEFAULT_CURRENCIES.currencies,
    { id: 'hinekoras-lock', name: "Hinekora's Lock", text: "Hinekora's Lock", category: 'currency', icon: 'https://web.poecdn.com/lock.png' },
  ],
  groups: { ...DEFAULT_CURRENCIES.groups, 'hinekoras-lock': 'currency' },
}

const EXPECTED_UNIT_NAMES = {
  exalted: 'Exalted Orb',
  chaos: 'Chaos Orb',
  divine: 'Divine Orb',
  'hinekoras-lock': "Hinekora's Lock",
  mirror: 'Mirror of Kalandra',
}

describe('Issue 7: copy and label slips', () => {
  beforeEach(async () => {
    installApiMock({ '/api/currencies': ALL_STASH_CURRENCIES })
    await loadIcons()
    useStatus.setState({
      status: { league: 'Test League', reference: 'exalted', wealth_prices: { exalted: 1, chaos: 5, divine: 100, 'hinekoras-lock': 5000, mirror: 50000 } },
      capital: {
        reference: 'exalted',
        total_ref: 1500,
        counted_by_default: ['divine', 'exalted'],
        rows: [
          { currency: 'divine', name: 'Divine Orb', qty: 10, value_ref: 1000, unit_ref: 100, group: 'currency', liquid: true },
          { currency: 'exalted', name: 'Exalted Orb', qty: 500, value_ref: 500, unit_ref: 1, group: 'currency', liquid: true },
        ],
      },
      settings: { league: 'Test League', stash_unit: 'divine', stash_counted: {} },
    })
  })

  it('7a: MoversView Volume column tooltip does not hardcode Exalted/day', async () => {
    render(<MoversView />)
    const volumeHeader = await screen.findByRole('columnheader', { name: 'Volume' })
    expect(volumeHeader.getAttribute('title')).toBe('Median daily traded value — liquidity')
  })

  it('7c: ModFamily labels the required item level column in expanded tier lists (named and unnamed)', () => {
    const namedFamily = {
      id: 'prefix:life',
      text: '+# to maximum Life',
      tags: ['life'],
      tiers: [
        { id: 'life-1', tier: 1, name: 'Virile', ilvl: 54, text: '+(100–119) to maximum Life' },
        { id: 'life-2', tier: 2, name: 'Healthy', ilvl: 6, text: '+(20–29) to maximum Life' },
      ],
    }
    const { rerender } = render(
      <ModFamily
        row={{ family: namedFamily, k: 2, n: 2, chance: 0.1 }}
        open
        ilvl={82}
        floor={0}
        perTier={0.05}
        affix="prefix"
        onToggle={() => {}}
      />,
    )

    const region = screen.getByRole('region', { name: namedFamily.text })
    expect(within(region).getByText('Tier')).toBeTruthy()
    expect(within(region).getByText('Name')).toBeTruthy()
    const ilvlHeader = within(region).getByText('ilvl')
    expect(ilvlHeader.getAttribute('title')).toBe('Required item level')
    expect(within(region).getByText('Mod')).toBeTruthy()
    expect(within(region).getByText('54').getAttribute('title')).toBeNull()
    expect(within(region).getByText('6').getAttribute('title')).toBeNull()

    const unnamedFamily = {
      id: 'corrupted:life',
      text: '+# to maximum Life',
      tags: ['life'],
      tiers: [
        { id: 'imp-1', tier: 1, name: '', ilvl: 65, text: '+(10–20) to maximum Life' },
      ],
    }
    rerender(
      <ModFamily
        row={{ family: unnamedFamily, k: 1, n: 1, chance: 0.1 }}
        open
        ilvl={82}
        floor={0}
        perTier={0.1}
        affix="corrupted"
        onToggle={() => {}}
      />,
    )

    const unnamedRegion = screen.getByRole('region', { name: unnamedFamily.text })
    expect(within(unnamedRegion).getByText('Tier')).toBeTruthy()
    expect(within(unnamedRegion).queryByText('Name')).toBeNull()
    expect(within(unnamedRegion).getByText('ilvl').getAttribute('title')).toBe('Required item level')
    expect(within(unnamedRegion).getByText('65').getAttribute('title')).toBeNull()

    const emptyFamily = { id: 'prefix:empty', text: 'Empty Family', tags: [], tiers: [] }
    rerender(
      <ModFamily
        row={{ family: emptyFamily, k: 0, n: 0, chance: 0 }}
        open
        ilvl={82}
        floor={0}
        perTier={null}
        affix="prefix"
        onToggle={() => {}}
      />,
    )
    const emptyRegion = screen.getByRole('region', { name: emptyFamily.text })
    expect(within(emptyRegion).queryByText('ilvl')).toBeNull()
  })

  it('7d: StashView currency unit switcher buttons expose accessible labels, titles, and pressed state', async () => {
    const { unmount } = render(<StashView />)
    const group = await waitFor(() => screen.getByRole('group', { name: 'Value in' }))

    const autoBtn = within(group).getByRole('button', { name: 'Auto' })
    expect(autoBtn.getAttribute('title')).toBeNull()
    expect(autoBtn.getAttribute('aria-pressed')).toBe('false')

    for (const unit of STASH_UNITS) {
      const label = EXPECTED_UNIT_NAMES[unit]
      const btn = within(group).getByRole('button', { name: label })
      expect(btn.getAttribute('data-unit')).toBe(unit)
      expect(btn.getAttribute('title')).toBe(label)
      expect(btn.getAttribute('aria-label')).toBe(label)
      expect(btn.getAttribute('aria-pressed')).toBe(unit === 'divine' ? 'true' : 'false')
    }

    unmount()

    useStatus.setState(s => ({ settings: { ...s.settings, stash_unit: null } }))
    render(<StashView />)
    const autoGroup = await waitFor(() => screen.getByRole('group', { name: 'Value in' }))
    expect(within(autoGroup).getByRole('button', { name: 'Auto' }).getAttribute('aria-pressed')).toBe('true')
    for (const unit of STASH_UNITS) {
      const btn = within(autoGroup).getByRole('button', { name: EXPECTED_UNIT_NAMES[unit] })
      expect(btn.getAttribute('aria-pressed')).toBe('false')
    }
  })
})
