//! R3-3 schema v15 independent acceptance tests for the approved S7 specification.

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
const ACTIVATION: &str = "r3-3-activation";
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

fn rich_v14_text() -> String {
    fixture_text(V14)
}

fn crc(bytes: &[u8]) -> String {
    format!("crc32:{:08x}", crc32fast::hash(bytes))
}

fn record_crc(record: &impl Serialize) -> String {
    crc(&serde_json::to_vec(record).expect("record serializes"))
}

/// 48 kHz, mono, 16-bit PCM, with a distinct first sample for each test object.
fn store_wav(repository: &NativeRepository, first_sample: u8) -> String {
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
    let checksum = format!("{:x}", Sha256::digest(&bytes));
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

    fn payload(&self, relative: &str) -> String {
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

fn assert_loaded(repository: &NativeRepository, payload: &str, head: &str) {
    let loaded = repository
        .load(PROJECT_ID.to_owned())
        .expect("project loads")
        .expect("project exists");
    assert_eq!(
        serde_json::from_str::<Value>(&loaded.project_json).unwrap(),
        serde_json::from_str::<Value>(payload).unwrap()
    );
    assert_eq!(loaded.head_version.as_deref(), Some(head));
}

fn assert_file_rejected(payload: &str, code: &str) {
    let error = validate_file_bytes(FileFormat::Project, payload.as_bytes())
        .expect_err("native project file is rejected");
    assert_eq!(
        serde_json::to_value(error).unwrap(),
        json!({ "code": code })
    );
}

fn expected_v15(mut legacy: Value) -> Value {
    legacy["schemaVersion"] = json!(15);
    legacy["trackVersions"] = json!([]);
    legacy["modulationRoutes"] = json!([]);
    legacy
}

#[derive(serde::Deserialize)]
struct CorpusCase {
    name: String,
    accept: bool,
    json: String,
}

fn add_case(cases: &mut Vec<CorpusCase>, name: &str, accept: bool, project: &Value) {
    cases.push(CorpusCase {
        name: name.to_owned(),
        accept,
        json: project.to_string(),
    });
}

fn array_at<'a>(project: &'a mut Value, path: &str) -> &'a mut Vec<Value> {
    project.pointer_mut(path).unwrap().as_array_mut().unwrap()
}

fn midi_clip(id: &str) -> Value {
    json!({
        "id": id, "trackId": "track-inst-a", "type": "midi", "startBeat": 0,
        "lengthBeats": 4, "loop": false, "notes": []
    })
}

fn saved_version(id: &str, clips: Vec<Value>) -> Value {
    json!({ "id": id, "name": id, "clips": clips })
}

fn version_set(track_id: &str, version: Value) -> Value {
    json!({ "trackId": track_id, "activeVersionId": version["id"], "versions": [version] })
}

fn note(id: &str) -> Value {
    json!({ "id": id, "pitch": 60, "startBeat": 0, "durationBeats": 1, "velocity": 100 })
}

fn route(id: &str) -> Value {
    json!({
        "id": id,
        "source": {
            "type": "lfo", "waveform": "sine", "rateHz": 1, "depth": 0.5,
            "bipolar": true, "phase": 1, "enabled": true
        },
        "target": { "type": "track-volume", "trackId": "track-inst-a" }
    })
}

fn point(id: &str, beat: f64) -> Value {
    json!({ "id": id, "beat": beat, "value": 1, "interpolation": "linear" })
}

fn region(id: &str, track_id: &str) -> Value {
    json!({
        "id": id, "bypassed": false,
        "target": { "type": "track-volume", "trackId": track_id },
        "points": [point(&format!("{id}-point"), 0.0)]
    })
}

