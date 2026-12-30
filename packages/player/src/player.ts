import { decode, stateAt, type Clip, type Detail, type Event, type Radar, type Replay } from '@radarclip/format'
import { ActionCamera } from './action.js'
import { FollowCamera, landing, POP, RADIUS, type View } from './camera.js'
import { drawEdges, drawForward, drawWhip, layer, type Layer } from './effects.js'
import { floorPlan, nextFloor, type Floor } from './floors.js'
import { drawFade, drawTravel, type MoveStyle } from './move.js'
import { tidyScenes, Timeline, type Piece, type Place } from './timeline.js'

export interface Theme {
  ct: string
  t: string
  me: string
  bg: string
  fg: string
  muted: string
}

/** The radarclip design system's dark map colours: side colours, `focus` for the player you follow. */
export const DEFAULT_THEME: Theme = { ct: '#5aa9e6', t: '#e8a33d', me: '#9d8cff', bg: '#0e1014', fg: '#e8ebef', muted: '#9aa3ae' }

/** Text on the map: Geist when the page loads it, the system face otherwise. */
const SANS = 'Geist, system-ui, -apple-system, "Segoe UI", sans-serif'
const MONO = '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace'
const DISPLAY = '"Saira Semi Condensed", "Arial Narrow", system-ui, sans-serif'

export type RadarSource = Radar | ((map: string) => Radar | undefined | Promise<Radar | undefined>)

export interface PlayerOptions {
  /** Radar for the clip's map; falls back to `clip.radar`, then the registry, then a plain background. */
  radar?: RadarSource
  theme?: Partial<Theme>
  /**
   * Draw clock, kill feed and mark labels onto the canvas (default true). `false` hides all of
   * them; an object hides single parts (`{ marks: false }`), a part left out stays on.
   */
  hud?: boolean | HudParts
  /** Drag to pan, wheel/pinch to zoom, double-click to reset (default true). */
  interactive?: boolean
  /** Zoom with the mouse wheel (default true). Turn off on pages that scroll past many players. */
  wheelZoom?: boolean
  /**
   * Click or tap a player to select them (default false): white corner brackets around the dot and their
   * HP, armor and gear in the map's bottom-right corner. Players stacked on one spot open a list
   * to pick from. See `select` and `selected`; can be switched later with `selectable`.
   */
  select?: boolean
  /**
   * URL of a kill-feed icon, or `false` for weapon names and radarclip's own drawn symbols.
   * `name` is a weapon as the game names it (`ak47`, `flashbang_assist`) or a kill symbol
   * (`headshot`, `wallbang`, `noscope`, `smoke`, `blind`). Default: the game's own icons via
   * the counter-strike-icons project on jsDelivr (or `RadarclipPlayer.iconResolver`); nothing of
   * Valve's ships with radarclip.
   * An icon that fails to load falls back to the name or the drawn symbol.
   */
  icon?: ((name: string) => string | undefined) | false
  /** What the 'fit' zoom shows (default 'fit'); can be switched later with `camera`. */
  camera?: Camera
}

/**
 * 'fit': a still frame around the focus players and who they fought. 'follow': a calm camera that
 * moves with the round and always shows everything: every player alive, every grenade with its whole
 * area, and the bomb, on either floor (what is on the other floor shows as an outline). With
 * `prefers-reduced-motion` it holds still, one frame per scene.
 *
 * 'action': for a highlight. It stays close to the first focus player (with the focus players on
 * their side) and every enemy they fight, slows down at their kills, fast-forwards waits and cuts
 * long ones, so it sets its own `scenes`. The label of a kill mark jumps at the kill. With
 * `prefers-reduced-motion` each scene holds still and a cut is a fade. A clip without focus players
 * plays as with 'fit'.
 */
export type Camera = 'fit' | 'follow' | 'action'

/** The HUD's parts; one left out stays on. */
export interface HudParts {
  clock?: boolean
  killFeed?: boolean
  marks?: boolean
  /** The selected player's HP, armor and gear (only with `select`). */
  player?: boolean
}

type Kill = Extract<Event, { type: 'kill' }>

/**
 * The compact feed's rows at tick `t`, oldest first: two, or three while kills come quickly. The
 * oldest row without the focus player goes first, but never the kill that just came in. Replayed
 * from the first kill each time, so seeking gives the same rows as playing and a row that gave way
 * never comes back.
 */
export function smallFeed(kills: Kill[], t: number, tickrate: number, focus: number | undefined): Kill[] {
  let rows: Kill[] = []
  const trim = (max: number) => {
    while (rows.length > max) {
      const other = rows.slice(0, -1).findIndex((e) => focus == null || (e.attacker !== focus && e.victim !== focus))
      rows.splice(Math.max(0, other), 1)
    }
  }
  const advance = (to: number) => {
    const expire = (at: number) => (rows = rows.filter((e) => e.t > at - SMALL_FEED * tickrate))
    const quiet = rows.length ? rows[rows.length - 1].t + SMALL_FEED_BUSY * tickrate : Infinity
    if (to >= quiet) {
      expire(quiet)
      trim(2)
    }
    expire(to)
  }
  for (const e of kills) {
    if (e.t > t) break
    advance(e.t)
    rows.push(e)
    trim(3)
  }
  advance(t)
  return rows
}

const hudParts = (hud: boolean | HudParts | undefined): Required<HudParts> =>
  hud === false
    ? { clock: false, killFeed: false, marks: false, player: false }
    : typeof hud === 'object'
      ? { clock: hud.clock !== false, killFeed: hud.killFeed !== false, marks: hud.marks !== false, player: hud.player !== false }
      : { clock: true, killFeed: true, marks: true, player: true }

/** One frame drawn off-screen by `snapshot`. */
export interface SnapshotOptions {
  /** Size of the image in px. */
  width: number
  height: number
  /** Seconds after freeze end, as `seek` takes them (default: the current time). */
  time?: number
  /** 'fit' (default): around the focus players; 'map': the whole radar; 'current': the view on screen. */
  zoom?: 'fit' | 'map' | 'current'
  /** Default: the player's own `hud` option. */
  hud?: boolean | HudParts
  /** Size of clock, kill feed and mark label against the map (default 1). */
  hudScale?: number
  /** Image type and quality, as `canvas.toBlob` takes them (default PNG). */
  type?: string
  quality?: number
}

/** Where and what `draw` paints: the canvas on screen, or a snapshot's own. */
interface Frame {
  g: CanvasRenderingContext2D
  /** Size in device px, and the CSS width the sizes of text and lines follow. */
  W: number
  H: number
  cssW: number
  dpr: number
  view: [number, number, number]
  tick: number
  hud: Required<HudParts>
  hudScale: number
  /** The canvas on screen: keeps hover, label fades and the mapping for the pointer. */
  live: boolean
  /** Whether the action camera's dimming around a kill is drawn. */
  dim?: boolean
}

const GAME_ICONS = 'https://cdn.jsdelivr.net/gh/Juknum/counter-strike-icons@899560e1a023fcbd1a090fa4fcbf1119a68145f2/cs2/panorama/images/'
const KILL_ICON: Record<string, string> = { headshot: 'icon_headshot', wallbang: 'penetrate', noscope: 'noscope', smoke: 'smoke_kill', blind: 'blind_kill' }
/**
 * Kill-feed icons from the game's own files (weapons and death-notice symbols), laid out under
 * `base` as in counter-strike-icons' `cs2/panorama/images/`: `icons/equipment/<weapon>.svg`,
 * `hud/deathnotice/<symbol>.svg`.
 */
export const gameIcons = (base = GAME_ICONS) => {
  const b = base.endsWith('/') ? base : `${base}/`
  return (name: string) => {
    if (KILL_ICON[name]) return `${b}hud/deathnotice/${KILL_ICON[name]}.svg`
    if (name === 'world' || !name) return undefined
    const file = name === 'knifegg' || (/^(knife|bayonet)/.test(name) && !name.startsWith('knife_')) ? 'knife' : name
    return `${b}icons/equipment/${file}.svg`
  }
}
/** Default kill-feed icons: the game's own files via jsDelivr. */
export const gameIcon = gameIcons()

/** Fallback kill symbols drawn for radarclip (1.5px outline on a 20px grid) when the game's icons don't load. */
const SYMBOL: Record<'headshot' | 'wallbang' | 'noscope' | 'smoke' | 'blind', { d: string; fill?: string; heavy?: string }> = {
  headshot: { d: 'M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0zM10 1.5v3M10 15.5v3M1.5 10h3M15.5 10h3', fill: 'M12.2 10a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0z' },
  wallbang: { d: 'M2 10h14.5M13.5 7l3.5 3-3.5 3', heavy: 'M10 3v14' },
  noscope: { d: 'M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0zM10 5v10M5 10h10', heavy: 'M3.5 16.5l13-13' },
  smoke: { d: 'M5.5 15.5h9a3.5 3.5 0 0 0 .4-7 4.8 4.8 0 0 0-9.3-.9A3.9 3.9 0 0 0 5.5 15.5z' },
  blind: { d: 'M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5zM12.2 10a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0z', heavy: 'M3.5 16.5l13-13' },
}

export type PlayerEventName = 'time' | 'play' | 'pause' | 'ended' | 'load' | 'view' | 'select'

/** Everything a UI around the player needs, as one snapshot. Times in seconds after freeze end. */
export interface PlayerState {
  clip: Clip | null
  time: number
  start: number
  end: number
  playing: boolean
  speed: number
  zoom: Zoom
  floor: Floor
  /** The map has a lower floor to switch to. */
  floors: boolean
  /** The selected player, as an index into `clip.players`, or null. */
  selected: number | null
  /** What the viewer watches, in order (see `RadarclipPlayer.pieces`). */
  pieces: readonly Piece[]
}
export type StateKey = 'clip' | 'time' | 'playing' | 'speed' | 'zoom' | 'floor' | 'selected' | 'pieces'
export type ChangeListener = (state: PlayerState, changed: ReadonlySet<StateKey>) => void

const ALL_KEYS: StateKey[] = ['clip', 'time', 'playing', 'speed', 'zoom', 'floor', 'selected', 'pieces']
const KEYS_OF: Record<PlayerEventName, StateKey[]> = {
  load: ALL_KEYS, time: ['time'], play: ['playing'], pause: ['playing'], ended: ['playing', 'time'], view: [], select: ['selected'],
}
/** 'fit': what the `camera` shows; 'map': the whole radar; 'free': zoomed or panned by the user. */
export type Zoom = 'fit' | 'map' | 'free'
export type { Floor }

const ROUND_TIME = 115
/** The action camera: how dark the map gets around a kill, and seconds of way a trail shows in fast forward. */
const EDGES = 0.78
const WAY = 4.8
/** The most a frame advances a move (ms of real time). */
const MOVE_FRAME = 50
const BOMB_TIME = 40
const DEFUSE = 10 // seconds to defuse without a kit
const DEFUSE_KIT = 5
const PLANT = 3.125
const ATTEMPT_STOPPED = 1.5 // seconds a plant or defuse given up stays visible
const BOMB = { planted: '#ff2b2b', defuse: '#4cd28a', explode: '#ff9a1f' }
/** How strong the outline of something on the other floor is. */
const OTHER_FLOOR = 0.45
const TRACER = 520 // world units drawn for a shot that hit nobody (~13 m)
const TRACER_LIFE = 0.3 // seconds a shot stays visible
const KNIFE_REACH = 64 // world units from the swinger's centre to the slash streak (hits measured up to ~94)
const KNIFE_SPAN = 60 // degrees either side of the aim a slash sweeps (a stab: 40)
const KNIFE_LIFE = 0.4 // seconds until a streak's tail has caught up with its head
const KNIFE_NEAR = 300 // world units: a missed swing with no enemy this close is idle, and drawn faint
const ZEUS_REACH = 183 // world units a Zeus reaches (~4.6 m); a miss stops there
const ZEUS_LIFE = 0.4 // seconds a Zeus bolt stays visible (flickering for the first 0.15 s)
const TRAIL = 2.5 // seconds of movement drawn behind a player
const CONE = 32 // degrees either side of where a player looks
const CONE_LEN = 7.2 // cone length in player radii (the focus player's: 9.2)
const KILL_LINE = 1.5
const FEED = 5
const SMALL_MAP = 520 // CSS px: maps narrower than this get the compact kill feed
const SMALL_FEED = 3.5 // seconds a kill stays in the compact feed
const SMALL_FEED_BUSY = 2 // seconds after the latest kill in which the compact feed may hold a third row
const DMG_GAP = 1 // seconds between hits that still add to the same total
const DMG_SHOW = 1.6 // seconds a total stays after its last hit (the last 0.4 s fading)
const LABEL_FADE = 200 // ms for a label to fade out when something covers its spot, or back in
const LABEL_HOLD = 500 // ms a hidden label's spot must stay free before it comes back
const MIN_VIEW_WORLD = 400 // closest zoom: ~10 m across
const PLAYER_RADIUS = 16 // world units: the player hitbox is 32 units (~0.8 m) wide
const MIN_DOT = 4.5 // CSS px radius, so players stay easy to see at overview zoom; real size wins when zoomed in
/** Selection brackets: the corners' distance outside the dot, in CSS px at 1×. */
const BRACKET = 7
/** Player names: their distance below the dot, clear of the brackets. */
const LABEL_GAP = 7.5
/** A height shows next to a name only within this map distance of the reference player (~15 m)… */
const HEIGHT_NEAR = 600
/** …and from about one floor apart (~3 m), in game units. */
const HEIGHT_STEP = 120
const GRENADE_HITS = new Set(['hegrenade', 'inferno', 'molotov', 'world', 'incgrenade'])

const WEAPON: Record<string, string> = {
  m4a1_silencer: 'M4A1-S', m4a1: 'M4A4', usp_silencer: 'USP-S', hkp2000: 'P2000', ak47: 'AK-47', deagle: 'Deagle',
  awp: 'AWP', ssg08: 'Scout', galilar: 'Galil', famas: 'FAMAS', mac10: 'MAC-10', mp9: 'MP9', glock: 'Glock',
  p250: 'P250', tec9: 'Tec-9', fiveseven: 'Five-SeveN', cz75a: 'CZ75', elite: 'Dualies', hegrenade: 'HE',
  inferno: 'Molotov', sg556: 'SG 553', aug: 'AUG', ump45: 'UMP-45', p90: 'P90', mp7: 'MP7', mp5sd: 'MP5-SD',
  bizon: 'PP-Bizon', nova: 'Nova', xm1014: 'XM1014', mag7: 'MAG-7', sawedoff: 'Sawed-Off', negev: 'Negev',
  m249: 'M249', scar20: 'SCAR-20', g3sg1: 'G3SG1', revolver: 'R8', taser: 'Zeus',
}
/**
 * The game's icon name for an item as the clip and the match detail name it ("USP-S", "Smoke
 * Grenade"); knives of every kind share one. Unknown items have none and show as text.
 */
