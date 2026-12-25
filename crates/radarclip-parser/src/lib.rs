//! Read a CS2 demo once (three passes of demoparser2's parser: events, player ticks,
//! grenade paths) into a [`Match`], then cut radarclip/1 clips out of it with [`Match::clip`].

use ahash::AHashMap;
use parser::first_pass::parser_settings::{rm_user_friendly_names, ParserInputs};
use parser::parse_demo::{DemoOutput, Parser, ParsingMode};
use parser::second_pass::game_events::{EventField, GameEvent};
use parser::second_pass::parser_settings::create_huffman_lookup_table;
use parser::second_pass::variants::{VarVec, Variant};
use radarclip_core::{change_list, Area, encode_track, Clip, Defuse, Detail, Event, Hit, Mark, MatchFile, MatchPlayer, MatchRound, Nade, Player, PlayerDetail, Quant, Sample, Shots, Tolerance, FORMAT, MATCH_FORMAT};

/// Ticks between the player samples kept in memory (16 per second at 64 tick).
pub const GRID: i32 = 4;
pub const TICKRATE: u32 = 64;
/// Seconds kept after the round end.
const POST_ROUND: i32 = 3;

const EVENTS: &[&str] = &[
    "round_freeze_end", "round_end", "round_announce_match_start", "player_death", "player_hurt",
    "player_blind", "weapon_fire", "smokegrenade_detonate", "smokegrenade_expired", "inferno_startburn",
    "inferno_expire", "flashbang_detonate", "hegrenade_detonate", "bomb_planted", "bomb_defused", "bomb_exploded",
    "bomb_begindefuse", "bomb_abortdefuse", "bomb_beginplant", "bomb_pickup", "bomb_dropped",
];
const TICK_PROPS: &[&str] = &[
    "X", "Y", "Z", "yaw", "health", "armor_value", "active_weapon_name", "last_place_name", "team_num", "is_alive",
    // Detail: loadout, money, sight.
    "inventory", "balance", "current_equip_value", "has_helmet", "has_defuser", "approximate_spotted_by",
    // The C4 in hand is arming: CS2 sends no event when a plant is given up.
    "m_bStartedArming",
    // To rebuild blinds and defuses in demos without those events (see `derive_missing`).
    "flash_duration", "is_defusing",
];
const NOT_SHOTS: &[&str] = &["smokegrenade", "flashbang", "hegrenade", "incgrenade", "molotov", "decoy", "c4"];

#[derive(Debug, Clone)]
pub struct Round {
    pub number: u32,
    pub freeze_end: i32,
    pub end: i32,
    pub winner: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PlayerInfo {
    /// Steam64 id as text, or `bot:<name>` for bots.
    pub key: String,
    pub name: String,
}

#[derive(Debug, Clone, Copy)]
struct Raw {
    x: f32,
    y: f32,
    z: f32,
    yaw: f32,
    hp: i32,
    armor: i32,
    alive: bool,
    team: u32,
    weapon: u32,
    place: u32,
    money: i32,
    equip: i32,
    helmet: bool,
    kit: bool,
    /// Planting: the C4 in hand is arming.
    arming: bool,
    /// Length of the last blind in seconds; set anew by each flash.
    flash: f32,
    defusing: bool,
    /// Index into `Match::gear`.
    gear: u32,
    /// Index into `Match::seen`.
    seen: u32,
}

struct GrenadeRow {
    entity: i32,
    tick: i32,
    kind: &'static str,
    owner: Option<String>,
    x: f32,
    y: f32,
    z: f32,
}

/// What to cut. Times are seconds after the round's freeze end.
#[derive(Debug, Clone)]
pub struct ClipRequest {
    pub round: u32,
    pub from: f32,
    pub to: f32,
    /// Ticks between frames; a multiple of [`GRID`].
    pub step: u32,
    /// Steam64 ids or player names; the first is drawn as "me".
    pub focus: Vec<String>,
    /// Areas to keep in view besides the focus players (world units).
    pub frame: Vec<Area>,
    pub marks: Vec<(f32, String)>,
    pub title: String,
    pub quant: Quant,
    pub tolerance: Tolerance,
    /// Replace player names with "CT 1" … "T 5".
    pub anonymize: bool,
}

impl ClipRequest {
    pub fn new(round: u32, from: f32, to: f32) -> Self {
        ClipRequest {
            round, from, to, step: 8, focus: vec![], frame: vec![], marks: vec![], title: String::new(),
            quant: Quant::default(), tolerance: Tolerance::default(), anonymize: false,
        }
    }
}

pub struct Match {
    pub map: String,
    pub tickrate: u32,
    pub rounds: Vec<Round>,
    pub players: Vec<PlayerInfo>,
    /// Per player (same order as `players`), one slot every GRID ticks.
    samples: Vec<Vec<Option<Raw>>>,
    weapons: Vec<String>,
    places: Vec<String>,
    events: Vec<GameEvent>,
    grenades: Vec<GrenadeRow>,
    /// Loadouts (sorted item names), interned.
    gear: Vec<Vec<String>>,
    /// Keys of the players who have someone in sight, sorted, interned.
    seen: Vec<Vec<String>>,
}

/// One defuse attempt, in demo ticks.
struct Attempt<'a> {
    start: &'a GameEvent,
    kit: bool,
    end: i32,
    done: bool,
}

/// A whole-round clip with what is needed to add its detail.
struct Keyed {
    clip: Clip,
    keys: Vec<String>,
    ticks: Vec<i32>,
    /// Index into `Match::players` of each clip player.
    members: Vec<usize>,
}

/// What the parser is doing, for progress displays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    /// Decompressing a .dem.bz2 / .dem.zst.
    Unpack,
    /// Pass 1: game events.
    Events,
    /// Pass 2: player positions and state.
    Players,
    /// Pass 3: grenade flights.
    Grenades,
}

/// Progress of [`Match::parse_with_progress`]: the stage, how far it is (0…1), and an estimate of
/// the whole parse (0…1), weighted by how long each stage usually takes.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
pub struct Progress {
    pub stage: Stage,
    pub done: f32,
    pub total: f32,
}

/// Share of the whole parse per stage, measured in wasm on a 293 MB demo: events 2.0 s,
/// players 3.3 s (2.0 s reading, 1.2 s demoparser post-processing, 0.1 s building tracks),
/// grenades 1.8 s. Unpack only counts for compressed demos.
const WEIGHTS: [(Stage, f32); 4] = [(Stage::Unpack, 0.25), (Stage::Events, 0.27), (Stage::Players, 0.49), (Stage::Grenades, 0.24)];
/// Part of the players stage spent reading the demo; the rest is post-processing and tracks.
const PLAYERS_READ: f32 = 0.6;

type ProgressFn = std::rc::Rc<dyn Fn(Progress)>;

/// Maps a stage's own 0…1 onto the whole parse.
struct Meter {
    cb: ProgressFn,
    compressed: bool,
}

impl Meter {
    fn span(&self, stage: Stage) -> (f32, f32) {
        let used: Vec<(Stage, f32)> = WEIGHTS.iter().copied().filter(|(s, _)| self.compressed || *s != Stage::Unpack).collect();
        let sum: f32 = used.iter().map(|(_, w)| w).sum();
        let mut start = 0.0;
        for (s, w) in used {
            if s == stage {
                return (start / sum, w / sum);
            }
            start += w;
        }
        (1.0, 0.0)
    }

    fn report(&self, stage: Stage, done: f32) {
        let (start, width) = self.span(stage);
        (self.cb)(Progress { stage, done, total: (start + width * done).min(1.0) });
    }

    /// Run one parser pass as the first `share` of `stage`, reporting how far it reads.
    fn pass(&self, stage: Stage, share: f32, run: impl FnOnce() -> Result<DemoOutput, String>) -> Result<DemoOutput, String> {
        self.report(stage, 0.0);
        let (cb, compressed) = (self.cb.clone(), self.compressed);
        let meter = Meter { cb, compressed };
        parser::second_pass::parser::set_progress(Some(Box::new(move |at, total| meter.report(stage, share * at as f32 / total.max(1) as f32))));
        let out = run();
        parser::second_pass::parser::set_progress(None);
        self.report(stage, share);
        out
    }
}

fn pass(bytes: &[u8], props: &[&str], other: &[&str], events: &[&str], ticks: Vec<i32>, grenades: bool) -> Result<DemoOutput, String> {
    let props: Vec<String> = props.iter().map(|s| s.to_string()).collect();
    let other: Vec<String> = other.iter().map(|s| s.to_string()).collect();
    let real_props = rm_user_friendly_names(&props).map_err(|e| e.to_string())?;
    let real_other = rm_user_friendly_names(&other).map_err(|e| e.to_string())?;
    let mut names = AHashMap::default();
    for (real, friendly) in real_props.iter().zip(&props).chain(real_other.iter().zip(&other)) {
        names.insert(real.clone(), friendly.clone());
    }
    let huf = create_huffman_lookup_table();
    let settings = ParserInputs {
        wanted_players: vec![],
        wanted_player_props: real_props,
        wanted_other_props: real_other,
        real_name_to_og_name: names,
        wanted_events: events.iter().map(|s| s.to_string()).collect(),
        parse_ents: true,
        wanted_ticks: ticks,
        parse_projectiles: grenades,
        parse_grenades: false,
        parse_weapons: false,
        vector_props_as_lists: false,
        only_header: false,
        list_props: false,
        only_convars: false,
        huffman_lookup_table: &huf,
        order_by_steamid: false,
        wanted_prop_states: AHashMap::default(),
        fallback_bytes: None,
    };
    Parser::new(settings, ParsingMode::ForceSingleThreaded).parse_demo(bytes).map_err(|e| e.to_string())
}

