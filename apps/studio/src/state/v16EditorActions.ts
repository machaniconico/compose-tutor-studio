import * as model from '@cts/project-model';
import { action } from './v15EditorActions';

export const createExpressionMap = action(model.createExpressionMap);
export const upsertArticulation = action(model.upsertArticulation);
export const deleteArticulation = action(model.deleteArticulation);
export const deleteExpressionMap = action(model.deleteExpressionMap);
export const setNotesPerformance = action(model.setNotesPerformance);