const ITEM_ICON: Record<string, string> = {
  'AK-47': 'ak47', 'M4A1-S': 'm4a1_silencer', 'M4A4': 'm4a1', 'AWP': 'awp', 'SSG 08': 'ssg08', 'Galil AR': 'galilar',
  'FAMAS': 'famas', 'SG 553': 'sg556', 'AUG': 'aug', 'SCAR-20': 'scar20', 'G3SG1': 'g3sg1', 'MAC-10': 'mac10',
  'MP9': 'mp9', 'MP7': 'mp7', 'MP5-SD': 'mp5sd', 'UMP-45': 'ump45', 'P90': 'p90', 'PP-Bizon': 'bizon', 'Nova': 'nova',
  'XM1014': 'xm1014', 'MAG-7': 'mag7', 'Sawed-Off': 'sawedoff', 'Negev': 'negev', 'M249': 'm249',
  'USP-S': 'usp_silencer', 'P2000': 'hkp2000', 'Glock-18': 'glock', 'Desert Eagle': 'deagle', 'P250': 'p250',
  'Tec-9': 'tec9', 'Five-SeveN': 'fiveseven', 'CZ75-Auto': 'cz75a', 'Dual Berettas': 'elite', 'R8 Revolver': 'revolver',
  'Zeus x27': 'taser', 'C4 Explosive': 'c4', 'Smoke Grenade': 'smokegrenade', 'Flashbang': 'flashbang',
  'High Explosive Grenade': 'hegrenade', 'Molotov': 'molotov', 'Incendiary Grenade': 'incgrenade', 'Decoy Grenade': 'decoy',
}
const itemIcon = (item: string) => ITEM_ICON[item] ?? (/knife|bayonet|karambit|daggers/i.test(item) ? 'knife' : undefined)
/** Grenades in the selected player's HUD, one icon each, always in this order (the game's); the short word stands in for a missing icon. */
const NADE_SHORT: Record<string, string> = { 'Molotov': 'Molly', 'Incendiary Grenade': 'Inc', 'Decoy Grenade': 'Decoy', 'Smoke Grenade': 'Smoke', 'Flashbang': 'Flash', 'High Explosive Grenade': 'HE' }
const NADE_ORDER = Object.keys(NADE_SHORT)
const PISTOLS = new Set(['USP-S', 'P2000', 'Glock-18', 'Desert Eagle', 'P250', 'Tec-9', 'Five-SeveN', 'CZ75-Auto', 'Dual Berettas', 'R8 Revolver'])
const isKnife = (item: string) => itemIcon(item) === 'knife'
/** Order of the HUD's items, like the game's slots: rifle, pistol, knife, Zeus, bomb, grenades. */
const itemRank = (item: string) => {
  if (PISTOLS.has(item)) return 1
  if (isKnife(item)) return 2
  if (item === 'Zeus x27') return 3
  if (item === 'C4 Explosive') return 4
  const nade = NADE_ORDER.indexOf(item)
  return nade < 0 ? 0 : 5 + nade
}
/**
 * What the HUD shows of a loadout, in order: everything the player carries, once, with the item in
 * hand marked. Without a known loadout only the item in hand is left.
 */