fn column<'a>(out: &'a DemoOutput, name: &str) -> Option<&'a VarVec> {
    let info = out.prop_controller.prop_infos.iter().find(|p| p.prop_friendly_name == name)?;
    out.df.get(&info.id)?.data.as_ref()
}

fn num_at(col: Option<&VarVec>, i: usize) -> Option<f64> {
    match col? {
        VarVec::F32(v) => v.get(i).copied().flatten().map(f64::from),
        VarVec::I32(v) => v.get(i).copied().flatten().map(f64::from),
        VarVec::U32(v) => v.get(i).copied().flatten().map(f64::from),
        VarVec::U64(v) => v.get(i).copied().flatten().map(|x| x as f64),
        VarVec::Bool(v) => v.get(i).copied().flatten().map(|b| b as u8 as f64),
        _ => None,
    }
}

fn var_len(col: &VarVec) -> usize {
    match col {
        VarVec::F32(v) => v.len(),
        VarVec::I32(v) => v.len(),
        VarVec::U32(v) => v.len(),
        VarVec::U64(v) => v.len(),
        VarVec::Bool(v) => v.len(),
        VarVec::String(v) => v.len(),
        VarVec::StrDict(v) => v.codes.len(),
        _ => 0,
    }
}

fn u64_at(col: Option<&VarVec>, i: usize) -> Option<u64> {
    match col? {
        VarVec::U64(v) => v.get(i).copied().flatten(),
        _ => None,
    }
}

fn strings_at(col: Option<&VarVec>, i: usize) -> Option<&[String]> {
    match col? {
        VarVec::StringVec(v) => v.get(i).map(|s| s.as_slice()),
        _ => None,
    }
}

fn u64s_at(col: Option<&VarVec>, i: usize) -> Option<&[u64]> {
    match col? {
        VarVec::U64Vec(v) => v.get(i).map(|s| s.as_slice()),
        _ => None,
    }
}

/// Intern a list, keyed by its joined items.
fn intern_list(table: &mut Vec<Vec<String>>, index: &mut AHashMap<String, u32>, mut items: Vec<String>) -> u32 {
    items.sort_unstable();
    let key = items.join("\u{1}");
    if let Some(&i) = index.get(&key) {
        return i;
    }
    let i = table.len() as u32;
    table.push(items);
    index.insert(key, i);
    i
}

fn str_at(col: Option<&VarVec>, i: usize) -> Option<&str> {
    match col? {
        VarVec::String(v) => v.get(i).and_then(|s| s.as_deref()),
        VarVec::StrDict(v) => v.get(i),
        _ => None,
    }
}

fn player_key(steamid: Option<&str>, name: Option<&str>) -> Option<String> {
    match steamid {
        Some(s) if !s.is_empty() && s != "0" => Some(s.to_string()),
        _ => name.filter(|n| !n.is_empty()).map(|n| format!("bot:{n}")),
    }
}

fn field<'a>(e: &'a GameEvent, name: &str) -> Option<&'a Variant> {
    e.fields.iter().find(|f| f.name == name)?.data.as_ref()
}

fn fnum(e: &GameEvent, name: &str) -> Option<f64> {
    match field(e, name)? {
        Variant::F32(v) => Some(*v as f64),
        Variant::I32(v) => Some(*v as f64),
        Variant::U32(v) => Some(*v as f64),
        Variant::U64(v) => Some(*v as f64),
        Variant::Bool(v) => Some(*v as u8 as f64),
        Variant::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn fstr<'a>(e: &'a GameEvent, name: &str) -> Option<&'a str> {
    match field(e, name)? {
        Variant::String(s) => Some(s),
        _ => None,
    }
}

fn fint(e: &GameEvent, name: &str) -> i64 {
    fnum(e, name).map(|v| v.round() as i64).unwrap_or(0)
}

/// When a smoke or fire (`smokegrenade_detonate` / `inferno_startburn`) stops: its expiry event,
/// the same entity's within its life plus slack and before the next round starts (`next`, a
/// tick). A round reset removes it without one, and a later grenade reuses the entity id, so
/// looking further pairs it with someone else's. Without one: its usual life, cut at the round's
/// end. Returns the expiry event's name with the tick.
fn burn_end(events: &[GameEvent], start: &GameEvent, tickrate: u32, round_end: i32, next: i32) -> (&'static str, i32) {
    // Measured on matchmaking demos: smokes expire ~22 s after they pop, fires 6–7 s after.
    let (end_name, life, slack) = if start.name == "smokegrenade_detonate" { ("smokegrenade_expired", 22, 3) } else { ("inferno_expire", 7, 2) };
    let tr = tickrate as i32;
    let (ent, last) = (fnum(start, "entityid"), (start.tick + (life + slack) * tr).min(next));
    let found = events.iter().find(|x| x.name == end_name && x.tick >= start.tick && x.tick <= last && fnum(x, "entityid") == ent);
    (end_name, found.map_or_else(|| (start.tick + life * tr).min(round_end).max(start.tick), |x| x.tick))
}

/// The tick each player first died at between ticks `from` and `to`, by player key.
fn first_deaths(events: &[GameEvent], from: i32, to: i32) -> AHashMap<String, i32> {
    let mut died = AHashMap::default();
    for e in events.iter().filter(|e| e.name == "player_death" && e.tick >= from && e.tick <= to) {
        if let Some(key) = player_key(fstr(e, "user_steamid"), fstr(e, "user_name")) {
            died.entry(key).or_insert(e.tick);
        }
    }
    died
}

fn nade_kind(class: &str) -> Option<&'static str> {
    Some(match class {
        "CSmokeGrenadeProjectile" => "smoke",
        "CFlashbangProjectile" => "flash",
        "CHEGrenadeProjectile" => "he",
        "CMolotovProjectile" => "molotov",
        "CDecoyProjectile" => "decoy",
        _ => return None,
    })
}

/// A projectile has a row on every tick it exists, so a gap this long means its entity id was
/// freed and reused by a later grenade.
const FLIGHT_GAP: i32 = 32;

/// Group projectile rows into flights, each sorted by tick: rows of one entity and kind, split
/// where the entity id was reused (a gap in ticks or another owner).
fn flights<'a>(rows: impl Iterator<Item = &'a GrenadeRow>) -> Vec<Vec<&'a GrenadeRow>> {
    let mut rows: Vec<&GrenadeRow> = rows.collect();
    rows.sort_by_key(|g| g.tick);
    let mut flights: Vec<Vec<&GrenadeRow>> = vec![];
    let mut open: AHashMap<(i32, &str), usize> = AHashMap::default();
    for g in rows {
        let at = open.get(&(g.entity, g.kind)).copied().filter(|&f| {
            let last = flights[f].last().unwrap();
            g.tick - last.tick <= FLIGHT_GAP && last.owner == g.owner
        });
        match at {
            Some(f) => flights[f].push(g),
            None => {
                open.insert((g.entity, g.kind), flights.len());
                flights.push(vec![g]);
            }
        }
    }
    flights
}

