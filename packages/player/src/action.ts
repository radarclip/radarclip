import { stateAt, type Radar, type Replay } from '@radarclip/format'
import { FILL_H, FILL_W, shapeOf, type Box, type View } from './camera.js'
import type { Pace } from './timeline.js'

/** Smallest height of the view in world units: in a fight, and while nothing happens. */
const FIGHT_WORLD = 1270
const IDLE_WORLD = 1730
/** Seconds an enemy is in the frame before a fight with them, so the viewer sees where they come from, and after it. */
const CONTEXT = 2.5
const HOLD = 0.45
/** Degrees off the crosshair and world units within which an enemy counts as aimed at, and for how long (s). */
const AIM = 7
const AIM_FAR = 2000
const AIM_FOR = 0.5
/** Degrees off a shot within which its target is looked for. */
const SHOT = 10
/** A stretch without a fight is fast-forwarded from this long (s), and cut when longer than CUT. */
const WAIT = 3.5
const CUT = 20
/** How fast at least, and for how long at most (s of watching): a longer wait runs faster. */
const FAST = 6
const FAST_FOR = 2.5
/** Speed at a kill, and at the clip's last one. */
const SLOW = 0.28
const SLOW_LAST = 0.11
/** Slow motion belongs to the killing shot alone: clip seconds before and after it. */
const LEAD = 0.13
const TAIL = 0.08
/** Neither of the two fired for this long (s) before the kill: a single shot, which gets a calmer camera. */
const ALONE = 0.3
/** Seconds a cut takes. */
const WHIP = 0.6
/** Camera inertia, in seconds of watching. */
const INERTIA = 0.47
/** Look this far ahead of the players (s). */
const AHEAD = 0.3
/** How much closer a kill brings the camera; the last kill more, a single shot less. */
const PUNCH = 0.21
const PUNCH_LAST = 1.35
const PUNCH_ALONE = 0.6
/** How far (share of the way) a kill in an exchange pulls the frame to where the victim fell. */
const PULL = 0.35
/** Seconds of the wider view at the start; how much wider it gets after the last kill. */
const INTRO = 0.6
const OUTRO = 1.45

/** Clip seconds between two samples of the speed, and seconds of watching between two of the path. */
const DT = 0.02
const OUT = 1 / 60

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const ease = (u: number) => {
  u = clamp(u, 0, 1)
  return u * u * (3 - 2 * u)
}
type Point = [x: number, y: number]
const boxOf = (pts: Point[]): Box => {
  const b: Box = [Infinity, -Infinity, Infinity, -Infinity]
  for (const [x, y] of pts) {
    b[0] = Math.min(b[0], x); b[1] = Math.max(b[1], x); b[2] = Math.min(b[2], y); b[3] = Math.max(b[3], y)
  }
  return b
}

/** Gaussian smoothing; the ends hold their value. */
function smooth(v: number[], sigma: number): number[] {
  const reach = Math.ceil(sigma * 3), w: number[] = []
  for (let i = -reach; i <= reach; i++) w.push(Math.exp(-(i * i) / (2 * sigma * sigma)))
  const sum = w.reduce((a, b) => a + b)
  return v.map((_, i) => w.reduce((s, x, j) => s + (x / sum) * v[clamp(i + j - reach, 0, v.length - 1)], 0))
}

/** Something the followed players do or suffer, in clip seconds. */
interface Beat { t: number; who?: number }
interface KillBeat { t: number; who: number; at: Point; alone: boolean }
/** An enemy they have to do with, and when they must be in the frame; from `dead` on, where they fell. */
interface Foe { who: number; a: number; b: number; at?: Point; dead?: number }

/**
 * The action camera's plan of a clip, made up front so a moment looks the same however the viewer
 * got there. It follows the first focus player and the focus players on their side: close to them
 * and to every enemy they fight, slow at their kills, fast through waits, with a cut over long ones.
 */
export class ActionCamera implements Pace {
  /** What plays, in clip seconds; the time between two scenes is cut. */
  readonly scenes: [number, number][]
  readonly fast: [number, number][]
  /** How fast each of them runs. */
  private speeds: number[]
  readonly move = WHIP
  private r: Replay
  private radar: Radar
  private crew: number[]
  private kills: KillBeat[] = []
  private foes: Foe[] = []
  /** Seconds of watching at every DT of the clip. */
  private played: number[]
  private wide: number
  private paths: { from: number; boxes: Box[]; least: number[] }[] | null = null

