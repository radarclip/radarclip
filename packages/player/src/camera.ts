import { stateAt, type DecodedNade, type Radar, type Replay } from '@radarclip/format'
import type { Timeline } from './timeline.js'

/** Visible square of the radar: x, y, size in radar px. A canvas wider or taller than square shows more. */
export type View = [x: number, y: number, size: number]
/** Edges in radar px: left, right, top, bottom. */
export type Box = [number, number, number, number]

/** What the player draws around a grenade, in world units. The HE's is where it still does ~20 HP (it reaches ~350, but only chips past ~240). */
export const RADIUS = { smoke: 144, molotov: 120, he: 200, flash: 60 }
/** Seconds an HE's ring or a flash's burst stays visible. */
export const POP = 0.6

/** Closest the camera goes, in world units. */
const MIN_WORLD = 2200
/** Share of the frame its content may fill: room for names below, the clock above, dots at the sides. */
export const FILL_W = 0.86
export const FILL_H = 0.8
/** Samples per second of watching. */
const RATE = 60
/** Samples (3.3 s) ahead and behind the camera takes into account: it begins to move this early. */
const REACH = 198
/** Share of a move spent pulling out to the wide view, and coming in again. */
const PULL = 0.2
/** Room (share of the view) around everything during a move. */
const MOVE_PAD = 0.03
/** Samples (each way) a move's edges are eased over. */
const MOVE_EASE = 6
/** Samples at both ends of a move that the scene next to it holds too: whoever dies or lands just
 * before a scene starts then leaves the frame gently. Twice the easing, so the move's path begins
 * and ends exactly on these. */
const SHARED = 2 * MOVE_EASE

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const ease = (u: number) => {
  u = clamp(u, 0, 1)
  return u * u * (3 - 2 * u)
}
/** How much of the map a view of size 1 shows across and down, on a canvas `aspect` times as wide as it is high. */
export const shapeOf = (aspect: number): [number, number] => [Math.max(1, aspect), Math.max(1, 1 / aspect)]
const union = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3])]
const mix = (a: Box, b: Box, f: number) => a.map((v, i) => v + (b[i] - v) * f) as Box

/**
 * The last sample at which a grenade still moved: it stays an entity after it lands (a smoke until
 * it fades), so its flight ends here.
 */
export function landing(n: DecodedNade): number {
  let i = n.t.length - 1
  while (i > 0 && Math.abs(n.x[i] - n.x[i - 1]) + Math.abs(n.y[i] - n.y[i - 1]) + Math.abs(n.z[i] - n.z[i - 1]) < 3) i--
  return i
}

/**
 * Everything a viewer must be able to rely on seeing at a tick, as one box: every player alive,
 * every grenade (its flight so far, its burst, its whole area while it lasts) and the bomb (dropped
 * or planted; carried, it is with a player). Floors don't matter here: both share one map.
 */
function content(r: Replay, radar: Radar): (tick: number) => Box | null {
  const pop = POP * r.tickrate
  const spots: { from: number; to: number; x: number; y: number; r: number }[] = []
  for (const e of r.events) {
    if (e.type === 'smoke' || e.type === 'molotov') spots.push({ from: e.t, to: e.until, x: e.x, y: e.y, r: RADIUS[e.type] })
    else if (e.type === 'he') spots.push({ from: e.t, to: e.t + pop, x: e.x, y: e.y, r: RADIUS.he })
    else if (e.type === 'flash') {
      // A line runs from the flash to every enemy it blinded, for as long as they are blind.
      const side = e.by != null ? r.players[e.by]?.side : undefined
      let to = e.t + pop
      for (const b of r.events) {
        if (b.type === 'blind' && Math.abs(b.t - e.t) <= 2 && b.by === e.by && r.players[b.victim]?.side !== side) to = Math.max(to, b.until)
      }
      spots.push({ from: e.t, to, x: e.x, y: e.y, r: RADIUS.flash })
    }
  }
  let bomb: (typeof spots)[number] | null = null
  for (const e of r.events) {
    if (bomb && (e.type === 'pickup' || e.type === 'plant' || e.type === 'defuse' || e.type === 'explode')) {
      bomb.to = e.t
      bomb = null
    }
    if (e.type === 'drop' || e.type === 'plant') spots.push((bomb = { from: e.t, to: Infinity, x: e.x, y: e.y, r: 0 }))
  }
  const flights = r.nades.filter((n) => n.t.length).map((n) => ({ n, land: landing(n) }))

  return (tick) => {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    const add = (wx: number, wy: number, rad = 0) => {
      if (!Number.isFinite(wx) || !Number.isFinite(wy)) return
      const x = (wx - radar.pos_x) / radar.scale, y = (radar.pos_y - wy) / radar.scale, d = rad / radar.scale
      x0 = Math.min(x0, x - d); x1 = Math.max(x1, x + d); y0 = Math.min(y0, y - d); y1 = Math.max(y1, y + d)
    }
    for (const p of r.players) {
      const st = stateAt(r, p.index, tick)
      if (st) add(st.x, st.y)
    }
    for (const s of spots) if (tick >= s.from && tick <= s.to) add(s.x, s.y, s.r)
    // The whole way flown so far is drawn, and the next sample is where it is heading.
    for (const { n, land } of flights) {
      if (tick < n.t[0] || tick > n.t[land]) continue
      for (let i = 0; i <= land; i++) {
        add(n.x[i], n.y[i])
        if (n.t[i] > tick) break
      }
    }
    return x0 <= x1 ? [x0, x1, y0, y1] : null
  }
}