/// Tournament (GOTV) demos often leave out `player_blind`, `bomb_beginplant`, `bomb_begindefuse`
/// and `bomb_abortdefuse`; matchmaking demos have defuse starts but no stops. Where a demo has
/// none of a kind, rebuild them from the player samples:
/// a blind where a player's flash duration changes right after a flash pops (on the pop's tick,
/// like the real event), a plant start where the C4 starts arming, a defuse start and stop where
/// the player starts and stops defusing. Times are up to one sample (GRID ticks) late. Missing
/// bomb pickups are rebuilt from the loadouts in any demo (see `missing_pickups`).
fn derive_missing(events: &mut Vec<GameEvent>, players: &[PlayerInfo], samples: &[Vec<Option<Raw>>], gear: &[Vec<String>], rounds: &[Round]) {
    let has = |name: &str| events.iter().any(|e| e.name == name);
    let (blinds, plants) = (!has("player_blind"), !has("bomb_beginplant"));
    let (begins, aborts) = (!has("bomb_begindefuse"), !has("bomb_abortdefuse"));
    let text = |name: &str, v: &str| EventField { name: name.into(), data: Some(Variant::String(v.into())) };
    let person = |prefix: &str, p: &PlayerInfo| {
        let steamid = if p.key.starts_with("bot:") { "0" } else { p.key.as_str() };
        [text(&format!("{prefix}_steamid"), steamid), text(&format!("{prefix}_name"), &p.name)]
    };
    let mut add = vec![];
    if blinds {
        // The new duration can reach the demo up to half a second after the pop.
        const REACH: i32 = 8 * GRID;
        let pops: Vec<&GameEvent> = events.iter().filter(|e| e.name == "flashbang_detonate").collect();
        for (p, s) in samples.iter().enumerate() {
            let mut last = 0.0;
            for (slot, r) in s.iter().enumerate() {
                let Some(r) = *r else { continue };
                let (tick, changed) = (slot as i32 * GRID, r.flash > 0.0 && (r.flash - last).abs() > 1e-3);
                last = r.flash;
                // Caused by the last flash that popped before this sample.
                let i = pops.partition_point(|e| e.tick <= tick);
                let Some(e) = i.checked_sub(1).map(|i| pops[i]).filter(|e| changed && tick - e.tick <= REACH) else { continue };
                let mut fields = person("user", &players[p]).to_vec();
                fields.extend(["user_steamid", "user_name"].map(|f| EventField { name: f.replace("user", "attacker"), data: field(e, f).cloned() }));
                fields.push(EventField { name: "blind_duration".into(), data: Some(Variant::F32(r.flash)) });
                add.push(GameEvent { name: "player_blind".into(), fields, tick: e.tick });
            }
        }
    }
    if plants || begins || aborts {
        let defused: Vec<i32> = events.iter().filter(|e| e.name == "bomb_defused").map(|e| e.tick).collect();
        for (p, s) in samples.iter().enumerate() {
            let mut prev: Option<Raw> = None;
            for (slot, r) in s.iter().enumerate() {
                let Some(r) = *r else { continue };
                let (tick, was) = (slot as i32 * GRID, prev.unwrap_or(r));
                let mut push = |name: &str, extra: Option<EventField>| {
                    let mut fields = person("user", &players[p]).to_vec();
                    fields.extend(extra);
                    add.push(GameEvent { name: name.into(), fields, tick });
                };
                if plants && r.alive && r.arming && !(prev.is_some() && was.arming) {
                    push("bomb_beginplant", None);
                }
                if begins && r.alive && r.defusing && !(prev.is_some() && was.defusing) {
                    push("bomb_begindefuse", Some(EventField { name: "haskit".into(), data: Some(Variant::Bool(r.kit)) }));
                }
                // A finished defuse ends with bomb_defused, which the attempt already looks for.
                if aborts && prev.is_some() && was.defusing && !r.defusing && !defused.iter().any(|&d| d > tick - GRID && d <= tick) {
                    push("bomb_abortdefuse", None);
                }
                prev = Some(r);
            }
        }
    }
    add.extend(missing_pickups(events, players, samples, gear, rounds));
    if !add.is_empty() {
        events.extend(add);
        events.sort_by_key(|e| e.tick);
    }
}

/// `player_blind` names people by userid only, without their pawn, and every bot has userid 0,
/// like the first player: a bot's blind goes to that player, or to the person who plays on as the
/// bot. Where bots play, take the victim from the flash duration in the samples, and the thrower
/// from the pop of the same flash, which has the pawn.
fn credit_blinds(events: &mut [GameEvent], players: &[PlayerInfo], samples: &[Vec<Option<Raw>>]) {
    if !players.iter().any(|p| p.key.starts_with("bot:")) {
        return;
    }
    // The new duration can reach the demo up to half a second after the pop.
    const REACH: usize = 8;
    let pops: Vec<GameEvent> = events.iter().filter(|e| e.name == "flashbang_detonate").cloned().collect();
    for e in events.iter_mut().filter(|e| e.name == "player_blind") {
        let Some(duration) = fnum(e, "blind_duration") else { continue };
        let from = (e.tick.max(0) / GRID) as usize;
        let blinded = |p: usize| (from..=from + REACH).any(|k| samples[p].get(k).copied().flatten().is_some_and(|r| r.alive && (r.flash - duration as f32).abs() < 1e-3));
        let named = player_key(fstr(e, "user_steamid"), fstr(e, "user_name")).and_then(|k| players.iter().position(|p| p.key == k));
        let victim = if named.is_some_and(blinded) { None } else { (0..players.len()).find(|&p| players[p].key.starts_with("bot:") && blinded(p)) };
        let pop = pops.iter().find(|x| (x.tick - e.tick).abs() <= 2 && fnum(x, "entityid").is_some() && fnum(x, "entityid") == fnum(e, "entityid"));
        let mut set = |name: &str, data: Option<Variant>| match e.fields.iter_mut().find(|f| f.name == name) {
            Some(f) => f.data = data,
            None => e.fields.push(EventField { name: name.into(), data }),
        };
        if let Some(p) = victim {
            set("user_steamid", Some(Variant::String("0".into())));
            set("user_name", Some(Variant::String(players[p].name.clone())));
        }
        if let Some(x) = pop {
            set("attacker_steamid", field(x, "user_steamid").cloned());
            set("attacker_name", field(x, "user_name").cloned());
        }
    }
}

/// Leave out bots that were on a team in no round (only in the warmup, say), so the player list
/// names only bots that stood in for someone.
fn drop_idle_bots(players: &mut Vec<PlayerInfo>, samples: &mut Vec<Vec<Option<Raw>>>, rounds: &[Round]) {
    let plays = |s: &[Option<Raw>]| {
        rounds.iter().any(|r| {
            let slots = (r.freeze_end / GRID) as usize..=(r.end / GRID) as usize;
            slots.filter_map(|i| s.get(i).copied().flatten()).any(|r| r.alive && (r.team == 2 || r.team == 3))
        })
    };
    let keep: Vec<bool> = players.iter().zip(samples.iter()).map(|(p, s)| !p.key.starts_with("bot:") || plays(s)).collect();
    let (mut a, mut b) = (keep.iter(), keep.iter());
    players.retain(|_| *a.next().unwrap());
    samples.retain(|_| *b.next().unwrap());
}

/// The C4 as the loadout names it.
const C4: &str = "C4 Explosive";

/// CS2 demos sometimes leave out `bomb_pickup`, for the C4 handed out at the round start as well
/// as for one picked up off the ground, so the bomb would be drawn lying where it was last
/// dropped. Where a living player's loadout holds the C4 while the round's real pickups and drops
/// (as `Match::carry_events` reads them, from the previous round's end) say nobody or a dropper
/// has it, add a pickup by that player on that sample, at their position.
fn missing_pickups(events: &[GameEvent], players: &[PlayerInfo], samples: &[Vec<Option<Raw>>], gear: &[Vec<String>], rounds: &[Round]) -> Vec<GameEvent> {
    // A real pickup may reach the demo a little after the loadout shows the C4.
    const AHEAD: i32 = 2 * GRID;
    // The dropper's loadout may still show the C4 a little after the drop.
    const LAG: i32 = 4 * GRID;
    let mut carry: Vec<&GameEvent> = events.iter().filter(|e| e.name == "bomb_pickup" || e.name == "bomb_dropped").collect();
    carry.sort_by_key(|e| e.tick);
    let starts: Vec<i32> = std::iter::once(0).chain(rounds.iter().map(|r| r.end)).collect();
    let mut add = vec![];
    for (p, s) in samples.iter().enumerate() {
        let info = &players[p];
        let steamid = if info.key.starts_with("bot:") { "0" } else { info.key.as_str() };
        let mine = |e: &GameEvent| fstr(e, "user_steamid") == Some(steamid) && (steamid != "0" || fstr(e, "user_name") == Some(info.name.as_str()));
        // The last pickup added for this player.
        let mut added: Option<i32> = None;
        for (slot, r) in s.iter().enumerate() {
            let Some(r) = *r else { continue };
            let tick = slot as i32 * GRID;
            if !r.alive || !gear.get(r.gear as usize).is_some_and(|g| g.iter().any(|i| i == C4)) {
                continue;
            }
            let from = starts[starts.partition_point(|&s| s < tick).saturating_sub(1)];
            let last = carry[..carry.partition_point(|e| e.tick <= tick + AHEAD)].last().filter(|e| e.tick > from);
            let known = match last {
                Some(e) if e.name == "bomb_pickup" => true,
                Some(e) if mine(e) && tick - e.tick <= LAG => true,
                _ => added.is_some_and(|a| a > from && last.is_none_or(|e| a > e.tick)),
            };
            if known {
                continue;
            }
            let text = |name: &str, v: &str| EventField { name: name.into(), data: Some(Variant::String(v.into())) };
            let num = |name: &str, v: f32| EventField { name: name.into(), data: Some(Variant::F32(v)) };
            let fields = vec![text("user_steamid", steamid), text("user_name", &info.name), num("user_X", r.x), num("user_Y", r.y), num("user_Z", r.z)];
            add.push(GameEvent { name: "bomb_pickup".into(), fields, tick });
            added = Some(tick);
        }
    }
    add
}

fn intern(table: &mut Vec<String>, index: &mut AHashMap<String, u32>, s: &str) -> u32 {
    if let Some(&i) = index.get(s) {
        return i;
    }
    let i = table.len() as u32;
    table.push(s.to_string());
    index.insert(s.to_string(), i);
    i
}