  /** `wide`: the size of the still frame around the players, which the clip opens from. Null without a player to follow. */
  static plan(r: Replay, radar: Radar, wide: number): ActionCamera | null {
    const lead = r.clip.focus[0]
    return r.players[lead] ? new ActionCamera(r, radar, wide, lead) : null
  }

  private constructor(r: Replay, radar: Radar, wide: number, lead: number) {
    this.r = r
    this.radar = radar
    this.wide = wide
    const side = r.players[lead].side
    this.crew = r.clip.focus.filter((p) => r.players[p]?.side === side)
    const beats = this.beats()
    const waits = this.waits(beats)
    const forwards = waits.filter((w) => !w.cut)
    this.fast = forwards.map(({ a, b }) => [this.tickAt(a), this.tickAt(b)])
    this.speeds = forwards.map(({ a, b }) => Math.max(FAST, (b - a) / FAST_FOR))
    this.findFoes(beats)

    const len = this.len, n = Math.ceil(len / DT) + 1
    const last = this.kills[this.kills.length - 1]
    const speed = smooth(Array.from({ length: n }, (_, i) => {
      const s = i * DT
      let v = this.speeds[forwards.findIndex((w) => s >= w.a && s < w.b)] ?? 1
      for (const k of this.kills) if (s > k.t - LEAD && s < k.t + TAIL) v = Math.min(v, k === last ? SLOW_LAST : SLOW)
      return Math.log(v)
    }), 0.09 / DT)
    this.played = [0]
    for (let i = 1; i < n; i++) this.played.push(this.played[i - 1] + DT / Math.exp((speed[i - 1] + speed[i]) / 2))

    this.scenes = []
    let from = this.opening(beats)
    for (const w of waits) if (w.cut) {
      this.scenes.push([from, w.a])
      from = w.b
    }
    this.scenes.push([from, len])
    const start = r.start / r.tickrate
    this.scenes = this.scenes.map(([a, b]) => [a + start, b + start])
  }

  // Inside, seconds count from the clip's start.
  private get len() {
    return (this.r.end - this.r.start) / this.r.tickrate
  }
  private sec(tick: number) {
    return (tick - this.r.start) / this.r.tickrate
  }
  private tickAt(s: number) {
    return this.r.start + s * this.r.tickrate
  }
  private px(x: number, y: number): Point {
    return [(x - this.radar.pos_x) / this.radar.scale, (this.radar.pos_y - y) / this.radar.scale]
  }
  private pos(player: number, s: number): Point | null {
    const st = stateAt(this.r, player, clamp(this.tickAt(s), this.r.start, this.r.end))
    return st && Number.isFinite(st.x) && Number.isFinite(st.y) ? this.px(st.x, st.y) : null
  }
  private enemy(player: number) {
    return this.r.players[player]?.side !== this.r.players[this.crew[0]].side
  }

  /** Every hit and kill the followed players are part of, their work on the bomb; else the clip's labelled marks. */
  private beats(): Beat[] {
    const { r, len } = this, beats: Beat[] = []
    const ours = (p: number | undefined): p is number => p != null && this.crew.includes(p)
    for (const e of r.events) {
      const t = this.sec(e.t)
      if (t < 0 || t > len) continue
      if ((e.type === 'kill' || e.type === 'hurt') && e.attacker != null && this.enemy(e.attacker) !== this.enemy(e.victim)) {
        if (ours(e.attacker)) {
          beats.push({ t, who: e.victim })
          if (e.type === 'kill') {
            const killer = e.attacker
            const fired = r.shots.some((x) => (x.p === killer || x.p === e.victim) && this.sec(x.t) >= t - ALONE && this.sec(x.t) < t - 0.03)
            const at = Number.isFinite(e.x) && Number.isFinite(e.y) ? this.px(e.x, e.y) : this.pos(e.victim, t - 0.1)
            if (at) this.kills.push({ t, who: e.victim, at, alone: !fired })
          }
        } else if (ours(e.victim)) beats.push({ t, who: e.attacker })
      } else if ((e.type === 'defuse' || e.type === 'plant') && ours(e.by)) beats.push({ t })
      // Working on the bomb is the play, not a wait.
      else if ((e.type === 'defusing' || e.type === 'planting') && ours(e.by)) for (let u = t; u <= Math.min(len, this.sec(e.until)); u++) beats.push({ t: u })
    }
    // The marks only say what a clip is about when the followed players do nothing themselves.
    if (!beats.length) for (const m of r.clip.marks) if (m.label && this.sec(m.t) >= 0 && this.sec(m.t) <= len) beats.push({ t: this.sec(m.t) })
    return beats.sort((a, b) => a.t - b.t)
  }

