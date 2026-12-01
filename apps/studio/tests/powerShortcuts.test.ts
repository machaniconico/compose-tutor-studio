import { describe, expect, it } from 'vitest';
import { matchShortcut } from '../src/features/common/keymap';

function modEvent(
  key: string,
  opts: { shiftKey?: boolean; mac?: boolean } = {},
) {
  const mac = opts.mac ?? false;
  return {
    key,
    altKey: false,
    ctrlKey: !mac,
    metaKey: mac,
    shiftKey: opts.shiftKey ?? false,
  };
}

describe('power-user global shortcuts', () => {
  it('matches panel collapse, loop, metronome, and return-to-start on non-Mac', () => {
    expect(matchShortcut(modEvent('['), 'global', false)).toBe('toggleLeftPanel');
    expect(matchShortcut(modEvent(']'), 'global', false)).toBe('toggleRightPanel');
    expect(matchShortcut(modEvent('L', { shiftKey: true }), 'global', false)).toBe('toggleLoop');
    expect(matchShortcut(modEvent('M', { shiftKey: true }), 'global', false)).toBe('toggleMetronome');
    expect(matchShortcut(modEvent('Enter'), 'global', false)).toBe('returnToStart');
  });

  it('matches the same shortcuts with Cmd on macOS', () => {
    expect(matchShortcut(modEvent('[', { mac: true }), 'global', true)).toBe('toggleLeftPanel');
    expect(matchShortcut(modEvent(']', { mac: true }), 'global', true)).toBe('toggleRightPanel');
    expect(matchShortcut(modEvent('l', { shiftKey: true, mac: true }), 'global', true)).toBe('toggleLoop');
    expect(matchShortcut(modEvent('m', { shiftKey: true, mac: true }), 'global', true)).toBe('toggleMetronome');
    expect(matchShortcut(modEvent('Enter', { mac: true }), 'global', true)).toBe('returnToStart');
  });

  it('does not hijack unmodified single letters', () => {
    expect(
      matchShortcut(
        { key: 'l', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false },
        'global',
        false,
      ),
    ).toBeNull();
    expect(
      matchShortcut(
        { key: 'm', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false },
        'global',
        false,
      ),
    ).toBeNull();
  });
});