/// Unpack `.dem.bz2` and `.dem.zst` (as Valve and FACEIT serve demos); plain demos pass through.
pub fn decompress(bytes: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, String> {
    use std::io::Read;
    if bytes.starts_with(b"BZh") {
        let mut out = Vec::with_capacity(bytes.len() * 4);
        bzip2::read::MultiBzDecoder::new(bytes).read_to_end(&mut out).map_err(|e| format!("bz2: {e}"))?;
        Ok(out.into())
    } else if bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        let mut out = Vec::with_capacity(bytes.len() * 4);
        ruzstd::decoding::StreamingDecoder::new(bytes)
            .map_err(|e| format!("zstd: {e}"))?
            .read_to_end(&mut out)
            .map_err(|e| format!("zstd: {e}"))?;
        Ok(out.into())
    } else {
        Ok(bytes.into())
    }
}

impl Match {
    /// Read a demo (plain, .bz2 or .zst).
    pub fn parse(bytes: &[u8]) -> Result<Match, String> {
        Self::parse_with_progress(bytes, std::rc::Rc::new(|_| {}))
    }

    /// [`Match::parse`], calling `progress` as it goes (every few MB of each pass).
    pub fn parse_with_progress(bytes: &[u8], progress: ProgressFn) -> Result<Match, String> {
        let meter = Meter { cb: progress, compressed: bytes.starts_with(b"BZh") || bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) };
        if meter.compressed {
            meter.report(Stage::Unpack, 0.0);
        }
        let bytes = decompress(bytes)?;
        if meter.compressed {
            meter.report(Stage::Unpack, 1.0);
        }
        if !bytes.starts_with(b"PBDEMS2") {
            return Err("not a CS2 demo (expected PBDEMS2 header)".into());
        }
        let bytes = &bytes[..];
        // Pass 1: game events (player props attached as user_X, attacker_yaw, …).
        let ev = meter.pass(Stage::Events, 1.0, || pass(bytes, &["X", "Y", "Z", "yaw"], &["is_warmup_period"], EVENTS, vec![], false))?;
        let map = ev.header.as_ref().and_then(|h| h.get("map_name").cloned()).unwrap_or_default();
        let mut events = ev.game_events;
        let last_tick = events.iter().map(|e| e.tick).max().unwrap_or(0);

        let start = events.iter().filter(|e| e.name == "round_announce_match_start").map(|e| e.tick).max().unwrap_or(0);
        let mut starts: Vec<i32> = events
            .iter()
            .filter(|e| e.name == "round_freeze_end" && e.tick >= start && fnum(e, "is_warmup_period") != Some(1.0))
            .map(|e| e.tick)
            .collect();
        starts.sort_unstable();
        starts.dedup();
        let mut rounds: Vec<Round> = starts
            .iter()
            .enumerate()
            .map(|(i, &t)| Round { number: i as u32 + 1, freeze_end: t, end: starts.get(i + 1).copied().unwrap_or(last_tick), winner: None })
            .collect();
        let mut ended = vec![false; rounds.len()];
        for e in events.iter().filter(|e| e.name == "round_end") {
            let n = starts.partition_point(|&s| s <= e.tick);
            if n == 0 || ended[n - 1] {
                continue;
            }
            ended[n - 1] = true;
            let r = &mut rounds[n - 1];
            r.end = e.tick;
            r.winner = match field(e, "winner") {
                Some(Variant::String(s)) if s == "CT" || s == "T" => Some(s.clone()),
                Some(Variant::String(s)) if s == "3" => Some("CT".into()),
                Some(Variant::String(s)) if s == "2" => Some("T".into()),
                Some(Variant::I32(3)) | Some(Variant::U32(3)) => Some("CT".into()),
                Some(Variant::I32(2)) | Some(Variant::U32(2)) => Some("T".into()),
                _ => None,
            };
        }

        // Pass 2: player state every GRID ticks.
        let slots = (last_tick + 10 * TICKRATE as i32) / GRID + 1;
        let ticks: Vec<i32> = (0..slots).map(|s| s * GRID).collect();
        let st = meter.pass(Stage::Players, PLAYERS_READ, || pass(bytes, TICK_PROPS, &[], &[], ticks, false))?;
        let (tick, steamid, name) = (column(&st, "tick"), column(&st, "steamid"), column(&st, "name"));
        let (x, y, z, yaw) = (column(&st, "X"), column(&st, "Y"), column(&st, "Z"), column(&st, "yaw"));
        let (hp, armor, alive, team) = (column(&st, "health"), column(&st, "armor_value"), column(&st, "is_alive"), column(&st, "team_num"));
        let (weapon, place) = (column(&st, "active_weapon_name"), column(&st, "last_place_name"));
        let (inventory, balance, equip) = (column(&st, "inventory"), column(&st, "balance"), column(&st, "current_equip_value"));
        let (helmet, kit, spotted) = (column(&st, "has_helmet"), column(&st, "has_defuser"), column(&st, "approximate_spotted_by"));
        let arming = column(&st, "m_bStartedArming");
        let (flash, defusing) = (column(&st, "flash_duration"), column(&st, "is_defusing"));
        let (mut gear, mut gear_ix, mut seen, mut seen_ix) = (vec![], AHashMap::default(), vec![], AHashMap::default());
        let rows = tick.map(var_len).unwrap_or(0);

        let mut players: Vec<PlayerInfo> = vec![];
        let mut index: AHashMap<String, usize> = AHashMap::default();
        let mut samples: Vec<Vec<Option<Raw>>> = vec![];
        let (mut weapons, mut weapon_ix, mut places, mut place_ix) = (vec![], AHashMap::default(), vec![], AHashMap::default());
        for i in 0..rows {
            if i % 65_536 == 0 {
                meter.report(Stage::Players, PLAYERS_READ + (1.0 - PLAYERS_READ) * i as f32 / rows.max(1) as f32);
            }
            let Some(t) = num_at(tick, i) else { continue };
            let sid = u64_at(steamid, i).map(|s| s.to_string());
            let nm = str_at(name, i);
            let Some(key) = player_key(sid.as_deref(), nm) else { continue };
            let p = *index.entry(key.clone()).or_insert_with(|| {
                players.push(PlayerInfo { key: key.clone(), name: nm.unwrap_or_default().to_string() });
                samples.push(vec![None; slots as usize]);
                players.len() - 1
            });
            if let Some(nm) = nm.filter(|n| !n.is_empty()) {
                players[p].name = nm.to_string();
            }
            let (Some(px), Some(py), Some(pz)) = (num_at(x, i), num_at(y, i), num_at(z, i)) else { continue };
            let slot = t as usize / GRID as usize;
            if slot < samples[p].len() {
                samples[p][slot] = Some(Raw {
                    x: px as f32, y: py as f32, z: pz as f32,
                    yaw: num_at(yaw, i).unwrap_or(0.0) as f32,
                    hp: num_at(hp, i).unwrap_or(0.0) as i32,
                    armor: num_at(armor, i).unwrap_or(0.0) as i32,
                    alive: num_at(alive, i).map(|v| v > 0.0).unwrap_or(true),
                    team: num_at(team, i).unwrap_or(0.0) as u32,
                    weapon: intern(&mut weapons, &mut weapon_ix, str_at(weapon, i).unwrap_or("")),
                    place: intern(&mut places, &mut place_ix, str_at(place, i).unwrap_or("")),
                    money: num_at(balance, i).unwrap_or(0.0) as i32,
                    equip: num_at(equip, i).unwrap_or(0.0) as i32,
                    helmet: num_at(helmet, i).map(|v| v > 0.0).unwrap_or(false),
                    kit: num_at(kit, i).map(|v| v > 0.0).unwrap_or(false),
                    arming: num_at(arming, i).map(|v| v > 0.0).unwrap_or(false),
                    flash: num_at(flash, i).unwrap_or(0.0) as f32,
                    defusing: num_at(defusing, i).map(|v| v > 0.0).unwrap_or(false),
                    gear: intern_list(&mut gear, &mut gear_ix, strings_at(inventory, i).map(|s| s.to_vec()).unwrap_or_default()),
                    seen: intern_list(&mut seen, &mut seen_ix, u64s_at(spotted, i).unwrap_or_default().iter().filter(|&&s| s != 0).map(|s| s.to_string()).collect()),
                });
            }
        }

        meter.report(Stage::Players, 1.0);
        drop_idle_bots(&mut players, &mut samples, &rounds);
        credit_blinds(&mut events, &players, &samples);
        derive_missing(&mut events, &players, &samples, &gear, &rounds);

        // Pass 3: grenade projectiles, one row per tick of flight.
        let gr = meter.pass(Stage::Grenades, 1.0, || pass(bytes, &[], &[], &[], vec![], true))?;
        let (gtype, gent, gtick) = (column(&gr, "grenade_type"), column(&gr, "grenade_entity_id"), column(&gr, "tick"));
        let (gx, gy, gz, gsid, gname) = (column(&gr, "x"), column(&gr, "y"), column(&gr, "z"), column(&gr, "steamid"), column(&gr, "name"));
        let mut grenades = vec![];
        for i in 0..gtick.map(var_len).unwrap_or(0) {
            let Some(kind) = str_at(gtype, i).and_then(nade_kind) else { continue };
            let (Some(t), Some(e), Some(x), Some(y), Some(z)) = (num_at(gtick, i), num_at(gent, i), num_at(gx, i), num_at(gy, i), num_at(gz, i)) else { continue };
            let sid = u64_at(gsid, i).map(|s| s.to_string());
            grenades.push(GrenadeRow {
                entity: e as i32, tick: t as i32, kind,
                owner: player_key(sid.as_deref(), str_at(gname, i)),
                x: x as f32, y: y as f32, z: z as f32,
            });
        }