fn array_limits(cases: &mut Vec<CorpusCase>, base: &Value) {
    let mut project = base.clone();
    let track = project["tracks"][1].clone();
    for index in 0..129 {
        let track_id = format!("eligible-{index}");
        let mut track = track.clone();
        track["id"] = json!(track_id);
        array_at(&mut project, "/tracks").push(track);
        array_at(&mut project, "/audioRouting/outputs")
            .push(json!({ "sourceTrackId": track_id, "destination": { "type": "master" } }));
        let version = saved_version(&format!("empty-{index}"), vec![]);
        array_at(&mut project, "/trackVersions").push(version_set(&track_id, version));
        if index == 127 {
            add_case(cases, "128 Track Version sets", true, &project);
        }
    }
    add_case(cases, "129 Track Version sets", false, &project);

    let mut project = base.clone();
    let clips = (0..1024)
        .map(|i| midi_clip(&format!("snapshot-{i}")))
        .collect();
    let mut set = version_set("track-inst-a", saved_version("snapshot", clips));
    for index in 1..16 {
        array_at(&mut set, "/versions").push(saved_version(&format!("version-{index}"), vec![]));
    }
    project["trackVersions"] = json!([set]);
    add_case(cases, "16 versions and 1024 snapshot clips", true, &project);
    let mut overflow = project.clone();
    array_at(&mut overflow, "/trackVersions/0/versions")
        .push(saved_version("extra-version", vec![]));
    add_case(cases, "17 versions", false, &overflow);
    array_at(&mut project, "/trackVersions/0/versions/0/clips").push(midi_clip("extra-snapshot"));
    add_case(cases, "1025 snapshot clips", false, &project);

    let mut project = base.clone();
    project["modulationRoutes"] =
        Value::Array((0..256).map(|i| route(&format!("route-{i}"))).collect());
    add_case(cases, "256 routes with a shared target", true, &project);
    array_at(&mut project, "/modulationRoutes").push(route("extra-route"));
    add_case(cases, "257 routes", false, &project);

    let mut project = base.clone();
    let mut lane = region("dense-lane", "track-inst-a");
    lane["points"] = Value::Array(
        (0..1024)
            .map(|i| point(&format!("dense-{i}"), f64::from(i) / 1024.0))
            .collect(),
    );
    project["tracks"][0]["clips"][0]["automationLanes"] = json!([lane]);
    add_case(cases, "1024 region points", true, &project);
    array_at(&mut project, "/tracks/0/clips/0/automationLanes/0/points")
        .push(point("extra-point", 1.0));
    add_case(cases, "1025 region points", false, &project);

    let mut project = base.clone();
    let mut lanes = Vec::new();
    for index in 0..22 {
        let effect_id = format!("lane-delay-{index}");
        array_at(&mut project, "/tracks/0/effects").push(json!({
            "id": effect_id, "type": "delay", "enabled": false,
            "params": { "delayTime": 0.25, "feedback": 0.2, "mix": 0.5 }
        }));
        for param in ["delayTime", "feedback", "mix"] {
            lanes.push(json!({
                "id": format!("{effect_id}-{param}"), "bypassed": true, "points": [],
                "target": {
                    "type": "track-insert-param", "trackId": "track-inst-a",
                    "effectId": effect_id, "param": param
                }
            }));
        }
    }
    project["tracks"][0]["clips"][0]["automationLanes"] = json!(lanes[..64]);
    add_case(cases, "64 region lanes", true, &project);
    project["tracks"][0]["clips"][0]["automationLanes"] = json!(lanes[..65]);
    add_case(cases, "65 region lanes", false, &project);
}

