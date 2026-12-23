import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readClip, type Clip } from '@radarclip/format'
import { describe, expect, it } from 'vitest'
import { RadarclipPlayer, smallFeed, wrap } from '../src/player.js'

// 7 px per character, like a narrow 12px face.
const measure = (s: string) => [...s].length * 7

describe('wrap', () => {
  it('keeps a short text on one line', () => {
    expect(wrap('Takes mid alone', 200, 3, measure)).toEqual(['Takes mid alone'])
  })

  it('breaks at spaces, never wider than the line', () => {
    const lines = wrap('No trade: your team is still at spawn when you peek', 140, 3, measure)
    expect(lines).toEqual(['No trade: your team', 'is still at spawn', 'when you peek'])
    for (const l of lines) expect(measure(l)).toBeLessThanOrEqual(140)
  })

  it('ends the last line in an ellipsis when the text needs more lines', () => {
    const lines = wrap('one two three four five six seven eight nine ten', 70, 2, measure)
    expect(lines).toHaveLength(2)
    expect(lines[1].endsWith('…')).toBe(true)
    for (const l of lines) expect(measure(l)).toBeLessThanOrEqual(70)
  })

  it('cuts a word that is wider than a line on its own', () => {
    const lines = wrap('Schlangenederschlangeneder dies', 105, 3, measure)
    for (const l of lines) expect(measure(l)).toBeLessThanOrEqual(105)
    expect(lines.join('').replace(/ /g, '')).toBe('Schlangenederschlangenederdies')
  })
})

function recordingCanvas(width = 400) {
  const texts: { text: string; x: number; alpha: number }[] = []
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (t, k) => {
      if (k in t) return t[k]
      if (k === 'measureText') return (s: string) => ({ width: measure(s) })
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => ({ addColorStop() {} })
      if (k === 'fillText') return (text: string, x: number) => texts.push({ text, x, alpha: t.globalAlpha as number })
      return () => {}
    },
    set: (t, k, v) => ((t[k] = v), true),
  })
  const canvas = {
    getContext: () => ctx, clientWidth: width, clientHeight: 300, width: 0, height: 0, style: {},
    addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width, height: 300 }),
  } as unknown as HTMLCanvasElement
  return { canvas, texts }
}

async function at(clip: Clip, seconds: number, width = 400) {
  const rec = recordingCanvas(width)
  const p = new RadarclipPlayer(rec.canvas, { interactive: false, icon: false })
  await p.load(clip)
  rec.texts.length = 0
  p.seek(seconds)
  return rec.texts.map((t) => t.text)
}

// Ancient R7: frames from tick 2880, one mark "kill" at 3821.
const ancient = () => readClip(readFileSync(join(import.meta.dirname, '../../../spec/fixtures/ancient-r7-short.radarclip.json'), 'utf8'))

it('shows the round number under the clock', async () => {
  const texts = await at(await ancient(), 2900 / 64)
  expect(texts).toContain('R7')
})

it('shows a mark label for 3 s from its mark', async () => {
  const clip = await ancient()
  expect(await at(clip, 3821 / 64 - 0.3)).not.toContain('kill')
  // Fading in just before its mark, fully there at it.
  expect(await at(clip, 3821 / 64 - 0.1)).toContain('kill')
  expect(await at(clip, 3821 / 64)).toContain('kill')
  expect(await at(clip, 3821 / 64 + 2.9)).toContain('kill')
  expect(await at(clip, 3821 / 64 + 3.1)).not.toContain('kill')
})

it('never draws a mark label with an opacity a canvas would ignore', async () => {
  // A canvas keeps its last opacity when given one below 0, so a label just inside its fade-in
  // showed in full for that frame.
  const rec = recordingCanvas()
  const p = new RadarclipPlayer(rec.canvas, { interactive: false, icon: false })
  await p.load(await ancient())
  for (let i = 0; i <= 400; i++) p.seek(3821 / 64 - 0.21 + i * 0.0001)
  const alphas = rec.texts.filter((t) => t.text === 'kill').map((t) => t.alpha)
  expect(alphas.length).toBeGreaterThan(0)
  for (const a of alphas) expect(a).toBeGreaterThanOrEqual(0)
})