        Ok(Match { map, tickrate: TICKRATE, rounds, players, samples, weapons, places, events, grenades, gear, seen })
    }

    /// Cut a clip, with what its players carry.
    pub fn clip(&self, req: &ClipRequest) -> Result<Clip, String> {
        let k = self.clip_keyed(req)?;
        let detail = self.detail(&self.rounds[req.round as usize - 1], &k);
        k.clip.with_detail(&detail)
    }

    /// The whole match as `radarclip-match/1`: every round as a full-round clip (default
    /// quantization and tolerance) with its detail, and each player's key, so moments can be cut
    /// and rounds analysed later without the demo. What players carry is in the detail only, not in
    /// the clip too; `Clip::with_detail` puts it back before a cut.
    pub fn export(&self) -> Result<MatchFile, String> {
        let rounds = self
            .rounds
            .iter()
            .map(|r| {
                let req = ClipRequest { title: format!("R{}", r.number), ..ClipRequest::new(r.number, 0.0, 1000.0) };
                let k = self.clip_keyed(&req)?;
                let detail = Some(self.detail(r, &k));
                Ok(MatchRound { number: r.number, seconds: (r.end - r.freeze_end) as f32 / self.tickrate as f32, winner: r.winner.clone(), keys: k.keys, clip: k.clip, detail })
            })
            .collect::<Result<Vec<_>, String>>()?;
        Ok(MatchFile {
            format: MATCH_FORMAT.to_string(),
            map: self.map.clone(),
            tickrate: self.tickrate,
            parser: format!("radarclip {}", env!("CARGO_PKG_VERSION")),
            players: self.players.iter().map(|p| MatchPlayer { key: p.key.clone(), name: p.name.clone() }).collect(),
            rounds,
        })
    }

    /// Defuse attempts of a round: a start, then whatever ends it first (the defuser letting go,
    /// starting again or dying, the defuse, the explosion, or the round end).
    fn defuse_attempts(&self, round: &Round) -> Vec<Attempt<'_>> {
        let in_round = |e: &&GameEvent| e.tick >= round.freeze_end && e.tick <= round.end;
        let user = |e: &GameEvent| player_key(fstr(e, "user_steamid"), fstr(e, "user_name"));
        self.events
            .iter()
            .filter(in_round)
            .filter(|e| e.name == "bomb_begindefuse")
            .map(|e| {
                let by = user(e);
                let stop = self.events.iter().filter(in_round).filter(|x| x.tick >= e.tick).find(|x| match x.name.as_str() {
                    "bomb_abortdefuse" | "bomb_begindefuse" | "player_death" => user(x) == by && x.tick > e.tick,
                    "bomb_defused" | "bomb_exploded" => true,
                    _ => false,
                });
                Attempt {
                    start: e,
                    kit: fnum(e, "haskit") == Some(1.0),
                    end: stop.map(|x| x.tick).unwrap_or(round.end),
                    done: stop.is_some_and(|x| x.name == "bomb_defused"),
                }
            })
            .collect()
    }

    /// Plant attempts of a round, also in the seconds kept after its end: a start, then the plant,
    /// or the first sample where the planter's C4 no longer arms (let go, switched weapon, died).
    fn plant_attempts(&self, round: &Round) -> Vec<Attempt<'_>> {
        let last = round.end + POST_ROUND * self.tickrate as i32;
        let in_round = |e: &&GameEvent| e.tick >= round.freeze_end && e.tick <= last;
        let user = |e: &GameEvent| player_key(fstr(e, "user_steamid"), fstr(e, "user_name"));
        self.events
            .iter()
            .filter(in_round)
            .filter(|e| e.name == "bomb_beginplant")
            .map(|e| {
                let by = user(e);
                let planted = self.events.iter().filter(in_round).find(|x| x.name == "bomb_planted" && x.tick >= e.tick && user(x) == by);
                let p = by.as_ref().and_then(|k| self.players.iter().position(|pl| &pl.key == k));
                let limit = planted.map(|x| x.tick).unwrap_or(last);
                let first = (e.tick / GRID + 1) * GRID;
                let let_go = p.and_then(|p| {
                    (first..limit).step_by(GRID as usize).find(|&t| !self.samples[p].get((t / GRID) as usize).copied().flatten().is_some_and(|r| r.alive && r.arming))
                });
                Attempt { start: e, kit: false, end: let_go.unwrap_or(limit), done: let_go.is_none() && planted.is_some() }
            })
            .collect()
    }

    /// Bomb pickups and drops of a round up to `t1`, from the round start (the bomb is handed out
    /// in freeze time). A drop lies where the next pickup happens, else where the dropper stood.
    fn carry_events(&self, round: &Round, t1: i32) -> Vec<(&GameEvent, Option<(f64, f64, f64)>)> {
        let ix = self.rounds.iter().position(|r| r.number == round.number).unwrap_or(0);
        let from = if ix == 0 { 0 } else { self.rounds[ix - 1].end };
        let at = |e: &GameEvent| Some((fnum(e, "user_X")?, fnum(e, "user_Y")?, fnum(e, "user_Z")?));
        let list: Vec<&GameEvent> = self
            .events
            .iter()
            .filter(|e| e.tick > from && e.tick <= round.end && (e.name == "bomb_pickup" || e.name == "bomb_dropped"))
            .collect();
        list.iter()
            .enumerate()
            .filter(|(_, e)| e.tick <= t1)
            .map(|(i, &e)| {
                let lies = if e.name == "bomb_dropped" { list[i + 1..].iter().find(|x| x.name == "bomb_pickup").and_then(|x| at(x)).or_else(|| at(e)) } else { None };
                (e, lies)
            })
            .collect()
    }

    /// Loadouts, money, sight and defuse attempts of one round, on the frames of its clip.
    fn detail(&self, round: &Round, k: &Keyed) -> Detail {
        let raw = |p: usize, t: i32| self.samples[p].get((t / GRID) as usize).copied().flatten();
        let member_of: AHashMap<&str, usize> = k.members.iter().enumerate().map(|(i, &p)| (self.players[p].key.as_str(), i)).collect();
        let (mut gear, mut gear_ix) = (vec![], AHashMap::default());
        let mut players = vec![];
        for &p in &k.members {
            let at = |f: &dyn Fn(Raw) -> i64| change_list(k.ticks.iter().map(|&t| raw(p, t).map(f)));
            let mut gear_of = vec![];
            for &t in &k.ticks {
                gear_of.push(raw(p, t).filter(|r| r.alive && r.hp > 0).map(|r| intern_list(&mut gear, &mut gear_ix, self.gear[r.gear as usize].clone()) as i64));
            }
            players.push(PlayerDetail {
                gear: change_list(gear_of),
                money: at(&|r| r.money as i64),
                equip: at(&|r| r.equip as i64),
                helmet: at(&|r| r.helmet as i64),
                kit: at(&|r| r.kit as i64),
                seen: at(&|r| self.seen[r.seen as usize].iter().filter_map(|key| member_of.get(key.as_str())).fold(0i64, |m, &i| m | 1 << i)),
            });
        }

        let who = |e: &GameEvent| player_key(fstr(e, "user_steamid"), fstr(e, "user_name")).and_then(|key| member_of.get(key.as_str()).map(|&i| i as u32));
        let defuses = self
            .defuse_attempts(round)
            .into_iter()
            .map(|a| Defuse {
                t: (a.start.tick - round.freeze_end) as i64,
                by: who(a.start),
                kit: a.kit,
                end: (a.end - round.freeze_end) as i64,
                done: a.done,
            })
            .collect();
        // Kills and hits with exact positions: the events carry both players' X/Y/Z/yaw.
        let pose = |e: &GameEvent, who: &str| -> Option<[i64; 4]> {
            let v = |k: &str| fnum(e, &format!("{who}_{k}")).map(|v| v.round() as i64);
            Some([v("X")?, v("Y")?, v("Z")?, v("yaw")?])
        };
        let by = |e: &GameEvent, who: &str| player_key(fstr(e, &format!("{who}_steamid")), fstr(e, &format!("{who}_name"))).and_then(|key| member_of.get(key.as_str()).map(|&i| i as u32));
        let window = |e: &&GameEvent| e.tick >= round.freeze_end && e.tick <= round.end + POST_ROUND * self.tickrate as i32;
        let (mut kills, mut hits) = (vec![], vec![]);
        for e in self.events.iter().filter(window) {
            let list = match e.name.as_str() {
                "player_death" => &mut kills,
                "player_hurt" => &mut hits,
                _ => continue,
            };
            let (Some(victim), Some(at)) = (by(e, "user"), pose(e, "user")) else { continue };
            let attacker = by(e, "attacker");
            list.push(Hit { t: (e.tick - round.freeze_end) as i64, victim, attacker, at, from: attacker.and_then(|_| pose(e, "attacker")) });
        }
        Detail { gear, players, defuses, kills, hits }
    }

    fn clip_keyed(&self, req: &ClipRequest) -> Result<Keyed, String> {
        let round = self.rounds.get((req.round as usize).wrapping_sub(1)).ok_or_else(|| format!("round {} not in 1..{}", req.round, self.rounds.len()))?;
        if req.step == 0 || req.step as i32 % GRID != 0 {
            return Err(format!("step must be a multiple of {GRID} ticks"));
        }
        let tr = self.tickrate as f32;
        let r0 = round.freeze_end;
        let t0 = r0.max(r0 + (req.from * tr).round() as i32);
        let t1 = (round.end + POST_ROUND * self.tickrate as i32).min(r0 + (req.to * tr).round() as i32);
        let first = (t0 + GRID - 1) / GRID * GRID;
        if t1 < first {
            return Err(format!("empty window: R{} {}–{} s", req.round, req.from, req.to));
        }
        let ticks: Vec<i32> = (first..=t1).step_by(req.step as usize).collect();
        let raw = |p: usize, t: i32| self.samples[p].get((t / GRID) as usize).copied().flatten();

        // Players on a team during the window, CT first, then by name.
        let mut members: Vec<(usize, &'static str)> = (0..self.players.len())
            .filter_map(|p| {
                let team = ticks.iter().find_map(|&t| raw(p, t).map(|r| r.team).filter(|&s| s == 2 || s == 3))?;
                Some((p, if team == 3 { "CT" } else { "T" }))
            })
            .collect();
        members.sort_by(|a, b| a.1.cmp(b.1).then_with(|| self.players[a.0].name.to_lowercase().cmp(&self.players[b.0].name.to_lowercase())));
        let idx: AHashMap<&str, u32> = members.iter().enumerate().map(|(i, &(p, _))| (self.players[p].key.as_str(), i as u32)).collect();

        let (mut weapons, mut weapon_ix, mut places, mut place_ix) = (vec![], AHashMap::default(), vec![], AHashMap::default());
        let mut sides_seen: AHashMap<&str, u32> = AHashMap::default();
        let mut players = vec![];
        for &(p, side) in &members {
            let frames: Vec<Option<Sample>> = ticks
                .iter()
                .map(|&t| {
                    let r = raw(p, t).filter(|r| r.alive && r.hp > 0)?;
                    let w = &self.weapons[r.weapon as usize];
                    let pl = &self.places[r.place as usize];
                    Some(Sample {
                        x: r.x, y: r.y, z: r.z, yaw: r.yaw, hp: r.hp as i64, armor: r.armor as i64,
                        weapon: if w.is_empty() { -1 } else { intern(&mut weapons, &mut weapon_ix, w) as i64 },
                        place: if pl.is_empty() { -1 } else { intern(&mut places, &mut place_ix, pl) as i64 },
                        // Added from the round's detail, see `clip`.
                        gear: -1, helmet: false, kit: false,
                    })
                })
                .collect();
            let n = sides_seen.entry(side).or_insert(0);
            *n += 1;
            let name = if req.anonymize { format!("{side} {n}") } else { self.players[p].name.clone() };
            players.push(Player { name, side: side.to_string(), track: encode_track(&frames, req.quant, req.tolerance) });
        }

        let mut focus = vec![];
        for f in &req.focus {
            let hit = members.iter().position(|&(p, _)| self.players[p].key == *f || self.players[p].name.eq_ignore_ascii_case(f));
            focus.push(hit.ok_or_else(|| format!("focus player {f:?} not in R{}", req.round))? as u32);
        }

        let who = |e: &GameEvent, prefix: &str| -> Option<u32> {
            let key = player_key(fstr(e, &format!("{prefix}_steamid")), fstr(e, &format!("{prefix}_name")))?;
            idx.get(key.as_str()).copied()
        };
        let rel = |t: i32| (t - r0) as i64;
        let inside = |e: &GameEvent| e.tick >= t0 && e.tick <= t1;
        // Grenade events carry their own position as x/y/z; player positions come as user_X/Y/Z.
        // An event without one is dropped rather than drawn at the map origin.
        let pos = |e: &GameEvent, x: &str, y: &str, z: &str| -> Option<(i64, i64, i64)> {
            Some((fnum(e, x)?.round() as i64, fnum(e, y)?.round() as i64, fnum(e, z)?.round() as i64))
        };
        let user_pos = |e: &GameEvent| pos(e, "user_X", "user_Y", "user_Z");
        let nade_pos = |e: &GameEvent| pos(e, "x", "y", "z");

        let died = first_deaths(&self.events, r0, t1);
        let next_round = self.rounds.get(req.round as usize).map_or(i32::MAX, |r| r.freeze_end);
        let mut events = vec![];
        let mut shots: Vec<(i64, u32, i64)> = vec![];
        let (mut knife, mut zeus): (Vec<(i64, u32, i64)>, Vec<(i64, u32, i64)>) = (vec![], vec![]);
        for e in &self.events {
            let t = rel(e.tick);
            match e.name.as_str() {
                // Deaths from the whole round so far stay on the map.
                "player_death" if e.tick >= r0 && e.tick <= t1 => {
                    let Some(victim) = who(e, "user") else { continue };
                    let Some((x, y, z)) = user_pos(e) else { continue };
                    events.push(Event::Kill {
                        t, attacker: who(e, "attacker"), victim, x, y, z,
                        weapon: fstr(e, "weapon").unwrap_or_default().to_string(),
                        hs: fnum(e, "headshot") == Some(1.0),
                        assister: who(e, "assister"),
                        flashassist: fnum(e, "assistedflash") == Some(1.0),
                        pen: fint(e, "penetrated").max(0) as u32,
                        noscope: fnum(e, "noscope") == Some(1.0),
                        smoke: fnum(e, "thrusmoke") == Some(1.0),
                        blind: fnum(e, "attackerblind") == Some(1.0),
                    });
                }
                "player_hurt" if inside(e) => {
                    let Some(victim) = who(e, "user") else { continue };
                    events.push(Event::Hurt {
                        t, attacker: who(e, "attacker"), victim, dmg: fint(e, "dmg_health"),
                        weapon: fstr(e, "weapon").unwrap_or_default().to_string(),
                    });
                }
                "player_blind" if inside(e) => {
                    let duration = fnum(e, "blind_duration").unwrap_or(0.0);
                    let Some(victim) = who(e, "user") else { continue };
                    // CS2 blinds spectators too: a player already dead isn't.
                    let dead = player_key(fstr(e, "user_steamid"), fstr(e, "user_name")).and_then(|k| died.get(&k).copied()).is_some_and(|d| d < e.tick);
                    if duration >= 0.3 && !dead {
                        events.push(Event::Blind { t, victim, by: who(e, "attacker"), until: t + (duration * tr as f64).round() as i64 });
                    }
                }
                "flashbang_detonate" | "hegrenade_detonate" if inside(e) => {
                    let Some((x, y, z)) = nade_pos(e) else { continue };
                    let by = who(e, "user");
                    events.push(if e.name == "flashbang_detonate" { Event::Flash { t, by, x, y, z } } else { Event::He { t, by, x, y, z } });
                }
                // Smokes and fires still burning when the clip starts count too.
                "smokegrenade_detonate" | "inferno_startburn" if e.tick >= r0 && e.tick <= t1 => {
                    let (end_name, until) = burn_end(&self.events, e, self.tickrate, round.end, next_round);
                    if until < t0 {
                        continue;
                    }
                    let Some((x, y, z)) = nade_pos(e) else { continue };
                    let (by, until) = (who(e, "user"), rel(until));
                    events.push(if end_name == "smokegrenade_expired" { Event::Smoke { t, by, until, x, y, z } } else { Event::Molotov { t, by, until, x, y, z } });
                }
                // A bomb planted before the clip starts is still on the ground.
                "bomb_planted" if e.tick >= r0 && e.tick <= t1 => {
                    let Some((x, y, z)) = user_pos(e) else { continue };
                    events.push(Event::Plant { t, by: who(e, "user"), x, y, z });
                }
                "bomb_defused" if inside(e) => events.push(Event::Defuse { t, by: who(e, "user") }),
                "bomb_exploded" if inside(e) => events.push(Event::Explode { t, by: who(e, "user") }),
                "weapon_fire" if inside(e) => {
                    let w = fstr(e, "weapon").unwrap_or_default().trim_start_matches("weapon_");
                    if NOT_SHOTS.contains(&w) {
                        continue;
                    }
                    if let Some(p) = who(e, "user") {
                        let row = (t, p, fnum(e, "user_yaw").unwrap_or(0.0).round() as i64);
                        match w {
                            _ if w.starts_with("knife") || w == "bayonet" => knife.push(row),
                            "taser" => zeus.push(row),
                            _ => shots.push(row),
                        }
                    }
                }
                _ => {}
            }
        }
        // Plant and defuse attempts still running when the clip starts count too, like smokes.
        for a in self.plant_attempts(round).into_iter().filter(|a| a.start.tick <= t1 && a.end >= t0) {
            events.push(Event::Planting { t: rel(a.start.tick), by: who(a.start, "user"), until: rel(a.end), done: a.done });
        }
        for a in self.defuse_attempts(round).into_iter().filter(|a| a.start.tick <= t1 && a.end >= t0) {
            events.push(Event::Defusing { t: rel(a.start.tick), by: who(a.start, "user"), until: rel(a.end), kit: a.kit, done: a.done });
        }
        // Who has the bomb: pickups and drops in the window, and the last one before it.
        let carry = self.carry_events(round, t1);
        let before = carry.iter().rposition(|(e, _)| e.tick < t0);
        for (i, (e, lies)) in carry.into_iter().enumerate() {
            if e.tick < t0 && Some(i) != before {
                continue;
            }
            let (t, by) = (rel(e.tick), who(e, "user"));
            match lies {
                Some((x, y, z)) => events.push(Event::Drop { t, by, x: x.round() as i64, y: y.round() as i64, z: z.round() as i64 }),
                None if e.name == "bomb_pickup" => events.push(Event::Pickup { t, by }),
                None => {}
            }
        }
        events.sort_by_key(|e| e.t());

        // Grenade flights in the window: ~16 points a second is plenty for a curve.
        let mut nades = vec![];
        for rows in flights(self.grenades.iter().filter(|g| g.tick >= t0 && g.tick <= t1)) {
            let last = rows.len() - 1;
            let mut path = vec![];
            let mut prev = [0i64; 4];
            for (i, g) in rows.iter().enumerate() {
                if i % 4 != 0 && i != last {
                    continue;
                }
                let cur = [rel(g.tick), g.x.round() as i64, g.y.round() as i64, g.z.round() as i64];
                path.extend(cur.iter().zip(prev).map(|(c, p)| c - p));
                prev = cur;
            }
            let by = rows[0].owner.as_deref().and_then(|k| idx.get(k).copied());
            nades.push(Nade { kind: rows[0].kind.to_string(), by, path });
        }

        let keys = members.iter().map(|&(p, _)| self.players[p].key.clone()).collect();
        let member_ix = members.iter().map(|&(p, _)| p).collect();
        let clip = Clip {
            format: FORMAT.to_string(),
            map: self.map.clone(),
            title: req.title.clone(),
            round: round.number,
            winner: round.winner.clone(),
            tickrate: self.tickrate,
            start: rel(first),
            step: req.step,
            frames: ticks.len() as u32,
            quant: req.quant,
            focus,
            frame: req.frame.clone(),
            marks: req.marks.iter().map(|(t, label)| Mark { t: (t * tr).round() as i64, label: label.clone() }).collect(),
            places,
            weapons,
            gear: vec![],
            players,
            events,
            nades,
            shots: Shots::encode(shots),
            knife: Shots::encode(knife),
            zeus: Shots::encode(zeus),
        };
        Ok(Keyed { clip, keys, ticks, members: member_ix })
    }
}

