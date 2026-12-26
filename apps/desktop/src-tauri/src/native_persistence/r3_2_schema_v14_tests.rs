//! R3-2 schema v14 independent acceptance tests (AC-58..AC-69).
//!
//! Visibility contract for the implementation: the items imported from
//! `super::repository` must be at least `pub(super)`, and
//! `crate::native_files::{validate_file_bytes, FileFormat}` must be `pub(crate)`.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

use super::models::{ExpectedHeadDto, PersistenceErrorCode, SaveRequestDto};
use super::repository::{
    canonical_project_for_validation, collect_project_audio_checksums, crc32, digest_crc32,
    migrate_project_for_legacy_proof, read_generation_by_operation, GenerationDigest,
    GenerationIssue, GenerationKind, DATABASE_SCHEMA_VERSION, LEGACY_MIGRATION_VERSION,
    MIN_PROJECT_SCHEMA_VERSION, PROJECT_SCHEMA_VERSION,
};
use super::{check_project_file_json, NativeRepository};
use crate::native_files::{validate_file_bytes, FileFormat};

const PROJECT_ID: &str = "r3-2-base";
const V14_ARRAYS: [&str; 3] = ["vcaGroups", "sidechains", "trackFreezes"];
const NEW_TARGET_TYPES: [&str; 4] = [
    "track-send-level",
    "track-insert-param",
    "master-pan",
    "tempo",
];

fn corpus_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/project-model/tests/fixtures/r3-2")
}

