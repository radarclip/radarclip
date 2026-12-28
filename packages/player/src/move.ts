type G = CanvasRenderingContext2D

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v))
const inOut = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2)

/** What the drawing of a move needs besides the frame under it. */
export interface MoveStyle {
  /** How far through the move (0…1), and the seconds it skips. */
  u: number
  skips: number
  dpr: number
  font: string
  me: string
  fg: string
  bg: string
}

/** The line of the rule that is not filled yet (the design system's border colour). */
const RULE = '#5b6470'

/** "88 seconds later" over a thin rule that fills while the time passes and reaches a little past the text. */
function later(g: G, W: number, H: number, { u, skips, dpr, font, me, fg, bg }: MoveStyle) {
  const side = Math.min(W, H)
  const px = Math.max(13 * dpr, side * 0.046), rule = Math.max(1.5 * dpr, px * 0.115)
  const sec = Math.round(skips), text = `${sec} ${sec === 1 ? 'second' : 'seconds'} later`
  g.save()
  g.globalAlpha = clamp(Math.min(u, 1 - u) * 6)
  g.textAlign = 'center'
  g.textBaseline = 'alphabetic'
  g.font = `600 ${px}px ${font}`
  const w = g.measureText(text).width + px * 1.08, x = W / 2 - w / 2, y = H - Math.max(8 * dpr, side * 0.036) - rule
  g.shadowColor = bg
  g.shadowBlur = px * 0.4
  g.fillStyle = fg
  g.fillText(text, W / 2, y - px * 0.48)
  g.shadowBlur = 0
  for (const [len, color] of [[w, RULE], [w * inOut(u), me]] as const) {
    g.fillStyle = color
    g.beginPath()
    g.roundRect(x, y, len, rule, rule / 2)
    g.fill()
  }
  g.restore()
}

/** Over the skipped time running fast: muted, with the way the focus player took (canvas px). */
export function drawTravel(g: G, W: number, H: number, path: [number, number][], s: MoveStyle) {
  const k = Math.min(1, Math.sin(Math.PI * s.u) * 1.6), side = Math.min(W, H)
  g.save()
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.globalCompositeOperation = 'saturation'
  g.fillStyle = `rgba(128,128,128,${0.7 * k})`
  g.fillRect(0, 0, W, H)
  g.globalCompositeOperation = 'source-over'
  g.fillStyle = `rgba(11,13,16,${0.42 * k})`
  g.fillRect(0, 0, W, H)
  if (path.length > 1) {
    g.lineCap = g.lineJoin = 'round'
    g.strokeStyle = s.me
    for (const [w, a] of [[0.024, 0.2], [0.007, 1]]) {
      g.globalAlpha = a * k
      g.lineWidth = side * w
      g.beginPath()
      path.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)))
      g.stroke()
    }
    const [x, y] = path[path.length - 1]
    g.globalAlpha = k
    g.fillStyle = '#fff'
    g.beginPath()
    g.arc(x, y, side * 0.012, 0, Math.PI * 2)
    g.fill()
  }
  g.restore()
  later(g, W, H, s)
}

/** Reduced motion: through dark from one still scene to the next, never both on top of each other. */
export function drawFade(g: G, W: number, H: number, s: MoveStyle) {
  g.save()
  g.setTransform(1, 0, 0, 1, 0, 0)
  g.fillStyle = `rgba(11,13,16,${inOut(clamp(Math.min(s.u, 1 - s.u) / 0.38))})`
  g.fillRect(0, 0, W, H)
  g.restore()
  later(g, W, H, s)
}