#[cfg(test)]
mod flight_tests {
    use super::*;

    fn row(entity: i32, tick: i32, kind: &'static str, owner: &str) -> GrenadeRow {
        GrenadeRow { entity, tick, kind, owner: Some(owner.to_string()), x: 0.0, y: 0.0, z: 0.0 }
    }

    /// A reused entity id starts a new flight; it never joins the earlier grenade's.
    #[test]
    fn reused_entity_ids_split_flights() {
        let mut rows = vec![];
        for t in 100..190 {
            rows.push(row(341, t, "molotov", "a"));
            rows.push(row(80, t, "smoke", "a"));
        }
        // The same player throws again with the recycled id, and another player after them.
        for t in 1400..1490 {
            rows.push(row(341, t, "molotov", "a"));
        }
        for t in 1491..1500 {
            rows.push(row(341, t, "molotov", "b"));
        }
        rows.push(row(341, 1500, "he", "b"));
        let got: Vec<(i32, &str, i32, i32, &str)> = flights(rows.iter())
            .iter()
            .map(|f| (f[0].entity, f[0].kind, f[0].tick, f.last().unwrap().tick, f[0].owner.as_deref().unwrap()))
            .collect();
        assert_eq!(got, vec![
            (341, "molotov", 100, 189, "a"),
            (80, "smoke", 100, 189, "a"),
            (341, "molotov", 1400, 1489, "a"),
            (341, "molotov", 1491, 1499, "b"),
            (341, "he", 1500, 1500, "b"),
        ]);
    }
}

