import type { Project, ModulationRoute, AutomationTarget } from './types';
import { isSupportedAutomationTarget } from './automation-targets';
import { MAX_MODULATION_ROUTES } from './limits';
import { edit, reject, type IdOptions } from './v15-mutation';

export type ModulationInput = Omit<ModulationRoute, 'id'>;
function same(a: object, b: object) {
  return Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k,v]) => Object.hasOwn(b,k) && Reflect.get(b,k) === v);
}

type Action =
  | { kind: 'add'; patch: ModulationInput }
  | { kind: 'update'; id: string; patch: Partial<ModulationInput> }
  | { kind: 'remove'; id: string }
  | { kind: 'enable'; id: string; enabled: boolean };

function change(p: Project, action: Action, ids?: IdOptions) {
  return edit<{ routeId: string; trackId: string }>(p, ids, next => {
    const routes = [...p.modulationRoutes];
    const index = action.kind === 'add' ? -1 : routes.findIndex(r => r.id === action.id);
    const old = routes[index];
    if (action.kind !== 'add' && !old) reject('route-not-found', '変調を選び直してください。');
    if (action.kind === 'remove') {
      routes.splice(index, 1);
      return [{ ...p, modulationRoutes: routes }, { routeId: action.id, trackId: old!.target.trackId }];
    }
    const patch = action.kind === 'enable' ? { source: { ...old!.source, enabled: action.enabled } } : action.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      reject('invalid-source', '変調の設定を確認してください。');
    if (!old && routes.length >= MAX_MODULATION_ROUTES) reject('route-limit', '変調は256個までです。');
    const routeId = old?.id ?? next('route');
    const { target, source } = { ...old, ...patch };
    if (!target || (target as AutomationTarget).type === 'tempo' || !isSupportedAutomationTarget(p,target))
      reject('invalid-target', '変調する対象を選び直してください。');
    if (!source) reject('invalid-source', '動かし方を選んでください。');
    const details = { routeId, trackId: target.trackId };
    if (old && same(old.target,target) && same(old.source,source)) return [p, details];
    // The v15 codec validates the complete discriminated source, even when disabled.
    routes[old ? index : routes.length] = { id: routeId, target: {...target}, source: {...source} };
    return [{ ...p, modulationRoutes: routes }, details];
  });
}
export const addModulationRoute = (p: Project, input: ModulationInput, ids?: IdOptions) =>
  change(p, { kind: 'add', patch: input }, ids);
export const updateModulationRoute = (p: Project, id: string, patch: Partial<ModulationInput>) =>
  change(p, { kind: 'update', id, patch });
export const removeModulationRoute = (p: Project, id: string) => change(p, { kind: 'remove', id });
export const setModulationRouteEnabled = (p: Project, id: string, enabled: boolean) =>
  change(p, { kind: 'enable', id, enabled });
