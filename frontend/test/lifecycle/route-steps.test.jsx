import { describe, it, expect, beforeAll } from 'vitest'
import { render } from '@testing-library/react'
import { installApiMock, DEFAULT_CURRENCIES } from './setup.js'
import { loadIcons } from '../../src/lib/icons.js'
import { Loop, Detail } from '../../src/components/RouteSteps.jsx'

// GGG serves identical icon PNGs for 11 tiered currency groups (Chaos / Greater Chaos / Perfect Chaos, etc.).
const TIERED_CURRENCIES = {
  ...DEFAULT_CURRENCIES,
  currencies: [
    ...DEFAULT_CURRENCIES.currencies,
    { id: 'greater-chaos', name: 'Greater Chaos Orb', text: 'Greater Chaos Orb', category: 'currency', icon: 'https://web.poecdn.com/chaos.png' },
    { id: 'perfect-chaos', name: 'Perfect Chaos Orb', text: 'Perfect Chaos Orb', category: 'currency', icon: 'https://web.poecdn.com/chaos.png' },
  ],
}

const tieredExchangeRoute = {
  start: 'chaos',
  start_name: 'Chaos Orb',
  start_amount: 462,
  end_amount: 475,
  cycle_unit: 1,
  cycles: 1,
  profit_per_hour: null,
  path: ['chaos', 'perfect-chaos', 'chaos'],
  path_names: ['Chaos Orb', 'Perfect Chaos Orb', 'Chaos Orb'],
  kinds: ['digest', 'live'],
  steps: [
    {
      from: 'chaos',
      from_name: 'Chaos Orb',
      to: 'perfect-chaos',
      to_name: 'Perfect Chaos Orb',
      in: 462,
      out: 5,
      rate: 0.0108,
      kind: 'digest',
      gold: 120,
      vol_in_per_h: 5000,
    },
    {
      from: 'perfect-chaos',
      from_name: 'Perfect Chaos Orb',
      to: 'chaos',
      to_name: 'Chaos Orb',
      in: 5,
      out: 475,
      rate: 95,
      kind: 'live',
      gold: 120,
      vol_in_per_h: 250,
    },
  ],
}

const recipeRoute = {
  start: 'chaos',
  start_name: 'Chaos Orb',
  start_amount: 3,
  end_amount: 4,
  cycle_unit: 1,
  cycles: 1,
  profit_per_hour: null,
  path: ['chaos', 'greater-chaos', 'chaos'],
  path_names: ['Chaos Orb', 'Greater Chaos Orb', 'Chaos Orb'],
  kinds: ['recipe', 'digest'],
  steps: [
    {
      from: 'chaos',
      from_name: 'Chaos Orb',
      to: 'greater-chaos',
      to_name: 'Greater Chaos Orb',
      in: 3,
      out: 1,
      rate: 1 / 3,
      kind: 'recipe',
      meta: { kind: 'combine', name: '3:1 Upgrade' },
      gold: 0,
      vol_in_per_h: null,
    },
    {
      from: 'greater-chaos',
      from_name: 'Greater Chaos Orb',
      to: 'chaos',
      to_name: 'Chaos Orb',
      in: 1,
      out: 4,
      rate: 4,
      kind: 'digest',
      gold: 50,
      vol_in_per_h: 1000,
    },
  ],
}

describe('RouteSteps', () => {
  beforeAll(async () => {
    installApiMock({ '/api/currencies': TIERED_CURRENCIES })
    await loadIcons()
  })

  it('Detail renders visible currency names alongside icons for tiered currencies in exchange steps', () => {
    const { container } = render(<Detail r={tieredExchangeRoute} refCur="exalted" />)
    const stepCells = Array.from(container.querySelectorAll('tbody tr td:first-child'))
    expect(stepCells).toHaveLength(2)

    // Both currencies must have visible inline text labels even though their icon PNGs are identical.
    const firstNames = Array.from(stepCells[0].querySelectorAll('.cur-name')).map(el => el.textContent)
    expect(firstNames).toEqual(['Perfect Chaos Orb', 'Chaos Orb'])
    expect(stepCells[0].querySelectorAll('img.cur-img')).toHaveLength(2)
    expect(stepCells[0].textContent).toContain('Buy 5 Perfect Chaos Orb with 462 Chaos Orb')

    const secondNames = Array.from(stepCells[1].querySelectorAll('.cur-name')).map(el => el.textContent)
    expect(secondNames).toEqual(['Chaos Orb', 'Perfect Chaos Orb'])
    expect(stepCells[1].textContent).toContain('Buy 475 Chaos Orb with 5 Perfect Chaos Orb')
  })

  it('Detail renders visible currency names alongside icons in recipe steps', () => {
    const { container } = render(<Detail r={recipeRoute} refCur="exalted" />)
    const firstCell = container.querySelector('tbody tr:first-child td:first-child')
    const names = Array.from(firstCell.querySelectorAll('.cur-name')).map(el => el.textContent)
    expect(names).toEqual(['Chaos Orb', 'Greater Chaos Orb'])
    expect(firstCell.textContent).toContain('3:1 Upgrade: 3 Chaos Orb → 1 Greater Chaos Orb')
  })

  it('Loop keeps collapsed rows compact (icons + rates, no inline currency names)', () => {
    const { container } = render(<Loop r={tieredExchangeRoute} />)
    expect(container.querySelectorAll('.loop .node img.cur-img')).toHaveLength(3)
    expect(container.querySelectorAll('.loop .cur-name')).toHaveLength(0)
  })

  it('Loop hop tooltips omit internal source labels (digest / live) for exchange hops', () => {
    const { container } = render(<Loop r={tieredExchangeRoute} />)
    const hops = Array.from(container.querySelectorAll('.loop .hop'))
    expect(hops).toHaveLength(2)

    expect(hops[0].getAttribute('title')).toBe('0.0108 per unit')
    expect(hops[1].getAttribute('title')).toBe('95.00 per unit')
    for (const hop of hops) {
      const title = hop.getAttribute('title') || ''
      expect(title).not.toMatch(/\b(digest|live)\b/i)
    }
  })

  it('Loop hop tooltips describe crafting recipes cleanly and never leak source labels', () => {
    const { container } = render(<Loop r={recipeRoute} />)
    const hops = Array.from(container.querySelectorAll('.loop .hop'))
    expect(hops).toHaveLength(2)

    expect(hops[0].getAttribute('title')).toBe('combine: 3:1 Upgrade · 0.333 per unit · no gold')
    expect(hops[1].getAttribute('title')).toBe('4.00 per unit')

    // Recipe hop without meta falls back cleanly without empty colon/space artifacts
    const bareRecipe = {
      ...recipeRoute,
      steps: [{ ...recipeRoute.steps[0], meta: undefined }, recipeRoute.steps[1]],
    }
    const { container: bareContainer } = render(<Loop r={bareRecipe} />)
    const bareHop = bareContainer.querySelector('.loop .hop')
    expect(bareHop.getAttribute('title')).toBe('recipe · 0.333 per unit · no gold')
  })
})
