import type { Piece } from '@radarclip/player'

/** A moment on the timeline: which piece it is in, and how far through (0…1). */
export interface Spot {
  index: number
  f: number
}

/** Reads points in order at `v` of their column `from`, as the value of column `to`. */
function between(points: NonNullable<Piece['pace']>, from: 0 | 1, to: 0 | 1, v: number): number {
  let lo = 0, hi = points.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (points[mid][from] <= v) lo = mid
    else hi = mid
  }
  const a = points[lo], b = points[hi], f = b[from] > a[from] ? (v - a[from]) / (b[from] - a[from]) : 0
  return a[to] + Math.max(0, Math.min(1, f)) * (b[to] - a[to])
}

/**
 * The timeline of a clip with several scenes, or with one that changes speed. A scene is as wide as
 * it takes to watch; a move takes a fixed, small space. Positions are shares (0…1) of the way the
 * knob travels.
 */
export class Track {
  readonly pieces: readonly Piece[]
  /** Left and right edge of every piece. */
  readonly edges: [number, number][]

  /** `gap`: the share of the way one move takes. */
  constructor(pieces: readonly Piece[], gap: number) {
    this.pieces = pieces
    const long = (p: Piece) => p.watch[1] - p.watch[0]
    const scenes = pieces.filter((p) => p.kind === 'scene')
    const moves = pieces.length - scenes.length
    // On a very narrow bar the moves together take a third of it at most.
    const g = moves ? Math.min(gap, 1 / 3 / moves) : 0
    const total = scenes.reduce((s, p) => s + long(p), 0) || 1
    let x = 0
    this.edges = pieces.map((p) => [x, (x += p.kind === 'move' ? g : (long(p) / total) * (1 - moves * g))])
  }

  /** Where a clip second is. Where two pieces meet it belongs to the scene. */
  spot(time: number): Spot {
    let index = this.pieces.findIndex((p) => (p.kind === 'scene' ? time <= p.to + 1e-4 : time < p.to - 1e-4))
    if (index < 0) index = this.pieces.length - 1
    const p = this.pieces[index]
    return { index, f: p.to > p.from ? Math.max(0, Math.min(1, (time - p.from) / (p.to - p.from))) : 0 }
  }

  /** How far through watching a piece a clip second is (0…1), and back: a scene of the action
   * camera slows down and speeds up, everything else runs evenly. */
  private played({ index, f }: Spot, time: number): number {
    const p = this.pieces[index]
    return p.pace ? (between(p.pace, 0, 1, time) - p.watch[0]) / (p.watch[1] - p.watch[0] || 1) : f
  }
  private at(p: Piece, f: number): number {
    return p.pace ? between(p.pace, 1, 0, p.watch[0] + f * (p.watch[1] - p.watch[0])) : p.from + f * (p.to - p.from)
  }

  /** Clip seconds to a share of the way, and back. */
  place(time: number): number {
    const spot = this.spot(time), [a, b] = this.edges[spot.index]
    return a + (b - a) * this.played(spot, time)
  }
  time(place: number): number {
    let i = this.edges.findIndex(([, b]) => place <= b)
    if (i < 0) i = this.edges.length - 1
    const [a, b] = this.edges[i], p = this.pieces[i]
    return this.at(p, b > a ? Math.max(0, Math.min(1, (place - a) / (b - a))) : 0)
  }

  /** The clip second that is watched `seconds` after (or before) another one. */
  step(time: number, seconds: number): number {
    const spot = this.spot(time), [w0, w1] = this.pieces[spot.index].watch
    const last = this.pieces[this.pieces.length - 1]
    const w = Math.max(0, Math.min(last.watch[1], w0 + (w1 - w0) * this.played(spot, time) + seconds))
    const p = this.pieces.find((q) => w <= q.watch[1]) ?? last
    return this.at(p, (w - p.watch[0]) / (p.watch[1] - p.watch[0] || 1))
  }

  /** What a screen reader says about a moment. */
  text(time: number): string {
    const { index } = this.spot(time), scenes = (this.pieces.length + 1) / 2, n = Math.floor(index / 2) + 1
    if (this.pieces[index].kind === 'move') return `Between scenes ${n} and ${n + 1}`
    return scenes > 1 ? `Scene ${n} of ${scenes}, ${time.toFixed(1)} s` : `${time.toFixed(1)} s`
  }
}

/** A stretch worth watching, in seconds after freeze end like `player.seek`. */
export type Part = readonly [from: number, to: number]

/**
 * Where parts of a clip sit on its plain bar, as shares (0…1): in order, cut to the clip, with
 * overlapping ones merged. A short part is at least `min` wide, so it stays visible.
 */
export function placeParts(parts: readonly Part[], start: number, end: number, min = 0): [number, number][] {
  const span = end - start || 1, out: [number, number][] = []
  const inside = parts
    .map(([a, b]): [number, number] => [(Math.max(start, a) - start) / span, (Math.min(end, b) - start) / span])
    .filter(([a, b]) => b > a)
    .map(([a, b]): [number, number] => (b - a >= min ? [a, b] : [Math.max(0, Math.min(a, 1 - min)), Math.min(1, a + min)]))
    .sort((x, y) => x[0] - y[0])
  for (const [a, b] of inside) {
    const last = out[out.length - 1]
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}
