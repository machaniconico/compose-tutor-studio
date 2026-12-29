//! R3-4 schema v16 tests for the approved S7 acceptance contract.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use super::models::{
    CrashDraftRequestDto, ExpectedHeadDto, LegacyProjectImportRequestDto,
    LegacyProjectImportStatus, LegacyStorageSnapshotDto, LegacyStorageSnapshotRecordDto,
    PersistenceErrorCode, ProjectBranchSource, ProjectRecoveryReason, RemoveRequestDto,
    SaveReceiptDto, SaveRequestDto,
};
use super::repository::{
    collect_project_audio_checksums, migrate_project_for_legacy_proof,
    read_generation_by_operation, GenerationDigest, GenerationKind, GenerationRow,
    LEGACY_MIGRATION_VERSION,
};
use super::{check_project_file_json, NativeRepository, ProjectFileIssue};
use crate::native_audio_assets::AudioAssetErrorCode;
use crate::native_files::{validate_file_bytes, FileFormat};

const PROJECT_ID: &str = "r3-2-base";
const ACTIVATION: &str = "r3-4-activation";
const V14: &str = "r3-3/nonempty-v14.json";
const V15: &str = "r3-3/snapshot-v15.json";

fn fixture_text(relative: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/project-model/tests/fixtures")
        .join(relative);
    fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn fixture_value(relative: &str) -> Value {
    serde_json::from_str(&fixture_text(relative)).expect("fixture parses")
}

fn crc(bytes: &[u8]) -> String {
    format!("crc32:{:08x}", crc32fast::hash(bytes))
}

fn record_crc(record: &impl Serialize) -> String {
    crc(&serde_json::to_vec(record).expect("record serializes"))
}

/// 48 kHz, mono, 16-bit PCM, with a distinct first sample for each test object.
fn wav(first_sample: u8) -> Vec<u8> {
    let data_len: u32 = 96_000;
    let mut bytes = Vec::with_capacity(96_044);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16_u32.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&48_000_u32.to_le_bytes());
    bytes.extend_from_slice(&96_000_u32.to_le_bytes());
    bytes.extend_from_slice(&2_u16.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    bytes.resize(96_044, 0);
    bytes[44] = first_sample;
    bytes
}

fn store_wav(repository: &NativeRepository, first_sample: u8) -> String {
    let bytes = wav(first_sample);
    let checksum = sha(&bytes);
    repository
        .store_audio_asset(checksum.clone(), bytes.len(), bytes)
        .expect("WAV object stores");
    checksum
}

struct Fixture {
    repository: NativeRepository,
    path: PathBuf,
    checksum: String,
    _directory: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().expect("temp directory");
        let path = directory.path().join("projects.sqlite3");
        let repository = NativeRepository::new(path.clone());
        repository.initialize().expect("repository initializes");
        let checksum = store_wav(&repository, 0);
        Self {
            repository,
            path,
            checksum,
            _directory: directory,
        }
    }

    fn legacy(&self, relative: &str) -> String {
        // Keep the fixture's canonical key order and integer spellings.
        self.with_wav(&fixture_text(relative))
    }

    fn with_wav(&self, payload: &str) -> String {
        payload.trim_end().replace(&"a".repeat(64), &self.checksum)
    }

    // The repository uses exclusive SQLite locking. Inspect rows after closing it.
    fn db(&self) -> Connection {
        Connection::open(&self.path).expect("database opens")
    }

    fn close(&self) {
        self.repository.close().expect("repository closes");
    }

    fn open(&self) {
        self.repository.initialize().expect("repository reopens");
    }

    fn reopen(&self) {
        self.close();
        self.open();
    }

    fn assert_asset(&self, checksum: &str, present: bool) {
        let result = self
            .repository
            .read_audio_asset(checksum.to_owned(), 96_044);
        if present {
            let bytes = result.expect("reachable WAV survives");
            assert_eq!(format!("{:x}", Sha256::digest(&bytes)), checksum);
        } else {
            assert_eq!(
                result.expect_err("unreachable WAV is collected").code,
                AudioAssetErrorCode::Missing
            );
        }
    }
}

fn save_request(
    project_json: String,
    revision: u64,
    write_id: &str,
    previous: Option<&SaveReceiptDto>,
) -> SaveRequestDto {
    SaveRequestDto {
        project_id: PROJECT_ID.to_owned(),
        project_json,
        activation_id: ACTIVATION.to_owned(),
        revision,
        write_id: write_id.to_owned(),
        expected_head: previous.map_or(ExpectedHeadDto::Empty, |receipt| ExpectedHeadDto::Match {
            version: receipt.head_version.clone(),
        }),
        predecessor_write_id: previous.map(|receipt| receipt.write_id.clone()),
    }
}

fn draft_request(save: SaveRequestDto) -> CrashDraftRequestDto {
    CrashDraftRequestDto {
        project_id: save.project_id,
        project_json: save.project_json,
        activation_id: save.activation_id,
        revision: save.revision,
        write_id: save.write_id,
        expected_head: save.expected_head,
        predecessor_write_id: save.predecessor_write_id,
    }
}

fn generation(connection: &Connection, write_id: &str) -> GenerationRow {
    read_generation_by_operation(connection, PROJECT_ID, GenerationKind::Save, write_id)
        .expect("generation query succeeds")
        .expect("generation exists")
}

fn assert_generation_payload(row: &GenerationRow, payload: &str) {
    assert_eq!(row.payload_json.as_deref(), Some(payload.as_bytes()));
    assert_eq!(row.payload_bytes, payload.len() as i64);
    assert_eq!(row.payload_crc32, Some(crc(payload.as_bytes())));
}

