// The action camera's look, drawn over the player's own frame in canvas px.
type G = CanvasRenderingContext2D
type Point = [x: number, y: number]
export type Layer = HTMLCanvasElement | OffscreenCanvas

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v))
const inOut = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2)
/** The same "random" share (0…1) for the same number, so a paused frame stands still. */
const rnd = (n: number) => {
  const x = Math.sin(n * 127.1) * 43758.5453
  return x - Math.floor(x)
}

/** A canvas to draw on off-screen; null where there is none (outside a browser). */
export function layer(W: number, H: number): Layer | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(W, H)
  return typeof document !== 'undefined' ? Object.assign(document.createElement('canvas'), { width: W, height: H }) : null
}

/** Pictures drawn over each other to blur a whip pan. */
const TAPS = 30
/** How much of the picture's colour fast forward takes, and how strong the look of tape is. */
const GREY = 0.7
const TAPE = 0.35

/**
 * A cut as a whip pan: the end of one scene and the start of the next fly past side by side, the way
 * the action moves on the map, with "+77 s" over it. `u` is how far through (0…1).
 */
export function drawWhip(g: G, W: number, H: number, a: Layer, b: Layer, s: { u: number; dir: Point; skips: number; font: string }) {
  const { u, dir } = s, side = Math.min(W, H)
  const flat = Math.abs(dir[0]) >= Math.abs(dir[1]), sign = Math.sign(flat ? dir[0] : dir[1]) || 1
  const way = flat ? W : H, blur = 0.34 * Math.sin(Math.PI * u) ** 2
  g.save()
  g.setTransform(1, 0, 0, 1, 0, 0)
  for (let i = 0; i < TAPS; i++) {
    // Each one weighs as much as all before it together on average: an even blur.
    g.globalAlpha = 1 / (i + 1)
    const at = -sign * way * inOut(clamp(u + (i / (TAPS - 1) - 0.5) * blur)), next = at + sign * way
    g.drawImage(a, flat ? at : 0, flat ? 0 : at)
    g.drawImage(b, flat ? next : 0, flat ? 0 : next)
  }
  g.globalAlpha = clamp(Math.min(u, 1 - u) * 7)
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.font = `700 ${side * 0.15}px ${s.font}`
  g.shadowColor = 'rgba(0,0,0,.85)'
  g.shadowBlur = side * 0.04
  g.fillStyle = '#fff'
  g.fillText(`+${Math.round(s.skips)} s`, W / 2 + (u - 0.5) * W * 0.1, H / 2)
  g.restore()
}

/** Dims the map around the spot where the action is. */
export function drawEdges(g: G, W: number, H: number, [x, y]: Point, strength: number) {
  const side = Math.min(W, H), shade = g.createRadialGradient(x, y, side * 0.28, x, y, side * 0.95)
  shade.addColorStop(0, 'rgba(6,8,11,0)')
  shade.addColorStop(1, `rgba(6,8,11,${strength})`)
  g.save()
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.fillStyle = shade
  g.fillRect(0, 0, W, H)
  g.restore()
}

