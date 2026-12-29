// Bundle v1 compares the declared version, before migration adds any bytes.
use super::{
    performance, validate_project, GenerationIssue, Value, JS_MAX_SAFE_INTEGER,
    PROJECT_SCHEMA_VERSION,
};
use std::collections::BTreeMap;
use GenerationIssue::Corrupt;

fn fields(parent: &str) -> &'static str {
    match parent {
        "" => "id schemaVersion swing hiHatChoke title bpm timeSignature key scale lengthBars lengthBeats tempoMap timeSignatureMap audioAssets audioTakeFolders automationLanes automationReadState audioRouting vcaGroups sidechains trackFreezes trackVersions modulationRoutes midiTakeFolders expressionMaps liveLoopGrid tracks chordTrack sections createdAt updatedAt",
        "tempoMap" => "id beat bpm curve",
        "timeSignatureMap" => "id beat numerator denominator",
        "audioAssets" => "id availability checksumSha256 originalName mediaType byteLength sampleRate channelCount frameCount legacyAssetId reason",
        "audioTakeFolders" | "midiTakeFolders" => "id trackId startBeat lengthBeats crossfadeMs takes compSegments",
        "takes" => "id name notes controlEvents drumEvents audioAssetId offsetBeats lengthBeats sourceStartFrame sourceFrameCount fadeInFrames fadeOutFrames gainDb",
        "compSegments" => "id takeId offsetBeats lengthBeats",
        "automationLanes" => "id bypassed target points",
        "target" => "type trackId sendId effectId param",
        "points" => "id beat value interpolation curve",
        "automationReadState" => "globalEnabled disabledTrackIds",
        "audioRouting" => "outputs sends",
        "outputs" => "sourceTrackId destination",
        "destination" => "type trackId",
        "sends" => "id sourceTrackId targetBusId position gain enabled",
        "vcaGroups" => "id name gain mute memberTrackIds",
        "sidechains" => "id targetTrackId sourceTrackId enabled amount attackSeconds releaseSeconds",
        "trackFreezes" => "trackId contentKeySha256",
        "trackVersions" => "trackId activeVersionId versions",
        "versions" => "id name clips",
        "modulationRoutes" => "id source target",
        "source" => "type waveform rateHz tempoSyncDivision ccNumber channel min max depth bipolar phase enabled",
        "expressionMaps" => "id name trackId articulations",
        "articulations" => "id name shortName keyswitchPitch ccNumber ccValue velocityOffset gateRatio attackScale releaseScale",
        "liveLoopGrid" => "scenes cells defaultLaunchQuantize",
        "scenes" => "id name launchQuantize color",
        "cells" => "id trackId sceneId loop lengthBeats launchQuantize notes controlEvents drumEvents audioAssetId sourceStartFrame sourceFrameCount fadeInFrames fadeOutFrames gainDb",
        "tracks" => "id name type role color clips volume pan mute solo instrument sampler effects",
        "clips" => "id trackId type startBeat lengthBeats loop aliasOf notes drumEvents stepsPerBar drumGroove audioAssetId sourceStartFrame sourceFrameCount fadeInFrames fadeOutFrames gainDb audioWarp controlPoints automationLanes",
        "notes" => "id pitch startBeat durationBeats velocity expression articulationId",
        "expression" => "pitchBendCents timbre pressure",
        "drumEvents" => "id lane stepIndex beat velocity probability",
        "drumGroove" => "swing probability humanizeVelocity seed",
        "audioWarp" => "algorithm formantMode timingEnabled pitchEnabled markers pitchRegions",
        "markers" => "sourceFrame targetBeatOffset",
        "pitchRegions" => "sourceStartFrame sourceFrameCount sourcePitchCents targetPitchCents correctionAmount transitionFrames",
        "controlEvents" | "controlPoints" => "id control beat value",
        "instrument" => "type preset params",
        "sampler" => "audioAssetId rootNote gain trimStartFrame trimEndFrame loop envelope",
        "loop" => "enabled startFrame endFrame",
        "envelope" => "attack decay sustain release",
        "effects" => "id type enabled params",
        "chordTrack" => "id startBeat durationBeats symbol root quality notes degree function tags",
        "sections" => "id name type startBar lengthBars",
        _ => "",
    }
}

fn index(s: &str) -> u32 {
    s.parse::<u32>()
        .ok()
        .filter(|n| n.to_string() == s)
        .unwrap_or(u32::MAX)
}

