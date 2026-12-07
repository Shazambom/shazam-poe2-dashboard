import test from 'node:test'
import assert from 'node:assert/strict'
import { fmt } from '../src/lib/api.js'

test('fmt.age formats seconds, minutes, hours below 48h, and days from 48h onward', () => {
  assert.equal(fmt.age(null), '–')
  assert.equal(fmt.age(undefined), '–')
  assert.equal(fmt.age(0), '0s')
  assert.equal(fmt.age(89), '89s')
  assert.equal(fmt.age(90), '2m')
  assert.equal(fmt.age(5399), '90m')
  assert.equal(fmt.age(5400), '1.5h')
  assert.equal(fmt.age(47.9 * 3600), '47.9h')
  assert.equal(fmt.age(48 * 3600), '2d')
  assert.equal(fmt.age(304.6 * 3600), '13d')
  assert.equal(fmt.age(312 * 3600), '13d')
})