#[cfg(test)]
mod progress_tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    /// Stages follow each other without gaps or overlaps and the last one ends at 100 %.
    #[test]
    fn stages_fill_the_bar_in_order() {
        for compressed in [false, true] {
            let seen = Rc::new(RefCell::new(vec![]));
            let log = seen.clone();
            let meter = Meter { cb: Rc::new(move |p: Progress| log.borrow_mut().push(p.total)), compressed };
            let stages = if compressed { vec![Stage::Unpack, Stage::Events, Stage::Players, Stage::Grenades] } else { vec![Stage::Events, Stage::Players, Stage::Grenades] };
            for s in &stages {
                for d in [0.0, 0.5, 1.0] {
                    meter.report(*s, d);
                }
            }
            let seen = seen.borrow();
            assert_eq!(seen[0], 0.0);
            assert!((seen.last().unwrap() - 1.0).abs() < 1e-6, "ends at {}", seen.last().unwrap());
            assert!(seen.windows(2).all(|w| w[1] >= w[0] - 1e-6), "not monotonic: {seen:?}");
        }
    }
}

#[cfg(test)]
mod derive_tests {
    use super::*;

    fn raw(flash: f32, arming: bool, defusing: bool) -> Option<Raw> {
        Some(Raw {
            x: 0.0, y: 0.0, z: 0.0, yaw: 0.0, hp: 100, armor: 0, alive: true, team: 2, weapon: 0, place: 0, money: 0,
            equip: 0, helmet: false, kit: true, arming, flash, defusing, gear: 0, seen: 0,
        })
    }

    fn event(name: &str, tick: i32, user: &str) -> GameEvent {
        let text = |n: &str, v: &str| EventField { name: n.into(), data: Some(Variant::String(v.into())) };
        GameEvent { name: name.into(), fields: vec![text("user_steamid", user), text("user_name", user)], tick }
    }

    fn names(events: &[GameEvent]) -> Vec<(String, i32, Option<String>)> {
        events.iter().map(|e| (e.name.clone(), e.tick, fstr(e, "user_steamid").map(String::from))).collect()
    }

    /// Blinds come from the flash duration changing after a pop, on the pop's tick and credited
    /// to the thrower; plant and defuse starts and stops from the arming and defusing flags.
    #[test]
    fn rebuilds_missing_events_from_player_state() {
        let players = vec![PlayerInfo { key: "1".into(), name: "a".into() }, PlayerInfo { key: "2".into(), name: "b".into() }];
        // a: blinded by b's flashes at tick 10 (2.5 s, seen at 20) and 50 (1.8 s, seen at 52), starts
        // arming at 40. b: defuses from 60 and lets go at 72.
        let a = vec![raw(0.0, false, false), raw(0.0, false, false), raw(0.0, false, false), raw(0.0, false, false), raw(0.0, false, false),
            raw(2.5, false, false), raw(2.5, false, false), raw(2.5, false, false), raw(2.5, false, false), raw(2.5, false, false),
            raw(2.5, true, false), raw(2.5, true, false), raw(2.5, true, false), raw(1.8, true, false), raw(1.8, false, false)];
        let b: Vec<Option<Raw>> = (0..20).map(|s| raw(0.0, false, (15..18).contains(&s))).collect();
        let mut events = vec![event("flashbang_detonate", 10, "2"), event("flashbang_detonate", 50, "2")];
        derive_missing(&mut events, &players, &[a, b], &[vec![]], &[]);
        let blinds: Vec<(i32, f64, Option<&str>)> = events.iter().filter(|e| e.name == "player_blind")
            .map(|e| (e.tick, (fnum(e, "blind_duration").unwrap() * 10.0).round() / 10.0, fstr(e, "attacker_steamid"))).collect();
        assert_eq!(blinds, vec![(10, 2.5, Some("2")), (50, 1.8, Some("2"))]);
        let rest: Vec<_> = names(&events).into_iter().filter(|e| !e.0.contains("blind") && e.0 != "flashbang_detonate").collect();
        assert_eq!(rest, vec![
            ("bomb_beginplant".into(), 40, Some("1".into())),
            ("bomb_begindefuse".into(), 60, Some("2".into())),
            ("bomb_abortdefuse".into(), 72, Some("2".into())),
        ]);
    }

