import type { Piece } from '@radarclip/player'

/** A moment on the timeline: which piece it is in, and how far through (0…1). */
export interface Spot {
  index: number
  f: number
}

/**
 * The timeline of a clip with several scenes. A scene is as wide as it takes to watch; a move takes
 * a fixed, small space. Positions are shares (0…1) of the way the knob travels.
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

  /** Clip seconds to a share of the way, and back. */
  place(time: number): number {
    const { index, f } = this.spot(time), [a, b] = this.edges[index]
    return a + (b - a) * f
  }
  time(place: number): number {
    let i = this.edges.findIndex(([, b]) => place <= b)
    if (i < 0) i = this.edges.length - 1
    const [a, b] = this.edges[i], p = this.pieces[i]
    return p.from + (b > a ? Math.max(0, Math.min(1, (place - a) / (b - a))) : 0) * (p.to - p.from)
  }

  /** The clip second that is watched `seconds` after (or before) another one. */
  step(time: number, seconds: number): number {
    const { index, f } = this.spot(time), [w0, w1] = this.pieces[index].watch
    const last = this.pieces[this.pieces.length - 1]
    const w = Math.max(0, Math.min(last.watch[1], w0 + (w1 - w0) * f + seconds))
    const p = this.pieces.find((q) => w <= q.watch[1]) ?? last
    return p.from + ((w - p.watch[0]) / (p.watch[1] - p.watch[0] || 1)) * (p.to - p.from)
  }

  /** What a screen reader says about a moment. */
  text(time: number): string {
    const { index } = this.spot(time), scenes = (this.pieces.length + 1) / 2, n = Math.floor(index / 2) + 1
    if (this.pieces[index].kind === 'move') return `Between scenes ${n} and ${n + 1}`
    return `Scene ${n} of ${scenes}, ${time.toFixed(1)} s`
  }
}
