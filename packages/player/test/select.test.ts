import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readClip, readMatch, stateAt, decode, type Clip } from '@radarclip/format'
import { expect, it } from 'vitest'
import { hudItems, RadarclipPlayer, type StateKey } from '../src/player.js'

function recordingCanvas() {
  const texts: string[] = []
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (t, k) => {
      if (k in t) return t[k]
      if (k === 'measureText') return (s: string) => ({ width: [...s].length * 7 })
      if (k === 'createRadialGradient' || k === 'createLinearGradient') return () => ({ addColorStop() {} })
      if (k === 'fillText') return (text: string) => texts.push(text)
      return () => {}
    },
    set: (t, k, v) => ((t[k] = v), true),
  })
  const canvas = {
    getContext: () => ctx, clientWidth: 400, clientHeight: 300, width: 0, height: 0, style: {},
    addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
  } as unknown as HTMLCanvasElement
  return { canvas, texts, ctx: ctx as Record<string, unknown> }
}

const fixture = (name: string) => readFileSync(join(import.meta.dirname, '../../../spec/fixtures', name), 'utf8')
const ancient = () => readClip(fixture('ancient-r7-short.radarclip.json'))

async function player(clip: Clip, select = true) {
  const rec = recordingCanvas()
  const p = new RadarclipPlayer(rec.canvas, { interactive: false, icon: false, select })
  await p.load(clip)
  return { p, texts: rec.texts, ctx: rec.ctx }
}

it('selects a player and reports it in the state', async () => {
  const { p } = await player(await ancient())
  const changes: ReadonlySet<StateKey>[] = []
  p.onChange((_, changed) => changes.push(changed))
  p.select(2)
  expect(p.selected).toBe(2)
  expect(p.state.selected).toBe(2)
  expect(changes.at(-1)?.has('selected')).toBe(true)
  p.select(99)
  expect(p.selected).toBeNull()
})

it("shows the selected player's HP in the HUD and their name on the map", async () => {
  const clip = await ancient()
  const { p, texts } = await player(clip)
  const t = 2900 / 64
  const ix = decode(clip).players.findIndex((q) => stateAt(decode(clip), q.index, 2900) != null)
  p.seek(t)
  texts.length = 0
  p.select(ix)
  const st = stateAt(p.replay, ix, 2900)!
  expect(texts).toContain(p.replay.players[ix].name)
  expect(texts).toContain(String(st.hp))
})

it('shows no HUD without the select option', async () => {
  const clip = await ancient()
  const drawn = async (select: boolean) => {
    const { p, texts } = await player(clip, select)
    p.seek(2900 / 64)
    p.select(2)
    texts.length = 0
    p.seek(2901 / 64)
    return texts.length
  }
  expect(await drawn(false)).toBeLessThan(await drawn(true))
})

it("lists the selected player's grenades from the match detail, in a fixed order", async () => {
  const match = await readMatch(fixture('nuke-r1-2.radarclip-match.json'))
  // A player who holds two flashbangs at some point of a round.
  for (const round of match.rounds) {
    const d = round.detail!
    for (let ix = 0; ix < d.players.length; ix++) {
      const list = d.players[ix].gear
      for (let i = 0; i < list.length; i += 2) {
        const gear = d.gear[list[i + 1]]
        if (gear.filter((g) => g === 'Flashbang').length < 2) continue
        const frame = list[i]
        const rep = decode(round.clip)
        const tick = rep.start + frame * rep.step
        if (!stateAt(rep, ix, tick)) continue
        const { p, texts } = await player(round.clip)
        await p.load(round.clip, d)
        p.seek(tick / rep.tickrate)
        texts.length = 0
        p.select(ix)
        // Without icons (icon: false) each grenade shows as a short word.
        const nades = texts.filter((s) => ['Smoke', 'Flash', 'HE', 'Molly', 'Inc', 'Decoy'].includes(s))
        expect(nades.filter((s) => s === 'Flash')).toHaveLength(2)
        const order = ['Molly', 'Inc', 'Decoy', 'Smoke', 'Flash', 'HE']
        expect([...nades].sort((a, b) => order.indexOf(a) - order.indexOf(b))).toEqual(nades)
        return
      }
    }
  }
  throw new Error('no player with two flashbangs in the fixture')
})