/**
 * Boxes over time as a smooth path that never cuts into any of them: each edge first holds its
 * outermost value for `reach` samples both ways, then is smoothed over the same stretch.
 */
function follow(boxes: Box[], reach: number): Box[] {
  const last = boxes.length - 1
  const held = boxes.map((_, i) => {
    let b = boxes[i]
    for (let j = Math.max(0, i - reach); j <= Math.min(last, i + reach); j++) b = union(b, boxes[j])
    return b
  })
  const sigma = reach / 3, weights: number[] = []
  for (let j = -reach; j <= reach; j++) weights.push(Math.exp(-(j * j) / (2 * sigma * sigma)))
  const sum = weights.reduce((a, b) => a + b)
  return boxes.map((_, i) => {
    const out: Box = [0, 0, 0, 0]
    weights.forEach((w, j) => {
      const b = held[clamp(i + j - reach, 0, last)]
      for (let k = 0; k < 4; k++) out[k] += (w / sum) * b[k]
    })
    return out
  })
}

/** The box at a share (0…1) of a path. */
const along = (path: Box[], f: number): Box => {
  const u = clamp(f, 0, 1) * (path.length - 1), i = Math.floor(u)
  return mix(path[i], path[Math.min(path.length - 1, i + 1)], u - i)
}

/**
 * The calm camera of a review: it follows smoothly, and everything (see `content`) is in the frame
 * at every moment. The path is planned up front, so a moment looks the same however the viewer got
 * there. It is planned as edges, not as views, so it fits a canvas of any shape without planning again.
 */
export class FollowCamera {
  private scenes: Box[][]
  private moves: { path: Box[]; wide: Box }[]
  private bounds: Box = [0, 1024, 0, 1024]
  private min: number
  private line: Timeline

