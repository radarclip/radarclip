import { stateAt, type Replay } from '@radarclip/format'

export type Floor = 'upper' | 'lower'

/** Game units past the floor split before the floor follows the focus player across it, so a
 * player on the stairs doesn't make it flicker. */
const FLOOR_SLACK = 48

/** The floor to show for a player at height `z`, coming from `floor`. */
export const nextFloor = (floor: Floor, z: number, split: number): Floor =>
  floor === 'upper' ? (z < split - FLOOR_SLACK ? 'lower' : 'upper') : z >= split + FLOOR_SLACK ? 'upper' : 'lower'

/**
 * The floor to show at every frame of a clip, planned up front: which floor shows on the stairs
 * depends on where the player came from, and after their death on where they died, so following
 * along would show another floor after seeking than after playing.
 *
 * Every scene (in ticks) follows the first focus player who is alive when it begins: the clip's
 * first one may have died before it, and has no floor to show then.
 */
export function floorPlan(r: Replay, split: number, scenes: readonly (readonly [number, number])[]): (tick: number, scene: number) => Floor {
  const tracks = new Map<number, Floor[]>()
  const track = (player: number) => {
    let t = tracks.get(player)
    if (!t) tracks.set(player, (t = floorTrack(r, player, split)))
    return t
  }
  const { focus } = r.clip
  const lead = scenes.map(([from]) => focus.find((p) => stateAt(r, p, from)) ?? focus[0])
  return (tick, scene) => track(lead[scene])[Math.max(0, Math.min(r.frames - 1, Math.floor((tick - r.start) / r.step + 1e-6)))]
}

/** The floor a player is on at every frame. */
function floorTrack(r: Replay, player: number, split: number): Floor[] {
  const track: Floor[] = []
  let floor: Floor | null = null
  for (let f = 0; f < r.frames; f++) {
    const st = stateAt(r, player, r.start + f * r.step)
    if (st) floor = floor == null ? (st.z < split ? 'lower' : 'upper') : nextFloor(floor, st.z, split)
    track.push(floor ?? 'upper')
  }
  return track
}
