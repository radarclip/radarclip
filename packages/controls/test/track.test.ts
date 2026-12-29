import type { Piece } from '@radarclip/player'
import { expect, it } from 'vitest'
import { placeParts, Track } from '../src/track.js'

const pieces: Piece[] = [
  { kind: 'scene', from: 10, to: 20, watch: [0, 10] },
  { kind: 'move', from: 20, to: 108, watch: [10, 11.8] },
  { kind: 'scene', from: 108, to: 138, watch: [11.8, 41.8] },
]

it('gives a scene the width it takes to watch, and a move a small fixed space', () => {
  const t = new Track(pieces, 0.1)
  expect(t.edges.flat().map((x) => +x.toFixed(4))).toEqual([0, 0.225, 0.225, 0.325, 0.325, 1])
  // A bar too narrow for its moves still shows the scenes.
  expect(new Track(pieces, 0.9).edges[1][1]).toBeLessThan(0.6)
})

it('finds the moment under the knob again', () => {
  const t = new Track(pieces, 0.1)
  for (const time of [10, 13.5, 20, 21, 64, 107.9, 108, 120, 138]) expect(t.time(t.place(time))).toBeCloseTo(time, 6)
  expect([t.time(-1), t.time(2)]).toEqual([10, 138].map((x) => expect.closeTo(x, 6)))
})

it('steps by what the viewer watches, so the arrow keys pass a move in two presses', () => {
  const t = new Track(pieces, 0.1)
  expect(t.step(12, 1)).toBeCloseTo(13)
  expect(t.step(19.5, 1)).toBeCloseTo(20 + (0.5 / 1.8) * 88)
  expect(t.step(t.step(20, 1), 1)).toBeCloseTo(108.2)
  expect(t.step(108.2, -5)).toBeCloseTo(17)
  expect([t.step(11, -5), t.step(137, 5)]).toEqual([10, 138].map((x) => expect.closeTo(x, 6)))
})

it('steps like the plain clock with a single scene', () => {
  const t = new Track([{ kind: 'scene', from: -2.5, to: 30, watch: [0, 32.5] }], 0)
  expect(t.step(4, 1)).toBeCloseTo(5)
  expect(t.step(-2, -5)).toBeCloseTo(-2.5)
})

it('tells screen readers which scene it is in', () => {
  const t = new Track(pieces, 0.1)
  expect([t.text(20), t.text(60), t.text(108)]).toEqual(['Scene 1 of 2, 20.0 s', 'Between scenes 1 and 2', 'Scene 2 of 2, 108.0 s'])
})

it('runs evenly while the clip slows down and speeds up', () => {
  const pace = [[0, 0], [4, 4], [10, 5], [11, 9]] as const // 6 s fast-forwarded in 1, then 1 s stretched to 4
  const t = new Track([{ kind: 'scene', from: 0, to: 11, watch: [0, 9], pace }], 0)
  expect([0, 4, 7, 10, 11].map((s) => t.place(s) * 9)).toEqual([0, 4, 4.5, 5, 9].map((x) => expect.closeTo(x, 6)))
  for (const s of [0, 2, 6.5, 10.3, 11]) expect(t.time(t.place(s))).toBeCloseTo(s, 6)
  expect(t.step(4, 1)).toBeCloseTo(10)
  expect(t.step(11, -2)).toBeCloseTo(10.5)
  expect(t.text(10)).toBe('10.0 s')
})

it('places marked parts on the bar: in order, inside the clip, overlapping ones as one', () => {
  expect(placeParts([[60, 80], [10, 20], [15, 30], [95, 140]], 0, 100)).toEqual([[0.1, 0.3], [0.6, 0.8], [0.95, 1]])
  expect(placeParts([[-20, -5], [110, 120], [30, 30]], 0, 100)).toEqual([])
})

it('keeps a short part wide enough to see, also at the end of the bar', () => {
  expect(placeParts([[50, 51], [99, 100]], 0, 100, 0.05).flat().map((x) => +x.toFixed(4))).toEqual([0.5, 0.55, 0.95, 1])
})