fn budget_limits(cases: &mut Vec<CorpusCase>, base: &Value) {
    let mut total = base.clone();
    let mut snapshot = midi_clip("budget-snapshot");
    snapshot["automationLanes"] = json!([region("budget-region", "track-inst-a")]);
    total["trackVersions"] = json!([version_set(
        "track-inst-a",
        saved_version("budget-version", vec![snapshot]),
    )]);
    total["modulationRoutes"] = json!([route("budget-route")]);
    let chord = |id: &str, start: u32, notes: usize| {
        json!({
            "id": id, "startBeat": start, "durationBeats": 4, "symbol": "C",
            "root": "C", "quality": "major", "notes": vec![60; notes]
        })
    };
    // The base has 37 counted items, and the version, region, route and two chords add 8.
    total["chordTrack"] = json!([
        chord("budget-chord-z", 0, 100_000),
        chord("budget-chord-a", 4, 99_955)
    ]);
    add_case(cases, "200000 total items", true, &total);
    let mut extra_chord_note = total.clone();
    array_at(&mut extra_chord_note, "/chordTrack/1/notes").push(json!(60));
    add_case(
        cases,
        "200001 total items via chord note",
        false,
        &extra_chord_note,
    );
    let mut extra_region_point = total.clone();
    array_at(
        &mut extra_region_point,
        "/trackVersions/0/versions/0/clips/0/automationLanes/0/points",
    )
    .push(point("one-extra-point", 1.0));
    add_case(
        cases,
        "200001 total items via region point",
        false,
        &extra_region_point,
    );
    array_at(&mut total, "/modulationRoutes").push(route("one-extra-route"));
    add_case(cases, "200001 total items via route", false, &total);

    for (kind, track_id) in [("midi", "track-inst-a"), ("drum", "track-drum")] {
        let mut project = base.clone();
        project["tracks"][0]["clips"] = json!([]);
        project["tracks"][2]["clips"] = json!([]);
        let mut source = midi_clip("saved-source");
        if kind == "midi" {
            source["notes"] =
                Value::Array((0..200).map(|i| note(&format!("saved-note-{i}"))).collect());
        } else {
            source.as_object_mut().unwrap().remove("notes");
            source["trackId"] = json!(track_id);
            source["type"] = json!("drum");
            source["stepsPerBar"] = json!(16);
            source["drumEvents"] = Value::Array((0..200).map(|i| json!({
                "id": format!("saved-hit-{i}"), "lane": "kick", "stepIndex": i % 16, "velocity": 100
            })).collect());
        }
        let mut clips = vec![source];
        clips.extend((0..999).map(|i| {
            json!({
                "id": format!("saved-alias-{i}"), "trackId": track_id, "type": kind,
                "startBeat": 0, "lengthBeats": 4, "loop": false, "aliasOf": "saved-source"
            })
        }));
        let mut set = version_set(track_id, saved_version("dense-version", clips));
        array_at(&mut set, "/versions").push(saved_version("empty-version", vec![]));
        project["trackVersions"] = json!([set]);
        add_case(
            cases,
            &format!("200000 resolved {kind} items"),
            true,
            &project,
        );
        for clip in array_at(&mut project, "/trackVersions/0/versions/0/clips") {
            clip["loop"] = json!(true);
        }
        project["trackVersions"][0]["versions"][0]["clips"][0]["automationLanes"] =
            json!([region("stored-region", track_id)]);
        for active in ["dense-version", "empty-version"] {
            project["trackVersions"][0]["activeVersionId"] = json!(active);
            add_case(
                cases,
                &format!("200000 resolved {kind}, {active} active"),
                true,
                &project,
            );
            let mut overflow = project.clone();
            let mut work = midi_clip("new-work");
            work["notes"] = json!([note("one-work-note")]);
            overflow["tracks"][0]["clips"] = json!([work]);
            add_case(
                cases,
                &format!("200001 resolved {kind}, {active} active"),
                false,
                &overflow,
            );
        }
    }
}