it('shows grenades, kit and helmet from the clip itself, the same as from the match detail', async () => {
  const match = await readMatch(fixture('nuke-r1-2.radarclip-match.json'))
  const round = match.rounds[1]
  const clip = await readClip(fixture('nuke-r2-full.radarclip.json')) // the same round, cut from the demo
  const plain: Clip = JSON.parse(JSON.stringify(clip))
  delete plain.gear
  for (const { track } of plain.players) { delete track.gear; delete track.helmet; delete track.kit }
  const hud = async (c: Clip, detail?: typeof round.detail) => {
    const { p, texts } = await player(c)
    await p.load(c, detail)
    const out: string[][] = []
    for (const s of [2, 15, 30]) for (let ix = 0; ix < c.players.length; ix++) {
      p.seek(s)
      p.select(null)
      p.select(ix)
      texts.length = 0
      p.seek(s)
      out.push(texts.filter((x) => ['Smoke', 'Flash', 'HE', 'Molly', 'Inc', 'Decoy', 'Kit'].includes(x)))
    }
    return out
  }
  const own = await hud(clip)
  expect(own).toEqual(await hud(round.clip, round.detail))
  expect(own.flat()).toEqual(expect.arrayContaining(['Smoke', 'Flash', 'Kit']))
  // Without loadouts only the item in hand is left, and no kit.
  const bare = await hud(plain)
  expect(bare.every((items) => items.length <= 1)).toBe(true)
  expect(bare.flat()).not.toContain('Kit')
})

it('lists every item once, with only the one in hand marked', () => {
  const gear = ['AK-47', 'C4 Explosive', 'Flashbang', 'Flashbang', 'Glock-18', 'Smoke Grenade', 'knife_t']
  const row = (held?: string, g = gear) => hudItems(g, held).map((i) => (i.held ? `[${i.item}]` : i.item))
  expect(row('AK-47')).toEqual(['[AK-47]', 'Glock-18', 'knife_t', 'C4 Explosive', 'Smoke Grenade', 'Flashbang', 'Flashbang'])
  expect(row('Flashbang')).toEqual(['AK-47', 'Glock-18', 'knife_t', 'C4 Explosive', 'Smoke Grenade', '[Flashbang]', 'Flashbang'])
  // The knife is always there, so taking it out moves nothing.
  expect(row('knife_t')).toEqual(['AK-47', 'Glock-18', '[knife_t]', 'C4 Explosive', 'Smoke Grenade', 'Flashbang', 'Flashbang'])
  // Grenades in the game's order.
  expect(row(undefined, ['High Explosive Grenade', 'Flashbang', 'Smoke Grenade', 'Decoy Grenade', 'Molotov']))
    .toEqual(['Molotov', 'Decoy Grenade', 'Smoke Grenade', 'Flashbang', 'High Explosive Grenade'])
  // A grenade just thrown can be in hand still when the loadout has lost it.
  expect(row('Molotov', ['Glock-18'])).toEqual(['Glock-18', '[Molotov]'])
  expect(row('AWP', [])).toEqual(['[AWP]'])
  expect(row(undefined, [])).toEqual([])
})

it('keeps HP and armor in place whatever the player has', async () => {
  const match = await readMatch(fixture('nuke-r1-2.radarclip-match.json'))
  const round = match.rounds[1]
  const at: { now: [number, number][] } = { now: [] }
  const { p, ctx } = await player(round.clip)
  await p.load(round.clip, round.detail)
  // No icons here: keep the words that stand in for them as narrow as the icons are.
  ctx.measureText = (s: string) => ({ width: [...s].length * (String(ctx.font).includes('Mono') ? 7 : 2) })
  ctx.fillText = (text: string, x: number, y: number) => {
    // The HUD's numbers are the only ones in Geist Mono at this size and height.
    if (/^\d+$/.test(text) && String(ctx.font).includes('Mono') && y > 260) at.now.push([x, y])
  }
  const starts = new Set<string>()
  let alive = 0
  for (let ix = 0; ix < round.clip.players.length; ix++) {
    p.select(ix)
    for (let s = 0; s < 60; s += 3) {
      at.now = []
      p.seek(s)
      if (at.now.length === 2) alive++
      else expect(at.now).toHaveLength(1) // dead: a dimmed 0 where HP was
      for (const [x, y] of at.now) starts.add(`${x.toFixed(2)}, ${y.toFixed(2)}`)
    }
  }
  expect(alive).toBeGreaterThan(20)
  expect([...starts]).toHaveLength(2)
})