  /** Where the clip opens: at its start, or shortly before the first beat when that is a wait away.
   * A cut or fast forward right after the start would come before the viewer knows where they are. */
  private opening(beats: Beat[]): number {
    const at = beats.length ? beats[0].t - CONTEXT : 0
    return at >= WAIT ? at : 0
  }

  /** Stretches with nothing going on after the first beat. A clip without a single beat plays through: nothing says what it is about. */
  private waits(beats: Beat[]): { a: number; b: number; cut: boolean }[] {
    if (!beats.length) return []
    const { len } = this, out: { a: number; b: number; cut: boolean }[] = []
    const add = (a: number, b: number) => b - a >= WAIT && out.push({ a, b, cut: b - a > CUT })
    beats.slice(1).forEach((x, i) => add(beats[i].t + HOLD + 0.5, x.t - CONTEXT))
    add(beats[beats.length - 1].t + HOLD + 0.5, len - 1.5)
    return out
  }

  /** Everyone they hit, kill, are hit by, shoot at (hit or not) or hold their aim on. */
  private findFoes(beats: Beat[]) {
    const { r, len } = this, enemies = r.players.filter((p) => this.enemy(p.index)).map((p) => p.index)
    const aim = (tick: number, player: number, who: number, yaw?: number) => {
      const a = stateAt(r, player, tick), b = stateAt(r, who, tick)
      if (!a || !b) return null
      const w = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI - (yaw ?? a.yaw)
      return { off: Math.abs((((w % 360) + 540) % 360) - 180), far: Math.hypot(b.x - a.x, b.y - a.y) }
    }
    for (const b of beats) if (b.who != null) this.foes.push({ who: b.who, a: b.t - CONTEXT, b: b.t + HOLD })
    for (const k of this.kills) this.foes.push({ who: k.who, a: k.t - CONTEXT, b: k.t + HOLD, at: k.at, dead: k.t })
    for (const s of r.shots) {
      if (!this.crew.includes(s.p)) continue
      let best: { who: number; off: number } | null = null
      for (const who of enemies) {
        const x = aim(s.t, s.p, who, s.yaw)
        if (x && x.off < SHOT && (!best || x.off < best.off)) best = { who, off: x.off }
      }
      if (best) this.foes.push({ who: best.who, a: this.sec(s.t) - CONTEXT * 0.6, b: this.sec(s.t) + HOLD })
    }
    for (const player of this.crew) for (const who of enemies) {
      let from: number | null = null
      for (let t = 0; t <= len + 0.05; t += 0.05) {
        const x = t <= len ? aim(this.tickAt(t), player, who) : null
        const on = !!x && x.off < AIM && x.far < AIM_FAR
        if (on && from === null) from = t
        if (!on && from !== null) {
          if (t - from >= AIM_FOR) this.foes.push({ who, a: from - 0.5, b: t + 0.3 })
          from = null
        }
      }
    }
  }

  private place(f: Foe, s: number) {
    return f.dead != null && s >= f.dead ? f.at! : this.pos(f.who, s)
  }

  // --- speed ---------------------------------------------------------------------------------

  watched(tick: number): number {
    const u = clamp(this.sec(tick) / DT, 0, this.played.length - 1), i = Math.floor(u), j = Math.min(this.played.length - 1, i + 1)
    return this.played[i] + (this.played[j] - this.played[i]) * (u - i)
  }