/** Fast forward: the map loses its colour, a tape band drifts through, and everyone leaves a trail. */
export function drawForward(g: G, W: number, H: number, s: {
  /** How strong it is (0…1), for how long it has been there, and the seconds watched so far. */
  k: number
  age: number
  now: number
  speed: number
  trails: { color: string; pts: Point[] }[]
  font: string
}) {
  const { k, now } = s, side = Math.min(W, H), tape = TAPE * k
  g.save()
  g.setTransform(1, 0, 0, 1, 0, 0)
  // One soft tracking band shifts the picture a little. It comes in from above when the look
  // begins, and its wobble glides instead of jumping.
  const band = H * 0.13, top = ((s.age * 0.42) % 1) * (H + band) - band, strips = 12, strip = band / strips
  const wobble = (i: number) => {
    const t = now * 9 + i * 0.37, a = Math.floor(t), u = t - a, f = u * u * (3 - 2 * u)
    return rnd(a + i * 31) * (1 - f) + rnd(a + 1 + i * 31) * f
  }
  for (let i = 0; i < strips; i++) {
    const y = top + i * strip, swell = Math.sin(((i + 0.5) / strips) * Math.PI)
    if (y < 0 || y + strip > H) continue
    g.globalAlpha = 0.85
    g.drawImage(g.canvas, 0, y, W, strip, (wobble(i) - 0.35) * W * 0.05 * tape * swell, y, W, strip + 1)
    g.globalAlpha = 1
    g.fillStyle = `rgba(200,192,255,${0.2 * tape * swell})`
    g.fillRect(0, y, W, strip + 1)
  }
  // Specks light up and go out again, each in its own time.
  for (let i = 0; i < 8; i++) {
    const t = now * 4 + rnd(i * 7), life = t % 1, at = Math.floor(t) * 8 + i
    g.fillStyle = `rgba(255,255,255,${0.5 * tape * rnd(at) * Math.sin(life * Math.PI)})`
    g.fillRect((rnd(at * 5) + life * 0.02) * W, top + rnd(at * 3) * band, W * 0.04 * rnd(at * 2), Math.max(1, H * 0.0025))
  }
  const line = Math.max(2, Math.round(H / 180))
  g.fillStyle = `rgba(0,0,0,${0.16 * tape})`
  for (let y = 0; y < H; y += line * 2) g.fillRect(0, y, W, line)
  // The map loses its colour instead of its light, so the trails stand out.
  g.globalCompositeOperation = 'saturation'
  g.fillStyle = `rgba(128,128,128,${GREY * k})`
  g.fillRect(0, 0, W, H)
  g.globalCompositeOperation = 'source-over'
  g.fillStyle = `rgba(11,13,16,${0.16 * k})`
  g.fillRect(0, 0, W, H)

  g.lineCap = g.lineJoin = 'round'
  s.trails.forEach(({ color, pts }, who) => {
    g.strokeStyle = color
    for (let i = 1; i < pts.length; i++) {
      const f = i / pts.length
      for (const [w, a] of [[0.03, 0.26], [0.009, 0.95]]) {
        g.globalAlpha = a * f * k
        g.lineWidth = side * w * (0.3 + 0.7 * f)
        g.beginPath()
        g.moveTo(...pts[i - 1])
        g.lineTo(...pts[i])
        g.stroke()
      }
    }
    // Sparks of light run along the trail towards the player.
    const end = pts[pts.length - 1]
    if (pts.length < 3 || Math.hypot(pts[0][0] - end[0], pts[0][1] - end[1]) < side * 0.04) return
    g.fillStyle = '#fff'
    g.shadowColor = color
    g.shadowBlur = side * 0.02
    for (let j = 0; j < 3; j++) {
      const f = (now * 1.5 + j / 3 + rnd(who)) % 1, at = f * (pts.length - 1), i = Math.min(pts.length - 2, Math.floor(at)), r = at - i
      g.globalAlpha = k * f
      g.beginPath()
      g.arc(pts[i][0] + (pts[i + 1][0] - pts[i][0]) * r, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * r, side * 0.0055, 0, Math.PI * 2)
      g.fill()
    }
    g.shadowBlur = 0
  })

  // Three chevrons running to the right, then the speed: one group, all centred on one line by
  // what is drawn (digits have no descender, and the × is small).
  const px = side * 0.085, y = H - px * 0.75, n = `${s.speed}`
  g.font = `700 ${px}px ${s.font}`
  g.textAlign = 'left'
  g.textBaseline = 'alphabetic'
  g.shadowColor = 'rgba(0,0,0,.8)'
  g.shadowBlur = px * 0.3
  g.fillStyle = g.strokeStyle = '#fff'
  g.lineWidth = px * 0.13
  g.lineCap = 'square'
  g.lineJoin = 'miter'
  const middle = (t: string) => {
    const b = g.measureText(t)
    return y + ((b.actualBoundingBoxAscent || 0) - (b.actualBoundingBoxDescent || 0)) / 2
  }
  const x = W - px * 0.5 - g.measureText(`${n}×`).width, step = px * 0.4, wide = px * 0.24, high = px * 0.27
  g.globalAlpha = k
  g.fillText(n, x, middle('8'))
  g.fillText('×', x + g.measureText(n).width, middle('×'))
  for (let i = 0; i < 3; i++) {
    const cx = x - px * 0.625 - wide - (2 - i) * step
    g.globalAlpha = k * (0.25 + 0.75 * clamp(1 - ((now * 3 - i / 3 + 9) % 1) * 1.4))
    g.beginPath()
    g.moveTo(cx, y - high)
    g.lineTo(cx + wide, y)
    g.lineTo(cx, y + high)
    g.stroke()
  }
  g.restore()
}
