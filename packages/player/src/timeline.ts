import type { Replay } from '@radarclip/format'

/** A stretch of watching: a scene, or the move that carries the viewer from one scene to the next. */
export interface Piece {
  kind: 'scene' | 'move'
  /** What it shows, in seconds after freeze end (a move: the stretch it skips). */
  from: number
  to: number
  /** When it is watched at 1×, in seconds since the first scene began. */
  watch: [from: number, to: number]
  /**
   * With the action camera a scene doesn't play at one speed: points [clip second, second of
   * watching] in order, to interpolate between. Left out where the scene plays at one speed.
   */
  pace?: readonly (readonly [clip: number, watch: number])[]
  /** The parts of a scene that are fast-forwarded, in clip seconds; left out when there are none. */
  fast?: readonly (readonly [from: number, to: number])[]
}

/** The speed of a clip that changes as it plays: seconds of watching at a tick, and back. */
export interface Pace {
  watched(tick: number): number
  tick(watched: number): number
  /** The fast-forwarded stretches, in ticks. */
  fast: [number, number][]
  /** Seconds a move takes. */
  move: number
}
/** Clip seconds between two points of `Piece.pace`. */
const POINT = 0.05

/** Seconds a move takes: a camera move needs time to follow, a fade (reduced motion) less. */
const MOVE = 1.8
const FADE = 1.1
/** Scenes closer than this (s) run on as one: a move would skip "0 seconds". */
const JOIN = 0.5
/** This close to a scene's edge (s), a moment belongs to the scene, not to the move. */
const EDGE = 1e-4
/** Where playback enters a move (s into it): past the edge, so its first frame is the move's. */
const ENTER = 0.002

/** Where a tick is: in a scene, or `u` (0…1) of the way through the move after it. Ticks a to b. */
export interface Place {
  kind: 'scene' | 'move'
  /** Counts scenes; a move has the number of the scene it leaves. */
  scene: number
  a: number
  b: number
  u: number
}

/** Scenes in order, inside the clip, with overlapping ones merged; null when none is left. */
export function tidyScenes(scenes: readonly (readonly [number, number])[] | null, start: number, end: number): [number, number][] | null {
  const out: [number, number][] = []
  const inside = (scenes ?? [])
    .map(([a, b]): [number, number] => [Math.max(start, a), Math.min(end, b)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0])
  for (const [a, b] of inside) {
    const last = out[out.length - 1]
    if (last && a - last[1] < JOIN) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out.length ? out : null
}

/** What the viewer watches, in order. Positions are ticks, so a clip without scenes plays as it always did. */
export class Timeline {
  readonly pieces: Piece[]
  readonly start: number
  readonly end: number
  /** The scenes in ticks. */
  readonly scenes: [number, number][]
  private places: Place[] = []
  private rate: number
  private pace: Pace | null

  /** `still`: moves are fades, for viewers who want less motion. */
  constructor(r: Replay, scenes: [number, number][] | null, still: boolean, pace: Pace | null = null) {
    this.rate = r.tickrate
    this.pace = pace
    this.scenes = scenes ? scenes.map(([a, b]) => [a * r.tickrate, b * r.tickrate]) : [[r.start, r.end]]
    this.start = this.scenes[0][0]
    this.end = this.scenes[this.scenes.length - 1][1]
    this.pieces = []
    let w = 0
    const add = (kind: Piece['kind'], scene: number, a: number, b: number, seconds: number) => {
      this.places.push({ kind, scene, a, b, u: 0 })
      this.pieces.push({ kind, from: a / r.tickrate, to: b / r.tickrate, watch: [w, (w += seconds)] })
    }
    this.scenes.forEach(([a, b], i) => {
      if (i) add('move', i - 1, this.scenes[i - 1][1], a, still ? FADE : pace?.move ?? MOVE)
      add('scene', i, a, b, pace ? pace.watched(b) - pace.watched(a) : (b - a) / r.tickrate)
      if (!pace) return
      const piece = this.pieces[this.pieces.length - 1], n = Math.max(1, Math.ceil((b - a) / r.tickrate / POINT))
      piece.pace = Array.from({ length: n + 1 }, (_, k) => {
        const t = a + ((b - a) * k) / n
        return [t / r.tickrate, piece.watch[0] + pace.watched(t) - pace.watched(a)] as const
      })
      const fast = pace.fast.filter(([f, to]) => f < b && to > a).map(([f, to]) => [f / r.tickrate, to / r.tickrate] as const)
      if (fast.length) piece.fast = fast
    })
  }

  clamp(tick: number) {
    return Math.max(this.start, Math.min(this.end, tick))
  }

  private index(tick: number) {
    const edge = EDGE * this.rate
    const i = this.places.findIndex((p) => (p.kind === 'scene' ? tick <= p.b + edge : tick < p.b - edge))
    return i < 0 ? this.places.length - 1 : i
  }

  at(tick: number): Place {
    const p = this.places[this.index(tick)]
    return { ...p, u: p.b > p.a ? Math.max(0, Math.min(1, (tick - p.a) / (p.b - p.a))) : 0 }
  }

  /** Seconds of watching (at 1×) since the first scene began. */
  watched(tick: number): number {
    const i = this.index(this.clamp(tick)), p = this.places[i], [w0, w1] = this.pieces[i].watch
    if (p.kind === 'scene' && this.pace) return w0 + this.pace.watched(this.clamp(tick)) - this.pace.watched(p.a)
    return p.b > p.a ? w0 + (w1 - w0) * Math.max(0, Math.min(1, (tick - p.a) / (p.b - p.a))) : w0
  }

  /** `seconds` of watching after a tick, within one scene. */
  private play(tick: number, seconds: number) {
    return this.pace ? this.pace.tick(this.pace.watched(tick) + seconds) : tick + seconds * this.rate
  }

  /** The nearest tick to begin at: itself inside a scene, else the start of the next scene. */
  snap(tick: number) {
    if (tick < this.start || tick > this.end) return this.start
    const p = this.at(tick)
    return p.kind === 'scene' ? tick : p.b
  }

  /**
   * The tick `seconds` of watching later. It never passes more than one edge at a time, and enters
   * a move at its beginning, so a slow frame can't skip the start of a move.
   */
  advance(tick: number, seconds: number): number {
    const i = this.index(tick)
    const p = this.places[i]
    const next = this.places[i + 1]
    const [w0, w1] = this.pieces[i].watch
    if (p.kind === 'scene') {
      const to = this.play(tick, seconds)
      if (to <= p.b || !next) return Math.min(to, p.b)
      const [n0, n1] = this.pieces[i + 1].watch
      return next.a + (ENTER / (n1 - n0)) * (next.b - next.a)
    }
    const speed = (p.b - p.a) / (w1 - w0)
    const to = tick + seconds * speed
    // Past its end, the time left over plays on at normal speed.
    return to < p.b ? to : Math.min(next.b, this.play(next.a, (to - p.b) / speed))
  }
}
