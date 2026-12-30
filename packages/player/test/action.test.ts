import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decode, readClip, stateAt, type Clip, type Event, type Radar, type Replay } from '@radarclip/format'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActionCamera } from '../src/action.js'
import { RadarclipPlayer } from '../src/player.js'

let W = 640, H = 400, calm = false
let frames: FrameRequestCallback[] = []
let calls: { name: string; args: unknown[] }[] = []
function fakeCanvas(w?: number, h?: number) {
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (t, k) => {
      if (k in t) return t[k]
      if (k === 'measureText') return () => ({ width: 10 })
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => ({ addColorStop() {} })
      return (...args: unknown[]) => {
        if (args.some((a) => typeof a === 'number' && !Number.isFinite(a))) throw new Error(`${String(k)}(${args.join()})`)
        calls.push({ name: String(k), args })
      }
    },
    set: (t, k, v) => ((t[k] = v), true),
  })
  return {
    getContext: () => ctx, get clientWidth() { return w ?? W }, get clientHeight() { return h ?? H }, width: 0, height: 0, style: {},
    addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
  } as unknown as HTMLCanvasElement
}
beforeEach(() => {
  W = 640
  H = 400
  calm = false
  frames = []
  calls = []
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn))
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('matchMedia', () => ({ get matches() { return calm }, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('OffscreenCanvas', class { constructor(w: number, h: number) { return fakeCanvas(w, h) } })
})
afterEach(() => vi.unstubAllGlobals())

const NUKE: Radar = { pos_x: -3453, pos_y: 2887, scale: 7, split_z: -495 }
const fixture = async () => readClip(readFileSync(join(import.meta.dirname, '../../../spec/fixtures/nuke-r2-full.radarclip.json'), 'utf8'))

/** The Nuke round with kills of the first focus player at these seconds and nothing else they do. */
async function round(kills: number[], more: (at: (s: number) => number) => Partial<Clip> = () => ({})): Promise<Clip> {
  const c = await fixture(), at = (s: number) => Math.round(c.start + s * c.tickrate), r = decode(c)
  const enemies = c.players.map((p, i) => ({ p, i })).filter(({ p }) => p.side !== c.players[0].side).map(({ i }) => i)
  const events = kills.map((s, n) => {
    const victim = enemies[n % enemies.length], st = stateAt(r, victim, at(s) - 1)
    return { type: 'kill', t: at(s), attacker: 0, victim, x: st?.x ?? 0, y: st?.y ?? 0, z: st?.z ?? 0, weapon: 'ak47' } as Event
  })
  return { ...c, focus: [0], events, shots: { t: [], p: [], yaw: [] }, marks: kills.map((s, i) => ({ t: at(s), label: `Kill ${i + 1}/${kills.length}` })), ...more(at) } as Clip
}
const LEN = async () => { const c = await fixture(); return ((c.frames - 1) * c.step) / c.tickrate }

type View = [number, number, number]
const inside = (p: RadarclipPlayer) => p as unknown as { view: View; screen: { s: number; ox: number; oy: number }; replay: Replay }
async function player(clip: Clip, camera: 'action' | 'fit' = 'action') {
  const p = new RadarclipPlayer(fakeCanvas(), { interactive: false, icon: false, camera, radar: NUKE })
  await p.load(clip)
  return p
}
/** Plays 1/60 s frames to the end; returns the seconds it took. */
function playThrough(p: RadarclipPlayer, fn: () => void = () => {}) {
  p.play()
  let t = performance.now() + 1, n = 0
  for (; n < 60 * 300 && p.playing; n++) {
    frames.splice(0).forEach((f) => f((t += 1000 / 60)))
    fn()
  }
  expect(p.playing).toBe(false)
  return n / 60
}
/** `room`: the share of the canvas to keep free at its edges. */
const inFrame = (p: RadarclipPlayer, who: number, room = 0) => {
  const { replay: r, screen: { s, ox, oy }, view: v } = inside(p), st = stateAt(r, who, p.time * r.tickrate)
  if (!st) return true
  const X = ox + ((st.x - NUKE.pos_x) / 7 - v[0]) * s, Y = oy + ((NUKE.pos_y - st.y) / 7 - v[1]) * s
  return X >= W * room && X <= W * (1 - room) && Y >= H * room && Y <= H * (1 - room)
}

describe('action camera', () => {
  it('cuts a long wait, fast-forwards a shorter one and plays the fights', async () => {
    const p = await player(await round([5, 14, 40])), start = p.start
    expect(p.pieces.map((x) => x.kind)).toEqual(['scene', 'move', 'scene'])
    const [first, cut, second] = p.pieces
    expect([cut.from - start, cut.to - start]).toEqual([expect.closeTo(14.95, 1), expect.closeTo(37.5, 1)])
    expect(first.fast!.map(([a, b]) => [a - start, b - start])).toEqual([[expect.closeTo(5.95, 1), expect.closeTo(11.5, 1)]])
    expect(second.watch[0] - first.watch[1]).toBeCloseTo(0.6)
  })

  it('slows down right before a kill only', async () => {
    const plan = ActionCamera.plan(decode(await round([5, 8])), NUKE, 600)!, r = decode(await round([5, 8]))
    const speed = (s: number) => 0.02 / (plan.watched(r.start + (s + 0.02) * r.tickrate) - plan.watched(r.start + s * r.tickrate))
    expect(speed(4.5)).toBeCloseTo(1, 1)
    expect(speed(4.93)).toBeLessThan(0.5)
    expect(speed(5.4)).toBeCloseTo(1, 1)
    // The last kill is the slowest.
    expect(speed(7.93)).toBeLessThan(speed(4.93))
  })

  it('plays as long as its pieces say, whatever happens in between', async () => {
    const p = await player(await round([5, 14, 40])), ended = vi.fn()
    p.on('ended', ended)
    p.seek(p.start)
    const watch = p.pieces.at(-1)!.watch[1]
    expect(playThrough(p)).toBeCloseTo(watch, 0)
    expect(ended).toHaveBeenCalledTimes(1)
    expect(watch).toBeLessThan((await LEN()) * 0.7)
  })

  for (const [shape, w, h] of [['wide', 640, 400], ['phone upright', 360, 520]] as const) {
    it(`never loses the player, nor the enemy they are about to kill (${shape})`, async () => {
      W = w
      H = h
      const clip = await round([5, 14, 40]), p = await player(clip), out: string[] = []
      p.seek(p.start)
      playThrough(p, () => {
        const t = p.time * clip.tickrate
        if (p.pieces.some((x) => x.kind === 'move' && p.time > x.from && p.time < x.to)) return
        if (!inFrame(p, 0, 0.03)) out.push(`player at ${p.time}`)
        for (const e of clip.events) if (e.type === 'kill' && t < e.t && t > e.t - 2 * clip.tickrate && !inFrame(p, e.victim)) out.push(`${e.victim} at ${p.time}`)
      })
      expect(out).toEqual([])
    })
  }

  it('moves without a jerk inside a scene', async () => {
    const p = await player(await round([5, 5.6, 14, 40]))
    p.seek(p.start)
    let last = inside(p).view, scene = 0, jump = 0
    playThrough(p, () => {
      const v = inside(p).view, now = p.pieces.findIndex((x) => p.time <= x.to)
      if (now === scene && p.pieces[now].kind === 'scene') jump = Math.max(jump, Math.hypot(v[0] + v[2] / 2 - last[0] - last[2] / 2, v[1] + v[2] / 2 - last[1] - last[2] / 2) / v[2], Math.abs(Math.log(v[2] / last[2])))
      scene = now
      last = v
    })
    expect(jump).toBeLessThan(0.06)
  })

  it('shows the same after seeking as after playing', async () => {
    const clip = await round([5, 14, 40]), p = await player(clip), q = await player(clip)
    p.seek(p.start)
    const seen: { t: number; v: View }[] = []
    playThrough(p, () => seen.push({ t: p.time, v: [...inside(p).view] }))
    for (const { t, v } of seen.filter((_, i) => i % 11 === 0).reverse()) {
      q.seek(t)
      inside(q).view.forEach((n, k) => expect(n).toBeCloseTo(v[k], 5))
    }
  })

  it('says how much a cut skips and how fast it runs', async () => {
    const p = await player(await round([5, 14, 40])), said = (s: number) => { calls = []; p.seek(p.start + s); return calls.filter((c) => c.name === 'fillText').map((c) => String(c.args[0])) }
    expect(said(26)).toContain('+23 s')
    expect(said(9)).toEqual(expect.arrayContaining(['6', '×']))
    expect(said(4)).not.toContain('×')
  })

  it('leaves scenes aside, and gives the plain clip back when it is switched off', async () => {
    const p = await player(await round([5, 14, 40]), 'fit'), plain = p.pieces
    p.camera = 'action'
    const own = p.pieces
    expect(own.length).toBe(3)
    p.scenes = [[p.start + 1, p.start + 3]]
    expect(p.pieces).toEqual(own)
    p.scenes = null
    p.camera = 'fit'
    expect(p.pieces).toEqual(plain)
    expect(plain[0]).not.toHaveProperty('pace')
  })

  it('plays through without a wait where nobody it follows does anything', async () => {
    const p = await player(await round([], () => ({ marks: [] })))
    expect(p.pieces.length).toBe(1)
    expect(p.pieces[0].fast).toBeUndefined()
    expect(p.pieces[0].watch[1]).toBeCloseTo(await LEN(), 1)
  })

  it('runs a longer wait faster, so none is watched for more than about 2.5 s', async () => {
    const p = await player(await round([5, 24, 40])), [a, b] = p.pieces[0].fast![0]
    expect(p.pieces.length).toBe(1)
    expect([a - p.start, b - p.start]).toEqual([expect.closeTo(5.95, 1), expect.closeTo(21.5, 1)])
    const at = (s: number) => p.pieces[0].pace!.find(([clip]) => clip >= s)![1]
    expect(at(b) - at(a)).toBeGreaterThan(2.2)
    expect(at(b) - at(a)).toBeLessThan(3)
    calls = []
    p.seek(p.start + 14)
    expect(calls.some((c) => c.name === 'fillText' && c.args[0] === '6')).toBe(true)
    const q = await player(await round([5, 27, 40]))
    calls = []
    q.seek(q.start + 15)
    expect(calls.some((c) => c.name === 'fillText' && c.args[0] === '7')).toBe(true)
  })

  it('opens shortly before the first fight, never with a cut or fast forward', async () => {
    for (const first of [9, 30]) {
      const p = await player(await round([first, first + 3])), piece = p.pieces[0]
      expect(piece.from - p.start).toBeCloseTo(first - 2.5, 1)
      expect(piece.fast?.some(([a]) => a < p.start + first)).toBeFalsy()
      p.seek(p.start)
      expect(p.time).toBeCloseTo(p.start + first - 2.5, 1)
    }
  })

  it('goes by the marks when the player does nothing the clip knows', async () => {
    const p = await player(await round([], (at) => ({ marks: [{ t: at(30), label: 'Flash' }] })))
    expect(p.pieces[0]).toMatchObject({ kind: 'scene', from: expect.closeTo(p.start + 27.5, 1) })
  })

  it('plays a clip without a focus player like the still frame', async () => {
    const clip = { ...(await fixture()), focus: [] }, p = await player(clip), q = await player(clip, 'fit')
    expect(p.pieces).toEqual(q.pieces)
    for (const s of [0, 10, 20]) { p.seek(s); q.seek(s); expect(inside(p).view).toEqual(inside(q).view) }
  })

  it('holds still with reduced motion, with a fade for a cut', async () => {
    calm = true
    const p = await player(await round([5, 14, 40])), views = new Set<string>()
    p.seek(p.start)
    playThrough(p, () => views.add(inside(p).view.join()))
    expect(views.size).toBe(2)
    calls = []
    p.seek(p.start + 26)
    expect(calls.some((c) => c.name === 'fillText' && /later/.test(String(c.args[0])))).toBe(true)
    calls = []
    p.seek(p.start + 9)
    expect(calls.some((c) => c.name === 'fillText' && c.args[0] === '×')).toBe(false)
  })

  it("keeps the viewer's own view until the cut", async () => {
    const p = await player(await round([5, 14, 40]))
    p.seek(p.start + 2)
    p.zoomAt(0.5, 100, 100)
    const own = [...inside(p).view]
    p.seek(p.start + 13)
    expect(inside(p).view).toEqual(own)
    p.seek(p.start + 39)
    expect(p.zoom).toBe('fit')
  })
})