#[test]
fn r3_3_schema15_shared_corpus_matches_ts() {
    #[derive(serde::Deserialize)]
    struct Corpus {
        cases: Vec<CorpusCase>,
    }

    let mut cases = serde_json::from_str::<Corpus>(&fixture_text("r3-3/shared-corpus.json"))
        .expect("shared corpus parses")
        .cases;
    let base = expected_v15(fixture_value("r3-2/base-v14.json"));
    array_limits(&mut cases, &base);
    budget_limits(&mut cases, &base);

    let snapshot = fixture_text(V15);
    for (name, valid_token, invalid_token) in [
        ("non-finite rate", r#""rateHz":1,"#, r#""rateHz":1e999,"#),
        (
            "fractional CC lexeme",
            r#""ccNumber":1,"#,
            r#""ccNumber":1.0,"#,
        ),
        (
            "exponent CC lexeme",
            r#""ccNumber":1,"#,
            r#""ccNumber":1e0,"#,
        ),
        (
            "negative zero CC lexeme",
            r#""ccNumber":1,"#,
            r#""ccNumber":-0,"#,
        ),
    ] {
        assert!(
            snapshot.contains(valid_token),
            "{name}: source token exists"
        );
        cases.push(CorpusCase {
            name: name.to_owned(),
            accept: false,
            json: snapshot.replacen(valid_token, invalid_token, 1),
        });
    }

    for (version, payload) in [
        (10, fixture_text("r3-2/migration/v10.json")),
        (
            11,
            fixture_text("r3-2/migration/v12.json").replacen(
                r#""schemaVersion":12"#,
                r#""schemaVersion":11"#,
                1,
            ),
        ),
        (12, fixture_text("r3-2/migration/v12.json")),
        (13, fixture_text("r3-2/migration/v13.json")),
        (14, rich_v14_text()),
    ] {
        let project: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(project["schemaVersion"], version);
        assert!(
            validate_file_bytes(FileFormat::Project, payload.as_bytes()).is_ok(),
            "v{version} file"
        );
    }
    let mut oversized = rich_v14_text().into_bytes();
    oversized.resize(16_777_216, b' ');
    assert!(validate_file_bytes(FileFormat::Project, &oversized).is_ok());
    oversized.push(b' ');
    assert_file_rejected(std::str::from_utf8(&oversized).unwrap(), "file-too-large");

    let fixture = Fixture::new();
    let mut previous = None;
    let mut mismatches = Vec::new();
    for (index, case) in cases.into_iter().enumerate() {
        let bytes = case.json.as_bytes();
        let file_result = validate_file_bytes(FileFormat::Project, bytes);
        let file_matches = if case.accept {
            file_result.is_ok()
        } else {
            file_result
                .err()
                .map(|error| serde_json::to_value(error).unwrap())
                == Some(json!({ "code": "invalid-file" }))
        };
        if !file_matches {
            mismatches.push(format!(
                "{}: native file expected accept={}",
                case.name, case.accept
            ));
        }
        let payload = case.json.replace(&"a".repeat(64), &fixture.checksum);
        let write_id = format!("corpus-{index}");
        let request = save_request(
            payload.clone(),
            index as u64 + 1,
            &write_id,
            previous.as_ref(),
        );
        match (case.accept, fixture.repository.save(request)) {
            (true, Ok(receipt)) => {
                assert_loaded(&fixture.repository, &payload, &receipt.head_version);
                previous = Some(receipt);
            }
            (false, Err(error)) if error.code == PersistenceErrorCode::InvalidProject => {}
            (false, Ok(receipt)) => {
                mismatches.push(format!("{}: repository accepted invalid input", case.name));
                previous = Some(receipt);
            }
            (expected, Err(error)) => {
                mismatches.push(format!(
                    "{}: repository expected accept={expected}, got {:?}",
                    case.name, error.code
                ));
            }
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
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

#[test]
fn r3_3_migration_v14_to_v15_preserves_values_and_provenance() {
    let source = rich_v14_text();
    assert!(validate_file_bytes(FileFormat::Project, source.as_bytes()).is_ok());
    let v14: Value = serde_json::from_str(&source).unwrap();
    let migrated =
        migrate_project_for_legacy_proof(v14.clone(), 15).expect("nonempty v14 migrates to v15");
    assert_eq!(migrated, expected_v15(v14.clone()));

    for version in [1, 2, 10, 12, 13] {
        let input = fixture_value(&format!("r3-2/migration/v{version}.json"));
        let golden = fixture_value(&format!("r3-2/migration/expected-v14-from-v{version}.json"));
        let migrated = migrate_project_for_legacy_proof(input, 15)
            .unwrap_or_else(|| panic!("v{version} migrates to v15"));
        assert_eq!(
            normalize_numbers(migrated),
            normalize_numbers(expected_v15(golden)),
            "v{version}"
        );
    }

    for (path, key) in [
        ("", "trackVersions"),
        ("", "modulationRoutes"),
        ("/tracks/0/clips/0", "automationLanes"),
    ] {
        for value in [json!([]), Value::Null, json!(false)] {
            let mut invalid = v14.clone();
            invalid.pointer_mut(path).unwrap()[key] = value;
            assert!(
                migrate_project_for_legacy_proof(invalid, 15).is_none(),
                "v14 smuggled {key}"
            );
        }
    }
    let mut missing = v14.clone();
    missing.as_object_mut().unwrap().remove("vcaGroups");
    assert!(
        migrate_project_for_legacy_proof(missing, 15).is_none(),
        "missing v14 mixer field"
    );
    let mut bad_target = v14.clone();
    bad_target["automationLanes"][0]["target"]["trackId"] = json!("missing-track");
    assert!(
        migrate_project_for_legacy_proof(bad_target, 15).is_none(),
        "dangling v14 target"
    );
    assert!(
        migrate_project_for_legacy_proof(v14, 16).is_none(),
        "unsupported migration target"
    );

    let fixture = Fixture::new();
    let source = fixture.with_wav(&source);
    let source_key = format!("cts.project.{PROJECT_ID}");
    let snapshot = legacy_snapshot(&source_key, &source);
    fixture
        .repository
        .backup_legacy_snapshot(snapshot.clone())
        .expect("v14 evidence archives");
    let expected = expected_v15(serde_json::from_str(&source).unwrap());
    let mut mismatched = expected.clone();
    mismatched["automationLanes"][0]["points"][0]["curve"] = json!(0.625);
    let mut request = LegacyProjectImportRequestDto {
        content_checksum: snapshot.content_checksum,
        migration_version: 5,
        project_id: PROJECT_ID.to_owned(),
        source_keys: vec![source_key],
        project_json: Some(mismatched.to_string()),
        branch: None,
        diagnostic: None,
    };
    assert_eq!(
        fixture
            .repository
            .import_legacy_project(request.clone())
            .expect_err("one changed valid value defeats legacy provenance")
            .code,
        PersistenceErrorCode::MigrationFailed
    );
    fixture.close();
    let staged: i64 = fixture
        .db()
        .query_row("SELECT count(*) FROM legacy_project_staging", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(staged, 0);
    fixture.open();
    assert_eq!(store_wav(&fixture.repository, 0), fixture.checksum);
    request.project_json = Some(expected.to_string());
    let receipt = fixture
        .repository
        .import_legacy_project(request)
        .expect("exact migration proves provenance");
    assert_eq!(receipt.status, LegacyProjectImportStatus::Imported);
    assert_eq!(receipt.project_id, PROJECT_ID);
}

#[test]
fn r3_3_v15_save_draft_replay_and_reopen_keep_payload() {
    let fixture = Fixture::new();
    let payload = fixture.payload(V15);
    let first = fixture
        .repository
        .save(save_request(payload.clone(), 1, "first-v15", None))
        .expect("save v15 with its snapshot-only WAV");
    assert_eq!(first.revision, 1);
    assert_eq!(first.bytes, payload.len());
    assert_loaded(&fixture.repository, &payload, &first.head_version);
    fixture.close();
    let first_row = generation(&fixture.db(), "first-v15");
    assert_eq!(first_row.head_version, first.head_version);
    assert_eq!(first_row.revision, Some(1));
    assert_generation_payload(&first_row, &payload);

    let revised = payload.replacen(r#""value":0.25"#, r#""value":0.375"#, 1);
    assert_ne!(revised, payload);
    let draft = draft_request(save_request(revised.clone(), 2, "second-v15", Some(&first)));
    let before_stage = save_state(&fixture.db());
    fixture.open();
    let receipt = fixture
        .repository
        .stage_crash_draft(draft)
        .expect("stage changed v15 payload");
    assert_eq!(receipt.revision, 2);
    assert_eq!(receipt.bytes, revised.len());
    fixture.close();
    let state = save_state(&fixture.db());
    assert_eq!(state.head, before_stage.head);
    assert_eq!(state.generations, before_stage.generations);
    assert_eq!(state.drafts, before_stage.drafts + 1);
    let (bytes, checksum, length, format, _) = stored_draft(&fixture.db(), "second-v15");
    assert_eq!(bytes, revised.as_bytes());
    assert_eq!(checksum, crc(revised.as_bytes()));
    assert_eq!(length, revised.len() as i64);
    assert_eq!(format, 1);

    fixture.open();
    let loaded = fixture
        .repository
        .load(PROJECT_ID.to_owned())
        .unwrap()
        .unwrap();
    assert_eq!(
        loaded.recovery_reason,
        Some(ProjectRecoveryReason::InterruptedSave)
    );
    fixture.close();
    let replay = generation(&fixture.db(), "second-v15");
    assert_eq!(replay.revision, Some(2));
    assert_eq!(
        replay.parent_head_version.as_ref(),
        Some(&first.head_version)
    );
    assert_eq!(replay.predecessor_write_id.as_deref(), Some("first-v15"));
    assert_generation_payload(&replay, &revised);
    assert_eq!(
        loaded.head_version.as_deref(),
        Some(replay.head_version.as_str())
    );
    assert_eq!(
        serde_json::from_str::<Value>(&loaded.project_json).unwrap(),
        serde_json::from_str::<Value>(&revised).unwrap()
    );
    let state = save_state(&fixture.db());
    assert_eq!(state.drafts, 0);
    assert_eq!(state.generations, 2);

    let mut dangling: Value = serde_json::from_str(&revised).unwrap();
    dangling["trackVersions"][1]["versions"][0]["clips"][0]["audioAssetId"] =
        json!("unknown-asset");
    let missing = revised.replace(&fixture.checksum, &"b".repeat(64));
    assert_ne!(missing, revised);
    for (invalid_payload, code) in [
        (dangling.to_string(), PersistenceErrorCode::InvalidProject),
        (missing, PersistenceErrorCode::CorruptData),
    ] {
        let request = SaveRequestDto {
            expected_head: ExpectedHeadDto::Match {
                version: replay.head_version.clone(),
            },
            predecessor_write_id: Some("second-v15".to_owned()),
            ..save_request(invalid_payload, 3, "failed-v15", None)
        };
        fixture.open();
        assert_eq!(
            fixture
                .repository
                .save(request.clone())
                .expect_err("save rejects bad evidence")
                .code,
            code
        );
        fixture.close();
        assert_eq!(save_state(&fixture.db()), state);
        fixture.open();
        assert_eq!(
            fixture
                .repository
                .stage_crash_draft(draft_request(request))
                .expect_err("stage rejects bad evidence")
                .code,
            code
        );
        fixture.close();
        assert_eq!(save_state(&fixture.db()), state);
    }
    fixture.open();
    assert_loaded(&fixture.repository, &revised, &replay.head_version);
    fixture.close();
    assert_eq!(generation(&fixture.db(), "second-v15"), replay);
}

/// Stage from a second activation so the next primary save makes its base stale.
fn stage_branch(fixture: &Fixture, payload: String, write_id: &str, head: &SaveReceiptDto) {
    let mut draft = draft_request(save_request(payload, 1, write_id, Some(head)));
    draft.activation_id = "r3-3-branch-activation".to_owned();
    draft.predecessor_write_id = None;
    fixture
        .repository
        .stage_crash_draft(draft)
        .expect("branch candidate stages");
}

#[test]
fn r3_3_v14_generations_coexist_with_v15_without_db_upgrade() {
    let fixture = Fixture::new();
    let v14 = fixture.with_wav(&rich_v14_text());
    let first = fixture
        .repository
        .save(save_request(v14.clone(), 1, "old-v14", None))
        .expect("v14 canonical generation saves");
    let branch_v14 = v14.replacen("R3-2 Base", "Retained v14 branch", 1);
    assert_ne!(v14, branch_v14);
    stage_branch(&fixture, branch_v14.clone(), "branch-v14", &first);
    let latest = fixture
        .repository
        .save(save_request(v14.clone(), 2, "head-v14", Some(&first)))
        .expect("v14 primary save advances beyond the draft base");
    fixture.close();
    assert_eq!(stored_draft(&fixture.db(), "branch-v14").3, 1);
    fixture.open();
    fixture.close();

    let old = generation(&fixture.db(), "old-v14");
    let head = generation(&fixture.db(), "head-v14");
    let branch = generation(&fixture.db(), "branch-v14");
    assert_generation_payload(&old, &v14);
    assert_generation_payload(&head, &v14);
    assert_generation_payload(&branch, &branch_v14);
    let branch_id = format!("sqlite-generation:{}", branch.seq);
    let state = save_state(&fixture.db());
    fixture.open();
    assert_loaded(&fixture.repository, &v14, &latest.head_version);
    let loaded = fixture
        .repository
        .load_branch(PROJECT_ID.to_owned(), branch_id.clone())
        .expect("v14 branch loads")
        .expect("v14 branch exists");
    assert_eq!(loaded.source, ProjectBranchSource::InterruptedSave);
    assert_eq!(loaded.project_json, branch_v14);
    fixture.close();
    assert_eq!(save_state(&fixture.db()), state);
    assert_eq!(generation(&fixture.db(), "old-v14"), old);
    assert_eq!(generation(&fixture.db(), "head-v14"), head);
    assert_eq!(generation(&fixture.db(), "branch-v14"), branch);

    let current = fixture.payload(V15);
    fixture.open();
    let next = fixture
        .repository
        .save(save_request(current.clone(), 3, "head-v15", Some(&latest)))
        .expect("v15 save follows v14 without a SQLite migration");
    fixture.reopen();
    assert_loaded(&fixture.repository, &current, &next.head_version);
    assert_eq!(
        fixture
            .repository
            .load_branch(PROJECT_ID.to_owned(), branch_id)
            .unwrap()
            .unwrap(),
        loaded
    );
    fixture.close();
    let db = fixture.db();
    assert_generation_payload(&generation(&db, "head-v15"), &current);
    assert_eq!(generation(&db, "old-v14"), old);
    assert_eq!(generation(&db, "head-v14"), head);
    assert_eq!(generation(&db, "branch-v14"), branch);
    let user_version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(user_version, 2);
    assert_eq!(LEGACY_MIGRATION_VERSION, 5);
}

#[test]
fn r3_3_future_generation_and_draft_block_recovery_and_gc() {
    let generation_case = Fixture::new();
    let v14 = generation_case.with_wav(&rich_v14_text());
    let first = generation_case
        .repository
        .save(save_request(v14.clone(), 1, "safe-v14", None))
        .unwrap();
    generation_case
        .repository
        .save(save_request(
            v14.clone(),
            2,
            "future-generation",
            Some(&first),
        ))
        .unwrap();
    let orphan = store_wav(&generation_case.repository, 1);
    let v15 = generation_case.payload(V15);
    let future = v15.replacen(r#""schemaVersion":15"#, r#""schemaVersion":16"#, 1);
    assert_ne!(future, v15);
    generation_case.repository.close().unwrap();
    replace_generation_payload(&generation_case.db(), "future-generation", &future);
    let future_row = generation(&generation_case.db(), "future-generation");
    let before = save_state(&generation_case.db());
    generation_case
        .repository
        .initialize()
        .expect("initialize with a future generation");
    assert_eq!(
        generation_case
            .repository
            .load(PROJECT_ID.to_owned())
            .expect_err("future head blocks fallback to a valid v14 generation")
            .code,
        PersistenceErrorCode::UnsupportedVersion
    );
    generation_case.close();
    assert_eq!(save_state(&generation_case.db()), before);
    assert_eq!(
        generation(&generation_case.db(), "future-generation"),
        future_row
    );
    assert_generation_payload(&generation(&generation_case.db(), "safe-v14"), &v14);
    generation_case.assert_asset(&generation_case.checksum, true);
    generation_case.assert_asset(&orphan, true);

    let draft_case = Fixture::new();
    let v14 = draft_case.with_wav(&rich_v14_text());
    let first = draft_case
        .repository
        .save(save_request(v14.clone(), 1, "safe-v14", None))
        .unwrap();
    draft_case
        .repository
        .stage_crash_draft(draft_request(save_request(
            v14.clone(),
            2,
            "future-draft",
            Some(&first),
        )))
        .unwrap();
    let orphan = store_wav(&draft_case.repository, 2);
    draft_case.repository.close().unwrap();
    replace_draft_payload(&draft_case.db(), "future-draft", &future);
    let stored = stored_draft(&draft_case.db(), "future-draft");
    let before = save_state(&draft_case.db());
    assert_eq!(
        draft_case
            .repository
            .initialize()
            .expect_err("future draft blocks replay")
            .code,
        PersistenceErrorCode::UnsupportedVersion
    );
    assert_eq!(stored_draft(&draft_case.db(), "future-draft"), stored);
    assert_eq!(save_state(&draft_case.db()), before);
    assert_generation_payload(&generation(&draft_case.db(), "safe-v14"), &v14);
    draft_case.assert_asset(&draft_case.checksum, true);
    draft_case.assert_asset(&orphan, true);

    assert!(
        check_project_file_json(v15.as_bytes()).is_ok(),
        "v15 passes native file inspection"
    );
    assert!(matches!(
        check_project_file_json(future.as_bytes()),
        Err(ProjectFileIssue::InvalidProject)
    ));
    assert_file_rejected(&future, "invalid-file");
}

fn asset_free_v14() -> String {
    let mut value = fixture_value("r3-2/base-v14.json");
    value["audioAssets"] = json!([]);
    value["tracks"][3]["clips"] = json!([]);
    value.to_string()
}

#[test]
fn r3_3_gc_keeps_snapshot_only_checksums_until_evidence_expires() {
    let fixture = Fixture::new();
    let v15 = fixture.payload(V15);
    let project: Value = serde_json::from_str(&v15).unwrap();
    assert!(project["tracks"].as_array().unwrap().iter().all(|track| {
        track["clips"]
            .as_array()
            .unwrap()
            .iter()
            .all(|clip| clip.get("audioAssetId").is_none())
            && track.get("sampler").is_none()
    }));
    assert_eq!(project["audioTakeFolders"], json!([]));
    assert_eq!(
        project["trackVersions"][1]["versions"][0]["clips"][0]["audioAssetId"],
        "snapshot-asset"
    );
    assert_eq!(
        project["audioAssets"][0]["checksumSha256"],
        fixture.checksum
    );

    let first = fixture
        .repository
        .save(save_request(v15.clone(), 1, "snapshot-generation", None))
        .expect("save canonical evidence referencing only a snapshot asset");
    let second_id = v15.replace(r#""snapshot-asset""#, r#""second-snapshot-asset""#);
    assert_ne!(second_id, v15);
    let mut head = fixture
        .repository
        .save(save_request(
            second_id,
            2,
            "same-sha-second-id",
            Some(&first),
        ))
        .expect("another asset ID can reference the same WAV");
    let orphan = store_wav(&fixture.repository, 1);
    let no_assets = asset_free_v14();
    for revision in 3..=4 {
        head = fixture
            .repository
            .save(save_request(
                no_assets.clone(),
                revision,
                &format!("empty-{revision}"),
                Some(&head),
            ))
            .unwrap();
        fixture.reopen();
        fixture.assert_asset(&fixture.checksum, true);
        fixture.assert_asset(&orphan, false);
    }
    fixture.close();
    assert!(
        read_generation_by_operation(
            &fixture.db(),
            PROJECT_ID,
            GenerationKind::Save,
            "snapshot-generation",
        )
        .unwrap()
        .is_none(),
        "first snapshot reference has expired"
    );
    fixture.open();
    fixture
        .repository
        .save(save_request(no_assets.clone(), 5, "empty-5", Some(&head)))
        .unwrap();
    fixture.reopen();
    fixture.assert_asset(&fixture.checksum, false);

    let branch_case = Fixture::new();
    let head = branch_case
        .repository
        .save(save_request(no_assets.clone(), 1, "base", None))
        .unwrap();
    stage_branch(
        &branch_case,
        branch_case.payload(V15),
        "snapshot-branch",
        &head,
    );
    let head = branch_case
        .repository
        .save(save_request(no_assets.clone(), 2, "advanced", Some(&head)))
        .unwrap();
    let orphan = store_wav(&branch_case.repository, 1);
    branch_case.reopen();
    branch_case.close();
    let branch = generation(&branch_case.db(), "snapshot-branch");
    assert_eq!(branch.branch_source.as_deref(), Some("interrupted-save"));
    branch_case.open();
    assert_loaded(&branch_case.repository, &no_assets, &head.head_version);
    branch_case.assert_asset(&branch_case.checksum, true);
    branch_case.assert_asset(&orphan, false);
    branch_case
        .repository
        .remove(RemoveRequestDto {
            project_id: PROJECT_ID.to_owned(),
            delete_id: "expire-branch".to_owned(),
            expected_head: ExpectedHeadDto::Match {
                version: head.head_version,
            },
        })
        .expect("delete removes the last branch evidence");
    branch_case.reopen();
    branch_case.assert_asset(&branch_case.checksum, false);

    let draft_case = Fixture::new();
    let head = draft_case
        .repository
        .save(save_request(no_assets.clone(), 1, "base", None))
        .unwrap();
    draft_case
        .repository
        .stage_crash_draft(draft_request(save_request(
            draft_case.payload(V15),
            2,
            "snapshot-draft",
            Some(&head),
        )))
        .expect("snapshot-only asset exists solely in the staged draft");
    let orphan = store_wav(&draft_case.repository, 1);
    draft_case.close();
    let (draft_payload, _, _, _, _) = stored_draft(&draft_case.db(), "snapshot-draft");
    let before = save_state(&draft_case.db());
    assert_eq!((before.generations, before.drafts), (1, 1));
    let mut checksums = HashSet::new();
    assert!(collect_project_audio_checksums(&draft_payload, &mut checksums).is_some());
    assert_eq!(checksums, HashSet::from([draft_case.checksum.clone()]));
    draft_case.open();
    draft_case.assert_asset(&draft_case.checksum, true);
    draft_case.assert_asset(&orphan, false);
    draft_case.close();
    assert_eq!(save_state(&draft_case.db()).drafts, 0);
    let restored = generation(&draft_case.db(), "snapshot-draft");
    draft_case.open();
    draft_case
        .repository
        .remove(RemoveRequestDto {
            project_id: PROJECT_ID.to_owned(),
            delete_id: "expire-draft".to_owned(),
            expected_head: ExpectedHeadDto::Match {
                version: restored.head_version,
            },
        })
        .unwrap();
    draft_case.reopen();
    draft_case.assert_asset(&draft_case.checksum, true);
    // A tombstone keeps recent generations. Expire that retained evidence explicitly
    // while leaving the tombstone available for normal startup and GC.
    draft_case.close();
    let db = draft_case.db();
    assert_eq!(db.execute(
        "DELETE FROM project_generations WHERE project_id = ?1 AND operation_id = 'snapshot-draft'",
        [PROJECT_ID],
    ).unwrap(), 1);
    drop(db);
    draft_case.open();
    draft_case.assert_asset(&draft_case.checksum, false);

    for scenario in ["v15 dangling asset", "v14 with region key"] {
        let invalid_case = Fixture::new();
        let v14 = invalid_case.with_wav(&rich_v14_text());
        invalid_case
            .repository
            .save(save_request(v14.clone(), 1, "injected", None))
            .unwrap();
        let orphan = store_wav(&invalid_case.repository, 1);
        let invalid = if scenario == "v15 dangling asset" {
            let mut invalid: Value = serde_json::from_str(&invalid_case.payload(V15)).unwrap();
            invalid["trackVersions"][1]["versions"][0]["clips"][0]["audioAssetId"] =
                json!("missing-asset");
            invalid
        } else {
            let mut invalid: Value = serde_json::from_str(&v14).unwrap();
            invalid["tracks"][0]["clips"][0]["automationLanes"] = json!([]);
            invalid
        };
        assert_eq!(invalid["id"], PROJECT_ID, "{scenario}");
        invalid_case.repository.close().unwrap();
        replace_generation_payload(&invalid_case.db(), "injected", &invalid.to_string());
        invalid_case.repository.initialize().unwrap();
        invalid_case.assert_asset(&invalid_case.checksum, true);
        invalid_case.assert_asset(&orphan, true);
    }
}