export function hudItems(gear: readonly string[], held: string | undefined): { item: string; held: boolean }[] {
  const items = [...gear]
  // Also right after a throw, when the loadout has already lost the grenade still in hand.
  if (held && !items.includes(held)) items.push(held)
  items.sort((a, b) => itemRank(a) - itemRank(b))
  const at = held ? items.indexOf(held) : -1
  return items.map((item, i) => ({ item, held: i === at }))
}
/** The value of a detail change list (`[frame, value, …]`) at a frame. */
const detailAt = (list: number[] | undefined, frame: number) => {
  let v: number | undefined
  for (let i = 0; list && i < list.length && list[i] <= frame; i += 2) v = list[i + 1]
  return v
}
/** Names on the map stay short; the full name shows on hover. */
const short = (name: string) => ([...name].length > 10 ? [...name].slice(0, 9).join('') + '…' : name)
const weaponName = (w: string) => WEAPON[w] ?? (/^knife|bayonet/.test(w) ? 'Knife' : w)
/** `#rrggbb` → `rgba()` with alpha, for gradients. */
const withAlpha = (color: string, a: number) => {
  let hex = color.trim()
  if (/^#[0-9a-f]{3}$/i.test(hex)) hex = '#' + [...hex.slice(1)].map((c) => c + c).join('')
  if (!/^#[0-9a-f]{6}/i.test(hex)) return color // a theme colour we can't parse: no fade
  const n = parseInt(hex.slice(1, 7), 16)
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`
}
const DANGER = '#ff6b5e'
const easeOut = (k: number) => 1 - Math.pow(1 - k, 3)
/** Utility keeps its in-game reading (design system util-* tokens). */
const UTIL = { smoke: '#cfd3d8', fire: '#ff5a1f', flash: '#ffffff', he: '#9cff57' }
const MARK_LINES = 3
/** Seconds a mark label stays on screen at least. */
const MARK_HOLD = 3
/** Seconds a mark label fades in before its mark. */
const MARK_FADE_IN = 0.2

/**
 * Splits `text` into at most `max` lines no wider than `width`: at spaces, and inside a word only
 * when it is wider than a line on its own. Text left over ends the last line in an ellipsis.
 */
export function wrap(text: string, width: number, max: number, measure: (s: string) => number): string[] {
  const pieces = text.trim().split(/\s+/).flatMap((word) => {
    const out: string[] = []
    let rest = [...word]
    while (rest.length > 1 && measure(rest.join('')) > width) {
      let n = rest.length - 1
      while (n > 1 && measure(rest.slice(0, n).join('')) > width) n--
      out.push(rest.slice(0, n).join(''))
      rest = rest.slice(n)
    }
    out.push(rest.join(''))
    return out
  })
  const lines: string[] = []
  let line = ''
  let cut = false
  for (const p of pieces) {
    const next = line ? `${line} ${p}` : p
    if (!line || measure(next) <= width) { line = next; continue }
    lines.push(line)
    if (lines.length === max) { cut = true; break }
    line = p
  }
  if (!cut) { lines.push(line); return lines }
  const last = [...lines[max - 1]]
  while (last.length && measure(`${last.join('').trimEnd()}…`) > width) last.pop()
  lines[max - 1] = `${last.join('').trimEnd()}…`
  return lines
}

// Rounded up, like the game's clock: the round starts on 1:55 and 0:00 means time is up.
const clock = (s: number) => {
  const n = Math.max(0, Math.ceil(s - 1e-6))
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`
}

/** The bomb once planted; `at` is when it was defused or exploded. */
type Bomb = { x: number; y: number; z: number; planted: number; state?: 'defuse' | 'explode'; at?: number }

/** Radars registered by map name (e.g. by a page that hosts them). */
const registry = new Map<string, Radar>()
let resolver: ((map: string) => Radar | undefined | Promise<Radar | undefined>) | undefined
let iconSource: PlayerOptions['icon']

/** Hits on one victim less than DMG_GAP apart, shown as one running total. */
interface DamageGroup {
  victim: number
  hits: { t: number; d: number }[]
  /** Tick of the kill that ended this fight, if any. */
  killAt?: number
  hs: boolean
  kill?: Extract<Event, { type: 'kill' }>
}

interface ShotView {
  t: number
  p: number
  yaw: number
  hit?: number
}

interface SwingView extends ShotView {
  stab: boolean
  /** A miss with no enemy near: an idle swing, drawn faint. */
  idle: boolean
}

/**
 * Draws a radarclip on a canvas and plays it back.
 *
 *     const player = new RadarclipPlayer(canvas, { radar })
 *     await player.load(clip)
 *     player.play()
 */
export class RadarclipPlayer {
  static registerRadar(map: string, radar: Radar) {
    registry.set(map, radar)
  }

  /** Fallback for maps not registered, e.g. `RadarclipPlayer.radarResolver = radars()` from @radarclip/radars. */
  static set radarResolver(fn: ((map: string) => Radar | undefined | Promise<Radar | undefined>) | undefined) {
    resolver = fn
  }

  /**
   * Kill-feed icons for every player that sets no `icon` option (same values as `icon`), e.g.
   * the game's icons from your own host: `RadarclipPlayer.iconResolver = gameIcons('/cs2-icons/')`.
   */
  static set iconResolver(fn: PlayerOptions['icon']) {
    iconSource = fn
  }

  readonly canvas: HTMLCanvasElement
  replay!: Replay
  private ctx: CanvasRenderingContext2D
  private opts: PlayerOptions
  private theme: Theme
  private radar!: Radar
  private images: { upper?: HTMLImageElement; lower?: HTMLImageElement } = {}
  private tick = 0
  private raf = 0
  private listeners = new Map<PlayerEventName, Set<(t: number) => void>>()
  private changeListeners = new Set<ChangeListener>()
  private resizeObserver?: ResizeObserver
  private shots: ShotView[] = []
  private knife: SwingView[] = []
  private zeus: ShotView[] = []
  private kills: Extract<Event, { type: 'kill' }>[] = []
  private damage: DamageGroup[] = []
  private icons = new Map<string, HTMLImageElement | null>()
  private iconTries = new Map<string, number>()
  private fitBox: [number, number, number] = [0, 0, 1024]
  /** Visible square of the radar: x, y, size in radar px (0…1024). */
  private view: [number, number, number] = [0, 0, 1024]
  /** Mapping of the last render, to turn pointer positions back into radar px. */
  private screen = { s: 1, ox: 0, oy: 0, dpr: 1 }
  /** Players drawn in the last frame (radar px), for hover. */
  private drawn: { index: number; x: number; y: number; r: number }[] = []
  private hovered: number | null = null
  private _selectable: boolean
  private _selected: number | null = null
  /** The match's detail for this round (loadouts, kit, helmet), when `load` got it. */
  private detail: Detail | undefined
  /**
   * Players stacked under the pointer, listed to pick from: where (radar px), who, and whether a
   * click or tap opened it (it then stays until a pick or a click elsewhere).
   */
  private stack: { x: number; y: number; players: number[]; pinned: boolean } | null = null
  /** The list's rows as drawn in the last frame (CSS px), for clicks. */
  private targets: { box: [number, number, number, number]; index: number }[] = []
  private stackBox: [number, number, number, number] | null = null
  private stackRow: number | null = null
  /** Label fades across frames (real time, so they finish while paused), by label key. */
  private labelFade = new Map<string, { on: boolean; a: number; freeSince: number | null; at: number }>()
  private fadeRaf = 0
  private lastMap = ''
  private _zoom: Zoom = 'fit'
  private _floor: Floor = 'upper'
  /** The viewer picked the floor by hand: it stays until the next clip instead of following. */
  private floorPicked = false
  private _playing = false
  private _speed = 1
  private _camera: Camera
  private _scenes: [number, number][] | null = null
  /** The clip's scenes and moves; made on load and whenever `scenes` changes. */
  private line: Timeline | null = null
  /** The planned camera and floors, made when a frame first needs them. */
  private follow: FollowCamera | null = null
  /** The action camera's plan: `undefined` until it is made, null where it can't follow anyone. */
  private action: ActionCamera | null | undefined
  /** Both ends of the cut on screen, drawn once. */
  private ends: { key: string; a: Layer; b: Layer } | null = null
  private floors: ((tick: number, scene: number) => Floor) | null = null
  /** With the follow camera: the viewer's own view and the scene it holds for. */
  private own: { scene: number; view: View } | null = null
  private calm = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null

  constructor(canvas: HTMLCanvasElement, opts: PlayerOptions = {}) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')!
    this.opts = opts
    this.theme = { ...DEFAULT_THEME, ...opts.theme }
    this._selectable = opts.select === true
    this._camera = opts.camera ?? 'fit'
    this.calm?.addEventListener?.('change', this.replan)
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.replay && this.render())
      this.resizeObserver.observe(canvas)
    }
    if (opts.interactive !== false) this.attachPointer()
    // Web fonts arrive after the first frame; draw again once they are in.
    if (typeof document !== 'undefined') document.fonts?.addEventListener?.('loadingdone', () => this.replay && this.render())
  }

  setTheme(theme: Partial<Theme>) {
    this.theme = { ...DEFAULT_THEME, ...this.opts.theme, ...theme }
    if (this.replay) this.render()
  }

  // --- loading -------------------------------------------------------------------------------

  /**
   * Load a clip. The selected player's HUD shows grenades, kit and helmet when the clip carries
   * them. A match's round doesn't: pass its `detail` (`MatchRound.detail`, on the round's frames).
   */
  async load(clip: Clip, detail?: Detail): Promise<void> {
    this.pause()
    const r = (this.replay = decode(clip))
    this.detail = detail
    this._scenes = null
    this.line = null
    this.follow = this.floors = this.ends = null
    this.action = undefined
    this.own = null
    this._selected = null
    this.stack = null
    this.radar = (await this.resolveRadar(clip)) ?? this.syntheticRadar(r)
    this.images = {}
    const img = async (src?: string | null) => {
      if (!src) return undefined
      const i = new Image()
      i.decoding = 'async'
      // Hosted radars come from another origin; without CORS the canvas could not be exported.
      if (!src.startsWith('data:')) i.crossOrigin = 'anonymous'
      i.src = src
      try {
        await i.decode()
        return i
      } catch {
        return undefined
      }
    }
    ;[this.images.upper, this.images.lower] = await Promise.all([img(this.radar.image), img(this.radar.lower)])

    const hits = r.events.filter((e): e is Extract<Event, { type: 'hurt' }> => e.type === 'hurt' && !GRENADE_HITS.has(e.weapon))
    const window = 0.07 * r.tickrate
    this.shots = r.shots.map((s) => ({ ...s, hit: hits.find((h) => h.attacker === s.p && Math.abs(h.t - s.t) <= window)?.victim }))
    const hurt = (s: { t: number; p: number }, weapon: (w: string) => boolean) => hits.find((h) => h.attacker === s.p && weapon(h.weapon) && Math.abs(h.t - s.t) <= window)
    // Only slashes send weapon_fire; a stab shows as a knife hit that no slash matches.
    const isKnife = (w: string) => /^(knife|bayonet)/.test(w)
    const slashes: SwingView[] = r.knife.map((s) => {
      const h = hurt(s, isKnife)
      return { ...s, hit: h?.victim, stab: false, idle: !h && !this.enemyNear(r, s.p, s.t, KNIFE_NEAR) }
    })
    const stabs: SwingView[] = hits
      .filter((h) => h.attacker != null && isKnife(h.weapon) && !slashes.some((s) => s.hit === h.victim && s.p === h.attacker && Math.abs(h.t - s.t) <= window))
      .map((h) => {
        const a = stateAt(r, h.attacker!, h.t), v = stateAt(r, h.victim, h.t)
        const yaw = a && v ? (Math.atan2(v.y - a.y, v.x - a.x) * 180) / Math.PI : (a?.yaw ?? 0)
        return { t: h.t, p: h.attacker!, yaw, hit: h.victim, stab: true, idle: false }
      })
    this.knife = [...slashes, ...stabs]
    this.zeus = r.zeus.map((s) => ({ ...s, hit: hurt(s, (w) => w === 'taser')?.victim }))
    this.kills = r.events.filter((e): e is Extract<Event, { type: 'kill' }> => e.type === 'kill')
    this.damage = this.groupDamage(r)
    this.labelFade.clear()
    this.fitBox = this.clampView(this.computeFit())
    // Keep a hand-picked view when switching rounds on the same map.
    // A moving camera frames every clip itself.
    if (this._camera !== 'fit' && this._zoom === 'free') this._zoom = 'fit'
    if (!(this._zoom === 'free' && this.lastMap === clip.map)) this.applyZoom()
    this.lastMap = clip.map
    const first = clip.marks.find((m) => m.t >= r.start && m.t <= r.end)
    this.tick = first ? first.t : r.start
    const me = clip.focus.length ? stateAt(r, clip.focus[0], this.tick) : null
    this._floor = this.split != null && me && me.z < this.split ? 'lower' : 'upper'
    this.floorPicked = false
    this.render()
    this.emit('load')
  }

  /**
   * Running damage totals: hits on one player less than DMG_GAP apart add up. Each hit is
   * capped at the health the victim had (the game reports full weapon damage on a low player).
   */
  private groupDamage(r: Replay): DamageGroup[] {
    const groups: DamageGroup[] = []
    const open = new Map<number, DamageGroup>()
    const hp = new Map<number, number>()
    for (const e of r.events) {
      if (e.type !== 'hurt' || e.dmg <= 0) continue
      const before = hp.get(e.victim) ?? stateAt(r, e.victim, e.t - 1)?.hp ?? 100
      const d = Math.min(e.dmg, Math.max(0, before))
      hp.set(e.victim, before - d)
      if (d <= 0) continue
      let grp = open.get(e.victim)
      if (!grp || e.t - grp.hits[grp.hits.length - 1].t > DMG_GAP * r.tickrate) {
        grp = { victim: e.victim, hits: [], hs: false }
        groups.push(grp)
        open.set(e.victim, grp)
      }
      grp.hits.push({ t: e.t, d })
    }
    for (const k of r.events) {
      if (k.type !== 'kill') continue
      // The killing hit can come after the last counted one (damage beyond the health left).
      const grp = groups.find((g) => g.victim === k.victim && g.hits[0].t <= k.t + 2 && k.t - g.hits[g.hits.length - 1].t <= DMG_GAP * r.tickrate)
      if (grp) {
        grp.killAt = k.t
        grp.hs = k.hs
        grp.kill = k
      }
    }
    return groups
  }

  /** A kill-feed icon once loaded; starts the download on first use and redraws when it lands. */
  private icon(weapon: string): HTMLImageElement | null {
    if (this.icons.has(weapon)) return this.icons.get(weapon) ?? null
    const source = this.opts.icon !== undefined ? this.opts.icon : (iconSource ?? gameIcon)
    const src = source === false ? undefined : source(weapon)
    this.icons.set(weapon, null)
    if (!src || typeof Image === 'undefined' || typeof fetch === 'undefined') return null
    // The icons carry only a viewBox, which leaves an <img> without a size: read the SVG, give
    // it the viewBox's size, then decode it as an image.
    void fetch(src)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(String(res.status)))))
      .then(async (svg) => {
        const vb = /viewBox="[\d.\s-]*?\s([\d.]+)\s+([\d.]+)"/.exec(svg)
        if (vb && !/<svg[^>]*\swidth=/.test(svg)) svg = svg.replace('<svg', `<svg width="${vb[1]}" height="${vb[2]}"`)
        const img = new Image()
        img.src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
        await img.decode()
        this.icons.set(weapon, img)
        if (this.replay) this.render()
      })
      // A cold CDN can fail the first request: try again a little later, up to three times.
      .catch(() => {
        const n = (this.iconTries.get(weapon) ?? 0) + 1
        this.iconTries.set(weapon, n)
        if (n < 3) setTimeout(() => this.icons.delete(weapon), 4000 * n)
      })
    return null
  }

  /** Where a player was at `tick`, or the last place before it with a position (up to 1 s back). */
  private lastPos(player: number, tick: number) {
    const r = this.replay
    for (let q = tick; q >= tick - r.tickrate; q -= r.step) {
      const st = stateAt(r, player, q)
      if (st && Number.isFinite(st.x) && st.x != null) return st
    }
    return null
  }

  private async resolveRadar(clip: Clip): Promise<Radar | undefined> {
    const src = this.opts.radar
    if (src && typeof src === 'object') return src
    if (typeof src === 'function') {
      const r = await src(clip.map)
      if (r) return r
    }
    return clip.radar ?? registry.get(clip.map) ?? (await resolver?.(clip.map))
  }

  /** No radar: frame everything that happens on a plain background. */
  private syntheticRadar(r: Replay): Radar {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const p of r.players) {
      for (let f = 0; f < r.frames; f++) {
        if (!p.alive[f]) continue
        x0 = Math.min(x0, p.x[f]); x1 = Math.max(x1, p.x[f]); y0 = Math.min(y0, p.y[f]); y1 = Math.max(y1, p.y[f])
      }
    }
    if (!isFinite(x0)) return { pos_x: -2048, pos_y: 2048, scale: 4 }
    const size = Math.max(x1 - x0, y1 - y0, 1000) * 1.3
    return { pos_x: (x0 + x1) / 2 - size / 2, pos_y: (y0 + y1) / 2 + size / 2, scale: size / 1024 }
  }

  // --- playback ------------------------------------------------------------------------------

  /** Seconds after the round's freeze end (round time 1:55 = 0); 0 until a clip is loaded. */
  get time() {
    return this.replay ? this.tick / this.replay.tickrate : 0
  }
  get start() {
    return this.replay ? this.replay.start / this.replay.tickrate : 0
  }
  get end() {
    return this.replay ? this.replay.end / this.replay.tickrate : 0
  }
  get playing() {
    return this._playing
  }

  seek(seconds: number) {
    const r = this.replay
    if (!r) return
    this.tick = this.timeline!.clamp(seconds * r.tickrate)
    this.render()
    this.emit('time')
  }

  play() {
    if (this._playing || !this.replay) return
    if (this.tick >= this.timeline!.end) this.tick = this.timeline!.start
    this._playing = true
    this.emit('play')
    let last = performance.now()
    const step = (now: number) => {
      if (!this._playing) return
      // A frame's timestamp can be a little older than the moment play() ran: never step back,
      // or the first frame lands before the clip's start and draws an empty map.
      const line = this.timeline!
      // A slow frame makes a move last longer: catching up would make the camera jump.
      const longest = line.at(this.tick).kind === 'move' ? MOVE_FRAME : Infinity
      this.tick = Math.max(line.start, line.advance(this.tick, (Math.min(longest, Math.max(0, now - last)) / 1000) * this._speed))
      last = now
      if (this.tick >= line.end) {
        this.tick = line.end
        this.render()
        this.emit('time')
        this.pause()
        this.emit('ended')
        return
      }
      this.render()
      this.emit('time')
      this.raf = requestAnimationFrame(step)
    }
    this.raf = requestAnimationFrame(step)
  }

  pause() {
    if (!this._playing) return
    this._playing = false
    cancelAnimationFrame(this.raf)
    this.emit('pause')
  }

  toggle() {
    this._playing ? this.pause() : this.play()
  }

  /** Playback rate (1 = real time). */
  get speed() {
    return this._speed
  }
  set speed(v: number) {
    this._speed = v
    this.emit('view', ['speed'])
  }

  /** What the 'fit' zoom shows: a still frame, or a camera that moves (see `Camera`). */
  get camera() {
    return this._camera
  }
  set camera(c: Camera) {
    if (c === this._camera) return
    // The action camera brings its own speed and scenes.
    const retime = c === 'action' || this._camera === 'action'
    this._camera = c
    if (retime && this._zoom === 'free') this._zoom = 'fit'
    this.applyZoom()
    this.holdOwn()
    if (retime) {
      this.replan()
      return
    }
    this.render()
    this.emit('view')
  }

  /**
   * The stretches of the clip to play, in seconds after freeze end like `seek`; null (default, and
   * after every `load`) plays it through. Between two scenes the skipped time runs fast while the
   * camera travels. Set them after `load`. They come back in order, cut to the clip, and scenes that
   * overlap or are less than half a second apart are one. `seek` stays between the first scene's
   * start and the last one's end, and `ended` fires there. The action camera leaves them aside: it
   * picks its own (see `pieces`).
   */
  get scenes(): [number, number][] | null {
    return this._scenes && this._scenes.map(([a, b]) => [a, b])
  }
  set scenes(scenes: readonly (readonly [number, number])[] | null) {
    if (!this.replay) return
    this._scenes = tidyScenes(scenes, this.start, this.end)
    this.own = null
    if (this._camera !== 'fit' && this._zoom === 'free') this.zoom = 'fit'
    this.replan()
  }

  /**
   * What the viewer watches, in order: the scenes, and the moves between them. `from` and `to` are
   * clip seconds, `watch` seconds of watching at normal speed. One piece without scenes; none
   * before a clip is loaded.
   */
  get pieces(): readonly Piece[] {
    return this.timeline?.pieces ?? []
  }

  private get timeline(): Timeline | null {
    if (!this.replay) return null
    const action = this.acting
    return (this.line ??= new Timeline(this.replay, action ? action.scenes : this._scenes, !!this.calm?.matches, action))
  }

  /** The action camera's plan, while it is on and has someone to follow. */
  private get acting(): ActionCamera | null {
    if (this._camera !== 'action') return null
    if (this.action === undefined) this.action = ActionCamera.plan(this.replay, this.radar, this.fitBox[2])
    return this.action
  }

  /** The scenes or the wish for less motion changed. */
  private replan = () => {
    if (!this.replay) return
    this.line = this.follow = this.floors = this.ends = null
    const tick = this.timeline!.snap(this.tick)
    const moved = tick !== this.tick
    this.tick = tick
    this.render()
    this.emit('view', ['pieces'])
    if (moved) this.emit('time')
  }

  get zoom() {
    return this._zoom
  }
  set zoom(z: Zoom) {
    this._zoom = z
    this.applyZoom()
    this.holdOwn()
    this.render()
    this.emit('view', ['zoom'])
  }

  private applyZoom() {
    if (this._zoom === 'map') this.view = [0, 0, 1024]
    else if (this._zoom === 'fit') this.view = this.fitBox
  }

  /** Zoom by `factor` (< 1 zooms in) around a point given in CSS px on the canvas. */
  zoomAt(factor: number, cssX: number, cssY: number) {
    const [px, py] = this.toRadar(cssX, cssY)
    const [x, y, size] = this.view
    const next = this.clampSize(size * factor)
    const k = next / size
    this.setView([px - (px - x) * k, py - (py - y) * k, next])
  }

  /** Move the view by CSS px (drag direction). */
  panBy(dx: number, dy: number) {
    const { s, dpr } = this.screen
    const [x, y, size] = this.view
    this.setView([x - (dx * dpr) / s, y - (dy * dpr) / s, size])
  }

  /** With a moving camera, the viewer's own view holds for the scene they are in. */
  private holdOwn() {
    const line = this.timeline
    this.own = line && this._camera !== 'fit' && this._zoom === 'free' ? { scene: line.at(this.tick).scene, view: this.view } : null
  }

  private setView(v: [number, number, number]) {
    // While the camera travels it has the view.
    if (this._camera !== 'fit' && this.timeline?.at(this.tick).kind === 'move') return
    this.view = this.clampView(v)
    this._zoom = 'free'
    this.holdOwn()
    this.render()
    this.emit('view', ['zoom'])
  }

  private clampSize(size: number) {
    return Math.min(1024, Math.max(Math.max(48, MIN_VIEW_WORLD / (this.radar?.scale ?? 5)), size))
  }

  /** Keep the view inside the radar. */
  private clampView([x, y, size]: [number, number, number]): [number, number, number] {
    size = this.clampSize(size)
    return [Math.min(Math.max(x, 0), 1024 - size), Math.min(Math.max(y, 0), 1024 - size), size]
  }

  /** Players under a point (CSS px), nearest first, and that point in radar px. */
  private hitsAt(cssX: number, cssY: number): { players: number[]; x: number; y: number } {
    const [x, y] = this.toRadar(cssX, cssY)
    const slack = (8 * this.screen.dpr) / this.screen.s
    const near = this.drawn
      .map((d) => ({ index: d.index, dist: Math.hypot(d.x - x, d.y - y), r: d.r }))
      .filter((d) => d.dist <= d.r + slack)
      .sort((a, b) => a.dist - b.dist)
    return { players: near.map((d) => d.index), x, y }
  }

  /**
   * The players drawn together with the one under the pointer: every dot that touches it, and the
   * dots touching those, so a pile at spawn is one group wherever the pointer is on it. The point
   * is the group's middle, so its list doesn't move while the pointer does.
   */
  private clusterAt(cssX: number, cssY: number): { players: number[]; x: number; y: number } {
    const at = this.hitsAt(cssX, cssY)
    if (!at.players.length) return at
    const gap = (4 * this.screen.dpr) / this.screen.s
    const group = this.drawn.filter((d) => at.players.includes(d.index))
    for (let i = 0; i < group.length; i++) {
      for (const d of this.drawn) {
        if (!group.includes(d) && Math.hypot(d.x - group[i].x, d.y - group[i].y) <= d.r + group[i].r + gap) group.push(d)
      }
    }
    if (group.length < 2) return at
    const x = group.reduce((a, d) => a + d.x, 0) / group.length, y = group.reduce((a, d) => a + d.y, 0) / group.length
    return { players: group.map((d) => d.index).sort((a, b) => a - b), x, y }
  }

  private target(cssX: number, cssY: number) {
    return this.targets.find(({ box: [a, b, c, d] }) => cssX >= a && cssX <= c && cssY >= b && cssY <= d)
  }

  /** Whether a point (CSS px) is on the way between the open list's players and the list. */
  private nearStack(cssX: number, cssY: number) {
    const stack = this.stack, box = this.stackBox
    if (!stack || !box) return false
    const { s, ox, oy, dpr } = this.screen
    const dots = this.drawn.filter((d) => stack.players.includes(d.index))
    const xs = dots.flatMap((d) => [((d.x - d.r - this.view[0]) * s + ox) / dpr, ((d.x + d.r - this.view[0]) * s + ox) / dpr])
    const ys = dots.flatMap((d) => [((d.y - d.r - this.view[1]) * s + oy) / dpr, ((d.y + d.r - this.view[1]) * s + oy) / dpr])
    const m = 10
    return cssX >= Math.min(box[0], ...xs) - m && cssX <= Math.max(box[2], ...xs) + m && cssY >= Math.min(box[1], ...ys) - m && cssY <= Math.max(box[3], ...ys) + m
  }

  /**
   * Highlight the player under the pointer (their name in full, on a pill), or none. With
   * `select`, players drawn on top of each other open a list instead. It stays put while the
   * pointer is on the group, in the list or on the way between them, and a list opened by a click
   * stays until the next click elsewhere.
   */
  private hover(cssX: number | null, cssY = 0) {
    let hit: number | null = null
    let stack = this.stack
    let row: number | null = null
    const inList = cssX != null && this.stackBox != null && cssX >= this.stackBox[0] && cssX <= this.stackBox[2] && cssY >= this.stackBox[1] && cssY <= this.stackBox[3]
    if (inList) row = this.target(cssX!, cssY)?.index ?? null
    else if (cssX != null && this.replay) {
      const at = this._selectable ? this.clusterAt(cssX, cssY) : this.hitsAt(cssX, cssY)
      const same = stack != null && stack.players.length === at.players.length && at.players.every((p) => stack!.players.includes(p))
      if (this._selectable && at.players.length > 1) {
        if (!same && !stack?.pinned) stack = { x: at.x, y: at.y, players: at.players, pinned: false }
      } else if (stack && (stack.pinned || this.nearStack(cssX, cssY))) {
        // Keep the list: pinned (other players still get their pill), or the pointer is on its way to it.
        hit = stack.pinned ? at.players[0] ?? null : null
      } else {
        hit = at.players[0] ?? null
        stack = null
      }
    } else if (stack && !stack.pinned) stack = null
    const target = cssX != null ? this.target(cssX, cssY) : undefined
    this.canvas.style.cursor = hit != null || target || (stack && !inList) ? 'pointer' : 'grab'
    if (hit === this.hovered && stack === this.stack && row === this.stackRow) return
    this.hovered = hit
    this.stack = stack
    this.stackRow = row
    this.render()
  }

  /** A click or tap (no drag): pick from the list, select a player, open a stack, or clear. */
  private tap(cssX: number, cssY: number) {
    if (!this._selectable || !this.replay) return
    const target = this.target(cssX, cssY)
    if (target) return this.select(target.index)
    const at = this.clusterAt(cssX, cssY)
    if (at.players.length > 1) {
      const open = this.stack
      const same = open != null && open.players.length === at.players.length && at.players.every((p) => open.players.includes(p))
      this.stack = same ? { ...open, pinned: true } : { x: at.x, y: at.y, players: at.players, pinned: true }
      this.hovered = null
      this.render()
      return
    }
    const hit = at.players[0] ?? null
    this.select(hit != null && hit === this._selected ? null : hit)
  }

  /** The selected player, as an index into `clip.players`, or null. */
  get selected(): number | null {
    return this._selected
  }

  /** Select a player by their index in `clip.players`; null (or an unknown index) clears it. */
  select(index: number | null) {
    const ix = index != null && this.replay?.players[index] ? index : null
    const hadStack = this.stack != null
    this.stack = null
    this.stackRow = null
    if (ix === this._selected) {
      if (hadStack) this.render()
      return
    }
    this._selected = ix
    if (this.replay) this.render()
    this.emit('select')
  }

  /** Whether a click or tap selects players (the `select` option). Off clears the selection. */
  get selectable() {
    return this._selectable
  }
  set selectable(on: boolean) {
    this._selectable = on
    if (!on) this.select(null)
  }

  private toRadar(cssX: number, cssY: number): [number, number] {
    const { s, ox, oy, dpr } = this.screen
    return [(cssX * dpr - ox) / s + this.view[0], (cssY * dpr - oy) / s + this.view[1]]
  }

  private attachPointer() {
    const c = this.canvas
    c.style.touchAction = 'none'
    c.style.cursor = 'grab'
    const down = new Map<number, { x: number; y: number }>()
    // Where a single pointer went down and how far it went, to tell a click or tap from a drag.
    let press: { id: number; x: number; y: number; moved: number } | null = null
    const local = (x: number, y: number) => {
      const r = c.getBoundingClientRect()
      return [x - r.left, y - r.top] as const
    }
    const spread = () => {
      const [a, b] = [...down.values()]
      return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }
    }
    c.addEventListener('wheel', (e) => {
      if (!this.replay || this.opts.wheelZoom === false) return
      e.preventDefault()
      const d = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
      // Trackpad pinch arrives as wheel + ctrlKey with small deltas.
      this.zoomAt(Math.exp(d * (e.ctrlKey ? 0.01 : 0.002)), ...local(e.clientX, e.clientY))
    }, { passive: false })
    c.addEventListener('pointerdown', (e) => {
      if (!this.replay || (e.pointerType === 'mouse' && e.button !== 0)) return
      c.setPointerCapture(e.pointerId)
      down.set(e.pointerId, { x: e.clientX, y: e.clientY })
      press = down.size === 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 } : null
      c.style.cursor = 'grabbing'
    })
    c.addEventListener('pointermove', (e) => {
      const p = down.get(e.pointerId)
      if (!p) {
        if (e.pointerType === 'mouse') this.hover(...local(e.clientX, e.clientY))
        return
      }
      if (press?.id === e.pointerId) press.moved = Math.max(press.moved, Math.hypot(e.clientX - press.x, e.clientY - press.y))
      if (down.size === 1) {
        this.panBy(e.clientX - p.x, e.clientY - p.y)
        p.x = e.clientX
        p.y = e.clientY
        return
      }
      const before = spread()
      p.x = e.clientX
      p.y = e.clientY
      const after = spread()
      this.panBy(after.mx - before.mx, after.my - before.my)
      if (after.d > 0) this.zoomAt(before.d / after.d, ...local(after.mx, after.my))
    })
    const up = (e: PointerEvent) => {
      down.delete(e.pointerId)
      if (!down.size) c.style.cursor = 'grab'
    }
    c.addEventListener('pointerleave', () => this.hover(null))
    c.addEventListener('pointerup', (e) => {
      const click = press?.id === e.pointerId && press.moved < 5 && down.size === 1
      press = null
      up(e)
      if (click) this.tap(...local(e.clientX, e.clientY))
    })
    c.addEventListener('pointercancel', up)
    c.addEventListener('dblclick', () => {
      if (this.replay) this.zoom = 'fit'
    })
  }

  get split(): number | null {
    return this.radar?.split_z ?? null
  }
  get floor() {
    return this._floor
  }
  set floor(f: Floor) {
    this._floor = f
    if (this.replay) this.floorPicked = true
    this.render()
    this.emit('view', ['floor'])
  }

  on(name: PlayerEventName, fn: (seconds: number) => void): () => void {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set())
    this.listeners.get(name)!.add(fn)
    return () => this.listeners.get(name)?.delete(fn)
  }

  /**
   * One listener for every change: called with the current state and the keys that changed
   * (a new clip reports all of them). Prefer this over the single events.
   */
  onChange(fn: ChangeListener): () => void {
    this.changeListeners.add(fn)
    return () => this.changeListeners.delete(fn)
  }

  get state(): PlayerState {
    const r = this.replay
    return {
      clip: r?.clip ?? null,
      time: this.time,
      start: this.start,
      end: this.end,
      playing: this._playing,
      speed: this._speed,
      zoom: this._zoom,
      floor: this._floor,
      floors: this.split != null,
      selected: this._selected,
      pieces: this.pieces,
    }
  }

  private emit(name: PlayerEventName, keys: StateKey[] = KEYS_OF[name]) {
    for (const fn of this.listeners.get(name) ?? []) fn(this.time)
    if (!this.changeListeners.size || !keys.length) return
    const state = this.state
    const changed = new Set(keys)
    for (const fn of this.changeListeners) fn(state, changed)
  }

  /** The current frame as an image, e.g. for a preview card. */
  toBlob(type = 'image/png', quality?: number): Promise<Blob | null> {
    return new Promise((resolve) => this.canvas.toBlob(resolve, type, quality))
  }

  destroy() {
    this.pause()
    if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(this.fadeRaf)
    this.resizeObserver?.disconnect()
    this.calm?.removeEventListener?.('change', this.replan)
    this.listeners.clear()
  }

  // --- geometry ------------------------------------------------------------------------------

  private enemyNear(r: Replay, p: number, t: number, dist: number) {
    const me = stateAt(r, p, t), side = r.players[p]?.side
    if (!me) return false
    return r.players.some((o, i) => {
      if (o.side === side) return false
      const s = stateAt(r, i, t)
      return !!s && Math.hypot(s.x - me.x, s.y - me.y) <= dist
    })
  }

  /** World → radar px (1024 × 1024). */
  private px(x: number, y: number): [number, number] {
    const r = this.radar
    return [(x - r.pos_x) / r.scale, (r.pos_y - y) / r.scale]
  }

  private onFloor(z: number | undefined) {
    if (this.split == null || z == null) return true
    return this._floor === 'lower' ? z < this.split : z >= this.split
  }

  /**
   * Square box around the focus players, everyone they traded damage with and the clip's frame
   * areas, in radar px.
   */
  private computeFit(): [number, number, number] {
    const r = this.replay
    const c = r.clip
    let ids = new Set(r.players.map((p) => p.index))
    if (c.focus.length) {
      ids = new Set(c.focus)
      for (const e of r.events) {
        if ((e.type !== 'hurt' && e.type !== 'kill') || e.t < r.start) continue
        if (e.attacker != null && ids.has(e.attacker)) ids.add(e.victim)
        else if (ids.has(e.victim) && e.attacker != null) ids.add(e.attacker)
      }
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    const add = (wx: number, wy: number) => {
      const [x, y] = this.px(wx, wy)
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y)
    }
    for (const i of ids) {
      const p = r.players[i]
      for (let f = 0; f < r.frames; f++) if (p.alive[f]) add(p.x[f], p.y[f])
    }
    for (const k of this.kills) if (ids.has(k.victim) && k.t >= r.start) add(k.x, k.y)
    for (const a of c.frame ?? []) {
      add(a.x - a.r, a.y - a.r)
      add(a.x + a.r, a.y + a.r)
    }
    if (!isFinite(x0)) return [0, 0, 1024]
    const size = Math.min(1024, Math.max(380, Math.max(x1 - x0, y1 - y0) + 180))
    return [(x0 + x1) / 2 - size / 2, (y0 + y1) / 2 - size / 2, size]
  }

  // --- drawing -------------------------------------------------------------------------------

  private color(player: number | undefined, side?: string) {
    const r = this.replay
    if (player != null && player === r.clip.focus[0]) return this.theme.me
    side = side ?? (player != null ? r.players[player]?.side : undefined)
    return side === 'CT' ? this.theme.ct : side === 'T' ? this.theme.t : '#dddddd'
  }

  /** A player's side colour, also for the focus player (their dot and the kill feed keep sides). */
  private sideColor(player: number) {
    const side = this.replay.players[player]?.side
    return side === 'CT' ? this.theme.ct : side === 'T' ? this.theme.t : this.theme.muted
  }

  render() {
    if (!this.replay) return
    const cv = this.canvas
    const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1
    const cssW = cv.clientWidth || cv.width
    const cssH = cv.clientHeight || cv.height
    const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr)
    if (cv.width !== W || cv.height !== H) {
      cv.width = W
      cv.height = H
    }
    const place = this.timeline!.at(this.tick)
    if (this._camera !== 'fit' && W && H) this.aim(place, W / H)
    this.followFloor(place)
    const hud = hudParts(this.opts.hud)
    const frame: Frame = { g: this.ctx, W, H, cssW, dpr, view: this.view, tick: this.tick, hud, hudScale: 1, live: true, dim: true }
    if (place.kind === 'scene') {
      this.draw(frame)
      return this.drawAction(W, H)
    }
    // The mark labels of the skipped time would only flash by.
    frame.hud = { ...hud, marks: false }
    // Reduced motion: the scenes' own last and first frame, and dark between them.
    const still = !!this.calm?.matches
    if (still) frame.tick = place.u < 0.5 ? place.a : place.b
    else if (this.acting) return this.drawCut(frame, place)
    this.draw(frame)
    const { me, fg, bg } = this.theme
    const style: MoveStyle = { u: place.u, skips: (place.b - place.a) / this.replay.tickrate, dpr, font: DISPLAY, me, fg, bg }
    if (still) drawFade(this.ctx, W, H, style)
    else drawTravel(this.ctx, W, H, this.wayTaken(place.a), style)
  }

  /** The action camera's look over the frame just drawn. */
  private drawAction(W: number, H: number) {
    const action = this.acting, r = this.replay
    if (!action || this.calm?.matches || !W || !H) return
    const { k, age } = action.forward(this.tick)
    if (k > 0.002) {
      // The way of the last seconds, longer the stronger the look is.
      const back = (0.3 + 0.7 * k) * WAY * r.tickrate
      const trails = r.players.filter((p) => stateAt(r, p.index, this.tick)).map((p) => ({
        color: this.color(p.index),
        pts: this.way(p.index, Math.max(r.start, this.tick - back), back / 24),
      }))
      drawForward(this.ctx, W, H, { k, age, now: this.timeline!.watched(this.tick), speed: action.speed, trails, font: DISPLAY })
    }
  }

  /** Dims the map around a kill, under the clock and the labels, while the camera has the view. */
  private drawDark({ g, W, H, view: [x, y, size], tick }: Frame) {
    const dark = this._zoom === 'fit' && !this.calm?.matches ? this.acting?.dark(tick) : null
    if (!dark || dark.k < 0.01) return
    const side = Math.min(W, H), s = side / size
    drawEdges(g, W, H, [(W - side) / 2 + (dark.at[0] - x) * s, (H - side) / 2 + (dark.at[1] - y) * s], EDGES * dark.k)
  }

  /** A cut of the action camera: the last frame of one scene whips over to the first of the next. */
  private drawCut(frame: Frame, place: Place) {
    const { W, H } = frame, aspect = W / H, action = this.acting!
    const view = (scene: number, tick: number): View => this._zoom === 'map' ? [0, 0, 1024]
      : this.own?.scene === scene ? this.own.view : action.scene(scene, tick, aspect)
    const from = view(place.scene, place.a), to = view(place.scene + 1, place.b)
    const key = [place.scene, W, H, ...from, ...to].join()
    if (W && H && this.ends?.key !== key) {
      const floor = this._floor
      const still = (scene: number, tick: number, v: View) => {
        const l = layer(W, H), g = l?.getContext('2d') as CanvasRenderingContext2D | null | undefined
        if (!l || !g) return null
        if (this.floors) this._floor = this.floorPicked ? floor : this.floors(tick, scene)
        this.draw({ ...frame, g, view: v, tick, live: false, dim: true })
        return l
      }
      const a = still(place.scene, place.a, from), b = still(place.scene + 1, place.b, to)
      this._floor = floor
      this.ends = a && b ? { key, a, b } : null
    }
    // Keeps the pointer's mapping, and stands alone where nothing can be drawn off-screen.
    this.draw({ ...frame, tick: place.u < 0.5 ? place.a : place.b })
    if (!this.ends) return
    const dir: [number, number] = [to[0] + to[2] / 2 - from[0] - from[2] / 2, to[1] + to[2] / 2 - from[1] - from[2] / 2]
    drawWhip(this.ctx, W, H, this.ends.a, this.ends.b, { u: place.u, dir, skips: (place.b - place.a) / this.replay.tickrate, font: DISPLAY })
  }

  /** The moving camera's view of this moment, unless the viewer looks at the whole map or has a view of their own. */
  private aim(place: Place, aspect: number) {
    if (this._zoom === 'map') return
    const still = !!this.calm?.matches
    const action = this.acting
    if (this._camera === 'action' && !action) return
    // The viewer's own view ends with its scene; the move after it starts from there.
    if (this._zoom === 'free' && this.own?.scene !== place.scene) {
      this._zoom = 'fit'
      this.own = null
      this.emit('view', ['zoom'])
    }
    const own = this._zoom === 'free' ? this.own!.view : null
    if (action) {
      const late = place.kind === 'move' && place.u >= 0.5, scene = place.scene + (late ? 1 : 0)
      const tick = place.kind === 'scene' ? this.tick : late ? place.b : place.a
      this.view = own && !late ? own : still ? action.still(scene, aspect) : action.scene(scene, tick, aspect)
      return
    }
    this.follow ??= new FollowCamera(this.replay, this.radar, this.timeline!, still)
    if (place.kind === 'scene') this.view = own ?? this.follow.scene(place.scene, this.tick, aspect)
    else if (!still) this.view = this.follow.move(place.scene, place.u, aspect, own)
    else this.view = place.u >= 0.5 ? this.follow.scene(place.scene + 1, place.b, aspect) : own ?? this.follow.scene(place.scene, place.a, aspect)
  }

  /** The focus player's way since tick `from`, in canvas px of the frame just drawn. */
  private wayTaken(from: number): [number, number][] {
    const focus = this.replay.clip.focus[0]
    return focus == null ? [] : this.way(focus, from, this.replay.tickrate / 4)
  }

  /** A player's way since tick `from`, a point every `step` ticks. */
  private way(player: number, from: number, step: number): [number, number][] {
    const r = this.replay
    const { s, ox, oy } = this.screen, out: [number, number][] = []
    const add = (t: number) => {
      const st = stateAt(r, player, t)
      if (!st || !Number.isFinite(st.x) || !Number.isFinite(st.y)) return
      const [x, y] = this.px(st.x, st.y)
      out.push([ox + (x - this.view[0]) * s, oy + (y - this.view[1]) * s])
    }
    for (let t = from; t < this.tick; t += step) add(t)
    add(this.tick)
    return out
  }

  /** On a map with two floors, show the one the focus player is on as they move between them, unless
   * the viewer picked one by hand. */
  private followFloor(place: Place) {
    const r = this.replay, split = this.split
    if (!r || split == null || this.floorPicked || !r.clip.focus.length) return
    let floor: Floor
    if (this._camera === 'follow' || this._scenes || this.acting) {
      // In a move the skipped time runs so fast that every trip on the stairs would flash: the
      // floor changes once, half way, from the scene before to the scene after.
      this.floors ??= floorPlan(r, split, this.timeline!.scenes)
      floor = place.kind === 'scene' ? this.floors(this.tick, place.scene)
        : place.u < 0.5 ? this.floors(place.a, place.scene) : this.floors(place.b, place.scene + 1)
    } else {
      const me = stateAt(r, r.clip.focus[0], this.tick)
      if (!me) return
      floor = nextFloor(this._floor, me.z, split)
    }
    if (floor === this._floor) return
    this._floor = floor
    this.emit('view', ['floor'])
  }

  /**
   * One frame drawn off-screen at its own size, moment and framing, e.g. for a share image. The
   * view on screen doesn't change.
   */
  async snapshot(o: SnapshotOptions): Promise<Blob> {
    const r = this.replay
    if (!r) throw new Error('No clip loaded')
    const W = Math.round(o.width), H = Math.round(o.height)
    const cv = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(W, H)
      : Object.assign(document.createElement('canvas'), { width: W, height: H })
    const tick = o.time == null ? this.tick : Math.max(r.start, Math.min(r.end, o.time * r.tickrate))
    const zoom = o.zoom ?? 'fit'
    const view = zoom === 'current' ? this.view : zoom === 'map' ? ([0, 0, 1024] as [number, number, number]) : this.fitBox
    // At another moment, the floor the focus player is on then, as load picks it.
    const floor = this._floor
    const me = o.time != null && r.clip.focus.length ? stateAt(r, r.clip.focus[0], tick) : null
    if (me && this.split != null) this._floor = me.z < this.split ? 'lower' : 'upper'
    try {
      const g = cv.getContext('2d') as CanvasRenderingContext2D
      this.draw({ g, W, H, cssW: W, dpr: 1, view, tick, hud: hudParts(o.hud ?? this.opts.hud), hudScale: o.hudScale ?? 1, live: false })
    } finally {
      this._floor = floor
    }
    const type = o.type ?? 'image/png'
    if ('convertToBlob' in cv) return cv.convertToBlob({ type, quality: o.quality })
    return new Promise((resolve, reject) =>
      cv.toBlob((b) => (b ? resolve(b) : reject(new Error('The snapshot could not be encoded'))), type, o.quality),
    )
  }

  private draw(f: Frame) {
    const r = this.replay
    const { g, W, H, cssW, dpr } = f
    const t = f.tick
    const sec = r.tickrate
    const th = this.theme

    g.setTransform(1, 0, 0, 1, 0, 0)
    g.fillStyle = th.bg
    g.fillRect(0, 0, W, H)

    // View: a square box of radar px, fitted into the canvas.
    const [vx, vy, vs] = f.view
    const side = Math.min(W, H)
    const s = side / vs
    const ox = (W - side) / 2, oy = (H - side) / 2
    if (f.live) this.screen = { s, ox, oy, dpr }
    g.setTransform(s, 0, 0, s, ox - vx * s, oy - vy * s)
    const u = (dpr * Math.max(1, cssW / 640)) / s // one CSS px (a bit more on big canvases), in radar px

    const img = this._floor === 'lower' && this.images.lower ? this.images.lower : this.images.upper
    // One source pixel in from every edge: some radars (Nuke) carry a half-opaque grey frame
    // there, which shows as a seam against the background where the radar ends.
    if (img) {
      const k = img.width / 1024
      g.drawImage(img, k, k, img.width - 2 * k, img.height - 2 * k, 1, 1, 1022, 1022)
    }

    const circle = (x: number, y: number, rad: number) => {
      g.beginPath()
      g.arc(x, y, rad, 0, Math.PI * 2)
    }
    const line = (x1: number, y1: number, x2: number, y2: number) => {
      g.beginPath()
      g.moveTo(x1, y1)
      g.lineTo(x2, y2)
    }

    // The follow camera promises that everything is on screen: what is on the other floor shows as
    // an outline, like the players there. 0: not drawn.
    const reach = (z: number | undefined) => (this.onFloor(z) ? 1 : this._camera === 'follow' ? OTHER_FLOOR : 0)

    // Smokes and fires at their real size, outlined in the thrower's side colour, with a countdown
    // ring inside the edge for the time left. They grow in easing out (fast, then settling), the
    // ring growing and fading in with them.
    for (const e of r.events) {
      if ((e.type !== 'smoke' && e.type !== 'molotov') || t < e.t || t > e.until || !reach(e.z)) continue
      const smoke = e.type === 'smoke'
      const [x, y] = this.px(e.x, e.y)
      const k = Math.min(1, (t - e.t) / ((smoke ? 0.8 : 1) * sec))
      const grow = 1 - (1 - k) ** 3
      const fade = Math.min(1, (e.until - t) / (1.5 * sec))
      const rad = (RADIUS[e.type] / this.radar.scale) * grow
      circle(x, y, rad)
      if (!this.onFloor(e.z)) {
        g.globalAlpha = OTHER_FLOOR * fade
        g.lineWidth = 1.2 * u
        g.strokeStyle = this.color(e.by)
        g.stroke()
        continue
      }
      g.globalAlpha = (smoke ? 0.74 : 0.42) * fade
      g.fillStyle = smoke ? UTIL.smoke : UTIL.fire
      g.fill()
      g.globalAlpha = fade
      g.lineWidth = 1.2 * u
      g.strokeStyle = this.color(e.by)
      g.stroke()
      const rr = rad - 3 * u
      if (rr > 2 * u) {
        g.globalAlpha = fade * Math.min(1, grow * 1.4)
        circle(x, y, rr)
        g.lineWidth = 2.6 * u
        g.strokeStyle = 'rgba(14,16,20,.55)'
        g.stroke()
        g.beginPath()
        g.arc(x, y, rr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, (e.until - t) / Math.max(1, e.until - e.t)))
        g.lineWidth = 2 * u
        g.strokeStyle = smoke ? '#ffffff' : '#ffd7a8'
        g.stroke()
      }
    }
    g.globalAlpha = 1

    // Flash: a starburst at the pop, then a line in the thrower's colour to every enemy it
    // blinded, for as long as they are blind. HE: a ring expanding to its damage radius (it leaves no area).
    for (const e of r.events) {
      if (e.type !== 'flash' && e.type !== 'he') continue
      const strong = reach(e.z)
      if (t < e.t || !strong) continue
      const [x, y] = this.px(e.x, e.y)
      const p = (t - e.t) / (POP * sec)
      if (e.type === 'flash') {
        const thrower = e.by != null ? r.players[e.by]?.side : undefined
        for (const b of r.events) {
          if (b.type !== 'blind' || Math.abs(b.t - e.t) > 2 || b.by !== e.by || t > b.until) continue
          if (thrower && r.players[b.victim]?.side === thrower) continue // team and self flashes stay off the map
          const v = stateAt(r, b.victim, t)
          if (!v) continue
          const [vx2, vy2] = this.px(v.x, v.y)
          line(x, y, vx2, vy2)
          g.globalAlpha = strong * 0.7 * Math.min(1, (b.until - t) / (0.5 * sec))
          g.lineWidth = 1.2 * u
          g.strokeStyle = this.color(e.by)
          g.stroke()
          g.globalAlpha = 1
        }
        if (p <= 1) {
          const rays = (7 + 14 * p) * u
          g.globalAlpha = strong * (1 - p)
          g.lineWidth = 1.6 * u
          g.strokeStyle = UTIL.flash
          g.beginPath()
          for (let i = 0; i < 8; i++) {
            const a = (i * Math.PI) / 4, r0 = rays * (i % 2 ? 0.45 : 0.3), r1 = rays * (i % 2 ? 0.75 : 1)
            g.moveTo(x + Math.cos(a) * r0, y + Math.sin(a) * r0)
            g.lineTo(x + Math.cos(a) * r1, y + Math.sin(a) * r1)
          }
          g.stroke()
          g.globalAlpha = 1
        }
      } else if (p <= 1) {
        circle(x, y, Math.max(6 * u, (RADIUS.he / this.radar.scale) * (1 - Math.pow(1 - p, 3))))
        g.globalAlpha = strong * (1 - p)
        g.lineWidth = 2 * u
        g.strokeStyle = UTIL.he
        g.stroke()
        g.globalAlpha = 1
      }
    }

    // Grenades in flight: a dashed path in the thrower's colour from where it was thrown, so you
    // see where it came from, and the grenade as a dot in the same colour with a dark edge.
    for (const n of r.nades) {
      const m = n.t.length
      const land = landing(n)
      if (!m || t < n.t[0] || t > n.t[land]) continue
      const at = (q: number): [number, number, number] | null => {
        let i = 0
        while (i < m - 1 && n.t[i + 1] < q) i++
        const k = i < m - 1 ? Math.min(1, Math.max(0, (q - n.t[i]) / Math.max(1, n.t[i + 1] - n.t[i]))) : 0
        const j = Math.min(i + 1, m - 1)
        const z = n.z[i] + (n.z[j] - n.z[i]) * k
        if (!reach(z)) return null
        const [x, y] = this.px(n.x[i] + (n.x[j] - n.x[i]) * k, n.y[i] + (n.y[j] - n.y[i]) * k)
        return [x, y, z]
      }
      g.beginPath()
      let started = false
      for (let i = 0; i <= land && n.t[i] <= t; i++) {
        if (!reach(n.z[i])) { started = false; continue }
        const [x, y] = this.px(n.x[i], n.y[i])
        started ? g.lineTo(x, y) : g.moveTo(x, y)
        started = true
      }
      const tip = at(t)
      if (tip && started) g.lineTo(tip[0], tip[1])
      g.setLineDash([2 * u, 2.5 * u])
      g.lineWidth = 1.3 * u
      g.strokeStyle = this.color(n.by)
      const head = at(t)
      const other = head != null && !this.onFloor(head[2])
      g.globalAlpha = other ? OTHER_FLOOR : 0.9
      g.stroke()
      g.setLineDash([])
      g.globalAlpha = 1
      if (!head) continue
      circle(head[0], head[1], 3.5 * u)
      if (other) {
        g.globalAlpha = OTHER_FLOOR
        g.stroke()
        g.globalAlpha = 1
        continue
      }
      g.fillStyle = this.color(n.by)
      g.fill()
      g.lineWidth = u
      g.strokeStyle = th.bg
      g.stroke()
    }

    // Shots: a line to the player hit, or a tracer along the aim.
    g.lineCap = 'round'
    for (const sh of this.shots) {
      const age = (t - sh.t) / sec
      if (age < 0 || age > TRACER_LIFE) continue
      const from = stateAt(r, sh.p, sh.t)
      if (!from || !this.onFloor(from.z)) continue
      const [x1, y1] = this.px(from.x, from.y)
      const v = sh.hit != null ? stateAt(r, sh.hit, sh.t) : null
      const a = (sh.yaw * Math.PI) / 180
      const [x2, y2] = v ? this.px(v.x, v.y) : this.px(from.x + TRACER * Math.cos(a), from.y + TRACER * Math.sin(a))
      line(x1, y1, x2, y2)
      g.globalAlpha = (v ? 0.9 : 0.55) * (1 - age / TRACER_LIFE)
      g.lineWidth = (v ? 1.4 : 1) * u
      g.strokeStyle = this.color(sh.p)
      g.stroke()
    }
    g.globalAlpha = 1

    // Knife swings: a tapered streak across the front, thick at its head, sweeping in 0.12 s while
    // its tail catches up. A hit reaches the victim; a miss is dimmer, an idle one (no enemy near)
    // dimmer still, but not so faint that it vanishes in the vision cone. A stab is short and thick.
    for (const sw of this.knife) {
      const age = (t - sw.t) / sec
      if (age < 0 || age > KNIFE_LIFE) continue
      const from = stateAt(r, sw.p, sw.t)
      if (!from || !this.onFloor(from.z)) continue
      const v = sw.hit != null ? stateAt(r, sw.hit, sw.t) : null
      const dot = Math.max(PLAYER_RADIUS / this.radar.scale, MIN_DOT * u)
      // A hit's streak reaches the victim's edge.
      const rad = Math.max(v ? Math.hypot(v.x - from.x, v.y - from.y) / this.radar.scale - dot : KNIFE_REACH / this.radar.scale, dot + 6 * u)
      const span = ((sw.stab ? 40 : KNIFE_SPAN) * Math.PI) / 180
      const head = easeOut(Math.min(1, age / 0.12)), tail = easeOut(Math.max(0, Math.min(1, (age - 0.08) / 0.3)))
      // World angles turn the other way on screen (y points down there).
      const yaw = (-sw.yaw * Math.PI) / 180, a0 = yaw - span + 2 * span * tail, a1 = yaw - span + 2 * span * head
      if (a1 <= a0) continue
      const [cx, cy] = this.px(from.x, from.y), wMax = (sw.stab ? 4.2 : 3.2) * u, n = 18
      g.beginPath()
      for (let i = 0; i <= n; i++) {
        const a = a0 + ((a1 - a0) * i) / n, w = (wMax * i) / n / 2
        g.lineTo(cx + Math.cos(a) * (rad + w), cy + Math.sin(a) * (rad + w))
      }
      for (let i = n; i >= 0; i--) {
        const a = a0 + ((a1 - a0) * i) / n, w = (wMax * i) / n / 2
        g.lineTo(cx + Math.cos(a) * (rad - w), cy + Math.sin(a) * (rad - w))
      }
      g.closePath()
      g.globalAlpha = v ? 0.95 : sw.idle ? 0.5 : 0.7
      g.fillStyle = this.color(sw.p)
      g.fill()
    }
    g.globalAlpha = 1

    // Zeus: a jagged bolt, white core in the shooter's colour, flickering for 0.15 s. It ends on
    // the victim, or at the Zeus's reach with a small fizzle.
    g.lineJoin = 'round'
    this.zeus.forEach((z, zi) => {
      const age = (t - z.t) / sec
      if (age < 0 || age > ZEUS_LIFE) return
      const from = stateAt(r, z.p, z.t)
      if (!from || !this.onFloor(from.z)) return
      const v = z.hit != null ? stateAt(r, z.hit, z.t) : null
      const a = (z.yaw * Math.PI) / 180
      const [x1, y1] = this.px(from.x, from.y)
      const [x2, y2] = v ? this.px(v.x, v.y) : this.px(from.x + ZEUS_REACH * Math.cos(a), from.y + ZEUS_REACH * Math.sin(a))
      const len = Math.hypot(x2 - x1, y2 - y1)
      if (!(len > 0)) return
      const frame = age < 0.15 ? Math.floor(age / 0.05) : 3
      const n = Math.max(3, Math.round(len / Math.max(19 / this.radar.scale, 6 * u)))
      const amp = Math.max(8 / this.radar.scale, 3 * u), nx = -(y2 - y1) / len, ny = (x2 - x1) / len
      const jitter = (k: number) => {
        const x = Math.sin((zi * 97 + k * 13 + frame * 7) * 9301 + 49297) * 233280
        return (x - Math.floor(x) - 0.5) * 2 * amp
      }
      const pts: [number, number][] = [[x1, y1]]
      for (let k = 1; k < n; k++) {
        const f = k / n, off = jitter(k)
        pts.push([x1 + (x2 - x1) * f + nx * off, y1 + (y2 - y1) * f + ny * off])
      }
      pts.push([x2, y2])
      const path = () => {
        g.beginPath()
        pts.forEach(([x, y], k) => (k ? g.lineTo(x, y) : g.moveTo(x, y)))
      }
      const fade = 1 - Math.max(0, Math.min(1, (age - 0.1) / 0.3))
      path()
      g.globalAlpha = 0.55 * fade
      g.lineWidth = 3.4 * u
      g.strokeStyle = this.color(z.p)
      g.stroke()
      path()
      g.globalAlpha = 0.95 * fade
      g.lineWidth = 1.1 * u
      g.strokeStyle = '#fff'
      g.stroke()
      if (!v) {
        const k = Math.min(1, age / 0.35)
        g.globalAlpha = 0.8 * (1 - k)
        g.lineWidth = u
        g.strokeStyle = this.color(z.p)
        for (let i = 0; i < 4; i++) {
          const an = (i * Math.PI) / 2 + 0.6, r0 = (1 + 2 * k) * u, r1 = r0 + 2.6 * u
          line(x2 + Math.cos(an) * r0, y2 + Math.sin(an) * r0, x2 + Math.cos(an) * r1, y2 + Math.sin(an) * r1)
          g.stroke()
        }
      }
    })
    g.globalAlpha = 1
    g.lineJoin = 'miter'

    // Plant and defuse attempts: a ring that fills clockwise over the time the attempt needs. An
    // attempt given up stays as a white arc where it stopped, fading out, so fakes show; one that
    // succeeds closes the ring, which widens once as it fades.
    const attemptRing = (x: number, y: number, rad: number, e: { t: number; until: number; done?: boolean }, need: number, color: string) => {
      const ring = (r: number, to: number, width: number, stroke: string) => {
        g.beginPath()
        g.arc(x, y, r, -Math.PI / 2, -Math.PI / 2 + to * Math.PI * 2)
        g.lineWidth = (width * rad) / 10
        g.strokeStyle = stroke
        g.stroke()
      }
      const after = (t - e.until) / sec
      if (t < e.t) return
      if (t < e.until) {
        g.globalAlpha = 1
        ring(rad, 1, 3.4, 'rgba(14,16,20,.75)')
        ring(rad, Math.min(1, (t - e.t) / need), 2.2, color)
      } else if (!e.done && after < ATTEMPT_STOPPED) {
        const fade = 1 - after / ATTEMPT_STOPPED
        g.globalAlpha = fade
        ring(rad, 1, 3.4, 'rgba(14,16,20,.75)')
        g.globalAlpha = 0.75 * fade
        // At least ~11°, so a tap shorter than a second still shows.
        ring(rad, Math.max(0.03, Math.min(1, (e.until - e.t) / need)), 2.4, '#fff')
      } else if (e.done && after < 1) {
        g.globalAlpha = 1 - after
        ring(rad * (1 + 0.6 * (1 - (1 - after) ** 3)), 1, 2.2, color)
      }
      g.globalAlpha = 1
    }

    // Bomb: carried (a badge on the carrier, drawn with the players), on the floor, or planted.
    let bomb: Bomb | null = null
    let carrier: number | undefined
    let dropped: Extract<Event, { type: 'drop' }> | null = null
    for (const e of r.events) {
      if (e.t > t) break
      if (e.type === 'plant') bomb = { x: e.x, y: e.y, z: e.z, planted: e.t }
      else if ((e.type === 'defuse' || e.type === 'explode') && bomb) Object.assign(bomb, { state: e.type, at: e.t })
      else if (e.type === 'pickup') [carrier, dropped] = [e.by, null]
      else if (e.type === 'drop') [carrier, dropped] = [undefined, e]
    }
    if (bomb) [carrier, dropped] = [undefined, null]
    // On the other floor the bomb is an outline too, wherever it is.
    const bombOutline = (x: number, y: number, half: number, color = BOMB.planted) => {
      g.globalAlpha = 2 * OTHER_FLOOR
      g.lineWidth = 1.4 * u
      g.strokeStyle = color
      g.strokeRect(x - half, y - half, 2 * half, 2 * half)
      g.globalAlpha = 1
    }
    const lying = bomb ?? dropped
    if (lying && !this.onFloor(lying.z) && reach(lying.z)) bombOutline(...this.px(lying.x, lying.y), 4 * u, BOMB[bomb?.state ?? 'planted'])
    // A dropped bomb: a dimmed square that sends out a ring every 2 s, so a loose bomb is easy to find.
    if (dropped && this.onFloor(dropped.z)) {
      const [x, y] = this.px(dropped.x, dropped.y)
      const k = ((t - dropped.t) / sec) % 2 / 1.2
      if (k < 1) {
        circle(x, y, (5 + 12 * (1 - (1 - k) ** 3)) * u)
        g.globalAlpha = 0.7 * (1 - k)
        g.lineWidth = 1.4 * u
        g.strokeStyle = BOMB.planted
        g.stroke()
      }
      g.globalAlpha = 0.75
      g.fillStyle = BOMB.planted
      g.fillRect(x - 4 * u, y - 4 * u, 8 * u, 8 * u)
      g.lineWidth = 1.2 * u
      g.strokeStyle = 'rgba(14,16,20,.9)'
      g.strokeRect(x - 4 * u, y - 4 * u, 8 * u, 8 * u)
      g.globalAlpha = 1
    }
    if (bomb && this.onFloor(bomb.z)) {
      const [x, y] = this.px(bomb.x, bomb.y)
      g.fillStyle = bomb.state === 'defuse' ? BOMB.defuse : bomb.state === 'explode' ? BOMB.explode : BOMB.planted
      g.fillRect(x - 4.5 * u, y - 4.5 * u, 9 * u, 9 * u)
      g.lineWidth = 1.2 * u
      g.strokeStyle = '#fff'
      g.strokeRect(x - 4.5 * u, y - 4.5 * u, 9 * u, 9 * u)
      // The plant that just landed widens once from here; defuses fill a ring on the bomb (5 s
      // with a kit, 10 s without). Zoomed in, the ring grows with the players.
      const rad = Math.max(10 * u, (2.2 * PLAYER_RADIUS) / this.radar.scale)
      for (const e of r.events) {
        if (e.t > t) break
        if (e.type === 'planting' && e.done) attemptRing(x, y, rad, e, PLANT * sec, BOMB.planted)
        if (e.type === 'defusing') attemptRing(x, y, rad, e, (e.kit ? DEFUSE_KIT : DEFUSE) * sec, BOMB.defuse)
      }
      g.globalAlpha = 1
    }

    // Labels are placed after everything else, highest priority first, always below their anchor.
    // A label whose spot is taken fades out instead of moving (see the placement below).
    const labels: { key: string; x: number; y: number; gap: number; str: string; fill: string; bold: boolean; pill: boolean; alpha: number; prio: number }[] = []
    const text = (key: string, x: number, y: number, gap: number, str: string, fill: string, { bold = false, pill = false, alpha = 1, prio = 0 } = {}) =>
      labels.push({ key, x, y, gap, str, fill, bold, pill, alpha, prio })

    // Deaths so far, and attacker → victim lines right after a kill.
    // Drawn after the cones so a cone never hides a death.
    const dead = new Set<number>()
    const deaths: (() => void)[] = []
    for (const k of this.kills) {
      if (k.t > t) break
      dead.add(k.victim)
      if (!this.onFloor(k.z)) continue
      const [x, y] = this.px(k.x, k.y)
      const col = this.color(k.victim)
      const d = 4.5 * u
      text(`d${k.victim}`, x, y, d, short(r.players[k.victim]?.name ?? ''), th.fg, { alpha: 0.5, prio: -1 })
      deaths.push(() => {
        g.beginPath()
        g.moveTo(x - d, y - d); g.lineTo(x + d, y + d); g.moveTo(x - d, y + d); g.lineTo(x + d, y - d)
        g.globalAlpha = 0.6
        g.lineWidth = 2 * u
        g.strokeStyle = col
        g.stroke()
        g.globalAlpha = 1
        if (t <= k.t + KILL_LINE * sec && k.attacker != null) {
          const a = stateAt(r, k.attacker, k.t)
          if (a) {
            const [ax, ay] = this.px(a.x, a.y)
            line(ax, ay, x, y)
            g.setLineDash([5 * u, 3 * u])
            g.globalAlpha = 1 - (t - k.t) / (KILL_LINE * sec)
            g.lineWidth = 1.5 * u
            g.strokeStyle = '#ff2b2b'
            g.stroke()
            g.setLineDash([])
            g.globalAlpha = 1
          }
        }
      })
    }

    // Players: trail, view direction, blind ring, body, label. Bodies are drawn at the real
    // player width, never smaller than MIN_DOT on screen.
    const R = Math.max(PLAYER_RADIUS / this.radar.scale, MIN_DOT * u)
    const edge = Math.min(1.2 * u, R * 0.3)
    const focus = r.clip.focus
    const me = focus.length ? stateAt(r, focus[0], t) : null
    // Heights are counted from the selected player, else from the focus player, and shown only
    // for players close by on the map but a floor apart (Heaven over a site): elsewhere the
    // radar already says where someone is.
    const pickedSt = f.live && this._selectable && this._selected != null ? stateAt(r, this._selected, t) : null
    const ref = pickedSt && pickedSt.hp > 0 ? { ix: this._selected, st: pickedSt } : me ? { ix: focus[0], st: me } : null
    const bodies: (() => void)[] = []
    const cones: (() => void)[] = []
    const drawn: typeof this.drawn = []
    // Players with a damage total on screen: their names win over bystanders'.
    const fighting = new Set(this.damage.filter((d) => t >= d.hits[0].t && t <= d.hits[d.hits.length - 1].t + DMG_SHOW * sec).map((d) => d.victim))
    for (const p of r.players) {
      const st = stateAt(r, p.index, t)
      // A canvas gradient throws on a non-finite position; never let one player blank the frame.
      if (!st || dead.has(p.index) || !Number.isFinite(st.x) || !Number.isFinite(st.y)) continue
      const mine = p.index === focus[0]
      // The focus player keeps the side colour (which team am I on?); a focus mark tells them apart.
      const col = mine ? this.sideColor(p.index) : this.color(p.index)
      const [x, y] = this.px(st.x, st.y)
      if (!this.onFloor(st.z)) {
        bodies.push(() => {
          circle(x, y, R)
          g.globalAlpha = 0.45
          g.lineWidth = edge
          g.strokeStyle = col
          g.stroke()
          g.globalAlpha = 1
        })
        continue
      }
      // Trail: the last TRAIL seconds, fading towards the past; stronger for the focus player.
      let prev: [number, number] | null = null
      const t0 = Math.max(r.start, t - TRAIL * sec)
      for (let q = t0; q <= t; q = q < t && q + r.step > t ? t : q + r.step) {
        const a = stateAt(r, p.index, q)
        if (!a || !this.onFloor(a.z)) { prev = null; continue }
        const pt = this.px(a.x, a.y)
        if (prev) {
          line(prev[0], prev[1], pt[0], pt[1])
          g.globalAlpha = (mine ? 0.12 : 0.06) + (mine ? 0.5 : 0.3) * ((q - t0) / Math.max(1, t - t0))
          g.lineWidth = (mine ? 1.6 : 1.3) * u
          g.strokeStyle = col
          g.stroke()
        }
        prev = pt
        if (q === t) break
      }
      g.globalAlpha = 1
      const blind = r.events.find((e) => e.type === 'blind' && e.victim === p.index && t >= e.t && t <= e.until) as
        | Extract<Event, { type: 'blind' }>
        | undefined
      const yaw = (st.yaw * Math.PI) / 180
      // A vision cone in the player's colour, fading out with distance; drawn under all bodies.
      cones.push(() => {
        const L = R * (mine ? CONE_LEN + 2 : CONE_LEN)
        const grad = g.createRadialGradient(x, y, 0, x, y, L)
        grad.addColorStop(0.1, withAlpha(col, mine ? 0.62 : 0.5))
        grad.addColorStop(1, withAlpha(col, 0))
        g.beginPath()
        g.moveTo(x, y)
        g.arc(x, y, L, -yaw - (CONE * Math.PI) / 180, -yaw + (CONE * Math.PI) / 180)
        g.closePath()
        g.fillStyle = grad
        g.fill()
      })
      bodies.push(() => {
        if (mine) {
          // The focus mark: a soft focus-coloured halo with a thin rim, under the blind and HP rings.
          const hr = R + 6.5 * u
          circle(x, y, hr)
          g.fillStyle = withAlpha(th.me, 0.28)
          g.fill()
          g.lineWidth = 1.4 * u
          g.strokeStyle = th.me
          g.stroke()
        }
        if (blind) {
          const left = 1 - (t - blind.t) / Math.max(1, blind.until - blind.t)
          circle(x, y, R + 5 * u)
          g.globalAlpha = 0.35 * left
          g.fillStyle = '#fff'
          g.fill()
          g.globalAlpha = left
          g.lineWidth = 1.2 * u
          g.strokeStyle = '#fff'
          g.stroke()
          g.globalAlpha = 1
        }
        // HP below 100: a ring that runs clockwise from the top.
        if (st.hp < 100) {
          const rr = R + 3 * u
          circle(x, y, rr)
          g.lineWidth = 2.2 * u
          g.strokeStyle = 'rgba(14,16,20,.7)'
          g.stroke()
          g.beginPath()
          g.arc(x, y, rr, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * Math.max(0, st.hp)) / 100)
          g.lineWidth = 1.6 * u
          g.strokeStyle = st.hp < 30 ? DANGER : th.fg
          g.stroke()
        }
        circle(x, y, R)
        g.fillStyle = col
        g.fill()
        g.lineWidth = mine ? edge * 1.5 : edge
        g.strokeStyle = mine ? '#fff' : th.bg
        g.stroke()
        // The selected player: four white corner brackets, a shape of their own so they don't read
        // as a second focus player. One fixed square for everyone: on the diagonal the corners
        // clear the HP ring, the blind ring and the focus halo, so nothing moves with the state
        // (only a carrier's plant ring, drawn later, runs over them for the plant's few seconds).
        if (f.live && p.index === this._selected) {
          const b = R + BRACKET * u, L = 4 * u
          // Own line caps, restored after: later rings and lines keep whatever was set before.
          g.save()
          g.lineCap = 'round'
          for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
            g.beginPath()
            g.moveTo(x + sx * b, y + sy * (b - L))
            g.lineTo(x + sx * b, y + sy * b)
            g.lineTo(x + sx * (b - L), y + sy * b)
            g.lineWidth = 3.6 * u
            g.strokeStyle = th.bg
            g.stroke()
            g.lineWidth = 1.8 * u
            g.strokeStyle = '#fff'
            g.stroke()
          }
          g.restore()
        }
      })
      let dz = ''
      if (ref && p.index !== ref.ix && Math.hypot(st.x - ref.st.x, st.y - ref.st.y) < HEIGHT_NEAR && Math.abs(st.z - ref.st.z) >= HEIGHT_STEP)
        dz = ` ${st.z > ref.st.z ? '▲' : '▼'}${Math.abs(Math.round((st.z - ref.st.z) * 0.0254))} m`
      const hovered = f.live && p.index === this.hovered
      const picked = f.live && p.index === this._selected
      // Names only (HP is the ring), styled alike (the halo marks the focus player); theirs in full,
      // the hovered one's in full on a pill, the selected one's in full and bold. Hover never
      // changes the weight, so the name does not widen under the pointer.
      const str = `${mine || hovered || picked ? p.name : short(p.name)}${dz}`
      // One fixed distance for every name, below the selection brackets, so a label never moves
      // when its player is hurt or selected.
      const gap = R + LABEL_GAP * u
      text(`p${p.index}`, x, y, gap, str, th.fg, { bold: picked, pill: hovered, alpha: hovered || picked ? 1 : 0.92, prio: hovered ? 3 : picked ? 2.5 : mine ? 2 : focus.includes(p.index) ? 1 : fighting.has(p.index) ? 0.5 : 0 })
      drawn.push({ index: p.index, x, y, r: R })
    }
    if (f.live) this.drawn = drawn
    for (const c of cones) c()
    for (const d of deaths) d()
    for (const b of bodies) b()
    // The carrier's bomb: a small square at the top right of their dot, and while they plant, a
    // ring around them that fills in bomb red.
    const held = carrier !== undefined ? stateAt(r, carrier, t) : null
    if (held && !this.onFloor(held.z) && reach(held.z)) {
      const [x, y] = this.px(held.x, held.y)
      bombOutline(x + R + 1.5 * u, y - R - 1.5 * u, 2.5 * u)
    }
    if (held && this.onFloor(held.z)) {
      const [x, y] = this.px(held.x, held.y)
      for (const e of r.events) {
        if (e.t > t) break
        // A plant that lands widens from the bomb instead (see above).
        if (e.type === 'planting' && e.by === carrier && !(e.done && t >= e.until)) attemptRing(x, y, R + 9 * u, e, PLANT * sec, BOMB.planted)
      }
      const bx = x + R + 1.5 * u, by = y - R - 1.5 * u
      g.fillStyle = BOMB.planted
      g.fillRect(bx - 2.5 * u, by - 2.5 * u, 5 * u, 5 * u)
      g.lineWidth = 1 * u
      g.strokeStyle = 'rgba(14,16,20,.9)'
      g.strokeRect(bx - 2.5 * u, by - 2.5 * u, 5 * u, 5 * u)
    }

    // Labels sit below the dot (the space above belongs to damage numbers; at the bottom edge of
    // the view they go above) and never move, so they don't jump around in close fights. One whose spot is covered by a player or a
    // higher-priority label fades out, and comes back once the spot has stayed free for
    // LABEL_HOLD, so it doesn't blink. The focus player's, the selected and the hovered label
    // show over players, but give way to a higher-priority label (the hovered pill wins).
    const placed: [number, number, number, number][] = drawn.map((d) => [d.x - d.r, d.y - d.r, d.x + d.r, d.y + d.r])
    const placedLabels: [number, number, number, number][] = []
    const lh = 11 * u
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    // A snapshot starts without fades: every label shows as it settles.
    const fades = f.live ? this.labelFade : new Map<string, { on: boolean; a: number; freeSince: number | null; at: number }>()
    const seen = new Set<string>()
    let fading = false
    // Ties go to the label already showing, so two equal labels don't trade places.
    labels.sort((a, b) => b.prio - a.prio || (fades.get(b.key)?.a ?? 0) - (fades.get(a.key)?.a ?? 0) || (a.key < b.key ? -1 : 1))
    for (const l of labels) {
      seen.add(l.key)
      g.font = `${l.bold ? 600 : 500} ${9 * u}px ${SANS}`
      const w = g.measureText(l.str).width
      const off = l.gap + 2.5 * u
      // A pill reaches a little past its text on every side.
      const px = l.pill ? 4.5 * u : 0, py = l.pill ? 2 * u : 0
      const boxOf = (lx: number, ly: number): [number, number, number, number] => [lx - px, ly - lh * 0.8 - py, lx + w + px, ly + lh * 0.2 + py]
      const visible = (b: [number, number, number, number]) => b[0] >= vx && b[1] >= vy && b[2] <= vx + vs && b[3] <= vy + vs
      // At the side edges a label slides inward; at the bottom edge it goes above the dot. Which
      // side depends only on where the dot is (room for the larger hover pill), so a label never
      // swaps sides when its player is hovered.
      const inside = l.x >= vx && l.x <= vx + vs
      const lx = inside ? Math.min(Math.max(l.x - w / 2, vx + px), vx + vs - w - px) : l.x - w / 2
      const below = l.y + off + lh * 0.95 + 2 * u <= vy + vs
      const spot: [number, number] = below ? [lx, l.y + off + lh * 0.75] : [lx, l.y - off - lh * 0.25]
      const box = boxOf(...spot)
      const clear = ([a, c, e, f]: [number, number, number, number]) => box[2] <= a || box[0] >= e || box[3] <= c || box[1] >= f
      const free = visible(box) && placed.every(clear)
      const forced = l.prio >= 2 && placedLabels.every(clear)
      let f = fades.get(l.key)
      if (!f) fades.set(l.key, (f = { on: free || forced, a: free || forced ? 1 : 0, freeSince: free ? now : null, at: now }))
      if (forced) Object.assign(f, { on: true, a: 1, freeSince: now })
      else if (!free) Object.assign(f, { on: false, freeSince: null })
      else {
        f.freeSince ??= now
        if (!f.on && now - f.freeSince >= LABEL_HOLD) f.on = true
      }
      const step = Math.min(1, Math.max(0, now - f.at) / LABEL_FADE)
      f.a = f.on ? Math.min(1, f.a + step) : Math.max(0, f.a - step)
      f.at = now
      if (f.a !== (f.on ? 1 : 0) || (free && !f.on)) fading = true
      if (f.on) { placed.push(box); placedLabels.push(box) }
      if (f.a <= 0) continue
      g.globalAlpha = l.alpha * f.a
      if (l.pill) {
        // The hovered name: on a dark pill instead of the outline, so it reads over anything.
        g.beginPath()
        g.roundRect(box[0], box[1], box[2] - box[0], box[3] - box[1], 3.5 * u)
        g.fillStyle = withAlpha(this.theme.bg, 0.92)
        g.fill()
        g.lineWidth = 1 * u
        g.strokeStyle = withAlpha(this.theme.muted, 0.55)
        g.stroke()
      } else {
        g.lineWidth = 2.4 * u
        g.strokeStyle = this.theme.bg
        g.lineJoin = 'round'
        g.strokeText(l.str, spot[0], spot[1])
      }
      g.fillStyle = l.fill
      g.fillText(l.str, spot[0], spot[1])
      g.globalAlpha = 1
    }
    for (const k of fades.keys()) if (!seen.has(k)) fades.delete(k)
    // While paused nothing else redraws: keep going until every fade has finished.
    if (f.live && fading && !this._playing && typeof requestAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.fadeRaf)
      this.fadeRaf = requestAnimationFrame(() => this.replay && !this._playing && this.render())
    }

    // Damage: one running total above each victim, bumping on every hit, floating up as it fades.
    for (const grp of this.damage) {
      const first = grp.hits[0].t, last = grp.hits[grp.hits.length - 1].t
      if (t < first || t > Math.max(last, grp.killAt ?? last) + DMG_SHOW * sec) continue
      const done = grp.hits.filter((h) => h.t <= t)
      const sum = done.reduce((a, h) => a + h.d, 0)
      const lastHit = done[done.length - 1].t
      const age = (t - Math.max(lastHit, grp.killAt != null && t >= grp.killAt ? grp.killAt : lastHit)) / sec
      if (age > DMG_SHOW) continue
      const killed = grp.killAt != null && t >= grp.killAt
      // A kill has its own position; otherwise the victim's last known one (tracks can stop a
      // few ticks before a death).
      const pos = killed && grp.kill ? grp.kill : this.lastPos(grp.victim, Math.min(t, last))
      if (!pos || !this.onFloor(pos.z)) continue
      const [x, y] = this.px(pos.x, pos.y)
      const fade = Math.min(1, (DMG_SHOW - age) / 0.4)
      const rise = 10 * u * easeOut(Math.min(1, Math.max(0, (age - (DMG_SHOW - 0.4)) / 0.4)))
      const bump = 1 + 0.3 * Math.max(0, 1 - age / 0.15)
      const str = `${killed && grp.hs ? '◎ ' : ''}${sum}`
      g.save()
      g.translate(x, y - R - 7 * u - rise)
      g.scale(bump, bump)
      g.globalAlpha = fade
      g.font = `700 ${10.5 * u}px ${SANS}`
      g.textAlign = 'center'
      g.lineJoin = 'round'
      g.lineWidth = 2.8 * u
      g.strokeStyle = th.bg
      g.strokeText(str, 0, 0)
      g.fillStyle = killed ? DANGER : '#ffffff'
      g.fillText(str, 0, 0)
      if (done.length > 1) {
        const w = g.measureText(str).width
        g.font = `500 ${8 * u}px ${MONO}`
        g.textAlign = 'left'
        const n = `×${done.length}`
        g.strokeText(n, w / 2 + 3 * u, 0)
        g.fillStyle = th.muted
        g.fillText(n, w / 2 + 3 * u, 0)
      }
      g.restore()
    }

    g.setTransform(1, 0, 0, 1, 0, 0)
    if (f.dim) this.drawDark(f)
    this.drawHud(f, bomb)
  }

  private drawHud(f: Frame, bomb: Bomb | null) {
    const r = this.replay
    const { g, W, H, hud } = f
    const t = f.tick
    const k = f.dpr * Math.max(1, f.cssW / 640 || 1) * f.hudScale
    const pad = 8 * k
    const font = (size: number, weight = 500, mono = false) =>
      (g.font = `${weight} ${size * k}px ${mono ? MONO : SANS}`)
    const pill = (x: number, y: number, w: number, h: number, fill = 'rgba(0,0,0,.6)') => {
      g.fillStyle = fill
      g.beginPath()
      g.roundRect(x, y, w, h, 6 * k)
      g.fill()
    }

    // Clock: round time, or the bomb timer once planted; it stops on the time left when the bomb
    // is defused or explodes. No pill: the digits get the map labels' dark outline, and the round
    // number sits small under them.
    // Without it, the kill feed has the whole width.
    let clockRight = 0, clockBottom = 0
    g.lineJoin = 'round'
    if (hud.clock) {
      // A plant finished after time ran out no longer counts: the clock stays on 0:00.
      const late = bomb && r.clip.winner === 'CT' && bomb.planted > ROUND_TIME * r.tickrate && !r.events.some((e) => e.type === 'defuse')
      const ticking = late ? null : bomb
      const left = ticking ? BOMB_TIME - ((ticking.at ?? t) - ticking.planted) / r.tickrate : ROUND_TIME - t / r.tickrate
      const main = clock(left)
      const sub = `R${r.clip.round}`
      const cx0 = pad + 2 * k
      g.textBaseline = 'alphabetic'
      font(15, 600, true)
      const wMain = g.measureText(main).width
      g.lineWidth = 3 * k
      g.strokeStyle = this.theme.bg
      g.strokeText(main, cx0, pad + 14 * k)
      g.fillStyle = ticking ? BOMB[ticking.state ?? 'planted'] : this.theme.fg
      g.fillText(main, cx0, pad + 14 * k)
      g.font = `600 ${11 * k}px ${DISPLAY}`
      const wSub = g.measureText(sub).width
      g.lineWidth = 2.4 * k
      g.strokeText(sub, cx0, pad + 29 * k)
      g.fillStyle = this.theme.muted
      g.fillText(sub, cx0, pad + 29 * k)
      clockRight = cx0 + Math.max(wMain, wSub)
      clockBottom = pad + 33 * k
    }
    g.textBaseline = 'middle'

    // Kill feed, in the game's order: [blind] attacker [+ flash assister] weapon [no-scope, smoke,
    // wallbang, headshot] victim. Names keep their side colours; the focus player's rows get an outline.
    const focusIx = r.clip.focus[0]
    // Small maps get a compact feed: fewer, smaller and shorter-lived rows without the assister's name.
    const small = f.cssW > 0 && f.cssW < SMALL_MAP
    const TEXT = small ? 10.5 : 12
    const H_ROW = (small ? 18 : 22) * k, ICON_H = (small ? 12 : 14) * k, SYM = (small ? 11 : 13) * k, GAP = (small ? 5 : 6) * k
    const symbol = (name: keyof typeof SYMBOL, x: number, cy: number) => {
      const img = this.icon(name)
      if (img) {
        const h = SYM * 1.1, w = (img.naturalWidth / img.naturalHeight) * h || h
        g.drawImage(img, x + (SYM - w) / 2, cy - h / 2, w, h)
        return
      }
      if (typeof Path2D === 'undefined') return
      const sym = SYMBOL[name], sc = SYM / 20
      g.save()
      g.translate(x, cy - SYM / 2)
      g.scale(sc, sc)
      g.strokeStyle = this.theme.fg
      g.lineCap = 'round'
      g.lineJoin = 'round'
      g.lineWidth = 1.5
      g.stroke(new Path2D(sym.d))
      if (sym.heavy) {
        g.lineWidth = name === 'wallbang' ? 3 : 1.8
        g.stroke(new Path2D(sym.heavy))
      }
      if (sym.fill) {
        g.fillStyle = this.theme.fg
        g.fill(new Path2D(sym.fill))
      }
      g.restore()
    }
    // The feed stays in the top-right corner. A row that would reach the clock gets narrower
    // instead: first without the assister's name, then with shorter and shorter names. Weapon and
    // kill icons always stay. On small maps names start at 10 characters, on phones at 7.
    const clip = (name: string, max: number) => ([...name].length > max ? [...name].slice(0, max - 1).join('') + '…' : name)
    let y = pad
    const rows = !hud.killFeed ? []
      : small ? smallFeed(this.kills, t, r.tickrate, focusIx)
      : this.kills.filter((e) => e.t <= t && e.t > t - FEED * r.tickrate)
    for (const e of rows) {
      type Part = { w: number; draw: (x: number, cy: number) => void }
      const build = (maxName: number, assisterName: boolean): Part[] => {
        const parts: Part[] = []
        const name = (ix: number | undefined, fallback: string) => {
          const full = ix != null ? r.players[ix]?.name ?? fallback : fallback
          const str = clip(full, maxName)
          font(TEXT, ix === focusIx ? 600 : 500)
          const w = g.measureText(str).width
          const bold = ix === focusIx
          parts.push({ w, draw: (x, cy) => { font(TEXT, bold ? 600 : 500); g.fillStyle = ix != null ? this.sideColor(ix) : this.theme.muted; g.fillText(str, x, cy) } })
        }
        const sym = (n: keyof typeof SYMBOL) => parts.push({ w: SYM, draw: (x, cy) => symbol(n, x, cy) })
        const picture = (weapon: string, h: number, mirror: boolean) => {
          const img = this.icon(weapon)
          if (img && img.naturalWidth) {
            const w = (img.naturalWidth / img.naturalHeight) * h
            parts.push({ w, draw: (x, cy) => {
              g.save()
              // The pictures point left; mirrored, the barrel points at the victim.
              if (mirror) { g.translate(x + w, cy - h / 2); g.scale(-1, 1) } else g.translate(x, cy - h / 2)
              g.drawImage(img, 0, 0, w, h)
              g.restore()
            } })
            return true
          }
          return false
        }
        if (e.blind) sym('blind')
        name(e.attacker, 'world')
        // Without the assister's name a plain assist is left out; a flash assist keeps its icon.
        if (e.assister != null && (assisterName || e.flashassist)) {
          font(TEXT, 500)
          const plus = '+'
          parts.push({ w: g.measureText(plus).width, draw: (x, cy) => { font(TEXT, 500); g.fillStyle = this.theme.muted; g.fillText(plus, x, cy) } })
          if (e.flashassist && !picture('flashbang_assist', SYM, false)) sym('blind')
          if (assisterName) name(e.assister, '')
        }
        if (!picture(e.weapon, ICON_H, true)) {
          const w = weaponName(e.weapon)
          font(TEXT, 500)
          parts.push({ w: g.measureText(w).width, draw: (x, cy) => { font(TEXT, 500); g.fillStyle = this.theme.muted; g.fillText(w, x, cy) } })
        }
        if (e.noscope) sym('noscope')
        if (e.smoke) sym('smoke')
        if ((e.pen ?? 0) > 0) sym('wallbang')
        if (e.hs) sym('headshot')
        name(e.victim, '')
        return parts
      }
      const width = (parts: Part[]) => parts.reduce((a, p) => a + p.w, 0) + GAP * (parts.length - 1) + 16 * k
      const room = (y < clockBottom + 2 * k ? W - pad - (clockRight + 8 * k) : W - 2 * pad)
      const first = !small ? Infinity : f.cssW < 400 ? 7 : 10
      const tries = ([[first, !small], [first, false], [10, false], [8, false], [6, false], [4, false]] as [number, boolean][])
        .filter(([max]) => max <= first)
      let parts: Part[] = []
      for (const [max, assister] of tries) {
        parts = build(max, assister)
        if (width(parts) <= room) break
      }
      const total = width(parts)
      const x = W - pad - total
      pill(x, y, total, H_ROW)
      if (focusIx != null && (e.attacker === focusIx || e.victim === focusIx)) {
        g.strokeStyle = this.theme.me
        g.lineWidth = k
        g.stroke()
      }
      let cx = x + 8 * k
      const cy = y + H_ROW / 2
      for (const p of parts) {
        p.draw(cx, cy)
        cx += p.w + GAP
      }
      y += H_ROW + 4 * k
    }

    const selected = this.drawSelected(f, k, pad)
    this.drawStack(f, k, pad)

    // Mark label: the latest labelled mark shows for a moment (3 s, longer for long notes so they
    // can be read), then fades out; the next mark replaces it. It fades in just before its mark,
    // so it is fully there when the knob reaches it. A dot (as on the timeline) leads it; long
    // labels wrap within the canvas (see wrap).
    let mark: (typeof r.clip.marks)[number] | undefined
    const lead = MARK_FADE_IN * r.tickrate
    if (hud.marks) for (const m of r.clip.marks) if (m.label && m.t <= t + lead && (!mark || m.t >= mark.t)) mark = m
    const shown = mark ? (t - mark.t) / r.tickrate : 0
    const hold = mark?.label ? Math.max(MARK_HOLD, mark.label.length / 15) : 0
    // With the action camera the label of a kill jumps and lights up at the kill, and at every
    // further one it counts; in seconds of watching, so slow motion doesn't drag it out.
    const since = this.acting && mark?.label && /kill/i.test(mark.label) && !this.calm?.matches ? this.acting.sinceKill(t) : null
    const jump = since != null && (since < MARK_HOLD || shown < 0) && t >= mark!.t - lead ? Math.exp(-since / 0.16) : 0
    const glow = jump ? Math.max(0, 1 - since! / 0.7) : 0
    if (mark?.label && (shown < hold || jump)) {
      // Never below 0: a canvas ignores that and keeps the last opacity (full), and rounding puts
      // the first frame of the fade-in a hair under 0.
      const left = jump ? Math.max(hold - shown, MARK_HOLD - since!) : hold - shown
      const alpha = Math.max(0, Math.min(1, (shown + MARK_FADE_IN) / MARK_FADE_IN, left / 0.5))
      g.globalAlpha = alpha
      font(12, 500)
      const LINE = 16 * k
      // Next to the selected player's HUD the label keeps to the rest of the width; where that is
      // too narrow to read (a phone), it sits above the HUD's bottom row, next to the weapons.
      const free = W - 2 * pad - 30 * k
      const above = selected != null && free - selected.row - 16 * k < 160 * k
      const lines = wrap(mark.label, free - (selected ? (above ? selected.stack : selected.row) + 16 * k : 0), MARK_LINES, (s) => g.measureText(s).width)
      const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 30 * k
      const h = 6 * k + lines.length * LINE
      const bottom = H - pad - (above ? selected.rowH + 4 * k : 0)
      const top = bottom - h
      if (jump) {
        // Grows from its corner, so it stays where it is.
        const grow = 1 + 0.45 * jump
        g.save()
        g.translate(pad, bottom)
        g.scale(grow, grow)
        g.translate(-pad, -bottom)
      }
      pill(pad, top, w, h, 'rgba(20,23,28,.9)')
      if (glow) {
        g.save()
        g.globalAlpha = alpha * glow
        g.shadowColor = this.theme.me
        g.shadowBlur = 18 * k * glow
        pill(pad, top, w, h, this.theme.me)
        g.restore()
      }
      const lit = glow > 0.5
      g.fillStyle = lit ? this.theme.bg : this.theme.me
      g.beginPath()
      g.arc(pad + 10 * k, top + 3 * k + LINE / 2, 3.5 * k, 0, Math.PI * 2)
      g.fill()
      g.fillStyle = lit ? this.theme.bg : this.theme.fg
      lines.forEach((l, i) => g.fillText(l, pad + 19 * k, top + 3 * k + LINE * (i + 0.5)))
      if (jump) g.restore()
      g.globalAlpha = 1
    }
    g.textBaseline = 'alphabetic'
  }

  /**
   * The selected player in the bottom-right corner, laid out like the game's own HUD: rifle, pistol
   * and knife stacked at the right edge, below them HP, armor and kit, then bomb and grenades. The
   * item in hand is white, the rest dimmed, a free grenade slot a dot. Everything has a fixed place, so nothing moves with the
   * numbers, the item in hand or what is missing. No name: the map shows it in full at the player.
   * A dead player leaves a dimmed 0. No box: a dark fade from the corner and the shadow carry it.
   * Returns how much of the width the bottom row and the stack above it take, null when none.
   */
  private drawSelected(f: Frame, k: number, pad: number): { row: number; stack: number; rowH: number } | null {
    const r = this.replay
    const { g, W, H } = f
    const t = f.tick
    if (f.live) this.targets = []
    const sel = f.live && f.hud.player && this._selectable ? this._selected : null
    const p = sel != null ? r.players[sel] : undefined
    if (sel == null || !p) return null
    const st = stateAt(r, sel, t)
    const frame = Math.max(0, Math.round((t - r.start) / r.step))
    const d = this.detail?.players.length === r.players.length ? this.detail.players[sel] : undefined
    const gearIx = detailAt(d?.gear, frame)
    const gear = d ? (gearIx != null ? this.detail?.gear[gearIx] ?? [] : []) : st?.gear ?? []
    const kit = d ? detailAt(d.kit, frame) === 1 : !!st?.kit
    const helmet = d ? detailAt(d.helmet, frame) === 1 : !!st?.helmet

    const fade = 280 * k
    g.save()
    g.translate(W, H)
    g.scale(1, 0.55)
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, fade)
    grad.addColorStop(0, 'rgba(6,8,10,.88)')
    grad.addColorStop(0.45, 'rgba(6,8,10,.58)')
    grad.addColorStop(1, 'rgba(6,8,10,0)')
    g.fillStyle = grad
    g.fillRect(-fade, -fade, fade, fade)
    g.restore()

    // Cross, armor, kit and the digits next to them are all this tall.
    const STAT = 11 * k
    type Part = { w: number; draw: (x: number, cy: number) => void }
    // Text centred on what is visible of its digits, not on the font's line box (that one leaves
    // them a good pixel too high next to an icon).
    const word = (s: string, size: number, weight: number, color: string, family = DISPLAY, alpha = 1): Part => {
      const font = `${weight} ${size * k}px ${family}`
      g.font = font
      const { actualBoundingBoxAscent: up = 0.71 * size * k, actualBoundingBoxDescent: down = 0 } = g.measureText('0')
      const drop = (up - down) / 2
      return { w: g.measureText(s).width, draw: (x, cy) => { g.font = font; g.globalAlpha = alpha; g.fillStyle = color; g.fillText(s, x, cy + drop); g.globalAlpha = 1 } }
    }
    // A game icon at height h, else the item's name in small type.
    const item = (icon: string | undefined, fallback: string, h: number, alpha = 1): Part => {
      const img = icon ? this.icon(icon) : null
      if (!img || !img.naturalWidth) return word(fallback, 11, 600, this.theme.fg, DISPLAY, alpha)
      const w = (img.naturalWidth / img.naturalHeight) * h
      return { w, draw: (x, cy) => { g.globalAlpha = alpha; g.drawImage(img, x, cy - h / 2, w, h); g.globalAlpha = 1 } }
    }
    const cross = (color: string): Part => {
      const s = STAT, b = s / 3
      return { w: s, draw: (x, cy) => { g.fillStyle = color; g.fillRect(x + b, cy - s / 2, b, s); g.fillRect(x, cy - b / 2, s, b) } }
    }
    const right = W - pad - 2 * k
    const ROW = 19 * k
    const base = H - pad - ROW / 2
    const width = (parts: Part[], gap: number) => parts.reduce((a, p) => a + p.w, 0) + gap * Math.max(0, parts.length - 1)
    // Parts next to each other, ending at `end`, `line` rows above the bottom one.
    const row = (parts: Part[], gap: number, end: number, line: number) => {
      let x = end - width(parts, gap)
      for (const part of parts) {
        part.draw(x, base - line * ROW)
        x += part.w + gap
      }
    }
    g.save()
    g.textBaseline = 'alphabetic'
    g.textAlign = 'left'
    g.shadowColor = 'rgba(0,0,0,.7)'
    g.shadowBlur = 2 * k
    g.shadowOffsetY = 1 * k
    // An icon and its number in a slot that fits three digits. The number starts at a fixed place
    // and the icon ends right before it, so neither moves while the number loses digits.
    const stat = (icon: Part, iconW: number, value: number, color: string): Part => {
      const num = word(String(value), 15, 600, color, MONO)
      const w = iconW + 4 * k + g.measureText('000').width
      return { w, draw: (x, cy) => { icon.draw(x + iconW - icon.w, cy); num.draw(x + iconW + 4 * k, cy) } }
    }
    const DIM = 0.38
    const faint = withAlpha(this.theme.muted, 0.6)
    const items = st ? hudItems(gear, st.weapon) : []
    const parts = (from: number, to: number) => items.filter((i) => itemRank(i.item) >= from && itemRank(i.item) <= to)
      .map((i) => item(itemIcon(i.item), NADE_SHORT[i.item] ?? (i.item === 'C4 Explosive' ? 'C4' : i.item), (isKnife(i.item) ? 11 : 14) * k, i.held ? 1 : DIM))
    // One line per slot; a missing one stays empty. The Zeus shares the knife's, left of it.
    row(parts(0, 0), 7 * k, right, 3)
    row(parts(1, 1), 7 * k, right, 2)
    row(parts(2, 3).reverse(), 7 * k, right, 1)
    // Four grenade slots as wide as the widest icon, filled from the right; a dot marks a free one.
    // A loadout is never empty (there is always a knife): without one nothing is known to be free.
    const nades = parts(5, Infinity)
    const SLOTS = Math.max(4, nades.length), SLOT_GAP = 5 * k
    const slotW = Math.max(13.5 * k, ...nades.map((n) => n.w))
    const slotsW = SLOTS * slotW + (SLOTS - 1) * SLOT_GAP
    const known = !!st && gear.length > 0
    for (let i = 0; i < SLOTS; i++) {
      const mid = right - slotsW + i * (slotW + SLOT_GAP) + slotW / 2
      const nade = nades[i - (SLOTS - nades.length)]
      if (nade) nade.draw(mid - nade.w / 2, base)
      else if (known) {
        g.fillStyle = withAlpha(this.theme.fg, DIM)
        g.beginPath()
        g.arc(mid, base, 1.25 * k, 0, Math.PI * 2)
        g.fill()
      }
    }
    // The bomb left of them, without a dot: most players never carry it.
    const bomb = parts(4, 4)
    row(bomb, 0, right - slotsW - 7 * k, 0)
    const UTIL_W = Math.max(94 * k, slotsW + (bomb.length ? 7 * k + width(bomb, 0) : 0))
    const hpColor = !st ? faint : st.hp < 30 ? DANGER : this.theme.fg
    const hp = cross(hpColor)
    const armor = item(helmet ? 'armor_helmet' : 'kevlar', '', STAT, st?.armor ? 0.8 : 0.35)
    const hpStat = stat(hp, hp.w, st?.hp ?? 0, hpColor)
    // Slots fit the wider armor icon, the one with the helmet (48.75 × 32), and the kit (36 × 32).
    const armorStat = stat(armor, (48.75 / 32) * STAT, st?.armor ?? 0, st?.armor ? this.theme.muted : faint)
    const KIT = (36 / 32) * STAT
    const kitEnd = right - UTIL_W - 8 * k
    const armorEnd = kitEnd - KIT - 8 * k
    const hpEnd = armorEnd - armorStat.w - 10 * k
    if (st && kit) row([item('defuser', 'Kit', STAT, 0.8)], 0, kitEnd, 0)
    if (st) row([armorStat], 0, armorEnd, 0)
    row([hpStat], 0, hpEnd, 0)
    g.restore()
    return { row: W - pad - (hpEnd - hpStat.w), stack: Math.max(48 * k, width(parts(0, 0), 7 * k), width(parts(2, 3), 7 * k)), rowH: ROW }
  }

  /** Players stacked under the pointer, as a list to pick from (with `select`). */
  private drawStack(f: Frame, k: number, pad: number) {
    const r = this.replay
    const { g, W, H } = f
    if (f.live) this.stackBox = null
    const stack = this.stack
    if (!f.live || !stack || !this._selectable) return
    // Once the players have split up (no two of them touch any more), a list nobody holds closes.
    const gap = (4 * this.screen.dpr) / this.screen.s
    const dots = this.drawn.filter((d) => stack.players.includes(d.index))
    const together = dots.some((a) => dots.some((b) => a !== b && Math.hypot(a.x - b.x, a.y - b.y) <= a.r + b.r + gap))
    if (!together && !stack.pinned && this.stackRow == null) {
      this.stack = null
      return
    }
    const { s, ox, oy } = this.screen
    const ax = (stack.x - this.view[0]) * s + ox, ay = (stack.y - this.view[1]) * s + oy
    const ROW = 24 * k, HEAD = 22 * k, w = 168 * k, P = 4 * k
    const h = HEAD + ROW * stack.players.length + P
    const x = Math.min(Math.max(pad, ax - w / 2), W - pad - w)
    let y = ay + 16 * k
    if (y + h > H - pad) y = Math.max(pad, ay - 16 * k - h)
    g.save()
    g.textBaseline = 'middle'
    g.textAlign = 'left'
    g.fillStyle = 'rgba(20,23,28,.97)'
    g.beginPath()
    g.roundRect(x, y, w, h, 8 * k)
    g.fill()
    g.lineWidth = 1 * k
    g.strokeStyle = withAlpha(this.theme.muted, 0.3)
    g.stroke()
    g.font = `500 ${11 * k}px ${SANS}`
    g.fillStyle = this.theme.muted
    g.fillText(`${stack.players.length} players here`, x + 10 * k, y + HEAD / 2 + 1 * k)
    const t = f.tick
    stack.players.forEach((ix, i) => {
      const ry = y + HEAD + i * ROW
      const st = stateAt(r, ix, t)
      if (this.stackRow === ix) {
        g.fillStyle = withAlpha(this.theme.fg, 0.08)
        g.beginPath()
        g.roundRect(x + P, ry, w - 2 * P, ROW, 6 * k)
        g.fill()
      }
      g.fillStyle = st ? this.sideColor(ix) : this.theme.muted
      g.beginPath()
      g.arc(x + 14 * k, ry + ROW / 2, 4 * k, 0, Math.PI * 2)
      g.fill()
      g.font = `500 ${12 * k}px ${SANS}`
      g.fillStyle = st ? this.theme.fg : this.theme.muted
      const hp = st ? String(st.hp) : '✕'
      g.font = `500 ${12 * k}px ${MONO}`
      const hw = g.measureText(hp).width
      g.font = `500 ${12 * k}px ${SANS}`
      let name = r.players[ix]?.name ?? ''
      const room = w - 26 * k - hw - 18 * k
      while (name.length > 1 && g.measureText(name).width > room) name = name.slice(0, -2) + '…'
      g.fillText(name, x + 24 * k, ry + ROW / 2)
      g.font = `500 ${12 * k}px ${MONO}`
      g.fillStyle = st && st.hp < 30 ? DANGER : this.theme.muted
      g.fillText(hp, x + w - 10 * k - hw, ry + ROW / 2)
      const dpr = f.dpr
      this.targets.push({ box: [(x + P) / dpr, ry / dpr, (x + w - P) / dpr, (ry + ROW) / dpr], index: ix })
    })
    g.restore()
    this.stackBox = [x / f.dpr, y / f.dpr, (x + w) / f.dpr, (y + h) / f.dpr]
  }
}
