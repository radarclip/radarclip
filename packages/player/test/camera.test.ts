import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readClip, stateAt, type Clip, type Event, type Radar, type Replay } from '@radarclip/format'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RadarclipPlayer, type PlayerOptions } from '../src/player.js'
import { tidyScenes } from '../src/timeline.js'

let W = 640, H = 400
let calls: { name: string; args: unknown[]; alpha: unknown; stroke: unknown }[] = []
function fakeCanvas() {
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (t, k) => {
      if (k in t) return t[k]
      if (k === 'measureText') return () => ({ width: 10 })
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => ({ addColorStop() {} })
      return (...args: unknown[]) => void calls.push({ name: String(k), args, alpha: t.globalAlpha, stroke: t.strokeStyle })
    },
    set: (t, k, v) => ((t[k] = v), true),
  })
  return {
    getContext: () => ctx, get clientWidth() { return W }, get clientHeight() { return H }, width: 0, height: 0, style: {},
    addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: W, height: H }),
  } as unknown as HTMLCanvasElement
}

let frames: FrameRequestCallback[] = []
let calm = false
beforeEach(() => {
  frames = []
  calls = []
  calm = false
  W = 640
  H = 400
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn))
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal('matchMedia', () => ({ get matches() { return calm }, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => vi.unstubAllGlobals())

const fixture = async (name: string) => readClip(readFileSync(join(import.meta.dirname, `../../../spec/fixtures/${name}.radarclip.json`), 'utf8'))
const NUKE: Radar = { pos_x: -3453, pos_y: 2887, scale: 7, split_z: -495 }
const ANCIENT: Radar = { pos_x: -2953, pos_y: 2164, scale: 5 }
type View = [number, number, number]
const inside = (p: RadarclipPlayer) => p as unknown as { view: View; screen: { s: number; ox: number; oy: number }; replay: Replay; follow: unknown }
const viewOf = (p: RadarclipPlayer) => [...inside(p).view] as View

async function player(clip: Clip, radar: Radar, scenes: [number, number][] | null = null, opts: PlayerOptions = {}) {
  const p = new RadarclipPlayer(fakeCanvas(), { interactive: false, icon: false, camera: 'follow', radar, ...opts })
  await p.load(clip)
  p.scenes = scenes
  return p
}

/** Plays 1/60 s frames to the end and calls `fn` on every one. */
function playThrough(p: RadarclipPlayer, fn: () => void) {
  p.play()
  let t = performance.now() + 1
  for (let i = 0; i < 60 * 300 && p.playing; i++) {
    frames.splice(0).forEach((f) => f((t += 1000 / 60)))
    fn()
  }
  expect(p.playing).toBe(false)
}

const RADIUS = { smoke: 144, molotov: 120, he: 200, flash: 0 }
/** What is out of the frame right now, read straight from the clip and not from the camera's own list. */
function lost(p: RadarclipPlayer, radar: Radar): string[] {
  const { replay: r, screen: { s, ox, oy } } = inside(p), v = viewOf(p), t = p.time * r.tickrate, out: string[] = []
  const check = (what: string, x: number, y: number, rad = 0) => {
    const X = ox + ((x - radar.pos_x) / radar.scale - v[0]) * s, Y = oy + ((radar.pos_y - y) / radar.scale - v[1]) * s, R = (rad / radar.scale) * s
    if (X - R < -0.01 || X + R > W + 0.01 || Y - R < -0.01 || Y + R > H + 0.01) out.push(`${what} at ${p.time.toFixed(2)}`)
  }
  for (const q of r.players) {
    const st = stateAt(r, q.index, t)
    if (st) check(q.name, st.x, st.y)
  }
  let bomb: Extract<Event, { type: 'drop' | 'plant' }> | null = null
  for (const e of r.events) {
    if (e.t > t) break
    if (e.type === 'drop' || e.type === 'plant') bomb = e
    else if (e.type === 'pickup' || e.type === 'defuse' || e.type === 'explode') bomb = null
    if (e.type === 'smoke' || e.type === 'molotov' ? t <= e.until : (e.type === 'he' || e.type === 'flash') && t <= e.t + 0.6 * r.tickrate) {
      const g = e as Extract<Event, { type: 'smoke' | 'he' }>
      check(g.type, g.x, g.y, RADIUS[g.type])
    }
  }
  if (bomb) check('bomb', bomb.x, bomb.y)
  for (const n of r.nades) {
    let land = n.t.length - 1
    while (land > 0 && Math.hypot(n.x[land] - n.x[land - 1], n.y[land] - n.y[land - 1], n.z[land] - n.z[land - 1]) < 2) land--
    if (t >= n.t[0] && t <= n.t[land]) for (let i = 0; i <= land && n.t[i] <= t; i++) check(n.type, n.x[i], n.y[i])
  }
  return out
}

/** The Nuke round with things its recording lacks: a loose bomb and a smoke far off, both on the lower floor. */
async function twoFloors(): Promise<Clip> {
  const c = await fixture('nuke-r2-full'), at = (s: number) => Math.round(s * c.tickrate)
  const extra = [
    { type: 'drop', t: at(3), x: -1500, y: -2400, z: -700, by: 0 },
    { type: 'pickup', t: at(9), by: 0 },
    { type: 'smoke', t: at(4), until: at(22), x: 2500, y: 1700, z: -700, by: 8 },
  ] as Event[]
  return { ...c, events: [...c.events, ...extra].sort((a, b) => a.t - b.t) }
}

describe('follow camera', () => {
  const shapes: [string, number, number][] = [['wide', 640, 400], ['square', 360, 360], ['phone upright', 360, 520]]
  for (const [shape, w, h] of shapes) {
    it(`keeps everyone alive, every grenade and the bomb in the frame, in scenes and moves (${shape})`, async () => {
      W = w
      H = h
      for (const [clip, radar] of [[await twoFloors(), NUKE], [await fixture('nuke-r2-full'), { ...NUKE, split_z: -300 }], [await fixture('ancient-r7-short'), ANCIENT]] as const) {
        const a = clip.start / clip.tickrate, len = ((clip.frames - 1) * clip.step) / clip.tickrate
        for (const scenes of [null, [[a, a + len * 0.12], [a + len * 0.35, a + len * 0.5], [a + len * 0.9, a + len]]] as ([number, number][] | null)[]) {
          const p = await player(clip, radar, scenes)
          p.seek(p.start)
          const out: string[] = []
          playThrough(p, () => out.push(...lost(p, radar)))
          expect(out).toEqual([])
        }
      }
    }, 30_000) // plays whole rounds frame by frame, slow on a busy CI machine
  }

  it('checks something: the still frame does lose a far smoke', async () => {
    const p = await player(await twoFloors(), NUKE, null, { camera: 'fit' })
    p.seek(6)
    expect(lost(p, NUKE).join()).toMatch(/smoke/)
  })

  it('moves calmly: no jump anywhere, also not between a scene and a move', async () => {
    const p = await player(await twoFloors(), NUKE, [[0, 5], [12, 16], [22, 26]])
    p.seek(0)
    let last = viewOf(p), jump = 0
    playThrough(p, () => {
      const v = viewOf(p)
      jump = Math.max(jump, Math.hypot(v[0] + v[2] / 2 - last[0] - last[2] / 2, v[1] + v[2] / 2 - last[1] - last[2] / 2) / v[2], Math.abs(Math.log(v[2] / last[2])))
      last = v
    })
    expect(jump).toBeLessThan(0.08)
  })

  it('shows the same after seeking as after playing', async () => {
    const clip = await twoFloors(), radar = { ...NUKE, split_z: -300 }, scenes: [number, number][] = [[0, 5], [12, 16]]
    const p = await player({ ...clip, focus: [1] }, radar, scenes), q = await player({ ...clip, focus: [1] }, radar, scenes)
    p.seek(0)
    const seen: { t: number; v: View; floor: string }[] = []
    playThrough(p, () => seen.push({ t: p.time, v: viewOf(p), floor: p.floor }))
    for (const { t, v, floor } of seen.filter((_, i) => i % 7 === 0).reverse()) {
      q.seek(t)
      viewOf(q).forEach((n, k) => expect(n).toBeCloseTo(v[k], 6))
      expect(q.floor).toBe(floor)
    }
  })

  it('changes the floor at most once in a move, half way', async () => {
    const p = await player({ ...(await fixture('nuke-r2-full')), focus: [1] }, { ...NUKE, split_z: -300 }, [[0, 2], [24, 26]])
    const seen: string[] = []
    for (let s = 2.01; s < 24; s += 0.05) { p.seek(s); if (seen.at(-1) !== p.floor) seen.push(p.floor) }
    expect(seen.length).toBeLessThanOrEqual(2)
  })

  it('follows the next focus player when the first is dead before the scene begins', async () => {
    // Everyone is below this split, so only a player without a floor of their own leaves the upper one.
    const c = await fixture('nuke-r2-full'), radar = { ...NUKE, split_z: 5000 }
    const dead = { ...c, players: c.players.map((q, i) => (i ? q : { ...q, track: { ...q.track, alive: [] } })), focus: [0, 1] }
    const p = await player(dead, radar, [[0, 2]])
    for (const t of [0, 1, 2]) { p.seek(t); expect(p.floor).toBe('lower') }
    expect((await player({ ...dead, focus: [0] }, radar, [[0, 2]])).floor).toBe('upper')
  })

  it('outlines what is on the other floor, which the still frame leaves out', async () => {
    const clip = await twoFloors()
    for (const [camera, drawn] of [['follow', true], ['fit', false]] as const) {
      const p = await player(clip, NUKE, null, { camera })
      p.floor = 'upper'
      calls = []
      p.seek(6)
      const [x, y] = [(2500 - NUKE.pos_x) / 7, (NUKE.pos_y - 1700) / 7]
      const smoke = calls.filter((c) => c.name === 'arc' && c.args[0] === x && c.args[1] === y)
      const bomb = calls.filter((c) => c.name === 'strokeRect' && c.stroke === '#ff2b2b')
      expect([smoke.length > 0, bomb.length > 0]).toEqual([drawn, drawn])
    }
  })

  it('fits a canvas that changes its shape without planning again', async () => {
    const p = await player(await fixture('nuke-r2-full'), NUKE), plan = inside(p).follow
    W = 300
    H = 500
    p.render()
    expect(inside(p).follow).toBe(plan)
    expect(lost(p, NUKE)).toEqual([])
  })

  it("keeps the viewer's own view for the scene, starts the move from it and then frames the next scene", async () => {
    const scenes: [number, number][] = [[0, 5], [12, 16]]
    const p = await player(await fixture('nuke-r2-full'), NUKE, scenes), q = await player(await fixture('nuke-r2-full'), NUKE, scenes)
    p.seek(2)
    p.zoomAt(0.5, 100, 100)
    const own = viewOf(p)
    p.seek(4.9)
    expect(p.zoom).toBe('free')
    expect(viewOf(p)).toEqual(own)
    p.seek(5.002)
    viewOf(p).forEach((n, k) => expect(Math.abs(n - own[k])).toBeLessThan(1))
    p.panBy(50, 0) // the camera has the view now
    for (const t of [8.5, 11.9, 13]) {
      p.seek(t)
      q.seek(t)
      if (t === 8.5) expect(lost(p, NUKE)).toEqual([])
      else viewOf(p).forEach((n, k) => expect(n).toBeCloseTo(viewOf(q)[k], 0))
    }
    expect(p.zoom).toBe('fit')
    p.panBy(30, 0)
    expect(p.zoom).toBe('free')
    p.zoom = 'fit'
    expect(viewOf(p)).toEqual(viewOf(q))
  })

  it('stays on the whole map when the viewer picked it', async () => {
    const p = await player(await fixture('nuke-r2-full'), NUKE, [[0, 5], [12, 16]])
    p.zoom = 'map'
    p.seek(0)
    playThrough(p, () => expect(viewOf(p)).toEqual([0, 0, 1024]))
  })

  it('holds still with reduced motion: one frame per scene with everything in it, and a fade between', async () => {
    calm = true
    const p = await player(await twoFloors(), NUKE, [[0, 5], [12, 16]])
    p.seek(0)
    const views = new Set<string>(), out: string[] = []
    playThrough(p, () => {
      views.add(viewOf(p).join())
      if (p.time <= 5 || p.time >= 12) out.push(...lost(p, NUKE))
    })
    expect(views.size).toBe(2)
    expect(out).toEqual([])
    calls = []
    p.seek(8)
    expect(calls.find((c) => c.name === 'fillText' && String(c.args[0]).endsWith('later'))!.args[0]).toBe('7 seconds later')
  })
})

describe('scenes', () => {
  it('come back in order, inside the clip, overlapping ones merged', () => {
    expect(tidyScenes([[20, 30], [-5, 4], [25, 40], [3, 6], [50, 45], [6.2, 8]], 0, 35)).toEqual([[0, 8], [20, 35]])
    expect(tidyScenes([[40, 50]], 0, 35)).toBeNull()
    expect(tidyScenes([], 0, 35)).toBeNull()
  })

  it('play in order with a move between them, and end after the last', async () => {
    const p = await player(await fixture('nuke-r2-full'), NUKE, [[12, 16], [2, 5]])
    expect(p.scenes).toEqual([[2, 5], [12, 16]])
    expect(p.pieces.map((x) => [x.kind, x.from, x.to])).toEqual([['scene', 2, 5], ['move', 5, 12], ['scene', 12, 16]])
    expect(p.pieces[2].watch[1]).toBeCloseTo(3 + 1.8 + 4)
    expect(p.time).toBe(2) // the clip's start is outside every scene
    const ended = vi.fn()
    p.on('ended', ended)
    let n = 0
    playThrough(p, () => n++)
    expect(n / 60).toBeCloseTo(8.8, 0)
    expect(p.time).toBe(16)
    expect(ended).toHaveBeenCalledTimes(1)
    p.play()
    expect(p.time).toBe(2)
    p.pause()
    p.seek(0)
    expect(p.time).toBe(2)
    p.seek(99)
    expect(p.time).toBe(16)
  })

  it('never skip the start of a move on a slow frame', async () => {
    const p = await player(await fixture('nuke-r2-full'), NUKE, [[0, 5], [12, 16]])
    p.seek(4.9)
    p.play()
    frames.at(-1)!(performance.now() + 60_000) // the ones before it only finish label fades
    expect(p.time).toBeGreaterThan(5)
    expect(p.time).toBeLessThan(5.1)
    p.pause()
  })

  it('last longer instead of jumping when a frame is slow inside a move', async () => {
    const p = await player(await fixture('nuke-r2-full'), NUKE, [[0, 5], [12, 16]])
    p.seek(8)
    p.play()
    frames.at(-1)!(performance.now() + 5000)
    expect(p.time).toBeCloseTo(8 + (0.05 / 1.8) * 7, 3)
    p.pause()
  })

  it('say how much a move skips, in one second and in many', async () => {
    const p = await player(await fixture('nuke-r2-full'), NUKE, [[0, 5], [6, 8], [20, 22]])
    const said = (t: number) => { calls = []; p.seek(t); return calls.filter((c) => c.name === 'fillText' && /later/.test(String(c.args[0]))).map((c) => c.args[0]) }
    expect(said(5.5)).toEqual(['1 second later'])
    expect(said(14)).toEqual(['12 seconds later'])
    expect(said(3)).toEqual([])
  })

  it('report a change, and are gone with the next clip', async () => {
    const clip = await fixture('nuke-r2-full'), p = await player(clip, NUKE)
    const seen: string[] = []
    p.onChange((state, changed) => seen.push([...changed].join() + state.pieces.length))
    p.scenes = [[0, 5], [12, 16]]
    expect(seen).toEqual(['pieces3'])
    await p.load(clip)
    expect(p.scenes).toBeNull()
    expect(p.pieces).toEqual([{ kind: 'scene', from: p.start, to: p.end, watch: [0, p.end - p.start] }])
  })
})

it('changes nothing by default: the still frame, no scenes, no planning', async () => {
  const clip = await fixture('nuke-r2-full')
  const p = new RadarclipPlayer(fakeCanvas(), { interactive: false, icon: false, radar: NUKE })
  expect(p.pieces).toEqual([])
  await p.load(clip)
  expect([p.camera, p.scenes]).toEqual(['fit', null])
  const v = viewOf(p)
  p.seek(p.start)
  playThrough(p, () => expect(viewOf(p)).toEqual(v))
  expect(p.time).toBe(p.end)
  expect(inside(p).follow).toBeNull()
})
