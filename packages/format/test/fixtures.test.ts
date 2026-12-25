import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { decode, readClip, readMatch, stateAt, writeClip, writeMatch } from '../src/index.js'

const dir = join(import.meta.dirname, '../../../spec/fixtures')
const fixtures = readdirSync(dir).filter((f) => f.endsWith('.radarclip.json'))

describe.each(fixtures)('%s', (file) => {
  const text = readFileSync(join(dir, file), 'utf8')
  const expected = JSON.parse(readFileSync(join(dir, file.replace('.radarclip.json', '.frames.json')), 'utf8'))

  it('decodes like the Rust reference decoder', async () => {
    const r = decode(await readClip(text))
    expect(r.players.length).toBe(expected.players.length)
    r.players.forEach((p, i) => {
      for (let f = 0; f < r.frames; f++) {
        const want = expected.players[i][f]
        if (want === null) {
          expect(p.alive[f], `player ${i} frame ${f}`).toBe(0)
          continue
        }
        // Clips that know what players carry have three more columns.
        const [x, y, z, yaw, hp, armor, weapon, place, gear = -1, helmet = 0, kit = 0] = want
        expect(p.alive[f], `player ${i} frame ${f}`).toBe(1)
        expect(Math.abs(p.x[f] - x)).toBeLessThan(0.05)
        expect(Math.abs(p.y[f] - y)).toBeLessThan(0.05)
        expect(Math.abs(p.z[f] - z)).toBeLessThan(0.05)
        expect(Math.abs(((p.yaw[f] - yaw + 540) % 360) - 180)).toBeLessThan(0.05)
        expect([p.hp[f], p.armor[f], p.weapon[f], p.place[f]]).toEqual([hp, armor, weapon, place])
        expect([p.gear[f], p.helmet[f], p.kit[f]], `player ${i} frame ${f}`).toEqual([gear, helmet, kit])
      }
    })
  })

  it('survives deflate round trip', async () => {
    const clip = await readClip(text)
    const bytes = await writeClip(clip)
    expect(bytes.length).toBeLessThan(text.length / 2)
    expect(await readClip(bytes)).toEqual(clip)
  })

  it('interpolates between frames', async () => {
    const r = decode(await readClip(text))
    const p = r.players.findIndex((pl) => pl.alive[0] && pl.alive[1])
    const a = stateAt(r, p, r.start)!, b = stateAt(r, p, r.start + r.step)!, mid = stateAt(r, p, r.start + r.step / 2)!
    expect(mid.x).toBeCloseTo((a.x + b.x) / 2, 3)
    expect(stateAt(r, p, r.start - 1)).toBeNull()
  })

  it('has a position at every tick a player is alive, also right before a death', async () => {
    const r = decode(await readClip(text))
    for (const p of r.players) {
      for (let t = r.start; t <= r.end; t++) {
        const st = stateAt(r, p.index, t)
        if (st) expect(Number.isFinite(st.x) && Number.isFinite(st.y) && Number.isFinite(st.yaw), `player ${p.index} tick ${t}`).toBe(true)
      }
    }
  })
})

it('rejects other major versions', async () => {
  await expect(readClip('{"format":"radarclip/2"}')).rejects.toThrow(/newer reader/)
})

it('reads frame areas and rejects broken ones', async () => {
  const clip = JSON.parse(readFileSync(join(dir, fixtures[0]), 'utf8'))
  const frame = [{ x: -400, y: -1200, r: 1700 }]
  expect((await readClip(JSON.stringify({ ...clip, frame }))).frame).toEqual(frame)
  await expect(readClip(JSON.stringify({ ...clip, frame: [{ x: 0, y: 0 }] }))).rejects.toThrow(/frame/)
})

