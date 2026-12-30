export * from './types';
export * from './mixer';
export * from './clock';
export * from './time';
export * from './theory';
export * from './validation';
export * from './factories';
export * from './templates';
export * from './serialization';
export * from './project-codec';
export { ProjectMigrationError, type ProjectMigrationErrorCode } from './migrations';
export * from './mutations';
export * from './clip-content';
export * from './chord-realization';
export * from './schedule-budget';
export * from './midi-clip-loop';
export * from './midi-control';
export * from './note-midi-expression';
export * from './learning-track';
export * from './track-mutations';
export * from './track-folders';
export * from './audio-clips';
export * from './audio-warp';
export * from './audio-take-comp';
export * from './take-flatten';
export * from './audio-punch';
export * from './audio-routing';
export * from './audio-routing-mix';
export * from './wav-sources';
export * from './audio-routing-mutations';
export * from './automation-mutations';
export * from './automation-recording';
export * from './automation-targets';
export * from './tempo-map-mutations';
export * from './song-length-mutations';
export * from './sections';
export * from './section-chain';
// Persistable id helper with a per-realm nonce and monotonic local counter.
export * from './ids';
// New factory helpers (createDefaultProject, createInstrumentTrack, createDrumTrack,
// createNoteEvent, createChordEvent). createMidiClip/createDrumClip are already
// exported from ./factories so we select only the non-conflicting symbols.
export {
  createDefaultProject,
  createInstrumentTrack,
  createDrumTrack,
  createNoteEvent,
  createChordEvent,
} from './factory';
export type { CreateDefaultProjectOpts } from './factory';
export * from './tapTempo';
export * from './groove';
export * from './ticks';
export * from './drum-schedule';
export * from './groove-schedule';
export * from './export-range';
export * from './legacy-wave5/converter';
export {
  WAVE5_REPORT_CODES,
  type Report,
  type Wave5ConvertErrorCode,
  type Wave5ConvertResult,
  type Wave5ReportCode,
  type Wave5ReportItem,
  type Wave5ReportSeverity,
} from './legacy-wave5/report';
export * from './mixer-mutations';
export type { IdOptions, V15Result, V15ErrorCode } from './v15-mutation';
export * from './track-version-mutations';
export { createTrackVersion as captureTrackVersion } from './track-version-mutations';
export { deleteLiveLoopCell, deleteLiveLoopScene } from './performance-mutations';
export * from './modulation-mutations';
export * from './region-automation';
export {
  createExpressionMap, upsertArticulation, deleteArticulation, deleteExpressionMap, setNotesPerformance,
  type ArticulationValues, type CreateExpressionMapInput, type UpsertArticulationInput,
  type DeleteArticulationInput, type DeleteExpressionMapInput, type NotePerformancePatch, type SetNotesPerformanceInput,
} from './performance-mutations';
export * from './midi-comp-projection';
export * from './midi-take-comp';
export * from './live-loop-grid';
export * from './live-loop-projection';
export * from './live-loop-commit';