  tick(watched: number): number {
    const { played } = this
    let lo = 0, hi = played.length - 1
    // Past the end it goes on at normal speed, so whoever asks sees that the clip is over.
    if (watched >= played[hi]) return this.tickAt(hi * DT + watched - played[hi])
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (played[mid] <= watched) lo = mid
      else hi = mid
    }
    return this.tickAt((lo + clamp((watched - played[lo]) / (played[hi] - played[lo]), 0, 1)) * DT)
  }

  /** Seconds of watching since the latest kill of a followed player, null before the first. */
  sinceKill(tick: number): number | null {
    const s = this.sec(tick), k = this.kills.filter((k) => k.t <= s + 1e-6).pop()
    return k ? this.watched(tick) - this.watched(this.tickAt(k.t)) : null
  }

  /** How much a kill nearby darkens the map's edges (0…1), and the spot that stays bright (radar px). */
  dark(tick: number): { k: number; at: [x: number, y: number] } | null {
    const at = this.watched(tick)
    let best: { k: number; kill: KillBeat } | null = null
    for (const kill of this.kills) {
      const d = at - this.watched(this.tickAt(kill.t)), k = d < 0 ? ease(1 + d / 0.8) : ease(1 - d / 1.4)
      if (k > (best?.k ?? 0)) best = { k, kill }
    }
    if (!best) return null
    const [x, y] = best.kill.at, me = this.pos(this.crew[0], this.sec(tick))
    return { k: best.k, at: me ? [(x + me[0]) / 2, (y + me[1]) / 2] : [x, y] }
  }

  // --- view ----------------------------------------------------------------------------------

  /** A path per scene, as edges to hold and a smallest size, so it fits a canvas of any shape. */
  private planned() {
    if (this.paths) return this.paths
    const last = this.kills[this.kills.length - 1], start = this.r.start / this.r.tickrate, sigma = INERTIA / OUT
    const reach = Math.ceil(sigma * 2.5), world = (w: number) => Math.min(1024, w / this.radar.scale)
    let box: Box = [0, 1024, 0, 1024]
    return (this.paths = this.scenes.map(([a, b], scene) => {
      const from = this.watched((a) * this.r.tickrate), n = Math.max(1, Math.ceil((this.watched(b * this.r.tickrate) - from) / OUT))
      const boxes: Box[] = [], least: number[] = []
      for (let k = 0; k <= n; k++) {
        const s = clamp(this.sec(this.tick(from + k * OUT)), a - start, b - start)
        const near = this.foes.filter((f) => s >= f.a && s <= f.b).map((f) => this.place(f, s))
        const pts = [...this.crew.flatMap((p) => [this.pos(p, s), this.pos(p, s + AHEAD)]), ...near].filter((q) => q !== null)
        if (pts.length) box = boxOf(pts)
        boxes.push(box)
        const over = last && s > last.t + HOLD + 0.4
        least.push(scene === 0 && k * OUT < INTRO ? this.wide : world(near.length ? FIGHT_WORLD : IDLE_WORLD) * (over ? OUTRO : 1))
      }
      // The edges hold still over the stretch they are smoothed over, so nobody is cut off while
      // the camera is still on its way.
      const edge = (i: 0 | 1 | 2 | 3) => smooth(boxes.map((_, k) => {
        let e = boxes[k][i]
        for (let j = Math.max(0, k - reach); j <= Math.min(n, k + reach); j++) e = i % 2 ? Math.max(e, boxes[j][i]) : Math.min(e, boxes[j][i])
        return e
      }), sigma)
      const [l, r, t, d] = [edge(0), edge(1), edge(2), edge(3)]
      return { from, boxes: boxes.map((_, k): Box => [l[k], r[k], t[k], d[k]]), least: smooth(least, sigma) }
    }))
  }

  /** The view at a tick of a scene, for a canvas `aspect` times as wide as it is high. */
  scene(i: number, tick: number, aspect: number): View {
    const { from, boxes, least } = this.planned()[i], [w, h] = shapeOf(aspect)
    const at = this.watched(tick), u = clamp((at - from) / OUT, 0, boxes.length - 1), k = Math.floor(u), f = u - k
    const next = Math.min(boxes.length - 1, k + 1)
    const around = (j: number): [number, number, number] => {
      const [l, r, t, b] = boxes[j]
      return [(l + r) / 2, (t + b) / 2, Math.log(Math.min(1024, Math.max((r - l) / (FILL_W * w), (b - t) / (FILL_H * h), least[j])))]
    }
    const A = around(k), B = around(next), s = this.sec(tick)
    let [x, y, size] = A.map((v, j) => v + (B[j] - v) * f)
    size = Math.exp(size)
    const mine = this.crew.map((p) => this.pos(p, s)).filter((q) => q !== null)
    const needs = (pts: Point[], room: number) => Math.max(0, ...pts.map(([px, py]) => Math.max(Math.abs(px - x) / w, Math.abs(py - y) / h) * 2 * room))
    // Never lose the players, however far the camera lags behind.
    size = Math.max(size, needs(mine, 1.12))

    // Every kill pulls at the frame by itself and the pulls add up: picking the strongest one would
    // jerk where two kills follow each other closely.
    const last = this.kills[this.kills.length - 1]
    const near = this.kills.flatMap((kill) => {
      const d = at - this.watched(this.tickAt(kill.t)), rise = kill.alone ? 1.1 : 0.35
      return d <= -rise ? [] : [{ kill, z: d < 0 ? ease(1 + d / rise) : Math.exp(-d / (kill.alone ? 1.1 : 0.55)) }]
    })
    // A single shot's frame stays where it is: swinging along with the one bullet is too much.
    const pulls = near.filter(({ kill }) => !kill.alone), total = Math.max(1, pulls.reduce((n, { z }) => n + z, 0)), x0 = x, y0 = y
    for (const { kill, z } of pulls) {
      x += ((kill.at[0] - x0) * PULL * z) / total
      y += ((kill.at[1] - y0) * PULL * z) / total
    }
    // The pull must not leave the players behind at the other edge.
    const open = size = Math.max(size, needs(mine, 1.12))
    for (const { kill, z } of near) {
      const closer = open * (1 - PUNCH * (kill.alone ? PUNCH_ALONE : kill === last ? PUNCH_LAST : 1) * z)
      // It stops where a player or an enemy of this fight would leave the frame. Always the same
      // enemies for one kill: someone joining half way would jerk the zoom.
      const others = this.foes.filter((q) => q.a <= kill.t && q.b >= kill.t).map((q) => this.place(q, s) ?? q.at ?? null).filter((q) => q !== null)
      size = Math.min(size, Math.max(closer, needs([...mine, kill.at, ...others], 1.2)))
    }
    return this.onMap(x, y, size)
  }

  /** One frame that holds a whole scene, for viewers who want less motion. */
  still(i: number, aspect: number): View {
    const { boxes, least } = this.planned()[i], [w, h] = shapeOf(aspect)
    const l = Math.min(...boxes.map((b) => b[0])), r = Math.max(...boxes.map((b) => b[1])), t = Math.min(...boxes.map((b) => b[2])), d = Math.max(...boxes.map((b) => b[3]))
    return this.onMap((l + r) / 2, (t + d) / 2, Math.min(1024, Math.max((r - l) / (FILL_W * w), (d - t) / (FILL_H * h), Math.min(...least))))
  }

  private onMap(x: number, y: number, size: number): View {
    size = Math.min(1024, size)
    return [clamp(x - size / 2, 0, 1024 - size), clamp(y - size / 2, 0, 1024 - size), size]
  }

  /** How strong the look of fast forward is (0…1), for how long it has been there (s), and the
   * speed its label says. It fades
   * in and out by itself over the edges of the stretch, however suddenly the speed changes. */
  forward(tick: number): { k: number; age: number; speed: number } {
    const at = this.watched(tick), soft = (u: number) => { const c = clamp(u, 0, 1); return c * c * c * (c * (6 * c - 15) + 10) }
    let best = { k: 0, age: 0, speed: FAST }
    for (const [i, [a, b]] of this.fast.entries()) {
      const from = this.watched(a) - FADE * 0.5, to = this.watched(b) + FADE * 0.6
      const k = Math.min(soft((at - from) / FADE), soft((to - at) / (FADE * 1.2)))
      if (k > best.k) best = { k, age: at - from, speed: Math.round(this.speeds[i]) }
    }
    return best
  }
}
/** Seconds the look of fast forward takes to come in. */
const FADE = 0.7