fn corpus_text(relative: &str) -> String {
    let path = corpus_dir().join(relative);
    fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

fn corpus_value(relative: &str) -> Value {
    serde_json::from_str(&corpus_text(relative)).expect("corpus JSON parses")
}

fn manifest_cases() -> Vec<(String, bool)> {
    let manifest = corpus_value("manifest.json");
    manifest["cases"]
        .as_array()
        .expect("manifest cases")
        .iter()
        .map(|case| {
            let file = case["file"].as_str().expect("case file").to_owned();
            let accept = match case["expect"].as_str() {
                Some("accept") => true,
                Some("reject") => false,
                other => panic!("{file}: unknown expectation {other:?}"),
            };
            (file, accept)
        })
        .collect()
}

fn accepts(value: &Value) -> bool {
    let bytes = serde_json::to_vec(value).expect("serializes");
    check_project_file_json(&bytes).is_ok()
}

/// TS と Rust の数値表現差 (1 と 1.0) を吸収して比較する。
fn normalized(value: &Value) -> Value {
    match value {
        Value::Number(number) => json!(number.as_f64().expect("finite number")),
        Value::Array(items) => Value::Array(items.iter().map(normalized).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| (key.clone(), normalized(item)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn as_v13(mut value: Value) -> Value {
    let object = value.as_object_mut().expect("project object");
    for key in V14_ARRAYS {
        object.remove(key);
    }
    object.insert("schemaVersion".to_owned(), json!(13));
    value
}

fn accepted_case_containing(needle: &str) -> Value {
    let file = manifest_cases()
        .into_iter()
        .filter(|(_, accept)| *accept)
        .map(|(file, _)| file)
        .find(|file| corpus_text(file).contains(needle))
        .unwrap_or_else(|| panic!("no accepted corpus case contains {needle}"));
    corpus_value(&file)
}

/// 16-bit mono 48 kHz WAV, 48000 frames (96044 bytes) と、その checksum。
fn wav_asset() -> (Vec<u8>, String) {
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
    let checksum = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    (bytes, checksum)
}

/// canonical key 順を保つため、再シリアライズせず文字列置換する。
fn saveable(relative: &str, checksum: &str) -> String {
    corpus_text(relative)
        .trim_end()
        .replace(&"a".repeat(64), checksum)
}

struct Fixture {
    _directory: TempDir,
    path: PathBuf,
    repository: NativeRepository,
    checksum: String,
}

fn fixture() -> Fixture {
    let directory = tempfile::tempdir().expect("temp directory");
    let path = directory.path().join("projects.sqlite3");
    let repository = NativeRepository::new(path.clone());
    repository.initialize().expect("repository initializes");
    let (bytes, checksum) = wav_asset();
    repository
        .store_audio_asset(checksum.clone(), bytes.len(), bytes)
        .expect("asset stores");
    Fixture {
        _directory: directory,
        path,
        repository,
        checksum,
    }
}

fn save_request(
    project_json: String,
    revision: u64,
    write_id: &str,
    expected_head: ExpectedHeadDto,
    predecessor_write_id: Option<&str>,
) -> SaveRequestDto {
    SaveRequestDto {
        project_id: PROJECT_ID.to_owned(),
        project_json,
        activation_id: "r3-2-activation".to_owned(),
        revision,
        write_id: write_id.to_owned(),
        expected_head,
        predecessor_write_id: predecessor_write_id.map(str::to_owned),
    }
}

/// 保存済み世代の payload を差し替え、CRC を整合させる。
fn replace_payload(path: &Path, write_id: &str, payload: Vec<u8>) {
    let connection = Connection::open(path).expect("database opens");
    let mut generation =
        read_generation_by_operation(&connection, PROJECT_ID, GenerationKind::Save, write_id)
            .expect("generation query")
            .expect("generation exists");
    generation.payload_crc32 = Some(crc32(&payload));
    generation.payload_bytes = i64::try_from(payload.len()).expect("payload length");
    generation.payload_json = Some(payload);
    let digest = GenerationDigest {
        project_id: &generation.project_id,
        kind: &generation.kind,
        operation_id: &generation.operation_id,
        head_version: &generation.head_version,
        parent_head_version: generation.parent_head_version.as_deref(),
        activation_id: generation.activation_id.as_deref(),
        revision: generation.revision,
        predecessor_write_id: generation.predecessor_write_id.as_deref(),
        saved_at: &generation.saved_at,
        payload_crc32: generation.payload_crc32.as_deref(),
        payload_bytes: generation.payload_bytes,
        title: generation.title.as_deref(),
        updated_at: generation.updated_at.as_deref(),
        branch_source: generation.branch_source.as_deref(),
    };
    generation.record_crc32 = digest_crc32(&digest);
    connection
        .execute(
            "UPDATE project_generations
             SET payload_json = ?1, payload_crc32 = ?2, payload_bytes = ?3, record_crc32 = ?4
             WHERE seq = ?5",
            params![
                generation.payload_json,
                generation.payload_crc32,
                generation.payload_bytes,
                generation.record_crc32,
                generation.seq,
            ],
        )
        .expect("generation updates");
}

fn stored_payload(path: &Path, write_id: &str) -> Vec<u8> {
    let connection = Connection::open(path).expect("database opens");
    read_generation_by_operation(&connection, PROJECT_ID, GenerationKind::Save, write_id)
        .expect("generation query")
        .expect("generation retained")
        .payload_json
        .expect("payload present")
}

#[test]
fn r3_2_ac_58_schema_version_constants() {
    assert_eq!(PROJECT_SCHEMA_VERSION, 14);
    assert_eq!(MIN_PROJECT_SCHEMA_VERSION, 1);
    assert_eq!(DATABASE_SCHEMA_VERSION, 2);
    assert_eq!(LEGACY_MIGRATION_VERSION, 5);
}

#[test]
fn r3_2_ac_59_shared_corpus_matches_manifest() {
    let cases = manifest_cases();
    assert!(cases.iter().any(|(_, accept)| *accept));
    assert!(cases.iter().any(|(_, accept)| !*accept));

    let mismatches: Vec<String> = cases
        .iter()
        .filter(|(file, accept)| {
            check_project_file_json(corpus_text(file).trim_end().as_bytes()).is_ok() != *accept
        })
        .map(|(file, accept)| format!("{file} (expected accept={accept})"))
        .collect();
    assert!(mismatches.is_empty(), "corpus mismatches: {mismatches:#?}");

    let mut project = corpus_value("base-v14.json");
    let mut group = json!({
        "id": "vca-long-name",
        "name": "x".repeat(4096),
        "gain": 1,
        "mute": false,
        "memberTrackIds": []
    });
    project["vcaGroups"] = json!([group.clone()]);
    assert!(
        accepts(&project),
        "4096 characters is the accepted boundary"
    );
    group["name"] = json!("x".repeat(4097));
    project["vcaGroups"] = json!([group]);
    assert!(!accepts(&project), "4097 characters is rejected");
}

#[test]
fn r3_2_ac_60_v13_migrates_to_v14_with_empty_arrays_only() {
    let migrated =
        migrate_project_for_legacy_proof(corpus_value("base-v13.json"), 14).expect("v13 migrates");
    assert_eq!(
        normalized(&migrated),
        normalized(&corpus_value("base-v14.json"))
    );
}

#[test]
fn r3_2_ac_61_migration_corpus_matches_expected_v14() {
    for version in [1, 2, 10, 12, 13] {
        let input = corpus_value(&format!("migration/v{version}.json"));
        let expected = corpus_value(&format!("migration/expected-v14-from-v{version}.json"));
        let migrated = migrate_project_for_legacy_proof(input, 14)
            .unwrap_or_else(|| panic!("v{version} migrates"));
        assert_eq!(normalized(&migrated), normalized(&expected), "v{version}");
    }
}

#[test]
fn r3_2_ac_62_invalid_input_or_target_is_not_migrated() {
    let mut invalid = corpus_value("base-v13.json");
    invalid["tracks"][0]["pan"] = json!(2);
    assert!(migrate_project_for_legacy_proof(invalid, 14).is_none());
    assert!(migrate_project_for_legacy_proof(corpus_value("base-v13.json"), 15).is_none());
    assert!(migrate_project_for_legacy_proof(corpus_value("base-v14.json"), 14).is_none());
}

#[test]
fn r3_2_ac_63_version_and_shape_must_agree() {
    let mut with_arrays = corpus_value("base-v14.json");
    with_arrays["schemaVersion"] = json!(13);
    assert!(!accepts(&with_arrays), "v13 with v14 arrays");

    for key in V14_ARRAYS {
        let mut one_array = corpus_value("base-v13.json");
        one_array[key] = json!([]);
        assert!(!accepts(&one_array), "v13 with {key}");

        let mut missing = corpus_value("base-v14.json");
        missing.as_object_mut().expect("object").remove(key);
        assert!(!accepts(&missing), "v14 without {key}");
    }

    let sampler_project = accepted_case_containing("\"sampler\"");
    assert!(!accepts(&as_v13(sampler_project)), "v13 with sampler");

    for target_type in NEW_TARGET_TYPES {
        let project = accepted_case_containing(&format!("\"{target_type}\""));
        assert!(!accepts(&as_v13(project)), "v13 with {target_type}");
    }

    let mut null_sampler = corpus_value("base-v14.json");
    null_sampler["tracks"][0]["sampler"] = Value::Null;
    assert!(!accepts(&null_sampler), "sampler: null");
}

#[test]
fn r3_2_ac_64_older_versions_remain_accepted() {
    assert!(accepts(&corpus_value("base-v13.json")), "v13");
    for version in [1, 12] {
        assert!(
            accepts(&corpus_value(&format!("migration/v{version}.json"))),
            "v{version}"
        );
    }
    for (source, target) in [(1, 3), (10, 11)] {
        let project = migrate_project_for_legacy_proof(
            corpus_value(&format!("migration/v{source}.json")),
            target,
        )
        .unwrap_or_else(|| panic!("v{source} migrates to v{target}"));
        assert!(accepts(&project), "v{target}");
    }
}

#[test]
fn r3_2_ac_65_future_version_is_unsupported() {
    let mut future = corpus_value("base-v14.json");
    future["schemaVersion"] = json!(15);
    assert!(matches!(
        canonical_project_for_validation(future.clone()),
        Err(GenerationIssue::Unsupported)
    ));

    let Fixture {
        _directory,
        path,
        repository,
        checksum,
    } = fixture();
    repository
        .save(save_request(
            saveable("base-v14.json", &checksum),
            1,
            "write-1",
            ExpectedHeadDto::Empty,
            None,
        ))
        .expect("v14 saves");
    repository.close().expect("repository closes");
    replace_payload(&path, "write-1", serde_json::to_vec(&future).expect("json"));

    let reopened = NativeRepository::new(path);
    reopened.initialize().expect("repository initializes");
    let error = reopened
        .load(PROJECT_ID.to_owned())
        .expect_err("future generation does not load");
    assert!(matches!(
        error.code,
        PersistenceErrorCode::UnsupportedVersion
    ));
}

#[test]
fn r3_2_ac_66_audio_checksums_collected_for_v14_only() {
    let mut reachable = HashSet::new();
    let bytes = serde_json::to_vec(&corpus_value("base-v14.json")).expect("json");
    assert!(collect_project_audio_checksums(&bytes, &mut reachable).is_some());
    assert!(reachable.contains(&"a".repeat(64)));

    let mut future = corpus_value("base-v14.json");
    future["schemaVersion"] = json!(15);
    let bytes = serde_json::to_vec(&future).expect("json");
    assert!(collect_project_audio_checksums(&bytes, &mut HashSet::new()).is_none());
}

#[test]
fn r3_2_ac_67_full_v14_project_round_trips() {
    let Fixture {
        _directory,
        path,
        repository,
        checksum,
    } = fixture();
    // 全 v14 フィールドを持つ project: 空でない配列と sampler をまとめる。
    let mut project: Value =
        serde_json::from_str(&saveable("base-v14.json", &checksum)).expect("json");
    project["vcaGroups"] = json!([{
        "id": "vca-1",
        "name": "Band",
        "gain": 0.5,
        "mute": false,
        "memberTrackIds": ["track-inst-a", "track-drum"]
    }]);
    project["sidechains"] = json!([{
        "id": "sidechain-1",
        "sourceTrackId": "track-drum",
        "targetTrackId": "track-inst-a",
        "amount": 0.5,
        "attackSeconds": 0.01,
        "releaseSeconds": 0.2,
        "enabled": true
    }]);
    let sampler_case = accepted_case_containing("\"sampler\"");
    let mut sampler = sampler_case["tracks"]
        .as_array()
        .expect("tracks")
        .iter()
        .find_map(|track| track.get("sampler").cloned())
        .expect("sampler present");
    sampler["audioAssetId"] = json!("asset-1");
    project["tracks"][1]["sampler"] = sampler;
    project["trackFreezes"] = json!([{
        "trackId": "track-inst-b",
        "contentKeySha256": "0123456789abcdef".repeat(4)
    }]);
    let project_json = serde_json::to_string(&project).expect("json");

    repository
        .save(save_request(
            project_json.clone(),
            1,
            "write-1",
            ExpectedHeadDto::Empty,
            None,
        ))
        .expect("v14 saves");
    repository.close().expect("repository closes");

    let reopened = NativeRepository::new(path);
    reopened.initialize().expect("repository initializes");
    let loaded = reopened
        .load(PROJECT_ID.to_owned())
        .expect("load succeeds")
        .expect("project exists");
    assert!(!loaded.recovered);
    let actual: Value = serde_json::from_str(&loaded.project_json).expect("json");
    assert_eq!(normalized(&actual), normalized(&project));
}

#[test]
fn r3_2_ac_68_v13_generation_coexists_with_v14_saves() {
    let Fixture {
        _directory,
        path,
        repository,
        checksum,
    } = fixture();
    let v14 = saveable("base-v14.json", &checksum);
    let first = repository
        .save(save_request(
            v14.clone(),
            1,
            "write-1",
            ExpectedHeadDto::Empty,
            None,
        ))
        .expect("first save");
    repository.close().expect("repository closes");
    let v13 = saveable("base-v13.json", &checksum);
    replace_payload(&path, "write-1", v13.clone().into_bytes());

    let reopened = NativeRepository::new(path.clone());
    reopened.initialize().expect("repository initializes");
    assert!(reopened
        .load(PROJECT_ID.to_owned())
        .expect("v13 generation loads")
        .is_some());

    let mut version = first.head_version;
    for (revision, write_id, previous) in [(2, "write-2", "write-1"), (3, "write-3", "write-2")] {
        let receipt = reopened
            .save(save_request(
                v14.clone(),
                revision,
                write_id,
                ExpectedHeadDto::Match { version },
                Some(previous),
            ))
            .expect("v14 save over v13 history");
        version = receipt.head_version;
        let loaded = reopened
            .load(PROJECT_ID.to_owned())
            .expect("load succeeds")
            .expect("project exists");
        assert!(!loaded.recovered);
    }
    reopened.close().expect("repository closes");

    let retained = stored_payload(&path, "write-1");
    assert_eq!(retained, v13.into_bytes());
    assert!(check_project_file_json(&retained).is_ok());
}

#[test]
fn r3_2_ac_69_project_file_validation_accepts_v14_and_rejects_v15() {
    let v14 = corpus_text("base-v14.json");
    assert!(validate_file_bytes(FileFormat::Project, v14.trim_end().as_bytes()).is_ok());

    let mut future = corpus_value("base-v14.json");
    future["schemaVersion"] = json!(15);
    let bytes = serde_json::to_vec(&future).expect("json");
    assert!(validate_file_bytes(FileFormat::Project, &bytes).is_err());

    let bundle_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../packages/project-bundle/fixtures/main-v10-two-assets.ctsbundle");
    let bundle = fs::read(bundle_path).expect("bundle fixture");
    assert!(validate_file_bytes(FileFormat::ProjectBundle, &bundle).is_ok());
    assert!(validate_file_bytes(FileFormat::ProjectBundle, &bundle[..bundle.len() - 1]).is_err());
}