fn replace_generation_payload(connection: &Connection, write_id: &str, payload: &str) {
    let row = generation(connection, write_id);
    let payload_crc32 = crc(payload.as_bytes());
    let payload_bytes = payload.len() as i64;
    let digest = GenerationDigest {
        project_id: &row.project_id,
        kind: &row.kind,
        operation_id: &row.operation_id,
        head_version: &row.head_version,
        parent_head_version: row.parent_head_version.as_deref(),
        activation_id: row.activation_id.as_deref(),
        revision: row.revision,
        predecessor_write_id: row.predecessor_write_id.as_deref(),
        saved_at: &row.saved_at,
        payload_crc32: Some(&payload_crc32),
        payload_bytes,
        title: row.title.as_deref(),
        updated_at: row.updated_at.as_deref(),
        branch_source: row.branch_source.as_deref(),
    };
    assert_eq!(
        connection
            .execute(
                "UPDATE project_generations
                 SET payload_json = ?1, payload_crc32 = ?2, payload_bytes = ?3, record_crc32 = ?4
                 WHERE seq = ?5",
                params![
                    payload.as_bytes(),
                    payload_crc32,
                    payload_bytes,
                    record_crc(&digest),
                    row.seq,
                ],
            )
            .expect("generation payload replaced"),
        1
    );
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DraftDigest {
    project_id: String,
    activation_id: String,
    revision: i64,
    write_id: String,
    base_head_known: bool,
    base_head_version: Option<String>,
    predecessor_write_id: Option<String>,
    saved_at: String,
    payload_crc32: String,
    payload_bytes: i64,
    title: String,
    updated_at: String,
    format_version: i64,
}

type StoredDraft = (Vec<u8>, String, i64, i64, String);

fn stored_draft(connection: &Connection, write_id: &str) -> StoredDraft {
    connection
        .query_row(
            "SELECT payload_json, payload_crc32, payload_bytes, format_version, record_crc32
             FROM project_crash_drafts WHERE project_id = ?1 AND write_id = ?2",
            params![PROJECT_ID, write_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .expect("draft exists")
}

fn replace_draft_payload(connection: &Connection, write_id: &str, payload: &str) {
    let digest = connection
        .query_row(
            "SELECT project_id, activation_id, revision, write_id, base_head_known,
                    base_head_version, predecessor_write_id, saved_at, title, updated_at, format_version
             FROM project_crash_drafts WHERE project_id = ?1 AND write_id = ?2",
            params![PROJECT_ID, write_id],
            |row| {
                Ok(DraftDigest {
                    project_id: row.get(0)?,
                    activation_id: row.get(1)?,
                    revision: row.get(2)?,
                    write_id: row.get(3)?,
                    base_head_known: row.get(4)?,
                    base_head_version: row.get(5)?,
                    predecessor_write_id: row.get(6)?,
                    saved_at: row.get(7)?,
                    payload_crc32: crc(payload.as_bytes()),
                    payload_bytes: payload.len() as i64,
                    title: row.get(8)?,
                    updated_at: row.get(9)?,
                    format_version: row.get(10)?,
                })
            },
        )
        .expect("draft metadata exists");
    assert_eq!(
        connection
            .execute(
                "UPDATE project_crash_drafts
                 SET payload_json = ?1, payload_crc32 = ?2, payload_bytes = ?3, record_crc32 = ?4
                 WHERE project_id = ?5 AND write_id = ?6",
                params![
                    payload.as_bytes(),
                    digest.payload_crc32,
                    digest.payload_bytes,
                    record_crc(&digest),
                    PROJECT_ID,
                    write_id,
                ],
            )
            .expect("draft payload replaced"),
        1
    );
}

#[derive(Debug, PartialEq, Eq)]
struct SaveState {
    head: Option<(i64, String, bool, String)>,
    generations: i64,
    drafts: i64,
}

fn save_state(connection: &Connection) -> SaveState {
    SaveState {
        head: connection
            .query_row(
                "SELECT generation_seq, head_version, deleted, head_crc32
                 FROM project_heads WHERE project_id = ?1",
                [PROJECT_ID],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .expect("head query succeeds"),
        generations: connection
            .query_row("SELECT count(*) FROM project_generations", [], |row| {
                row.get(0)
            })
            .expect("generation count"),
        drafts: connection
            .query_row("SELECT count(*) FROM project_crash_drafts", [], |row| {
                row.get(0)
            })
            .expect("draft count"),
    }
}

fn legacy_snapshot(key: &str, value: &str) -> LegacyStorageSnapshotDto {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SnapshotContent<'a> {
        storage_version: u64,
        entries: &'a [LegacyStorageSnapshotRecordDto],
        total_bytes: u64,
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SnapshotEnvelope<'a> {
        storage_version: u64,
        created_at: &'a str,
        entries: &'a [LegacyStorageSnapshotRecordDto],
        total_bytes: u64,
        content_checksum: &'a str,
    }

    let created_at = "2026-12-28T00:00:00.000Z";
    let entries = vec![LegacyStorageSnapshotRecordDto {
        key: key.to_owned(),
        value: value.to_owned(),
        value_bytes: value.len() as u64,
        checksum: record_crc(&json!({ "key": key, "value": value })),
    }];
    let total_bytes = (key.len() + value.len()) as u64;
    let content_checksum = record_crc(&SnapshotContent {
        storage_version: 1,
        entries: &entries,
        total_bytes,
    });
    let checksum = record_crc(&SnapshotEnvelope {
        storage_version: 1,
        created_at,
        entries: &entries,
        total_bytes,
        content_checksum: &content_checksum,
    });
    LegacyStorageSnapshotDto {
        storage_version: 1,
        created_at: created_at.to_owned(),
        entries,
        total_bytes,
        content_checksum,
        checksum,
    }
}

fn normalize_numbers(value: Value) -> Value {
    match value {
        Value::Number(number) => json!(number.as_f64().unwrap()),
        Value::Array(items) => Value::Array(items.into_iter().map(normalize_numbers).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(key, item)| (key, normalize_numbers(item)))
                .collect(),
        ),
        other => other,
    }
}

const PROJECT_BYTES: usize = 16_777_216;
const V16_DEFAULTS: &str = r#""midiTakeFolders":[],"expressionMaps":[],"liveLoopGrid":{"scenes":[],"cells":[],"defaultLaunchQuantize":"bar"}"#;
const SNAPSHOT_AUDIO: &str = r#"{"id":"snapshot-audio","trackId":"track-audio","type":"audio","startBeat":0,"lengthBeats":2,"loop":false,"audioAssetId":"snapshot-asset","sourceStartFrame":0,"sourceFrameCount":48000,"fadeInFrames":0,"fadeOutFrames":0,"gainDb":0}"#;
const TAKE_FOLDERS: &str = concat!(
    r#"[{"id":"z-folder","trackId":"track-inst-a","startBeat":12,"lengthBeats":4,"takes":["#,
    r#"{"id":"z-take","name":"Original","notes":[{"id":"take-note","pitch":127,"startBeat":0,"durationBeats":1,"velocity":127,"expression":{"pitchBendCents":-4800,"timbre":1e-7,"pressure":0.000001},"articulationId":"art-z"}],"controlEvents":[{"id":"ctrl-end","control":"sustain","beat":4,"value":0.5},{"id":"ctrl-start","control":"pitchBend","beat":0,"value":-1}]},"#,
    r#"{"id":"a-take","name":"Original","notes":[],"controlEvents":[]}],"compSegments":["#,
    r#"{"id":"seg-z","takeId":"z-take","offsetBeats":0,"lengthBeats":1},{"id":"seg-a","takeId":"a-take","offsetBeats":1,"lengthBeats":2},{"id":"seg-m","takeId":"z-take","offsetBeats":3,"lengthBeats":1}]},"#,
    r#"{"id":"a-folder","trackId":"track-drum","startBeat":0,"lengthBeats":4,"takes":[{"id":"drum-take","name":"Hit","drumEvents":[{"id":"take-hit","lane":"openHat","beat":0.125,"velocity":1,"probability":0}]},{"id":"empty-drum","name":"Silence","drumEvents":[]}],"compSegments":[{"id":"drum-seg","takeId":"drum-take","offsetBeats":0,"lengthBeats":4}]}]"#,
);
const MAPS: &str = concat!(
    r#"[{"id":"z-map","name":"Ensemble","trackId":"track-inst-a","articulations":["#,
    r#"{"id":"art-z","name":"Short","shortName":"St","keyswitchPitch":1,"ccNumber":127,"ccValue":0,"velocityOffset":-126,"gateRatio":0.125,"attackScale":4,"releaseScale":1},"#,
    r#"{"id":"art-a","name":"Short","shortName":"St"}]},"#,
    r#"{"id":"a-map","name":"Ensemble","trackId":"track-inst-b","articulations":[{"id":"art-b","name":"Legato","shortName":"Leg"}]}]"#,
);
const GRID: &str = concat!(
    r##"{"scenes":[{"id":"z-scene","name":"Verse","launchQuantize":"two-bars","color":"#AbCd"},{"id":"a-scene","name":"Verse","launchQuantize":"half-bar"}],"cells":["##,
    r#"{"id":"z-cell","trackId":"track-audio","sceneId":"z-scene","loop":false,"lengthBeats":4,"launchQuantize":"none","audioAssetId":"cell-asset","sourceStartFrame":24000,"sourceFrameCount":24000,"fadeInFrames":8000,"fadeOutFrames":16000,"gainDb":-96},"#,
    r#"{"id":"m-cell","trackId":"track-inst-a","sceneId":"z-scene","loop":true,"lengthBeats":4,"notes":[{"id":"cell-note","pitch":0,"startBeat":3,"durationBeats":1,"velocity":1,"expression":{"pressure":1},"articulationId":"art-a"}]},"#,
    r#"{"id":"a-cell","trackId":"track-drum","sceneId":"a-scene","loop":true,"lengthBeats":1,"drumEvents":[{"id":"cell-hit","lane":"kick","beat":0,"velocity":127}]}],"defaultLaunchQuantize":"beat"}"#,
);
const WORK_NOTE: &str = r#"{"id":"note-1","pitch":60,"startBeat":0,"durationBeats":1,"velocity":100}"#;
const SAVED_NOTE: &str = r#"{"id":"snapshot-note","pitch":84,"startBeat":0,"durationBeats":1,"velocity":100}"#;
const PARAMS: &str = r#"{"2":2,"10":10,"01":0.000001,"4294967295":1e-7,"𐀀":0,"":1}"#;
const BUNDLE_V10: &[u8] =
    include_bytes!("../../../../../packages/project-bundle/fixtures/main-v10-two-assets.ctsbundle");

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn replace_once(text: &str, old: &str, new: &str) -> String {
    assert!(text.contains(old), "fixture must contain {old:?}");
    text.replacen(old, new, 1)
}

fn note_with(note: &str, fields: &str) -> String {
    format!("{},{fields}}}", note.strip_suffix('}').unwrap())
}

fn expected_v16(mut value: Value) -> Value {
    value["schemaVersion"] = json!(16);
    value["midiTakeFolders"] = json!([]);
    value["expressionMaps"] = json!([]);
    value["liveLoopGrid"] = json!({"scenes": [], "cells": [], "defaultLaunchQuantize": "bar"});
    value
}

fn project16(v15: &str, roots: &str) -> String {
    replace_once(
        &replace_once(v15, r#""schemaVersion":15"#, r#""schemaVersion":16"#),
        r#","tracks":"#,
        &format!(",{roots},\"tracks\":"),
    )
}

fn cell_payload(v15: &str) -> String {
    let text = replace_once(v15, SNAPSHOT_AUDIO, "").replace("snapshot-asset", "cell-asset");
    let text = replace_once(&text, r#""activeVersionId":"z-saved""#, r#""activeVersionId":"a-empty""#);
    let text = replace_once(
        &text,
        WORK_NOTE,
        &note_with(WORK_NOTE, r#""expression":{"pitchBendCents":0},"articulationId":"art-z""#),
    );
    let text = replace_once(&text, SAVED_NOTE, &note_with(SAVED_NOTE, r#""articulationId":"art-a""#));
    let text = replace_once(
        &text,
        r#""instrument":{"type":"synth","preset":"pad"}"#,
        &format!(r#""instrument":{{"type":"synth","preset":"pad","params":{PARAMS}}}"#),
    );
    project16(
        &text,
        &format!(r#""midiTakeFolders":{TAKE_FOLDERS},"expressionMaps":{MAPS},"liveLoopGrid":{GRID}"#),
    )
}

fn array_at<'a>(project: &'a mut Value, path: &str) -> &'a mut Vec<Value> {
    project.pointer_mut(path).unwrap().as_array_mut().unwrap()
}

fn set(project: &Value, path: &str, replacement: Value) -> Value {
    let mut changed = project.clone();
    *changed.pointer_mut(path).unwrap_or_else(|| panic!("missing fixture path {path}")) = replacement;
    changed
}

fn note(id: &str) -> Value {
    json!({"id": id, "pitch": 60, "startBeat": 0, "durationBeats": 1, "velocity": 100})
}

fn midi_clip(id: &str) -> Value {
    json!({
        "id": id, "trackId": "track-inst-a", "type": "midi", "startBeat": 0,
        "lengthBeats": 4, "loop": false
    })
}

fn add_track(project: &mut Value, id: &str) {
    let mut track = project["tracks"][1].clone();
    track["id"] = json!(id);
    array_at(project, "/tracks").push(track);
    array_at(project, "/audioRouting/outputs")
        .push(json!({"sourceTrackId": id, "destination": {"type": "master"}}));
}

#[track_caller]
fn native_error(format: FileFormat, bytes: &[u8], code: &str) {
    let error = validate_file_bytes(format, bytes).expect_err("native file is rejected");
    assert_eq!(serde_json::to_value(error).unwrap(), json!({"code": code}));
}

fn assert_loaded(repository: &NativeRepository, payload: &str, head: &str) {
    let loaded = repository.load(PROJECT_ID.to_owned()).unwrap().unwrap();
    let actual = serde_json::from_str(&loaded.project_json).unwrap();
    let expected = serde_json::from_str(payload).unwrap();
    assert_eq!(normalize_numbers(actual), normalize_numbers(expected));
    assert_eq!(loaded.head_version.as_deref(), Some(head));
}

fn bundle(project: &str, payloads: &[&[u8]]) -> Vec<u8> {
    let mut assets: Vec<_> = payloads.iter().map(|bytes| (sha(bytes), *bytes)).collect();
    assets.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    let descriptors = assets.iter()
        .map(|(hash, bytes)| format!(r#"{{"checksumSha256":"{hash}","byteLength":{}}}"#, bytes.len()))
        .collect::<Vec<_>>()
        .join(",");
    let manifest = format!(
        r#"{{"format":"ctsbundle","version":1,"project":{{"byteLength":{},"checksumSha256":"{}"}},"assets":[{descriptors}]}}"#,
        project.len(), sha(project.as_bytes())
    );
    let total = 32 + manifest.len() + project.len()
        + assets.iter().map(|(_, bytes)| bytes.len()).sum::<usize>();
    let mut bytes = Vec::with_capacity(total);
    bytes.extend_from_slice(b"CTSBNDL1");
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&0u16.to_le_bytes());
    for field in [manifest.len(), project.len(), assets.len(), total, 0] {
        bytes.extend_from_slice(&u32::try_from(field).unwrap().to_le_bytes());
    }
    bytes.extend_from_slice(manifest.as_bytes());
    bytes.extend_from_slice(project.as_bytes());
    for (_, payload) in assets {
        bytes.extend_from_slice(payload);
    }
    bytes
}

fn legacy_at_size(v15: &str, size: usize) -> String {
    // The v15 ID limit permits 4096 ASCII units. Distribute the padding
    // over distinct, otherwise ordinary working notes in one existing clip.
    let template = r#"{"id":"p00000","pitch":60,"startBeat":0,"durationBeats":1,"velocity":100}"#;
    let available = size - (v15.len() - WORK_NOTE.len());
    let count = available.div_ceil(template.len() + 4090 + 1);
    let mut padding = available - count * template.len() - (count - 1);
    let mut notes = String::with_capacity(available);
    for index in 0..count {
        if index != 0 {
            notes.push(',');
        }
        let added = padding.min(4090);
        padding -= added;
        let id = format!("p{index:05}{}", "x".repeat(added));
        notes.push_str(&template.replace("p00000", &id));
    }
    assert_eq!(padding, 0);
    let sized = replace_once(v15, WORK_NOTE, &notes);
    assert_eq!(sized.len(), size);
    sized
}

struct CorpusCase {
    name: String,
    json: String,
    accept: bool,
}

fn case(cases: &mut Vec<CorpusCase>, name: impl Into<String>, accept: bool, json: impl Into<String>) {
    cases.push(CorpusCase { name: name.into(), accept, json: json.into() });
}

fn json_case(cases: &mut Vec<CorpusCase>, name: impl Into<String>, accept: bool, value: &Value) {
    case(cases, name, accept, value.to_string());
}

fn reverse_object_keys(value: &Value) -> String {
    match value {
        Value::Object(object) => {
            let mut keys: Vec<_> = object.keys().collect();
            keys.sort_unstable_by(|a, b| b.cmp(a));
            let members: Vec<_> = keys.iter()
                .map(|key| format!("{}:{}", json!(key), reverse_object_keys(&object[*key])))
                .collect();
            format!("{{{}}}", members.join(","))
        }
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(reverse_object_keys).collect();
            format!("[{}]", items.join(","))
        }
        other => other.to_string(),
    }
}

fn shape_and_number_cases(cases: &mut Vec<CorpusCase>, text: &str, base: &Value) {
    for (path, keys) in [
        ("", &["midiTakeFolders", "expressionMaps", "liveLoopGrid"][..]),
        ("/midiTakeFolders/0", &["id", "trackId", "startBeat", "lengthBeats", "takes", "compSegments"]),
        ("/midiTakeFolders/0/takes/0", &["id", "name", "notes"]),
        ("/midiTakeFolders/1/takes/0", &["drumEvents"]),
        ("/midiTakeFolders/0/compSegments/0", &["id", "takeId", "offsetBeats", "lengthBeats"]),
        ("/expressionMaps/0", &["id", "name", "trackId", "articulations"]),
        ("/expressionMaps/0/articulations/0", &["id", "name", "shortName"]),
        ("/liveLoopGrid", &["scenes", "cells", "defaultLaunchQuantize"]),
        ("/liveLoopGrid/scenes/0", &["id", "name", "launchQuantize"]),
        ("/liveLoopGrid/cells/0", &["id", "trackId", "sceneId", "loop", "lengthBeats", "audioAssetId", "sourceStartFrame", "sourceFrameCount", "fadeInFrames", "fadeOutFrames", "gainDb"]),
        ("/liveLoopGrid/cells/1", &["notes"]),
        ("/liveLoopGrid/cells/2", &["drumEvents"]),
        ("/liveLoopGrid/cells/1/notes/0", &["id", "pitch", "startBeat", "durationBeats", "velocity"]),
        ("/liveLoopGrid/cells/2/drumEvents/0", &["id", "lane", "beat", "velocity"]),
        ("/midiTakeFolders/0/takes/0/controlEvents/0", &["id", "control", "beat", "value"]),
    ] {
        for key in keys {
            let mut invalid = base.clone();
            invalid.pointer_mut(path).unwrap().as_object_mut().unwrap().remove(*key).unwrap();
            json_case(cases, format!("missing {path}/{key}"), false, &invalid);
        }
        let mut invalid = base.clone();
        invalid.pointer_mut(path).unwrap()["unknown"] = json!(false);
        json_case(cases, format!("unknown key at {path}"), false, &invalid);
    }

    for (path, keys) in [
        ("/midiTakeFolders/0/takes/0", &["controlEvents"][..]),
        ("/expressionMaps/0/articulations/0", &["keyswitchPitch", "ccNumber", "ccValue", "velocityOffset", "gateRatio", "attackScale", "releaseScale"]),
        ("/liveLoopGrid/scenes/0", &["color"]),
        ("/liveLoopGrid/cells/0", &["launchQuantize"]),
        ("/liveLoopGrid/cells/1", &["controlEvents"]),
        ("/liveLoopGrid/cells/1/notes/0", &["expression", "articulationId"]),
        ("/liveLoopGrid/cells/2/drumEvents/0", &["probability"]),
        ("/midiTakeFolders/0/takes/0/notes/0/expression", &["pitchBendCents", "timbre", "pressure"]),
    ] {
        for key in keys {
            let mut invalid = base.clone();
            invalid.pointer_mut(path).unwrap()[key] = Value::Null;
            json_case(cases, format!("null {path}/{key}"), false, &invalid);
        }
    }

    for (path, key, value) in [
        ("/liveLoopGrid", "launchQueue", json!([])),
        ("/liveLoopGrid", "playingCells", json!([])),
        ("/liveLoopGrid", "armedCellId", json!("z-cell")),
        ("/liveLoopGrid", "recordingBuffer", json!([])),
        ("/liveLoopGrid", "__proto__", json!({})),
        ("/liveLoopGrid/cells/0", "constructor", json!({})),
        ("/liveLoopGrid/cells/0", "prototype", json!({})),
        ("/liveLoopGrid/cells/0", "notes", json!([])),
        ("/liveLoopGrid/cells/1", "drumEvents", json!([])),
        ("/liveLoopGrid/cells/2", "controlEvents", json!([])),
        ("/liveLoopGrid/cells/2/drumEvents/0", "stepIndex", json!(0)),
        ("/midiTakeFolders/0/takes/0", "drumEvents", json!([])),
        ("/midiTakeFolders/1/takes/0", "controlEvents", json!([])),
        ("/midiTakeFolders/1/takes/0", "notes", json!([])),
    ] {
        let mut invalid = base.clone();
        invalid.pointer_mut(path).unwrap()[key] = value;
        json_case(cases, format!("forbidden {path}/{key}"), false, &invalid);
    }

    for (old, new) in [
        (r#""id":"z-scene""#, r#""id":"discarded","\u0069d":"z-scene""#),
        (r#""schemaVersion":16"#, r#""schemaVersion":15,"schemaVersion":16"#),
        (r#""title":"R3-2 Base""#, r#""title":"Discarded","title":"R3-2 Base""#),
        (r#""2":2"#, r#""2":1,"\u0032":2"#),
        (r#""Verse""#, r#""\ud800""#),
        (r#""Verse""#, r#""\udc00""#),
        (r#""Verse""#, r#""\udc00\ud800""#),
        (r#""Verse""#, r#""bad\u0000""#),
        (r#""Verse""#, r#""bad\u007f""#),
        (r#""Verse""#, r#""bad\u0085""#),
        (r#""z-scene""#, r#""\ud800""#),
        (r#""timbre":1e-7"#, r#""timbre":1e9999"#),
    ] {
        case(cases, format!("raw {new}"), false, replace_once(text, old, new));
    }
    for token in ["-0", "-0.0", "-0e0", "-1e-999", "1e9999", "\"0\""] {
        case(cases, format!("raw zero slot {token}"), false,
            replace_once(text, r#""offsetBeats":0"#, &format!(r#""offsetBeats":{token}"#)));
    }
    for token in ["null", "\"16\"", "0", "-0", "-16", "16.5", "9007199254740992"] {
        case(cases, format!("invalid schemaVersion {token}"), false,
            replace_once(text, r#""schemaVersion":16"#, &format!(r#""schemaVersion":{token}"#)));
    }
    for (key, old) in [
        ("keyswitchPitch", "1"), ("ccNumber", "127"), ("ccValue", "0"), ("velocityOffset", "-126"),
        ("sourceStartFrame", "24000"), ("sourceFrameCount", "24000"), ("fadeInFrames", "8000"),
        ("fadeOutFrames", "16000"), ("pitch", "127"), ("velocity", "127"),
    ] {
        let old_field = format!(r#""{key}":{old}"#);
        for suffix in [".0", "e0", ".5"] {
            case(cases, format!("{key} with {suffix}"), suffix != ".5",
                replace_once(text, &old_field, &format!("{old_field}{suffix}")));
        }
    }

    for (path, good, bad) in [
        ("/midiTakeFolders/0/trackId", json!("track-inst-a"), json!("track-bus")),
        ("/midiTakeFolders/0/startBeat", json!(12), json!(12.00000001)),
        ("/midiTakeFolders/0/lengthBeats", json!(4), json!(8192.00000001)),
        ("/midiTakeFolders/0/compSegments/1/offsetBeats", json!(1), json!(1.00000001)),
        ("/midiTakeFolders/0/compSegments/1/lengthBeats", json!(2), json!(2.00000001)),
        ("/midiTakeFolders/0/compSegments/2/takeId", json!("z-take"), json!("drum-take")),
        ("/midiTakeFolders/0/compSegments/1/takeId", json!("a-take"), json!("z-take")),
        ("/midiTakeFolders/0/takes/0/notes/0/pitch", json!(0), json!(128)),
        ("/midiTakeFolders/0/takes/0/notes/0/startBeat", json!(3), json!(3.00000001)),
        ("/midiTakeFolders/0/takes/0/notes/0/durationBeats", json!(1.0 / 960.0), json!(0.001)),
        ("/midiTakeFolders/0/takes/0/notes/0/velocity", json!(1), json!(0)),
        ("/midiTakeFolders/0/takes/0/notes/0/expression/pitchBendCents", json!(4800), json!(-4800.00000001)),
        ("/midiTakeFolders/0/takes/0/notes/0/expression/timbre", json!(0), json!(1.00000001)),
        ("/midiTakeFolders/0/takes/0/notes/0/expression/pressure", json!(1), json!(-0.00000001)),
        ("/midiTakeFolders/0/takes/0/controlEvents/0/beat", json!(0), json!(4.00000001)),
        ("/midiTakeFolders/0/takes/0/controlEvents/0/control", json!("expression"), json!("volume")),
        ("/midiTakeFolders/0/takes/0/controlEvents/0/value", json!(1), json!(1.00000001)),
        ("/midiTakeFolders/0/takes/0/controlEvents/1/value", json!(1), json!(-1.00000001)),
        ("/midiTakeFolders/1/takes/0/drumEvents/0/beat", json!(0), json!(4)),
        ("/midiTakeFolders/1/takes/0/drumEvents/0/probability", json!(1), json!(1.00000001)),
        ("/midiTakeFolders/1/takes/0/drumEvents/0/lane", json!("perc"), json!("tom")),
        ("/expressionMaps/0/trackId", json!("track-inst-a"), json!("track-inst-b")),
        ("/expressionMaps/0/articulations/0/keyswitchPitch", json!(127), json!(-1)),
        ("/expressionMaps/0/articulations/0/ccNumber", json!(0), json!(128)),
        ("/expressionMaps/0/articulations/0/ccValue", json!(127), json!(128)),
        ("/expressionMaps/0/articulations/0/velocityOffset", json!(126), json!(-127)),
        ("/expressionMaps/0/articulations/0/gateRatio", json!(4), json!(0.12499999)),
        ("/expressionMaps/0/articulations/0/attackScale", json!(0.125), json!(4.00000001)),
        ("/expressionMaps/0/articulations/0/releaseScale", json!(4), json!(0.12499999)),
        ("/liveLoopGrid/defaultLaunchQuantize", json!("none"), json!("immediate")),
        ("/liveLoopGrid/scenes/0/launchQuantize", json!("bar"), json!("quarter")),
        ("/liveLoopGrid/scenes/0/color", json!("#aBcDeF00"), json!("#abcdE")),
        ("/liveLoopGrid/scenes/0/name", json!("😀".repeat(2048)), json!("😀".repeat(2048) + "x")),
        ("/liveLoopGrid/scenes/0/name", json!("x".repeat(4096)), json!("x".repeat(4097))),
        ("/liveLoopGrid/scenes/0/name", json!("x"), json!("")),
        ("/expressionMaps/0/articulations/0/shortName", json!("😀".repeat(16)), json!("x".repeat(33))),
        ("/liveLoopGrid/cells/0/sceneId", json!("a-scene"), json!("unknown-scene")),
        ("/liveLoopGrid/cells/0/trackId", json!("track-audio"), json!("track-master")),
        ("/liveLoopGrid/cells/0/launchQuantize", json!("two-bars"), json!("twoBars")),
        ("/liveLoopGrid/cells/0/lengthBeats", json!(16), json!(16.00000001)),
        ("/liveLoopGrid/cells/0/audioAssetId", json!("cell-asset"), json!("unknown-asset")),
        ("/liveLoopGrid/cells/0/sourceStartFrame", json!(24000), json!(24001)),
        ("/liveLoopGrid/cells/0/sourceFrameCount", json!(24000), json!(0)),
        ("/liveLoopGrid/cells/0/fadeInFrames", json!(8000), json!(8001)),
        ("/liveLoopGrid/cells/0/fadeOutFrames", json!(16000), json!(16001)),
        ("/liveLoopGrid/cells/0/gainDb", json!(24), json!(24.00000001)),
        ("/liveLoopGrid/cells/1/notes/0/expression", json!({"pitchBendCents": 0}), json!({})),
        ("/liveLoopGrid/cells/1/notes/0/articulationId", json!("art-z"), json!("art-b")),
        ("/liveLoopGrid/cells/2/drumEvents/0/id", json!("__proto__"), json!("snapshot-note")),
    ] {
        json_case(cases, format!("valid {path}"), true, &set(base, path, good));
        json_case(cases, format!("invalid {path}"), false, &set(base, path, bad));
    }

    for path in [
        "/tracks/0/clips/0/notes/0", "/trackVersions/0/versions/0/clips/0/notes/0",
        "/midiTakeFolders/0/takes/0/notes/0", "/liveLoopGrid/cells/1/notes/0",
    ] {
        let mut invalid = base.clone();
        invalid.pointer_mut(path).unwrap()["articulationId"] = json!("art-b");
        json_case(cases, format!("cross-track articulation in {path}"), false, &invalid);
    }
    let mut minimum_folder = base.clone();
    let folder = &mut minimum_folder["midiTakeFolders"][0];
    folder["startBeat"] = json!(0);
    folder["lengthBeats"] = json!(1.0 / 960.0);
    folder["takes"][0]["notes"] = json!([]);
    folder["takes"][0]["controlEvents"] = json!([]);
    folder["compSegments"] = json!([{
        "id": "minimum-comp", "takeId": "z-take", "offsetBeats": 0, "lengthBeats": 1.0 / 960.0
    }]);
    json_case(cases, "minimum MIDI folder and comp length", true, &minimum_folder);
    minimum_folder["midiTakeFolders"][0]["lengthBeats"] = json!(0.001);
    json_case(cases, "MIDI folder shorter than 1/960", false, &minimum_folder);

    let mut duplicate_folder = base.clone();
    let mut folder = base["midiTakeFolders"][0].clone();
    folder["id"] = json!("duplicate-window");
    folder["takes"] = json!([{"id": "window-a", "name": "A", "notes": []},
                             {"id": "window-b", "name": "B", "notes": []}]);
    folder["compSegments"] = json!([{"id": "window-comp", "takeId": "window-a", "offsetBeats": 0, "lengthBeats": 4}]);
    array_at(&mut duplicate_folder, "/midiTakeFolders").push(folder);
    json_case(cases, "duplicate MIDI folder coordinate", false, &duplicate_folder);
    duplicate_folder["midiTakeFolders"][2]["trackId"] = json!("track-inst-b");
    json_case(cases, "same MIDI folder window on another Track", true, &duplicate_folder);
    duplicate_folder["midiTakeFolders"][2]["trackId"] = json!("track-inst-a");
    duplicate_folder["midiTakeFolders"][2]["startBeat"] = json!(11);
    json_case(cases, "non-identical overlapping MIDI folders", true, &duplicate_folder);

    let mut duplicate_cell = base.clone();
    array_at(&mut duplicate_cell, "/liveLoopGrid/cells").push(json!({
        "id": "duplicate-coordinate", "trackId": "track-drum", "sceneId": "a-scene",
        "loop": false, "lengthBeats": 1, "drumEvents": []
    }));
    json_case(cases, "duplicate cell coordinate with otherwise valid payload", false, &duplicate_cell);
    duplicate_cell["liveLoopGrid"]["cells"][3]["sceneId"] = json!("z-scene");
    json_case(cases, "same Track in a second scene", true, &duplicate_cell);

    let mut frames = base.clone();
    let last_frame = 9_007_199_254_740_991u64;
    frames["audioAssets"][0]["frameCount"] = json!(last_frame);
    frames["liveLoopGrid"]["cells"][0]["sourceStartFrame"] = json!(last_frame - 24_000);
    json_case(cases, "audio range ending at the last safe frame", true, &frames);
    frames["liveLoopGrid"]["cells"][0]["sourceStartFrame"] = json!(last_frame - 23_999);
    json_case(cases, "audio range overhangs the last safe frame by one", false, &frames);

    let mut unresolved = base.clone();
    let asset = &mut unresolved["audioAssets"][0];
    *asset = json!({
        "id": asset["id"],
        "availability": "unresolved",
        "reason": "missing-reference",
    });
    for field in ["sourceStartFrame", "sourceFrameCount", "fadeInFrames", "fadeOutFrames"] {
        unresolved["liveLoopGrid"]["cells"][0][field] = json!(0);
    }
    json_case(cases, "unresolved cell with a zero window", true, &unresolved);
    for field in ["sourceStartFrame", "sourceFrameCount", "fadeInFrames", "fadeOutFrames"] {
        let mut invalid = unresolved.clone();
        invalid["liveLoopGrid"]["cells"][0][field] = json!(1);
        json_case(cases, format!("unresolved cell has nonzero {field}"), false, &invalid);
    }
}

fn capacity_cases(cases: &mut Vec<CorpusCase>, base: &Value) {
    let mut empty = expected_v16(fixture_value("r3-2/base-v14.json"));
    empty["trackVersions"] = json!([]);
    empty["modulationRoutes"] = json!([]);

    for count in [1024, 1025] {
        let mut project = empty.clone();
        project["midiTakeFolders"] = Value::Array((0..count).map(|i| {
            json!({
                "id": format!("folder-{i}"), "trackId": "track-inst-a",
                "startBeat": f64::from(i) / 128.0, "lengthBeats": 1,
                "takes": [
                    {"id": format!("take-{i}-a"), "name": "A", "notes": []},
                    {"id": format!("take-{i}-b"), "name": "B", "notes": []}
                ],
                "compSegments": [{"id": format!("segment-{i}"), "takeId": format!("take-{i}-a"), "offsetBeats": 0, "lengthBeats": 1}]
            })
        }).collect());
        json_case(cases, format!("{count} folders"), count == 1024, &project);
    }
    for count in [1, 2, 128, 129] {
        let mut project = base.clone();
        let takes = array_at(&mut project, "/midiTakeFolders/0/takes");
        takes.truncate(count);
        for i in 2..count {
            takes.push(json!({"id": format!("extra-take-{i}"), "name": "Extra", "notes": []}));
        }
        if count == 1 {
            project["midiTakeFolders"][0]["compSegments"] =
                json!([{"id": "only-comp", "takeId": "z-take", "offsetBeats": 0, "lengthBeats": 4}]);
        }
        json_case(cases, format!("{count} takes"), (2..=128).contains(&count), &project);
    }
    for count in [0, 4096, 4097] {
        let mut offset = 0.0;
        let mut project = base.clone();
        project["midiTakeFolders"][0]["startBeat"] = json!(0);
        project["midiTakeFolders"][0]["lengthBeats"] = json!(16);
        project["midiTakeFolders"][0]["compSegments"] = Value::Array((0..count).map(|i| {
            let span = if count == 4097 && i < 2 { 1.0 / 512.0 } else { 1.0 / 256.0 };
            let segment = json!({
                "id": format!("partition-{i}"), "takeId": if i % 2 == 0 { "z-take" } else { "a-take" },
                "offsetBeats": offset, "lengthBeats": span
            });
            offset += span;
            segment
        }).collect());
        json_case(cases, format!("{count} comp segments"), count == 4096, &project);
    }

    for count in [128, 129] {
        let mut project = empty.clone();
        for i in 0..count {
            let track = format!("map-track-{i}");
            add_track(&mut project, &track);
            array_at(&mut project, "/expressionMaps")
                .push(json!({"id": format!("map-{i}"), "name": "Map", "trackId": track, "articulations": []}));
        }
        json_case(cases, format!("{count} expression maps"), count == 128, &project);
        let mut project = base.clone();
        for i in 2..count {
            array_at(&mut project, "/expressionMaps/0/articulations")
                .push(json!({"id": format!("art-{i}"), "name": "Articulation", "shortName": "Art"}));
        }
        json_case(cases, format!("{count} articulations"), count == 128, &project);
    }
    let mut project = empty.clone();
    for i in 0..64 {
        array_at(&mut project, "/liveLoopGrid/scenes")
            .push(json!({"id": format!("scene-{i}"), "name": "Scene", "launchQuantize": "bar"}));
    }
    for i in 0..9 {
        add_track(&mut project, &format!("grid-track-{i}"));
    }
    for i in 0..512 {
        array_at(&mut project, "/liveLoopGrid/cells").push(
            json!({"id": format!("grid-cell-{i}"), "trackId": format!("grid-track-{}", i / 64),
                "sceneId": format!("scene-{}", i % 64), "loop": true, "lengthBeats": 1, "notes": []}),
        );
    }
    json_case(cases, "64 scenes and 512 cells", true, &project);
    let mut extra_scene = project.clone();
    array_at(&mut extra_scene, "/liveLoopGrid/scenes")
        .push(json!({"id": "extra-scene", "name": "Scene", "launchQuantize": "bar"}));
    json_case(cases, "65 scenes", false, &extra_scene);
    array_at(&mut project, "/liveLoopGrid/cells").push(json!({
        "id": "extra-cell", "trackId": "grid-track-8", "sceneId": "scene-0",
        "loop": true, "lengthBeats": 1, "notes": []
    }));
    json_case(cases, "513 cells with unique coordinates", false, &project);

    for (path, limit) in [
        ("/midiTakeFolders/0/takes/0/notes", 20_000),
        ("/midiTakeFolders/1/takes/0/drumEvents", 20_000),
        ("/liveLoopGrid/cells/1/notes", 20_000),
        ("/liveLoopGrid/cells/2/drumEvents", 20_000),
        ("/midiTakeFolders/0/takes/0/controlEvents", 1024),
        ("/liveLoopGrid/cells/1/controlEvents", 1024),
    ] {
        let (container, key) = path.rsplit_once('/').unwrap();
        let mut project = base.clone();
        let event = |i| {
            let id = format!("capacity-event-{i}");
            match key {
                "notes" => note(&id),
                "drumEvents" => json!({"id": id, "lane": "clap", "beat": 0.25, "velocity": 1}),
                "controlEvents" => json!({"id": id, "control": "modulation", "beat": 0.5, "value": 0}),
                _ => unreachable!(),
            }
        };
        project.pointer_mut(container).unwrap()[key] = Value::Array((0..limit).map(event).collect());
        json_case(cases, format!("{path} at {limit}"), true, &project);
        array_at(&mut project, path).push(event(limit));
        json_case(cases, format!("{path} at {}", limit + 1), false, &project);
    }

    for (version, limit) in [(14, 128), (15, 256), (16, 256)] {
        let mut project = match version {
            14 => fixture_value("r3-2/base-v14.json"),
            15 => fixture_value(V15),
            16 => empty.clone(),
            _ => unreachable!(),
        };
        for i in project["tracks"].as_array().unwrap().len()..limit {
            add_track(&mut project, &format!("stored-track-{i}"));
        }
        json_case(cases, format!("v{version} at {limit} stored Tracks"), true, &project);
        add_track(&mut project, "extra-stored-track");
        json_case(cases, format!("v{version} above {limit} stored Tracks"), false, &project);
    }
}

fn budget_cases(cases: &mut Vec<CorpusCase>) {
    let mut total = expected_v16(fixture_value("r3-2/base-v14.json"));
    total["trackVersions"] = json!([]);
    total["modulationRoutes"] = json!([]);
    total["liveLoopGrid"] = json!({
        "scenes": [{"id": "budget-scene", "name": "Scene", "launchQuantize": "bar"}],
        "cells": [{"id": "budget-cell", "trackId": "track-inst-a", "sceneId": "budget-scene",
            "loop": false, "lengthBeats": 4, "notes": []}],
        "defaultLaunchQuantize": "bar"
    });
    let chord = |id, start, count| json!({
        "id": id, "startBeat": start, "durationBeats": 4, "symbol": "C",
        "root": "C", "quality": "major", "notes": vec![60; count]
    });
    // 37 legacy items + scene + cell + 2 chords + 199,959 chord pitches.
    total["chordTrack"] = json!([chord("chord-z", 0, 100_000), chord("chord-a", 4, 99_959)]);
    json_case(cases, "200000 persisted items", true, &total);
    array_at(&mut total, "/liveLoopGrid/cells/0/notes").push(note("extra-persisted-note"));
    json_case(cases, "200001 persisted items with one cell note", false, &total);

    let mut resolved = expected_v16(fixture_value("r3-2/base-v14.json"));
    resolved["modulationRoutes"] = json!([]);
    resolved["tracks"][0]["clips"] = json!([]);
    resolved["tracks"][2]["clips"] = json!([]);
    let mut source = midi_clip("resolved-source");
    source["notes"] = Value::Array((0..199).map(|i| note(&format!("source-{i}"))).collect());
    let mut clips = vec![source];
    for i in 0..999 {
        let mut alias = midi_clip(&format!("resolved-alias-{i}"));
        alias["aliasOf"] = json!("resolved-source");
        clips.push(alias);
    }
    resolved["trackVersions"] = json!([{"trackId": "track-inst-a", "activeVersionId": "empty-version",
        "versions": [{"id": "inactive-version", "name": "Inactive", "clips": clips},
                     {"id": "empty-version", "name": "Empty", "clips": []}]}]);
    resolved["midiTakeFolders"] = serde_json::from_str(TAKE_FOLDERS).unwrap();
    resolved["midiTakeFolders"][0]["compSegments"] =
        json!([{"id": "resolved-comp", "takeId": "z-take", "offsetBeats": 0, "lengthBeats": 4}]);
    resolved["expressionMaps"] = serde_json::from_str(MAPS).unwrap();
    resolved["liveLoopGrid"] = total["liveLoopGrid"].clone();
    for (path, prefix, count) in [
        ("/midiTakeFolders/0/takes/0/notes", "take-a", 333),
        ("/midiTakeFolders/0/takes/1/notes", "take-b", 333),
        ("/liveLoopGrid/cells/0/notes", "loop", 333),
    ] {
        *array_at(&mut resolved, path) = (0..count).map(|i| note(&format!("{prefix}-{i}"))).collect();
    }
    // 199,000 resolved snapshot notes + 999 take/cell notes + 1 local drum hit.
    json_case(cases, "200000 resolved events", true, &resolved);
    array_at(&mut resolved, "/midiTakeFolders/0/takes/1/notes").push(note("extra-resolved-note"));
    json_case(cases, "200001 resolved events with one unselected take note", false, &resolved);
}

#[test]
fn r3_4_schema16_shared_corpus_matches_ts() {
    let fixture = Fixture::new();
    let canonical = cell_payload(&fixture.legacy(V15));
    let base: Value = serde_json::from_str(&canonical).unwrap();
    let mut cases = Vec::new();
    case(&mut cases, "canonical v16", true, canonical.clone());
    case(&mut cases, "reversed object keys", true, reverse_object_keys(&base));
    let reversed = reverse_object_keys(&base);
    assert_ne!(reversed, canonical);
    assert_eq!(serde_json::from_str::<Value>(&reversed).unwrap(), base);
    shape_and_number_cases(&mut cases, &canonical, &base);
    capacity_cases(&mut cases, &base);
    budget_cases(&mut cases);
    for (payload, version) in [(fixture.legacy(V15), 15), (canonical.clone(), 16)] {
        for pitch in ["60.0", "6e1", "-0"] {
            case(&mut cases, format!("v{version} inherited integer {pitch}"), false,
                replace_once(&payload, r#""pitch":60"#, &format!(r#""pitch":{pitch}"#)));
        }
        case(&mut cases, format!("v{version} inherited float signed zero"), true,
            replace_once(&payload, r#""pitch":60,"startBeat":0"#, r#""pitch":60,"startBeat":-0.0"#));
    }

    let mut mismatches = Vec::new();
    let mut head = None;
    for (index, case) in cases.into_iter().enumerate() {
        let payload = fixture.with_wav(&case.json);
        let input = payload.as_bytes();
        let inspection = check_project_file_json(input);
        if inspection.is_ok() != case.accept {
            mismatches.push(format!("{}: file inspection expected accept={}", case.name, case.accept));
        }
        let gateway = validate_file_bytes(FileFormat::Project, input);
        match (case.accept, gateway) {
            (true, Ok(_)) => {}
            (false, Err(error)) if serde_json::to_value(&error).unwrap() == json!({"code": "invalid-file"}) => {}
            (expected, actual) => mismatches.push(format!("{}: native file expected accept={expected}, got {actual:?}", case.name)),
        }
        let request = save_request(payload.clone(), index as u64 + 1, &format!("corpus-{index}"), head.as_ref());
        match (case.accept, fixture.repository.save(request)) {
            (true, Ok(receipt)) => {
                assert_loaded(&fixture.repository, &payload, &receipt.head_version);
                head = Some(receipt);
            }
            (false, Err(error)) if error.code == PersistenceErrorCode::InvalidProject => {}
            (false, Ok(receipt)) => {
                mismatches.push(format!("{}: repository accepted invalid project", case.name));
                head = Some(receipt);
            }
            (expected, Err(error)) => mismatches.push(format!("{}: repository expected accept={expected}, got {:?}", case.name, error.code)),
        }
    }
    let asset = wav(0);
    if validate_file_bytes(FileFormat::ProjectBundle, &bundle(&canonical, &[&asset])).is_err() {
        mismatches.push("native canonical byte comparison rejected the authored v16 JSON".to_owned());
    }
    let reversed_result = validate_file_bytes(FileFormat::ProjectBundle, &bundle(&reversed, &[&asset]));
    if reversed_result.err().map(|error| serde_json::to_value(error).unwrap())
        != Some(json!({"code": "invalid-file"}))
    {
        mismatches.push("native canonical byte comparison must reject reordered v16 JSON".to_owned());
    }
    let mut sized = fixture.legacy(V15);
    sized.extend(std::iter::repeat_n(' ', PROJECT_BYTES - sized.len()));
    assert!(validate_file_bytes(FileFormat::Project, sized.as_bytes()).is_ok());
    let mut sized = canonical;
    sized.extend(std::iter::repeat_n(' ', PROJECT_BYTES - sized.len()));
    if validate_file_bytes(FileFormat::Project, sized.as_bytes()).is_err() {
        mismatches.push("native file rejected a v16 source at the byte limit".to_owned());
    }
    sized.push(' ');
    native_error(FileFormat::Project, sized.as_bytes(), "file-too-large");
    let sample = &mismatches[..mismatches.len().min(12)];
    assert!(mismatches.is_empty(), "{} corpus mismatches\n{}", mismatches.len(), sample.join("\n"));
}

fn rich_v15() -> Value {
    let mut project = fixture_value(V15);
    let inherited = fixture_value(V14);
    project["tracks"][0]["sampler"] = inherited["tracks"][0]["sampler"].clone();
    project["tracks"][0]["sampler"]["audioAssetId"] = json!("snapshot-asset");
    project["tracks"][0]["clips"][0]["controlPoints"] =
        inherited["tracks"][0]["clips"][0]["controlPoints"].clone();
    array_at(&mut project, "/tracks/0/clips").push(inherited["tracks"][0]["clips"][1].clone());
    project["tracks"][3]["clips"] = inherited["tracks"][3]["clips"].clone();
    project["tracks"][3]["clips"][0]["audioAssetId"] = json!("snapshot-asset");
    project["trackVersions"][0]["activeVersionId"] = json!("a-empty");
    let snapshot = &mut project["trackVersions"][0]["versions"][0]["clips"][0];
    snapshot["controlPoints"] = json!([{"id": "snapshot-cc", "control": "sustain", "beat": 3, "value": 0}]);
    project
}

fn legacy_sources() -> Vec<(u64, Value, Value)> {
    let main = fixture_value("main/decoded-by-pre-change-decoder.json");
    let mut sources: Vec<_> = (1..=10).map(|version| {
        let input = fixture_value(&format!("main/project-v{version}.json"));
        (version, input, main[format!("v{version}")]["project"].clone())
    }).collect();
    for version in [1, 2, 10, 11, 12, 13] {
        let fixture_version = if version == 11 { 12 } else { version };
        let mut input = fixture_value(&format!("r3-2/migration/v{fixture_version}.json"));
        input["schemaVersion"] = json!(version);
        let mut golden = fixture_value(&format!("r3-2/migration/expected-v14-from-v{fixture_version}.json"));
        golden["trackVersions"] = json!([]);
        golden["modulationRoutes"] = json!([]);
        sources.push((version, input, golden));
    }
    let v14 = fixture_value(V14);
    let mut golden = v14.clone();
    golden["trackVersions"] = json!([]);
    golden["modulationRoutes"] = json!([]);
    sources.push((14, v14, golden));
    sources
}

#[test]
fn r3_4_migration_v15_to_v16_preserves_values_and_provenance() {
    let source = rich_v15();
    assert!(check_project_file_json(source.to_string().as_bytes()).is_ok(), "rich v15 source is valid");
    let mut sources = vec![(15, source.clone(), source.clone())];
    sources.extend(legacy_sources());
    for (version, input, golden) in sources {
        let migrated = migrate_project_for_legacy_proof(input.clone(), 16)
            .unwrap_or_else(|| panic!("valid v{version} migrates to v16"));
        assert_eq!(
            normalize_numbers(migrated.clone()), normalize_numbers(expected_v16(golden)),
            "v{version} gains only the prescribed defaults across all applicable steps"
        );
        assert_eq!(migrate_project_for_legacy_proof(migrated.clone(), 16), Some(migrated));
        for key in ["midiTakeFolders", "expressionMaps", "liveLoopGrid"] {
            for value in [json!([]), json!({}), Value::Null, json!(false)] {
                let mut invalid = input.clone();
                invalid[key] = value;
                assert!(migrate_project_for_legacy_proof(invalid, 16).is_none(), "v{version} smuggles {key}");
            }
        }
        let working_note = input["tracks"].as_array().unwrap().iter().enumerate()
            .find_map(|(track_idx, track)| {
                track["clips"].as_array()?.iter().position(|clip| {
                    clip.get("notes").and_then(Value::as_array).is_some_and(|notes| !notes.is_empty())
                }).map(|clip_idx| format!("/tracks/{track_idx}/clips/{clip_idx}/notes/0"))
            });
        if let Some(path) = working_note {
            for key in ["expression", "articulationId"] {
                let mut invalid = input.clone();
                invalid.pointer_mut(&path).unwrap()[key] = Value::Null;
                assert!(migrate_project_for_legacy_proof(invalid, 16).is_none(), "v{version} smuggles {path}/{key}");
            }
        }
    }
    for path in ["/tracks/0/clips/0/notes/0", "/trackVersions/0/versions/0/clips/0/notes/0"] {
        for key in ["expression", "articulationId"] {
            for value in [json!([]), json!({}), Value::Null, json!(false)] {
                let mut invalid = source.clone();
                invalid.pointer_mut(path).unwrap()[key] = value;
                assert!(migrate_project_for_legacy_proof(invalid, 16).is_none(), "smuggled {path}/{key}");
            }
        }
    }
    for key in ["trackVersions", "modulationRoutes", "vcaGroups", "sidechains", "trackFreezes"] {
        let mut invalid = source.clone();
        invalid.as_object_mut().unwrap().remove(key).unwrap();
        assert!(migrate_project_for_legacy_proof(invalid, 16).is_none(), "missing source field {key}");
    }
    let invalid = set(&source, "/trackVersions/0/versions/0/clips/0/notes/0/pitch", json!(128));
    assert!(migrate_project_for_legacy_proof(invalid, 16).is_none());
    assert!(migrate_project_for_legacy_proof(source.clone(), 17).is_none());

    let fixture = Fixture::new();
    let source = fixture.with_wav(&source.to_string());
    let key = format!("cts.project.{PROJECT_ID}");
    let snapshot = legacy_snapshot(&key, &source);
    fixture.repository.backup_legacy_snapshot(snapshot.clone()).expect("legacy source archives");
    let expected = expected_v16(serde_json::from_str(&source).unwrap());
    let mut authored = expected.clone();
    authored["liveLoopGrid"]["scenes"] = json!([{"id": "authored", "name": "Authored", "launchQuantize": "bar"}]);
    let mut missing = expected.clone();
    missing.as_object_mut().unwrap().remove("expressionMaps");
    let mut request = LegacyProjectImportRequestDto {
        content_checksum: snapshot.content_checksum,
        migration_version: 5,
        project_id: PROJECT_ID.to_owned(),
        source_keys: vec![key],
        project_json: None,
        branch: None,
        diagnostic: None,
    };
    for candidate in [
        set(&expected, "/tracks/0/clips/0/automationLanes/0/points/0/curve", json!(0.625)),
        set(&expected, "/liveLoopGrid/defaultLaunchQuantize", json!("beat")),
        authored,
        missing,
    ] {
        request.project_json = Some(candidate.to_string());
        assert_eq!(fixture.repository.import_legacy_project(request.clone())
            .expect_err("legacy proof rejects a changed target").code, PersistenceErrorCode::MigrationFailed);
    }
    fixture.close();
    let staged: i64 = fixture.db().query_row("SELECT count(*) FROM legacy_project_staging", [], |row| row.get(0)).unwrap();
    assert_eq!(staged, 0);
    fixture.open();
    assert_eq!(store_wav(&fixture.repository, 0), fixture.checksum);
    request.project_json = Some(expected.to_string());
    let receipt = fixture.repository.import_legacy_project(request).expect("exact migration proves provenance");
    assert_eq!(receipt.status, LegacyProjectImportStatus::Imported);
    assert_eq!(receipt.project_id, PROJECT_ID);
}

#[test]
fn r3_4_native_bundle_gate_matches_canonical_project_and_asset_set() {
    validate_file_bytes(FileFormat::ProjectBundle, BUNDLE_V10).expect("checked-in v10 Bundle");
    let manifest_len = u32::from_le_bytes(BUNDLE_V10[12..16].try_into().unwrap()) as usize;
    let source_len = u32::from_le_bytes(BUNDLE_V10[16..20].try_into().unwrap()) as usize;
    let source_end = 32 + manifest_len + source_len;
    let source = std::str::from_utf8(&BUNDLE_V10[32 + manifest_len..source_end]).unwrap();
    let payloads = [&BUNDLE_V10[source_end..source_end + 3], &BUNDLE_V10[source_end + 3..]];
    assert_eq!(bundle(source, &payloads), BUNDLE_V10);
    for version in 11..=13 {
        let source = replace_once(source, r#""schemaVersion":10,"#, &format!(
            r#""schemaVersion":{version},"swing":0,"hiHatChoke":false,"#
        ));
        validate_file_bytes(FileFormat::ProjectBundle, &bundle(&source, &payloads))
            .unwrap_or_else(|error| panic!("v{version} source projects as originally stored: {error:?}"));
    }

    let asset = wav(0);
    let checksum = sha(&asset);
    let old14 = fixture_text(V14).trim_end().replace(&"a".repeat(64), &checksum);
    validate_file_bytes(FileFormat::ProjectBundle, &bundle(&old14, &[&asset])).expect("canonical v14");
    let old15 = fixture_text(V15).trim_end().replace(&"a".repeat(64), &checksum);
    validate_file_bytes(FileFormat::ProjectBundle, &bundle(&old15, &[&asset])).expect("canonical v15");
    let sized = legacy_at_size(&old15, PROJECT_BYTES);
    assert!(project16(&sized, V16_DEFAULTS).len() > PROJECT_BYTES);
    validate_file_bytes(FileFormat::ProjectBundle, &bundle(&sized, &[&asset]))
        .expect("legacy source size is checked before adding v16 defaults");
    let v16 = cell_payload(&old15);
    let metadata = format!(r#"{{"id":"cell-asset","availability":"ready","checksumSha256":"{checksum}","originalName":"loop.wav","mediaType":"audio/wav","byteLength":96044,"sampleRate":48000,"channelCount":1,"frameCount":48000}}"#);
    let second = metadata.replace("cell-asset", "second-cell-asset").replace("loop.wav", "second.wav");
    let two_ids = replace_once(&v16, &metadata, &format!("{metadata},{second}"));
    validate_file_bytes(FileFormat::ProjectBundle, &bundle(&v16, &[&asset]))
        .expect("canonical v16 cell-only Bundle");
    validate_file_bytes(FileFormat::ProjectBundle, &bundle(&two_ids, &[&asset]))
        .expect("two asset IDs with one SHA need one descriptor and payload");

    let missing = validate_file_bytes(FileFormat::ProjectBundle, &bundle(&v16, &[]))
        .expect_err("Bundle without the descriptor and payload for its cell-only asset is invalid");
    assert_eq!(serde_json::to_value(missing).unwrap(), json!({"code": "invalid-file"}));
    let unresolved = format!(r#"{{"id":"cell-asset","availability":"unresolved","originalName":"loop.wav","mediaType":"audio/wav"}}"#);
    let unresolved = replace_once(&v16, &metadata, &unresolved).replace(
        r#""sourceStartFrame":24000,"sourceFrameCount":24000,"fadeInFrames":8000,"fadeOutFrames":16000"#,
        r#""sourceStartFrame":0,"sourceFrameCount":0,"fadeInFrames":0,"fadeOutFrames":0"#,
    );
    for project in [
        replace_once(&v16, r#","frameCount":48000"#, ""),
        unresolved,
        replace_once(&v16, r#""articulationId":"art-a""#, r#""articulationId":"art-b""#),
        replace_once(&v16, r#""loop":false,"lengthBeats":4"#, r#""lengthBeats":4,"loop":false"#),
        replace_once(&v16, r#""keyswitchPitch":1"#, r#""keyswitchPitch":1.0"#),
        replace_once(&two_ids, &format!("{metadata},{second}"), &format!("{second},{metadata}")),
        replace_once(&old15, SAVED_NOTE, &note_with(SAVED_NOTE, r#""expression":{"pressure":1}"#)),
    ] {
        native_error(FileFormat::ProjectBundle, &bundle(&project, &[&asset]), "invalid-file");
    }
    let future = replace_once(&v16, r#""schemaVersion":16"#, r#""schemaVersion":17"#);
    native_error(FileFormat::ProjectBundle, &bundle(&future, &[&asset]), "unsupported-version");
    let oversized = legacy_at_size(&old15, PROJECT_BYTES + 1);
    native_error(FileFormat::ProjectBundle, &bundle(&oversized, &[&asset]), "file-too-large");
}

fn object_with_bytes(directory: &Path, expected: &[u8]) -> Option<PathBuf> {
    for entry in fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            if let Some(found) = object_with_bytes(&path, expected) {
                return Some(found);
            }
        } else if entry.metadata().unwrap().len() == expected.len() as u64
            && fs::read(&path).unwrap() == expected
        {
            return Some(path);
        }
    }
    None
}

#[test]
fn r3_4_v16_save_draft_replay_and_reopen_keep_payload() {
    let fixture = Fixture::new();
    fixture.assert_asset(&fixture.checksum, true);
    let payload = cell_payload(&fixture.legacy(V15));
    let first = fixture.repository.save(save_request(payload.clone(), 1, "first-v16", None))
        .expect("save v16 with a cell-only WAV");
    assert_eq!((first.revision, first.bytes), (1, payload.len()));
    assert_loaded(&fixture.repository, &payload, &first.head_version);
    fixture.close();
    let first_row = generation(&fixture.db(), "first-v16");
    assert_eq!(first_row.head_version, first.head_version);
    assert_eq!(first_row.revision, Some(1));
    assert_generation_payload(&first_row, &payload);

    let revised = replace_once(&payload, r#""pitchBendCents":0"#, r#""pitchBendCents":-17.5"#);
    let before_stage = save_state(&fixture.db());
    fixture.open();
    let staged = fixture.repository.stage_crash_draft(
        draft_request(save_request(revised.clone(), 2, "draft-v16", Some(&first))),
    ).expect("stage a changed v16 payload");
    assert_eq!((staged.revision, staged.bytes), (2, revised.len()));
    fixture.close();
    let after_stage = save_state(&fixture.db());
    assert_eq!(after_stage.head, before_stage.head);
    assert_eq!(after_stage.generations, before_stage.generations);
    assert_eq!(after_stage.drafts, before_stage.drafts + 1);
    let (bytes, checksum, length, format, _) = stored_draft(&fixture.db(), "draft-v16");
    assert_eq!((bytes, checksum, length, format),
        (revised.as_bytes().to_vec(), crc(revised.as_bytes()), revised.len() as i64, 1));

    fixture.open();
    let loaded = fixture.repository.load(PROJECT_ID.to_owned()).unwrap().unwrap();
    assert_eq!(loaded.recovery_reason, Some(ProjectRecoveryReason::InterruptedSave));
    assert_eq!(loaded.project_json, revised);
    let reopened: Value = serde_json::from_str(&loaded.project_json).unwrap();
    assert_eq!(reopened["tracks"][0]["clips"][0]["notes"][0]["expression"], json!({"pitchBendCents": -17.5}));
    assert_eq!(reopened["trackVersions"][0]["versions"][0]["clips"][0]["notes"][0]["articulationId"], "art-a");
    assert_eq!(reopened["midiTakeFolders"][0]["takes"][0]["notes"][0]["articulationId"], "art-z");
    assert_eq!(reopened["liveLoopGrid"]["cells"][1]["notes"][0]["expression"], json!({"pressure": 1}));
    fixture.close();
    let replay = generation(&fixture.db(), "draft-v16");
    assert_eq!(replay.revision, Some(2));
    assert_eq!(replay.parent_head_version.as_deref(), Some(first.head_version.as_str()));
    assert_eq!(replay.predecessor_write_id.as_deref(), Some("first-v16"));
    assert_eq!(loaded.head_version.as_deref(), Some(replay.head_version.as_str()));
    assert_generation_payload(&replay, &revised);
    let before_failure = save_state(&fixture.db());
    assert_eq!((before_failure.generations, before_failure.drafts), (2, 0));

    let original = wav(0);
    let object = object_with_bytes(fixture.path.parent().unwrap(), &original)
        .expect("stored cell-only WAV object exists");
    let missing = revised.replace(&fixture.checksum, &sha(&wav(8)));
    assert_ne!(missing, revised);
    let candidates = [
        (replace_once(&revised, r#""sourceFrameCount":24000"#, r#""sourceFrameCount":24001"#),
            PersistenceErrorCode::InvalidProject, false),
        (replace_once(&revised, r#""audioAssetId":"cell-asset""#, r#""audioAssetId":"missing""#),
            PersistenceErrorCode::InvalidProject, false),
        (missing, PersistenceErrorCode::CorruptData, false),
        (revised.clone(), PersistenceErrorCode::CorruptData, true),
    ];
    for (invalid, code, corrupt) in candidates {
        fixture.open();
        if corrupt {
            fs::write(&object, wav(9)).unwrap();
        }
        let request = SaveRequestDto {
            expected_head: ExpectedHeadDto::Match { version: replay.head_version.clone() },
            predecessor_write_id: Some("draft-v16".to_owned()),
            ..save_request(invalid, 3, "rejected-v16", None)
        };
        assert_eq!(fixture.repository.save(request.clone()).expect_err("bad save").code, code);
        assert_eq!(fixture.repository.stage_crash_draft(draft_request(request)).expect_err("bad draft").code, code);
        if corrupt {
            fs::write(&object, &original).unwrap();
        }
        fixture.close();
        let db = fixture.db();
        assert_eq!(save_state(&db), before_failure);
        assert_eq!(generation(&db, "first-v16"), first_row);
        assert_eq!(generation(&db, "draft-v16"), replay);
    }
    fixture.open();
    assert_loaded(&fixture.repository, &revised, &replay.head_version);
    fixture.assert_asset(&fixture.checksum, true);
}

fn stage_branch(fixture: &Fixture, payload: String, write_id: &str, head: &SaveReceiptDto) {
    let mut draft = draft_request(save_request(payload, 1, write_id, Some(head)));
    draft.activation_id = "r3-4-branch-activation".to_owned();
    draft.predecessor_write_id = None;
    fixture.repository.stage_crash_draft(draft).expect("branch candidate stages");
}

#[test]
fn r3_4_v15_generations_and_branches_coexist_with_v16() {
    let fixture = Fixture::new();
    let v15 = fixture.legacy(V15);
    let first = fixture.repository.save(save_request(v15.clone(), 1, "old-v15", None))
        .expect("v15 head saves");
    let branch_payload = replace_once(&v15, "R3-2 Base", "Retained v15 branch");
    stage_branch(&fixture, branch_payload.clone(), "branch-v15", &first);
    let latest = fixture.repository.save(save_request(v15.clone(), 2, "head-v15", Some(&first)))
        .expect("v15 primary save advances past the branch base");
    fixture.close();
    let staged = stored_draft(&fixture.db(), "branch-v15");
    assert_eq!((staged.0.as_slice(), staged.1, staged.2, staged.3),
        (branch_payload.as_bytes(), crc(branch_payload.as_bytes()), branch_payload.len() as i64, 1));
    fixture.open();
    fixture.close();

    let old = generation(&fixture.db(), "old-v15");
    let head = generation(&fixture.db(), "head-v15");
    let branch = generation(&fixture.db(), "branch-v15");
    assert_generation_payload(&old, &v15);
    assert_generation_payload(&head, &v15);
    assert_generation_payload(&branch, &branch_payload);
    let branch_id = format!("sqlite-generation:{}", branch.seq);
    let before = save_state(&fixture.db());
    fixture.open();
    assert_loaded(&fixture.repository, &v15, &latest.head_version);
    let loaded_branch = fixture.repository.load_branch(PROJECT_ID.to_owned(), branch_id.clone())
        .expect("v15 branch loads").expect("v15 branch exists");
    assert_eq!(loaded_branch.source, ProjectBranchSource::InterruptedSave);
    assert_eq!(loaded_branch.project_json, branch_payload);
    fixture.close();
    assert_eq!(save_state(&fixture.db()), before);
    assert_eq!(generation(&fixture.db(), "old-v15"), old);
    assert_eq!(generation(&fixture.db(), "head-v15"), head);
    assert_eq!(generation(&fixture.db(), "branch-v15"), branch);

    let current = project16(&v15, V16_DEFAULTS);
    fixture.open();
    let next = fixture.repository.save(save_request(current.clone(), 3, "head-v16", Some(&latest)))
        .expect("v16 save follows retained v15 generations");
    fixture.reopen();
    assert_loaded(&fixture.repository, &current, &next.head_version);
    assert_eq!(fixture.repository.load_branch(PROJECT_ID.to_owned(), branch_id).unwrap().unwrap(), loaded_branch);
    fixture.close();
    let db = fixture.db();
    let new = generation(&db, "head-v16");
    assert_generation_payload(&new, &current);
    assert_eq!(new.parent_head_version.as_deref(), Some(latest.head_version.as_str()));
    assert_eq!(new.revision, Some(3));
    assert_eq!(generation(&db, "old-v15"), old);
    assert_eq!(generation(&db, "head-v15"), head);
    assert_eq!(generation(&db, "branch-v15"), branch);
    for retained in [&v15, &branch_payload] {
        assert!(check_project_file_json(retained.as_bytes()).is_ok());
    }
    let sqlite_version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
    assert_eq!(sqlite_version, 2);
    assert_eq!(LEGACY_MIGRATION_VERSION, 5);
}

#[test]
fn r3_4_future_generation_and_draft_block_recovery_and_gc() {
    let generation_case = Fixture::new();
    let v15 = generation_case.legacy(V15);
    let v16 = cell_payload(&v15);
    let future = replace_once(&v16, r#""schemaVersion":16"#, r#""schemaVersion":17"#);
    let first = generation_case.repository.save(save_request(v15.clone(), 1, "safe-v15", None)).unwrap();
    let future_head = generation_case.repository
        .save(save_request(v15.clone(), 2, "future-generation", Some(&first))).unwrap();
    let orphan = store_wav(&generation_case.repository, 1);
    generation_case.close();
    replace_generation_payload(&generation_case.db(), "future-generation", &future);
    let future_row = generation(&generation_case.db(), "future-generation");
    assert_eq!(future_row.head_version, future_head.head_version);
    let before = save_state(&generation_case.db());
    generation_case.open();
    assert_eq!(generation_case.repository.load(PROJECT_ID.to_owned())
        .expect_err("future head blocks fallback to v15").code, PersistenceErrorCode::UnsupportedVersion);
    generation_case.assert_asset(&generation_case.checksum, true);
    generation_case.assert_asset(&orphan, true);
    generation_case.close();
    assert_eq!(save_state(&generation_case.db()), before);
    assert_eq!(generation(&generation_case.db(), "future-generation"), future_row);
    assert_generation_payload(&generation(&generation_case.db(), "safe-v15"), &v15);

    let draft_case = Fixture::new();
    let first = draft_case.repository.save(save_request(v15.clone(), 1, "safe-v15", None)).unwrap();
    draft_case.repository.stage_crash_draft(
        draft_request(save_request(v15.clone(), 2, "future-draft", Some(&first))),
    ).unwrap();
    let orphan = store_wav(&draft_case.repository, 2);
    draft_case.close();
    replace_draft_payload(&draft_case.db(), "future-draft", &future);
    let stored = stored_draft(&draft_case.db(), "future-draft");
    let before = save_state(&draft_case.db());
    assert_eq!(draft_case.repository.initialize().expect_err("future draft blocks replay").code,
        PersistenceErrorCode::UnsupportedVersion);
    assert_eq!(stored_draft(&draft_case.db(), "future-draft"), stored);
    assert_eq!(save_state(&draft_case.db()), before);
    assert_generation_payload(&generation(&draft_case.db(), "safe-v15"), &v15);
    draft_case.assert_asset(&draft_case.checksum, true);
    draft_case.assert_asset(&orphan, true);

    // The v17 rejection alone would pass in a v15 client.
    assert!(matches!(check_project_file_json(future.as_bytes()), Err(ProjectFileIssue::InvalidProject)));
    native_error(FileFormat::Project, future.as_bytes(), "invalid-file");
    assert!(check_project_file_json(v16.as_bytes()).is_ok(), "v16 is current and passes native inspection");
    validate_file_bytes(FileFormat::Project, v16.as_bytes()).expect("native picker accepts v16");
}

fn asset_free_v15() -> String {
    let mut value = fixture_value(V15);
    value["audioAssets"] = json!([]);
    value["trackVersions"][1]["versions"][0]["clips"] = json!([]);
    value.to_string()
}

fn remove(fixture: &Fixture, delete_id: &str, head: String) {
    fixture.repository.remove(RemoveRequestDto {
        project_id: PROJECT_ID.to_owned(),
        delete_id: delete_id.to_owned(),
        expected_head: ExpectedHeadDto::Match { version: head },
    }).expect("project is deleted");
}

#[test]
fn r3_4_gc_keeps_cell_only_checksums_until_evidence_expires() {
    let fixture = Fixture::new();
    let v16 = cell_payload(&fixture.legacy(V15));
    let project: Value = serde_json::from_str(&v16).unwrap();
    assert!(project["tracks"].as_array().unwrap().iter().all(|track| {
        track.get("sampler").is_none()
            && track["clips"].as_array().unwrap().iter().all(|clip| clip.get("audioAssetId").is_none())
    }));
    assert!(project["trackVersions"].as_array().unwrap().iter()
        .flat_map(|set| set["versions"].as_array().unwrap())
        .flat_map(|version| version["clips"].as_array().unwrap())
        .all(|clip| clip.get("audioAssetId").is_none()));
    assert_eq!(project["audioTakeFolders"], json!([]));
    assert_eq!(project["liveLoopGrid"]["cells"][0]["audioAssetId"], "cell-asset");
    assert_eq!(project["audioAssets"][0]["checksumSha256"], fixture.checksum);
    let empty = asset_free_v15();

    let first = fixture.repository.save(save_request(v16.clone(), 1, "cell-generation", None))
        .expect("save retained evidence for a cell-only WAV");
    let second = v16.replace(r#""cell-asset""#, r#""cell-asset-second-id""#);
    assert_ne!(second, v16);
    let mut head = fixture.repository.save(save_request(second, 2, "same-sha-second-id", Some(&first)))
        .expect("a second asset ID refers to the same binary object");
    let orphan = store_wav(&fixture.repository, 1);
    for revision in 3..=4 {
        head = fixture.repository.save(save_request(empty.clone(), revision, &format!("empty-{revision}"), Some(&head))).unwrap();
        fixture.reopen();
        fixture.assert_asset(&fixture.checksum, true);
        fixture.assert_asset(&orphan, false);
    }
    fixture.close();
    assert!(read_generation_by_operation(&fixture.db(), PROJECT_ID, GenerationKind::Save, "cell-generation")
        .unwrap().is_none(), "first protecting generation has expired");
    assert!(read_generation_by_operation(&fixture.db(), PROJECT_ID, GenerationKind::Save, "same-sha-second-id")
        .unwrap().is_some(), "second ID still protects the same checksum");
    fixture.open();
    fixture.repository.save(save_request(empty.clone(), 5, "empty-5", Some(&head))).unwrap();
    fixture.reopen();
    fixture.assert_asset(&fixture.checksum, false);

    let branch_case = Fixture::new();
    let head = branch_case.repository.save(save_request(empty.clone(), 1, "base", None)).unwrap();
    stage_branch(&branch_case, v16.clone(), "cell-branch", &head);
    let head = branch_case.repository.save(save_request(empty.clone(), 2, "advanced", Some(&head))).unwrap();
    let orphan = store_wav(&branch_case.repository, 1);
    branch_case.reopen();
    branch_case.close();
    let branch = generation(&branch_case.db(), "cell-branch");
    assert_eq!(branch.branch_source.as_deref(), Some("interrupted-save"));
    assert_generation_payload(&branch, &v16);
    branch_case.open();
    assert_loaded(&branch_case.repository, &empty, &head.head_version);
    branch_case.assert_asset(&branch_case.checksum, true);
    branch_case.assert_asset(&orphan, false);
    remove(&branch_case, "expire-branch", head.head_version);
    branch_case.reopen();
    branch_case.assert_asset(&branch_case.checksum, false);

    let draft_case = Fixture::new();
    let head = draft_case.repository.save(save_request(empty.clone(), 1, "base", None)).unwrap();
    draft_case.repository.stage_crash_draft(
        draft_request(save_request(v16.clone(), 2, "cell-draft", Some(&head))),
    ).expect("the draft alone refers to the cell asset");
    let orphan = store_wav(&draft_case.repository, 1);
    draft_case.close();
    let db = draft_case.db();
    let (draft, draft_crc, length, format, _) = stored_draft(&db, "cell-draft");
    assert_eq!((draft.as_slice(), draft_crc, length, format),
        (v16.as_bytes(), crc(v16.as_bytes()), v16.len() as i64, 1));
    let before = save_state(&db);
    assert_eq!((before.generations, before.drafts), (1, 1));
    let mut checksums = HashSet::new();
    assert!(collect_project_audio_checksums(&draft, &mut checksums).is_some());
    assert_eq!(checksums, HashSet::from([draft_case.checksum.clone()]));
    drop(db);
    draft_case.open();
    draft_case.assert_asset(&draft_case.checksum, true);
    draft_case.assert_asset(&orphan, false);
    draft_case.close();
    assert_eq!(save_state(&draft_case.db()).drafts, 0);
    let replay = generation(&draft_case.db(), "cell-draft");
    draft_case.open();
    remove(&draft_case, "expire-draft", replay.head_version);
    draft_case.reopen();
    draft_case.assert_asset(&draft_case.checksum, true);
    draft_case.close();
    // Expire the retained replay generation while preserving the tombstone.
    assert_eq!(draft_case.db().execute(
        "DELETE FROM project_generations WHERE project_id = ?1 AND operation_id = 'cell-draft'",
        [PROJECT_ID],
    ).unwrap(), 1);
    draft_case.open();
    draft_case.assert_asset(&draft_case.checksum, false);

    let v15_smuggling = set(&fixture_value(V15), "/trackVersions/0/activeVersionId", json!("a-empty"));
    let mut v15_smuggling = v15_smuggling;
    v15_smuggling["trackVersions"][0]["versions"][0]["clips"][0]["notes"][0]["expression"] = json!({"pressure": 0});
    for (name, invalid) in [
        ("bad cell reference", replace_once(&v16, r#""audioAssetId":"cell-asset""#, r#""audioAssetId":"missing-cell-asset""#)),
        ("cross-track articulation", replace_once(&v16, r#""articulationId":"art-a""#, r#""articulationId":"art-b""#)),
        ("v15 snapshot smuggling", fixture.with_wav(&v15_smuggling.to_string())),
    ] {
        let invalid_case = Fixture::new();
        invalid_case.repository.save(save_request(empty.clone(), 1, "injected", None)).unwrap();
        let orphan = store_wav(&invalid_case.repository, 1);
        invalid_case.close();
        replace_generation_payload(&invalid_case.db(), "injected", &invalid);
        let evidence = generation(&invalid_case.db(), "injected");
        invalid_case.open();
        invalid_case.assert_asset(&invalid_case.checksum, true);
        invalid_case.assert_asset(&orphan, true);
        invalid_case.close();
        assert_eq!(generation(&invalid_case.db(), "injected"), evidence, "{name}");
    }
}