describe('radarclip-match/1', () => {
  const text = readFileSync(join(dir, 'nuke-r1-2.radarclip-match.json'), 'utf8')

  it('reads the reference match and every round as a clip', async () => {
    const m = await readMatch(text)
    expect(m.rounds.map((r) => r.number)).toEqual([1, 2])
    for (const r of m.rounds) {
      expect(r.keys.length).toBe(r.clip.players.length)
      expect(decode(r.clip).players.length).toBe(r.clip.players.length)
    }
  })

  it('keeps each round\'s detail next to its clip', async () => {
    const m = await readMatch(text)
    for (const r of m.rounds) {
      expect(r.detail?.players.length).toBe(r.clip.players.length)
      expect(r.detail?.gear.length).toBeGreaterThan(0)
    }
  })

  it('survives deflate round trip', async () => {
    const m = await readMatch(text)
    const bytes = await writeMatch(m)
    expect(bytes.length).toBeLessThan(text.length / 3)
    expect(await readMatch(bytes)).toEqual(m)
  })

  it('names the round whose clip is broken, and asks for a newer reader for newer formats', async () => {
    const broken = JSON.parse(text)
    broken.rounds[1].clip.players[0].track.k.pop()
    await expect(readMatch(JSON.stringify(broken))).rejects.toThrow(/round 2/)
    await expect(readMatch(JSON.stringify({ ...JSON.parse(text), format: 'radarclip-match/2' }))).rejects.toThrow(/newer reader/)
  })
})

describe('knife and zeus', () => {
  const text = readFileSync(join(dir, fixtures[0]), 'utf8')

  it('decode to empty lists when a clip has none', async () => {
    const clip = await readClip(text)
    delete clip.knife
    delete clip.zeus
    const r = decode(clip)
    expect([r.knife, r.zeus]).toEqual([[], []])
  })

  it('decode Δ-coded like shots', async () => {
    const clip = await readClip(text)
    clip.knife = { t: [100, 30], p: [0, 1], yaw: [90, -45] }
    clip.zeus = { t: [400], p: [2], yaw: [180] }
    const r = decode(clip)
    expect(r.knife).toEqual([{ t: 100, p: 0, yaw: 90 }, { t: 130, p: 1, yaw: -45 }])
    expect(r.zeus).toEqual([{ t: 400, p: 2, yaw: 180 }])
  })

  it('are checked like shots', async () => {
    const clip = JSON.parse(text)
    clip.knife = { t: [1, 2], p: [0], yaw: [0, 0] }
    await expect(readClip(JSON.stringify(clip))).rejects.toThrow('knife arrays differ in length')
  })
})

describe('what players carry', () => {
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'))
  const nuke = () => read('nuke-r2-full.radarclip.json')

  it('comes with a player\'s state', async () => {
    const r = decode(await readClip(JSON.stringify(nuke())))
    const states = r.players.map((p) => stateAt(r, p.index, r.start + 10 * r.step)!)
    expect(states.every((s) => s.gear.length > 0)).toBe(true)
    expect(states.some((s) => s.helmet)).toBe(true)
    expect(states.some((s) => s.kit)).toBe(true)
  })

  it('is empty in a clip made before it', async () => {
    const clip = read('ancient-r7-short.radarclip.json')
    expect(clip.gear).toBeUndefined()
    const r = decode(await readClip(JSON.stringify(clip)))
    const p = r.players.findIndex((pl) => pl.alive[0])
    expect(stateAt(r, p, r.start)).toMatchObject({ gear: [], helmet: false, kit: false })
  })

  it('is checked', async () => {
    const refuses = async (change: (c: ReturnType<typeof nuke>) => void, why: RegExp) => {
      const clip = nuke()
      change(clip)
      await expect(readClip(JSON.stringify(clip))).rejects.toThrow(why)
    }
    await refuses((c) => { c.gear = 'AK-47' }, /gear must list/)
    await refuses((c) => { c.gear[0] = [7] }, /gear must list/)
    await refuses((c) => { delete c.gear }, /broken gear list/)
    await refuses((c) => { c.players[0].track.gear = [0, c.gear.length] }, /broken gear list/)
    await refuses((c) => { c.players[0].track.gear = [0] }, /broken gear list/)
    await refuses((c) => { c.players[0].track.gear = [5, 0, 5, 1] }, /broken gear list/)
    await refuses((c) => { c.players[0].track.gear = [c.frames, 0] }, /broken gear list/)
    await refuses((c) => { c.players[0].track.helmet = [0, 2] }, /broken helmet or kit/)
    await refuses((c) => { c.players[0].track.kit = { 0: 1 } }, /broken helmet or kit/)
  })
})