it('marks each free grenade slot with a dot, only when the loadout is known', async () => {
  const clip = await readClip(fixture('nuke-r2-full.radarclip.json'))
  const plain: Clip = JSON.parse(JSON.stringify(clip))
  delete plain.gear
  for (const { track } of plain.players) { delete track.gear; delete track.helmet; delete track.kit }
  const words = ['Smoke', 'Flash', 'HE', 'Molly', 'Inc', 'Decoy']
  const seen = new Set<number>()
  for (const c of [clip, plain]) {
    const { p, ctx, texts } = await player(c)
    let dots = 0, lastDot = 0, firstNade = Infinity
    // Only the HUD's dots are this small.
    ctx.arc = (x: number, _y: number, r: number) => { if (Math.abs(r - 1.25) < 0.01) { dots++; lastDot = x } }
    const fill = ctx.fillText
    ctx.fillText = (text: string, x: number, y: number) => {
      if (words.includes(text)) firstNade = Math.min(firstNade, x)
      fill(text, x, y)
    }
    const rep = decode(c)
    for (let ix = 0; ix < c.players.length; ix++) {
      p.select(ix)
      for (let s = 0; s < 60; s += 3) {
        dots = 0; lastDot = 0; firstNade = Infinity
        texts.length = 0
        p.seek(s)
        const nades = texts.filter((x) => words.includes(x)).length
        const alive = !!stateAt(rep, ix, Math.min(rep.end, Math.max(rep.start, s * rep.tickrate)))
        expect(dots).toBe(c === clip && alive ? 4 - nades : 0)
        expect(lastDot).toBeLessThan(firstNade) // filled from the right
        if (c === clip && alive) seen.add(dots)
      }
    }
  }
  expect(seen.size).toBeGreaterThan(2)
})

it('clears the selection with a tap on a free spot', async () => {
  const { p } = await player(await ancient())
  p.seek(2900 / 64)
  p.select(2)
  ;(p as unknown as { tap(x: number, y: number): void }).tap(2, 2)
  expect(p.selected).toBeNull()
})

it('clears the selection on a new clip', async () => {
  const clip = await ancient()
  const { p } = await player(clip)
  p.select(1)
  await p.load(clip)
  expect(p.selected).toBeNull()
})

it('shows heights only for players near the reference player, the selected one if any', async () => {
  const match = await readMatch(fixture('nuke-r1-2.radarclip-match.json'))
  const heightsAt = (texts: string[]) => texts.filter((s) => /[▲▼]\d+ m$/.test(s)).map((s) => s.replace(/ [▲▼]\d+ m$/, ''))
  let checked = 0
  for (const round of match.rounds) {
    const rep = decode(round.clip)
    const { p, texts } = await player(round.clip)
    for (let tick = rep.start; tick <= rep.end; tick += 64 * 2) {
      p.select(null)
      for (const ref of [null, ...rep.players.map((q) => q.index)]) {
        if (ref != null && !(stateAt(rep, ref, tick)?.hp ?? 0)) continue
        p.select(ref)
        texts.length = 0
        p.seek(tick / rep.tickrate)
        const from = ref ?? round.clip.focus?.[0]
        const at = from != null ? stateAt(rep, from, tick) : null
        for (const label of heightsAt(texts)) {
          const exact = rep.players.findIndex((q) => q.name === label)
          const ix = exact >= 0 ? exact : rep.players.findIndex((q) => q.name.startsWith(label.replace(/…$/, '')))
          const st = stateAt(rep, ix, tick)!
          expect(ix).not.toBe(from)
          expect(Math.hypot(st.x - at!.x, st.y - at!.y)).toBeLessThan(600)
          expect(Math.abs(st.z - at!.z)).toBeGreaterThanOrEqual(120)
          checked++
        }
      }
    }
  }
  // Nuke stacks floors, so some heights must show.
  expect(checked).toBeGreaterThan(0)
})