// serde_json supplies shortest decimal digits. Apply the ECMAScript cutoffs
// and explicit positive exponent sign independently of its formatting.
fn js_number(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    let raw = serde_json::to_string(&n.abs()).unwrap();
    let (mantissa, exp) = raw
        .split_once('e')
        .map_or((raw.as_str(), 0), |(m, e)| (m, e.parse::<i32>().unwrap()));
    let digits = mantissa.replace('.', "");
    let trimmed = digits.trim_start_matches('0');
    let point = exp + mantissa.find('.').unwrap_or(mantissa.len()) as i32
        - (digits.len() - trimmed.len()) as i32;
    let d = trimmed.trim_end_matches('0');
    let sign = if n < 0.0 { "-" } else { "" };
    if !(-5..=21).contains(&point) {
        let dot = if d.len() > 1 { "." } else { "" };
        format!("{sign}{}{dot}{}e{:+}", &d[..1], &d[1..], point - 1)
    } else if point <= 0 {
        format!("{sign}0.{}{d}", "0".repeat((-point) as usize))
    } else if point as usize >= d.len() {
        format!("{sign}{d}{}", "0".repeat(point as usize - d.len()))
    } else {
        format!("{sign}{}.{}", &d[..point as usize], &d[point as usize..])
    }
}

fn write(
    value: &Value,
    parent: &str,
    version: u64,
    out: &mut Vec<u8>,
) -> Result<(), GenerationIssue> {
    match value {
        Value::Number(n) => out.extend(js_number(n.as_f64().ok_or(Corrupt)?).as_bytes()),
        Value::Array(array) => {
            out.push(b'[');
            for (i, v) in array.iter().enumerate() {
                if i != 0 {
                    out.push(b',');
                }
                write(v, parent, version, out)?;
            }
            out.push(b']');
        }
        Value::Object(map) => {
            out.push(b'{');
            let mut keys: Vec<&str> = map.keys().map(String::as_str).collect();
            if parent == "params" {
                keys.sort_by(|a, b| {
                    index(a).cmp(&index(b)).then_with(|| {
                        if version >= 15 {
                            a.encode_utf16().cmp(b.encode_utf16())
                        } else {
                            std::cmp::Ordering::Equal
                        }
                    })
                });
            } else {
                // The archived v14 writer also emitted sampler after effects.
                let order = if version == 14
                    && parent == "tracks"
                    && map.keys().last().is_some_and(|k| k == "sampler")
                {
                    "id name type role color clips volume pan mute solo instrument effects sampler"
                } else {
                    fields(parent)
                };
                keys = order
                    .split_ascii_whitespace()
                    .filter(|k| map.contains_key(*k))
                    .collect();
                if keys.len() != map.len() {
                    return Err(Corrupt);
                }
            }
            for (i, key) in keys.into_iter().enumerate() {
                if i != 0 {
                    out.push(b',');
                }
                serde_json::to_writer(&mut *out, key).map_err(|_| Corrupt)?;
                out.push(b':');
                write(&map[key], key, version, out)?;
            }
            out.push(b'}');
        }
        _ => serde_json::to_writer(out, value).map_err(|_| Corrupt)?,
    }
    Ok(())
}

pub(crate) fn bundle_assets(bytes: &[u8]) -> Result<Vec<(String, usize)>, GenerationIssue> {
    let mut project = performance::parse(bytes)?;
    if project["schemaVersion"].as_f64() == Some(3.0)
        && super::V3_PROJECT_FIELDS.iter().all(|key| project.get(*key).is_none())
    {
        return Err(GenerationIssue::Unsupported);
    }
    let version = project["schemaVersion"]
        .as_u64()
        .filter(|v| (10..=JS_MAX_SAFE_INTEGER).contains(v))
        .ok_or(Corrupt)?;
    if version > PROJECT_SCHEMA_VERSION {
        return Err(GenerationIssue::Unsupported);
    }
    validate_project(&project)?;
    let assets = project["audioAssets"].as_array_mut().ok_or(Corrupt)?;
    let mut by_sha = BTreeMap::new();
    for a in assets.iter() {
        let sha = a["checksumSha256"].as_str().ok_or(Corrupt)?.to_owned();
        let metadata = (
            a["byteLength"].as_u64().ok_or(Corrupt)? as usize,
            a["mediaType"].clone(),
            a["sampleRate"].clone(),
            a["channelCount"].clone(),
            a["frameCount"].clone(),
        );
        if by_sha
            .insert(sha, metadata.clone())
            .is_some_and(|old| old != metadata)
        {
            return Err(Corrupt);
        }
    }
    assets.sort_by(|a, b| {
        a["checksumSha256"]
            .as_str()
            .cmp(&b["checksumSha256"].as_str())
            .then_with(|| {
                a["id"]
                    .as_str()
                    .unwrap()
                    .encode_utf16()
                    .cmp(b["id"].as_str().unwrap().encode_utf16())
            })
    });
    let mut canonical = Vec::with_capacity(bytes.len());
    write(&project, "", version, &mut canonical)?;
    if canonical != bytes {
        return Err(Corrupt);
    }
    Ok(by_sha.into_iter().map(|(sha, m)| (sha, m.0)).collect())
}
