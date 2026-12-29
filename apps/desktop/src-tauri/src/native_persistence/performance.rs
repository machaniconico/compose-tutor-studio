use super::{
    count_items, valid_project_string, AudioAssetDto, GenerationIssue, HashMap, HashSet, Value,
    JS_MAX_SAFE_INTEGER, MAX_STRING_CHARS,
};
use GenerationIssue::Corrupt;
type Check<T = ()> = Result<T, GenerationIssue>;
const MIN: f64 = 1.0 / 960.0;

pub(super) fn parse(bytes: &[u8]) -> Check<Value> {
    let project: Value = serde_json::from_slice(bytes).map_err(|_| Corrupt)?;
    if project["schemaVersion"].as_f64() == Some(16.0) {
        // Syntax and nesting depth have already been checked. Keep the original
        // spelling until member names are unescaped, before duplicate collapse.
        let mut stack = Vec::<HashSet<String>>::new();
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'{' => stack.push(HashSet::new()),
                b'}' => {
                    stack.pop();
                }
                b'"' => {
                    let start = i;
                    i += 1;
                    while bytes[i] != b'"' {
                        if bytes[i] == b'\\' {
                            i += 1;
                        }
                        i += 1;
                    }
                    let mut end = i + 1;
                    while bytes.get(end).is_some_and(u8::is_ascii_whitespace) {
                        end += 1;
                    }
                    if bytes.get(end) == Some(&b':') {
                        let key = serde_json::from_slice(&bytes[start..=i]).map_err(|_| Corrupt)?;
                        check(stack.last_mut().ok_or(Corrupt)?.insert(key))?;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }
    Ok(project)
}

fn check(ok: bool) -> Check {
    ok.then_some(()).ok_or(Corrupt)
}

fn text(v: &Value) -> Check<&str> {
    v.as_str()
        .filter(|s| {
            valid_project_string(s, MAX_STRING_CHARS, false) && !s.chars().any(char::is_control)
        })
        .ok_or(Corrupt)
}
fn number(v: &Value, min: f64, max: f64) -> Check<f64> {
    v.as_f64()
        .filter(|n| (min..=max).contains(n) && n.to_bits() != (-0.0f64).to_bits())
        .ok_or(Corrupt)
}
fn integer(v: &Value, min: f64, max: f64) -> Check<f64> {
    let n = number(v, min, max)?;
    check(n.fract() == 0.0)?;
    Ok(n)
}
fn shape(v: &Value, allowed: &str) -> Check {
    check(
        v.as_object()
            .ok_or(Corrupt)?
            .iter()
            .all(|(k, x)| !x.is_null() && allowed.split_ascii_whitespace().any(|s| s == k)),
    )
}
fn launch(v: &Value) -> Check {
    check(matches!(
        text(v)?,
        "none" | "beat" | "half-bar" | "bar" | "two-bars"
    ))
}

#[derive(Default)]
struct Ledger<'a> {
    ids: HashSet<&'a str>,
    items: usize,
    events: usize,
    bindings: HashMap<&'a str, HashSet<&'a str>>,
}
impl<'a> Ledger<'a> {
    fn rows(&mut self, v: &'a Value, max: usize) -> Check<&'a [Value]> {
        let rows = v.as_array().ok_or(Corrupt)?;
        check(rows.len() <= max)?;
        count_items(&mut self.items, rows.len())?;
        for item in rows {
            check(self.ids.insert(text(&item["id"])?))?;
        }
        Ok(rows)
    }
    fn binding(&self, n: &Value, owner: &str, instrument: bool) -> Check {
        if let Some(e) = n.get("expression") {
            shape(e, "pitchBendCents timbre pressure")?;
            check(instrument && !e.as_object().ok_or(Corrupt)?.is_empty())?;
            if let Some(v) = e.get("pitchBendCents") {
                number(v, -4800., 4800.)?;
            }
            for key in ["timbre", "pressure"] {
                if let Some(v) = e.get(key) {
                    number(v, 0., 1.)?;
                }
            }
        }
        if let Some(v) = n.get("articulationId") {
            check(instrument && self.bindings.get(owner).ok_or(Corrupt)?.contains(text(v)?))?;
        }
        Ok(())
    }
    fn payload(
        &mut self,
        item: &'a Value,
        owner: &str,
        kind: &str,
        length: f64,
        cell: bool,
    ) -> Check {
        let base = if cell {
            "id trackId sceneId loop lengthBeats launchQuantize"
        } else {
            "id name"
        };
        match kind {
            "instrument" => {
                shape(item, &format!("{base} notes controlEvents"))?;
                let notes = self.rows(&item["notes"], 20000)?;
                count_items(&mut self.events, notes.len())?;
                for n in notes {
                    shape(
                        n,
                        "id pitch startBeat durationBeats velocity expression articulationId",
                    )?;
                    integer(&n["pitch"], 0., 127.)?;
                    integer(&n["velocity"], 1., 127.)?;
                    let start = number(&n["startBeat"], 0., length)?;
                    check(
                        start < length
                            && start + number(&n["durationBeats"], MIN, 8192.)? <= length,
                    )?;
                    self.binding(n, owner, true)?;
                }
                if let Some(points) = item.get("controlEvents") {
                    for point in self.rows(points, 1024)? {
                        shape(point, "id control beat value")?;
                        number(&point["beat"], 0., length)?;
                        let min = match text(&point["control"])? {
                            "pitchBend" => -1.,
                            "modulation" | "expression" | "sustain" => 0.,
                            _ => return Err(Corrupt),
                        };
                        number(&point["value"], min, 1.)?;
                    }
                }
            }
            "drum" => {
                shape(item, &format!("{base} drumEvents"))?;
                let hits = self.rows(&item["drumEvents"], 20000)?;
                count_items(&mut self.events, hits.len())?;
                for hit in hits {
                    shape(hit, "id lane beat velocity probability")?;
                    check(matches!(
                        text(&hit["lane"])?,
                        "kick" | "snare" | "closedHat" | "openHat" | "clap" | "perc"
                    ))?;
                    check(number(&hit["beat"], 0., length)? < length)?;
                    integer(&hit["velocity"], 1., 127.)?;
                    if let Some(v) = hit.get("probability") {
                        number(v, 0., 1.)?;
                    }
                }
            }
            _ => return Err(Corrupt),
        }
        Ok(())
    }
}

pub(super) fn validate<'a>(
    root: &'a Value,
    version: u64,
    end: f64,
    kinds: &HashMap<&str, &str>,
    assets: &HashMap<&str, &AudioAssetDto>,
    ids: &mut HashSet<&'a str>,
    total: &mut usize,
) -> Check<usize> {
    for key in ["midiTakeFolders", "expressionMaps", "liveLoopGrid"] {
        check(root.get(key).is_some() == (version >= 16))?;
    }
    let mut ledger = Ledger {
        ids: std::mem::take(ids),
        items: *total,
        ..Default::default()
    };
    if version >= 16 {
        for map in ledger.rows(&root["expressionMaps"], 128)? {
            shape(map, "id name trackId articulations")?;
            let owner = text(&map["trackId"])?;
            text(&map["name"])?;
            check(kinds.get(owner) == Some(&"instrument"))?;
            let mut arts = HashSet::new();
            for a in ledger.rows(&map["articulations"], 128)? {
                shape(a,"id name shortName keyswitchPitch ccNumber ccValue velocityOffset gateRatio attackScale releaseScale")?;
                arts.insert(text(&a["id"])?);
                text(&a["name"])?;
                check(text(&a["shortName"])?.encode_utf16().count() <= 32)?;
                check(a.get("ccNumber").is_some() == a.get("ccValue").is_some())?;
                for key in ["keyswitchPitch", "ccNumber", "ccValue"] {
                    if let Some(v) = a.get(key) {
                        integer(v, 0., 127.)?;
                    }
                }
                if let Some(v) = a.get("velocityOffset") {
                    integer(v, -126., 126.)?;
                }
                for key in ["gateRatio", "attackScale", "releaseScale"] {
                    if let Some(v) = a.get(key) {
                        number(v, 0.125, 4.)?;
                    }
                }
            }
            check(ledger.bindings.insert(owner, arts).is_none())?;
        }
        let mut windows = HashSet::new();
        for f in ledger.rows(&root["midiTakeFolders"], 1024)? {
            shape(f, "id trackId startBeat lengthBeats takes compSegments")?;
            let owner = text(&f["trackId"])?;
            let kind = kinds.get(owner).ok_or(Corrupt)?;
            let start = number(&f["startBeat"], 0., end)?;
            let length = number(&f["lengthBeats"], MIN, 8192.)?;
            check(
                start + length <= end && windows.insert((owner, start.to_bits(), length.to_bits())),
            )?;
            let takes = ledger.rows(&f["takes"], 128)?;
            check(takes.len() >= 2)?;
            let mut local = HashSet::new();
            for t in takes {
                local.insert(text(&t["id"])?);
                text(&t["name"])?;
                ledger.payload(t, owner, kind, length, false)?;
            }
            let mut cursor = 0.;
            let mut prior = None;
            for s in ledger.rows(&f["compSegments"], 4096)? {
                shape(s, "id takeId offsetBeats lengthBeats")?;
                let id = text(&s["takeId"])?;
                check(
                    local.contains(id)
                        && prior != Some(id)
                        && cursor < length
                        && number(&s["offsetBeats"], 0., length)? == cursor,
                )?;
                cursor += number(&s["lengthBeats"], MIN, length)?;
                prior = Some(id);
            }
            check(cursor == length)?;
        }
        let grid = &root["liveLoopGrid"];
        shape(grid, "scenes cells defaultLaunchQuantize")?;
        launch(&grid["defaultLaunchQuantize"])?;
        let mut scenes = HashSet::new();
        for scene in ledger.rows(&grid["scenes"], 64)? {
            shape(scene, "id name launchQuantize color")?;
            scenes.insert(text(&scene["id"])?);
            text(&scene["name"])?;
            launch(&scene["launchQuantize"])?;
            if let Some(v) = scene.get("color") {
                let hex = text(v)?.strip_prefix('#').ok_or(Corrupt)?;
                check(
                    matches!(hex.len(), 3 | 4 | 6 | 8)
                        && hex.bytes().all(|b| b.is_ascii_hexdigit()),
                )?;
            }
        }
        let mut slots = HashSet::new();
        for c in ledger.rows(&grid["cells"], 512)? {
            let owner = text(&c["trackId"])?;
            let scene = text(&c["sceneId"])?;
            check(
                c["loop"].is_boolean() && scenes.contains(scene) && slots.insert((owner, scene)),
            )?;
            let length = number(&c["lengthBeats"], MIN, end.min(8192.))?;
            if let Some(v) = c.get("launchQuantize") {
                launch(v)?;
            }
            let kind = *kinds.get(owner).ok_or(Corrupt)?;
            if kind == "audio" {
                shape(c,"id trackId sceneId loop lengthBeats launchQuantize audioAssetId sourceStartFrame sourceFrameCount fadeInFrames fadeOutFrames gainDb")?;
                number(&c["gainDb"], -96., 24.)?;
                let frame =
                    |k: &str| integer(&c[k], 0., JS_MAX_SAFE_INTEGER as f64).map(|x| x as u64);
                let (start, count) = (frame("sourceStartFrame")?, frame("sourceFrameCount")?);
                let (up, down) = (frame("fadeInFrames")?, frame("fadeOutFrames")?);
                match assets.get(text(&c["audioAssetId"])?).ok_or(Corrupt)? {
                    AudioAssetDto::Ready { frame_count, .. } => check(
                        count > 0
                            && start <= *frame_count
                            && count <= frame_count - start
                            && up <= count
                            && down <= count - up,
                    )?,
                    AudioAssetDto::Unresolved { .. } => {
                        check((start, count, up, down) == (0, 0, 0, 0))?
                    }
                }
            } else {
                ledger.payload(c, owner, kind, length, true)?;
            }
        }
    }
    let collections = root["tracks"]
        .as_array()
        .ok_or(Corrupt)?
        .iter()
        .map(|t| (&t["id"], &t["clips"]))
        .chain(
            root["trackVersions"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|set| {
                    set["versions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(move |v| (&set["trackId"], &v["clips"]))
                }),
        );
    for (id, clips) in collections {
        let owner = id.as_str().ok_or(Corrupt)?;
        for clip in clips.as_array().ok_or(Corrupt)? {
            for n in clip["notes"].as_array().into_iter().flatten() {
                ledger.binding(
                    n,
                    owner,
                    version >= 16 && kinds.get(owner) == Some(&"instrument"),
                )?;
            }
        }
    }
    *ids = ledger.ids;
    *total = ledger.items;
    Ok(ledger.events)
}