  /** `still`: one frame per scene that holds all of it, for viewers who want less motion. */
  constructor(r: Replay, radar: Radar, line: Timeline, still: boolean) {
    this.line = line
    this.min = Math.min(1024, MIN_WORLD / radar.scale)
    const look = content(r, radar)
    let last: Box = [0, 1024, 0, 1024]
    const at = (tick: number) => (last = look(clamp(tick, r.start, r.end)) ?? last)
    const moves = still ? [] : line.scenes.slice(1).map(([b], i) => {
      const a = line.scenes[i][1]
      const { watch } = line.pieces[2 * i + 1]
      const n = Math.round((watch[1] - watch[0]) * RATE)
      const tick = (k: number) => a + ((b - a) * k) / n
      const boxes = Array.from({ length: n + 1 }, (_, k) => {
        let box = at(tick(k))
        // Time runs fast here: also what happens between two samples.
        if (k > 0 && k < n) for (let t = tick(k - 1); t < tick(k + 1); t += r.step) box = union(box, at(t))
        return box
      })
      const head = boxes.slice(0, SHARED + 1).reduce(union), tail = boxes.slice(-SHARED - 1).reduce(union)
      boxes.fill(head, 0, SHARED + 1).fill(tail, n - SHARED)
      return { boxes, head, tail }
    })
    this.moves = moves.map(({ boxes }) => ({ path: follow(boxes, MOVE_EASE), wide: boxes.reduce(union) }))
    this.scenes = line.scenes.map(([a, b], i) => {
      const n = Math.max(1, Math.ceil(((b - a) / r.tickrate) * RATE))
      const boxes = Array.from({ length: n + 1 }, (_, k) => at(a + ((b - a) * k) / n))
      if (still) return [boxes.reduce(union)]
      if (moves[i - 1]) boxes[0] = union(boxes[0], moves[i - 1].tail)
      if (moves[i]) boxes[n] = union(boxes[n], moves[i].head)
      return follow(boxes, REACH)
    })
    // Something off the radar image still belongs in the frame: the camera may follow it there.
    const all = [...this.scenes.flat(), ...this.moves.map((m) => m.wide)].reduce(union)
    this.bounds = all.map((v, i) => (i % 2 ? (v > 1024 ? v + 24 : 1024) : v < 0 ? v - 24 : 0)) as Box
  }

  /** Keeps a view on the map. What is on the map and in the view stays in it. */
  private place(cx: number, cy: number, size: number): View {
    const [l, r, t, b] = this.bounds
    size = Math.min(size, Math.max(r - l, b - t))
    const fit = (c: number, a: number, z: number) => (z - a <= size ? (a + z - size) / 2 : clamp(c - size / 2, a, z - size))
    return [fit(cx, l, r), fit(cy, t, b), size]
  }

  /** The view around a box, with room at its edges. */
  private around([l, r, t, b]: Box, aspect: number): View {
    const [w, h] = shapeOf(aspect)
    return this.place((l + r) / 2, (t + b) / 2, Math.max((r - l) / (FILL_W * w), (b - t) / (FILL_H * h), this.min))
  }

  /** `v`, grown as little as it takes to hold a box. */
  private holding(v: View, box: Box, aspect: number): View {
    const [w, h] = shapeOf(aspect), pad = MOVE_PAD * v[2], b = this.bounds
    const cx = v[0] + v[2] / 2, cy = v[1] + v[2] / 2
    const need: Box = [Math.max(b[0], box[0] - pad), Math.min(b[1], box[1] + pad), Math.max(b[2], box[2] - pad), Math.min(b[3], box[3] + pad)]
    const [l, r, t, d] = union([cx - (v[2] * w) / 2, cx + (v[2] * w) / 2, cy - (v[2] * h) / 2, cy + (v[2] * h) / 2], need)
    return this.place((l + r) / 2, (t + d) / 2, Math.max((r - l) / w, (d - t) / h))
  }

  /** The view at a tick of a scene, for a canvas `aspect` times as wide as it is high. */
  scene(i: number, tick: number, aspect: number): View {
    const [a, b] = this.line.scenes[i]
    return this.around(along(this.scenes[i], b > a ? (tick - a) / (b - a) : 0), aspect)
  }

  /**
   * The view `u` (0…1) of the way from scene `i` to the next: out to everything that happens in
   * between, then into the next scene. `own` is the viewer's own view of the scene, to start from.
   */
  move(i: number, u: number, aspect: number, own?: View | null): View {
    const { path, wide } = this.moves[i]
    const from = own ?? this.scene(i, this.line.scenes[i][1], aspect)
    const to = this.scene(i + 1, this.line.scenes[i + 1][0], aspect)
    const mid = (v: View) => [v[0] + v[2] / 2, v[1] + v[2] / 2, Math.log(v[2])]
    const blend = (a: View, b: View, f: number): View => {
      const B = mid(b), [x, y, z] = mid(a).map((v, k) => v + (B[k] - v) * f), size = Math.exp(z)
      return [x - size / 2, y - size / 2, size]
    }
    const pull = ease(Math.min(u, 1 - u) / PULL)
    const v = blend(blend(from, to, ease(u)), this.around(wide, aspect), pull)
    const held = this.holding(v, along(path, u), aspect)
    // The viewer's own view may leave things out: they come in as the camera pulls out.
    return own && u < 0.5 ? blend(v, held, pull) : held
  }
}