    /// Every bot has userid 0, like the first player ("1" here), and `player_blind` has no pawn:
    /// each blind goes to whoever's flash duration it is, thrown by whoever's flash popped.
    #[test]
    fn credits_blinds_to_the_bot_not_the_player_with_its_userid() {
        let mut players: Vec<PlayerInfo> = (1..=2).map(|i| PlayerInfo { key: i.to_string(), name: i.to_string() }).collect();
        players.extend(["A", "B"].map(|n| PlayerInfo { key: format!("bot:{n}"), name: n.into() }));
        let row = |flash: f32| vec![raw(0.0, false, false), raw(0.0, false, false), raw(flash, false, false)];
        let samples = vec![row(1.5), row(0.0), row(2.5), row(3.5)];
        let text = |n: &str, v: &str| EventField { name: n.into(), data: Some(Variant::String(v.into())) };
        let num = |name: &str, v: f32| EventField { name: name.into(), data: Some(Variant::F32(v)) };
        let blind = |duration: f32| {
            let mut e = event("player_blind", 10, "1");
            e.fields.extend([text("attacker_steamid", "1"), text("attacker_name", "1"), num("blind_duration", duration), num("entityid", 70.0)]);
            e
        };
        // Bot B threw the flash. The last duration is in no sample: that victim stays as named.
        let mut pop = event("flashbang_detonate", 10, "0");
        pop.fields = vec![text("user_steamid", "0"), text("user_name", "B"), num("entityid", 70.0)];
        let mut events = vec![pop, blind(1.5), blind(2.5), blind(3.5), blind(9.0)];
        credit_blinds(&mut events, &players, &samples);
        let got: Vec<_> = events[1..].iter().map(|e| (fstr(e, "user_name").unwrap(), fstr(e, "attacker_name").unwrap())).collect();
        assert_eq!(got, vec![("1", "B"), ("A", "B"), ("B", "B"), ("1", "B")]);

        // Without bots nothing changes.
        let mut events = vec![blind(2.5)];
        credit_blinds(&mut events, &players[..2], &samples[..2]);
        assert_eq!(fstr(&events[0], "attacker_name"), Some("1"));
    }

    /// A loadout that gains the C4 without a real pickup gets one, at the player's position: the
    /// carrier whose only event is a drop at the round start, and the C4 handed out with no event.
    /// Real pickups, a dropper's lagging loadout and the previous round's events are left alone.
    #[test]
    fn rebuilds_missing_bomb_pickups_from_loadouts() {
        let players: Vec<PlayerInfo> = (1..=3).map(|i| PlayerInfo { key: i.to_string(), name: format!("p{i}") }).collect();
        let gear = vec![vec![], vec!["Glock-18".to_string(), C4.to_string()]];
        let rounds = vec![
            Round { number: 1, freeze_end: 40, end: 100, winner: None },
            Round { number: 2, freeze_end: 140, end: 200, winner: None },
        ];
        let with = |c4: bool, x: f32| raw(0.0, false, false).map(|r| Raw { gear: c4 as u32, x, ..r });
        // 1 holds the C4 all of round 1 and "drops" it at tick 4; 2 gets it at 104 in round 2 and
        // drops it at 140 (loadout clear from 144); 3 picks it up at 160, its loadout a sample early.
        let a: Vec<Option<Raw>> = (0..50).map(|s| with(s <= 24, s as f32)).collect();
        let b: Vec<Option<Raw>> = (0..50).map(|s| with((26..=35).contains(&s), 100.0 + s as f32)).collect();
        let c: Vec<Option<Raw>> = (0..50).map(|s| with((39..=45).contains(&s), 0.0)).collect();
        let mut events = vec![event("bomb_dropped", 4, "1"), event("bomb_dropped", 140, "2"), event("bomb_pickup", 160, "3")];
        derive_missing(&mut events, &players, &[a, b, c], &gear, &rounds);
        let added: Vec<_> = events.iter().filter(|e| fnum(e, "user_X").is_some())
            .map(|e| (e.name.as_str(), e.tick, fstr(e, "user_steamid"), fnum(e, "user_X"))).collect();
        assert_eq!(added, vec![("bomb_pickup", 24, Some("1"), Some(6.0)), ("bomb_pickup", 104, Some("2"), Some(126.0))]);
        assert_eq!(events.len(), 5);
    }

    /// Matchmaking demos have defuse starts but no stops: the stops come from the defusing flag,
    /// the real starts stay, and a stop at the defuse is left to `bomb_defused`.
    #[test]
    fn rebuilds_defuse_stops_next_to_real_starts() {
        let players = vec![PlayerInfo { key: "1".into(), name: "a".into() }];
        // Taps at 40 (lets go at 48), defuses from 60 until bomb_defused at 100.
        let samples = vec![(0..30).map(|s| raw(0.0, false, (10..12).contains(&s) || (15..25).contains(&s))).collect()];
        let mut events = vec![event("bomb_begindefuse", 39, "1"), event("bomb_begindefuse", 58, "1"), event("bomb_defused", 99, "1")];
        derive_missing(&mut events, &players, &samples, &[vec![]], &[]);
        assert_eq!(names(&events), vec![
            ("bomb_begindefuse".into(), 39, Some("1".into())),
            ("bomb_abortdefuse".into(), 48, Some("1".into())),
            ("bomb_begindefuse".into(), 58, Some("1".into())),
            ("bomb_defused".into(), 99, Some("1".into())),
        ]);
    }

    /// A bot that stands in for someone is kept; one that is only there in the warmup isn't.
    /// People stay even when they never played.
    #[test]
    fn drops_bots_that_play_no_round() {
        let info = |key: &str| PlayerInfo { key: key.into(), name: key.into() };
        let mut players = vec![info("1"), info("bot:warmup"), info("bot:stand-in"), info("2")];
        let on = |from: usize, to: usize| -> Vec<Option<Raw>> {
            (0..50).map(|s| raw(0.0, false, false).filter(|_| (from..to).contains(&s)).map(|r| Raw { team: 3, ..r })).collect()
        };
        let mut samples = vec![on(0, 50), on(0, 8), on(20, 50), on(0, 0)];
        let rounds = vec![Round { number: 1, freeze_end: 40, end: 100, winner: None }];
        drop_idle_bots(&mut players, &mut samples, &rounds);
        assert_eq!(players.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(), ["1", "bot:stand-in", "2"]);
        assert_eq!(samples.iter().map(|s| s.iter().flatten().count()).collect::<Vec<_>>(), [50, 30, 0]);
    }

    /// A demo that has the events keeps them as they are.
    #[test]
    fn keeps_real_events() {
        let players = vec![PlayerInfo { key: "1".into(), name: "a".into() }];
        let samples = vec![(0..10).map(|s| raw(if s > 3 { 2.0 } else { 0.0 }, s > 5, false)).collect()];
        let mut events = vec![event("flashbang_detonate", 10, "1"), event("player_blind", 10, "1"), event("bomb_beginplant", 22, "1")];
        derive_missing(&mut events, &players, &samples, &[vec![]], &[]);
        assert_eq!(events.len(), 3);
    }
}

#[cfg(test)]
mod burn_tests {
    use super::*;

    fn nade(name: &str, tick: i32, entity: i32) -> GameEvent {
        GameEvent { name: name.into(), fields: vec![EventField { name: "entityid".into(), data: Some(Variant::I32(entity)) }], tick }
    }

    /// A smoke removed by the round reset has no expiry; a later smoke reusing its entity id
    /// expires much later and must not end it. Without its own expiry it lasts its usual life,
    /// cut at the round's end.
    #[test]
    fn smokes_and_fires_end_with_their_own_expiry() {
        let (tr, s) = (64, 64);
        let events = vec![
            nade("smokegrenade_detonate", 100 * s, 7),
            nade("smokegrenade_expired", 122 * s, 7),
            // Popped 10 s before the round's end at 210 s, reset with the round; the next
            // round starts at 230 s, where a smoke reuses entity 9 and expires at 262 s.
            nade("smokegrenade_detonate", 200 * s, 9),
            nade("smokegrenade_detonate", 240 * s, 9),
            nade("smokegrenade_expired", 262 * s, 9),
            nade("inferno_startburn", 300 * s, 4),
            nade("inferno_expire", 307 * s, 4),
            nade("inferno_startburn", 400 * s, 5),
            nade("inferno_expire", 2000 * s, 5),
        ];
        assert_eq!(burn_end(&events, &events[0], tr, 210 * s, i32::MAX), ("smokegrenade_expired", 122 * s));
        assert_eq!(burn_end(&events, &events[2], tr, 210 * s, 230 * s), ("smokegrenade_expired", 210 * s));
        // Even without the next round's start, the reused id is outside the smoke's life.
        assert_eq!(burn_end(&events, &events[2], tr, 210 * s, i32::MAX).1, 210 * s);
        assert_eq!(burn_end(&events, &events[3], tr, 280 * s, i32::MAX).1, 262 * s);
        assert_eq!(burn_end(&events, &events[5], tr, 330 * s, i32::MAX), ("inferno_expire", 307 * s));
        assert_eq!(burn_end(&events, &events[7], tr, 500 * s, i32::MAX).1, 407 * s);
    }

    /// Blinds land on spectators too; the first death of each player in the window marks them dead.
    #[test]
    fn first_deaths_by_player() {
        let death = |tick: i32, user: &str| {
            let text = |n: &str, v: &str| EventField { name: n.into(), data: Some(Variant::String(v.into())) };
            GameEvent { name: "player_death".into(), fields: vec![text("user_steamid", user), text("user_name", user)], tick }
        };
        let events = vec![death(5, "1"), death(20, "2"), death(30, "1"), death(90, "3")];
        let died = first_deaths(&events, 10, 80);
        assert_eq!(died.get("1"), Some(&30));
        assert_eq!(died.get("2"), Some(&20));
        assert_eq!(died.get("3"), None);
    }
}
