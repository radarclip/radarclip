import { stateAt, type Replay } from '@radarclip/format'

export type Floor = 'upper' | 'lower'

/** Game units past the floor split before the floor follows the focus player across it, so a
 * player on the stairs doesn't make it flicker. */
const FLOOR_SLACK = 48

/** The floor to show for a player at height `z`, coming from `floor`. */
export const nextFloor = (floor: Floor, z: number, split: number): Floor =>
  floor === 'upper' ? (z < split - FLOOR_SLACK ? 'lower' : 'upper') : z >= split + FLOOR_SLACK ? 'upper' : 'lower'

/**
 * The floor the focus player is on at every frame of a clip, planned up front: which floor shows
 * on the stairs depends on where they came from, and after their death on where they died, so
 * following along would show another floor after seeking than after playing.
 */
export function floorTrack(r: Replay, split: number): (tick: number) => Floor {
  const focus = r.clip.focus[0]
  const track: Floor[] = []
  let floor: Floor | null = null
  for (let f = 0; f < r.frames; f++) {
    const st = focus == null ? null : stateAt(r, focus, r.start + f * r.step)
    if (st) floor = floor == null ? (st.z < split ? 'lower' : 'upper') : nextFloor(floor, st.z, split)
    track.push(floor ?? 'upper')
  }
  return (tick) => track[Math.max(0, Math.min(r.frames - 1, Math.floor((tick - r.start) / r.step + 1e-6)))]
}
