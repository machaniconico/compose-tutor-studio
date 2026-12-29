// Compatibility wrappers around the canonical, result-based project codec.

import { ProjectMigrationError } from './migrations';
import type { Project } from './types';
import {
  decodeProject,
  decodeProjectJson,
  encodeProjectJson,
  ProjectCodecError,
} from './project-codec';

/** Serialize a validated project using the same compact, importable payload as persistence. */
export function serializeProject(project: Project): string {
  const result = encodeProjectJson(project);
  if (!result.ok) {
    throw new ProjectCodecError(result.error.code, result.error.issues);
  }
  return result.json;
}

/** Deserialize, migrate, structurally decode, and domain-validate project JSON. */
export function deserializeProject(json: string): Project {
  const result = decodeProjectJson(json);
  if (!result.ok) {
    throw new ProjectCodecError(result.error.code, result.error.issues);
  }
  return result.project;
}

export { MIGRATIONS } from './migrations';

/** Use the same source checks as object decode, before any migration can erase keys. */
export function migrateProject(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result = decodeProject(raw);
  if (result.ok) return result.project;
  const { code, issues } = result.error;
  throw new ProjectMigrationError(
    code === 'future-schema-version' || code === 'migration-unavailable' ? code : 'migration-failed',
    issues.map(issue => issue.path + ' ' + issue.message).join(', ') || code,
  );
}
export type { Migration } from './migrations';
