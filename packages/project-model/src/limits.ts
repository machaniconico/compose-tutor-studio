/** Shared domain limits that are needed below the validation layer. */
export const MAX_PROJECT_STRING_LENGTH = 4_096;
export const MAX_TRACK_VERSION_SETS = 128;
export const MAX_VERSIONS_PER_TRACK = 16;
export const MAX_REGION_LANES_PER_CLIP = 64;
export const MAX_REGION_POINTS_PER_LANE = 1_024;
export const MAX_MODULATION_ROUTES = 256;
export const MAX_CLIPS_PER_TRACK = 1_024;
export const MIN_EVENT_DURATION_BEATS = 1 / 960;
export const MAX_AUDIO_TAKE_FOLDERS = 1_024;
export const MAX_AUDIO_TAKES_PER_FOLDER = 128;
export const MAX_AUDIO_COMP_SEGMENTS_PER_FOLDER = 4_096;
export const MAX_AUDIO_WARP_MARKERS = 128;
export const MAX_AUDIO_PITCH_REGIONS = 128;
export const MAX_MIDI_CONTROL_POINTS_PER_CLIP = 1_024;
export const MAX_AUDIO_WARP_SECONDS = 60;
export const MIN_AUDIO_WARP_SEGMENT_SECONDS = 0.04;
export const MIN_AUDIO_WARP_STRETCH = 0.5;
export const MAX_AUDIO_WARP_STRETCH = 2;
export const MAX_AUDIO_PITCH_SHIFT_CENTS = 300;

/** Compatibility-safe invariant enforced by the TypeScript and Rust codecs. */
export const MAX_PERSISTED_EFFECTIVE_SCHEDULE_EVENTS = 200_000;