it('keeps a long mark label longer so it can be read', async () => {
  const clip = await ancient()
  const label = 'You peek mid alone while your team is still at spawn, so the'
  clip.marks = [{ t: 3821, label }]
  const shown = async (s: number) => (await at(clip, 3821 / 64 + s, 1200)).some((t) => t.length > 3 && label.startsWith(t))
  expect(await shown(3.5)).toBe(true)
  expect(await shown(4.1)).toBe(false)
})

it('wraps a long mark label within the canvas', async () => {
  const clip = await ancient()
  const label = 'You peek mid alone while your team is still at spawn, so nobody can trade the kill and the round is lost from there'
  clip.marks = [{ t: 3821, label }]
  const texts = await at(clip, 3900 / 64, 300)
  const lines = texts.filter((t) => label.includes(t.replace(/…$/, '')) && t.length > 3)
  expect(lines.length).toBeGreaterThan(1)
  // Pill padding 30 px and 8 px insets on both sides: lines stay within 300 − 46.
  for (const l of lines) expect(measure(l)).toBeLessThanOrEqual(300 - 46)
})

describe('compact kill feed', () => {
  // At 1 tick per second; `me` is player 0.
  const kill = (t: number, attacker: number, victim = 9) => ({ type: 'kill' as const, t, attacker, victim, weapon: 'ak47', hs: false, x: 0, y: 0, z: 0 })
  const rows = (kills: ReturnType<typeof kill>[], t: number) => smallFeed(kills, t, 1, 0).map((e) => e.t)

  it('holds three rows while kills come quickly, two once it is quiet', () => {
    const kills = [kill(10, 1), kill(10.4, 2), kill(10.8, 3), kill(11, 4)]
    expect(rows(kills, 10.9)).toEqual([10, 10.4, 10.8])
    expect(rows(kills, 11)).toEqual([10.4, 10.8, 11])
    expect(rows(kills, 12.9)).toEqual([10.4, 10.8, 11])
    expect(rows(kills, 13)).toEqual([10.8, 11])
    expect(rows(kills, 14.4)).toEqual([11])
    expect(rows(kills, 14.5)).toEqual([])
  })

  it('keeps the focus player before others, but always shows the latest kill', () => {
    const kills = [kill(10, 0), kill(10.2, 1), kill(10.4, 0), kill(10.6, 2)]
    expect(rows(kills, 10.6)).toEqual([10, 10.4, 10.6])
    expect(rows([kill(10, 0), kill(10.1, 0), kill(10.2, 3, 0), kill(10.3, 1)], 10.3)).toEqual([10.1, 10.2, 10.3])
  })

  it('never brings back a row that gave way', () => {
    const kills = [kill(10, 0), kill(11, 1), kill(11.2, 0), kill(11.4, 2)]
    expect(rows(kills, 11.4)).toEqual([10, 11.2, 11.4])
    expect(rows(kills, 13.6)).toEqual([11.2, 11.4])
  })

  it('leaves the assister out on small maps only, and shortens names more on phones', async () => {
    const clip = await ancient()
    const e = clip.events.find((e) => e.type === 'kill')!
    if (e.type !== 'kill' || e.attacker == null) throw new Error('fixture has no kill')
    const assister = clip.players.findIndex((_, i) => i !== e.attacker && i !== e.victim)
    clip.events = [{ ...e, t: 3821, assister }]
    clip.marks = []
    clip.players[e.attacker].name = 'Schlangenbiss'
    const feed = (width: number) => at(clip, 3830 / 64, width)
    expect(await feed(640)).toContain('+')
    expect(await feed(432)).not.toContain('+')
    expect(await feed(343)).toContain('Schlan…')
  })
})
