import { afterEach, describe, expect, it, vi } from 'vitest';

import { shortcutMatches } from '@/features/commands/commands';
import { dispatchCommandKeydown, registerCommands } from '@/features/commands/registry';

const key = (init: KeyboardEventInit & { key: string }) =>
  new KeyboardEvent('keydown', { cancelable: true, ...init });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function register(handlers: Parameters<typeof registerCommands>[0]) {
  cleanups.push(registerCommands(handlers));
}

describe('shortcutMatches on non-QWERTY and non-Latin layouts (#222)', () => {
  it('prefers logical event.key on French AZERTY instead of physical event.code', () => {
    const azertyCmdZ = key({ key: 'z', code: 'KeyW', metaKey: true });
    expect(shortcutMatches(azertyCmdZ, 'CmdOrCtrl+Z')).toBe(true);
    expect(shortcutMatches(azertyCmdZ, 'CmdOrCtrl+W')).toBe(false);

    const azertyCmdW = key({ key: 'w', code: 'KeyZ', metaKey: true });
    expect(shortcutMatches(azertyCmdW, 'CmdOrCtrl+W')).toBe(true);
    expect(shortcutMatches(azertyCmdW, 'CmdOrCtrl+Z')).toBe(false);

    const azertyShiftCmdA = key({ key: 'A', code: 'KeyQ', metaKey: true, shiftKey: true });
    expect(shortcutMatches(azertyShiftCmdA, 'Shift+CmdOrCtrl+A')).toBe(true);

    const azertyCmdMinus = key({ key: '-', code: 'Digit6', metaKey: true });
    expect(shortcutMatches(azertyCmdMinus, 'CmdOrCtrl+-')).toBe(true);
    expect(shortcutMatches(azertyCmdMinus, 'CmdOrCtrl+6')).toBe(false);

    // Traditional French AZERTY unshifted number row (`&`, `é`, `"`, `_`, `ç`, `à`).
    expect(shortcutMatches(key({ key: '&', code: 'Digit1', ctrlKey: true }), 'CmdOrCtrl+1')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: 'é', code: 'Digit2', ctrlKey: true }), 'CmdOrCtrl+2')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: '"', code: 'Digit3', ctrlKey: true }), 'CmdOrCtrl+3')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: '_', code: 'Digit8', ctrlKey: true }), 'CmdOrCtrl+8')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: 'ç', code: 'Digit9', ctrlKey: true }), 'CmdOrCtrl+9')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: 'à', code: 'Digit0', ctrlKey: true }), 'CmdOrCtrl+0')).toBe(
      true,
    );
    // Bound punctuation on a number-row key (e.g. Programmer Dvorak `[` on Digit2) stays logical.
    expect(shortcutMatches(key({ key: '[', code: 'Digit2', ctrlKey: true }), 'CmdOrCtrl+[')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: '[', code: 'Digit2', ctrlKey: true }), 'CmdOrCtrl+2')).toBe(
      false,
    );
  });

  it('prefers logical event.key on German QWERTZ', () => {
    const qwertzCmdY = key({ key: 'y', code: 'KeyZ', metaKey: true });
    expect(shortcutMatches(qwertzCmdY, 'CmdOrCtrl+Z')).toBe(false);
    expect(shortcutMatches(qwertzCmdY, 'CmdOrCtrl+Y')).toBe(true);

    const qwertzCmdZ = key({ key: 'z', code: 'KeyY', metaKey: true });
    expect(shortcutMatches(qwertzCmdZ, 'CmdOrCtrl+Z')).toBe(true);
  });

  it('prefers logical event.key on Dvorak and Colemak', () => {
    const dvorakCmdR = key({ key: 'r', code: 'KeyO', metaKey: true });
    expect(shortcutMatches(dvorakCmdR, 'CmdOrCtrl+R')).toBe(true);
    expect(shortcutMatches(dvorakCmdR, 'CmdOrCtrl+O')).toBe(false);

    const dvorakCmdComma = key({ key: ',', code: 'KeyW', metaKey: true });
    expect(shortcutMatches(dvorakCmdComma, 'CmdOrCtrl+W')).toBe(false);

    const colemakCmdF = key({ key: 'f', code: 'KeyE', metaKey: true });
    expect(shortcutMatches(colemakCmdF, 'CmdOrCtrl+F')).toBe(true);
    expect(shortcutMatches(colemakCmdF, 'CmdOrCtrl+E')).toBe(false);
  });

  it('matches shifted punctuation keys on QWERTY and Dvorak', () => {
    expect(
      shortcutMatches(
        key({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }),
        'Shift+CmdOrCtrl+[',
      ),
    ).toBe(true);
    expect(
      shortcutMatches(
        key({ key: '}', code: 'BracketRight', metaKey: true, shiftKey: true }),
        'Shift+CmdOrCtrl+]',
      ),
    ).toBe(true);
    expect(
      shortcutMatches(
        key({ key: '{', code: 'Minus', metaKey: true, shiftKey: true }),
        'Shift+CmdOrCtrl+[',
      ),
    ).toBe(true);
    expect(
      shortcutMatches(
        key({ key: '+', code: 'Equal', metaKey: true, shiftKey: true }),
        'Shift+CmdOrCtrl+=',
      ),
    ).toBe(true);
  });

  it('matches macOS Option-modified composed characters via physical event.code', () => {
    expect(
      shortcutMatches(
        key({ key: 'ß', code: 'KeyS', altKey: true, metaKey: true }),
        'Alt+CmdOrCtrl+S',
      ),
    ).toBe(true);
    expect(
      shortcutMatches(
        key({ key: '©', code: 'KeyG', altKey: true, metaKey: true }),
        'Alt+CmdOrCtrl+G',
      ),
    ).toBe(true);
    expect(
      shortcutMatches(
        key({ key: 'ƒ', code: 'KeyF', altKey: true, metaKey: true }),
        'Alt+CmdOrCtrl+F',
      ),
    ).toBe(true);
    // German macOS ⌥5 produces ASCII `[` on Digit5: physical code still resolves to 5, not `[`.
    expect(
      shortcutMatches(
        key({ key: '[', code: 'Digit5', altKey: true, metaKey: true }),
        'Alt+CmdOrCtrl+5',
      ),
    ).toBe(true);
    expect(
      shortcutMatches(
        key({ key: '[', code: 'Digit5', altKey: true, metaKey: true }),
        'Alt+CmdOrCtrl+[',
      ),
    ).toBe(false);
  });

  it('falls back to physical event.code for non-Latin layouts and IMEs', () => {
    // Cyrillic
    expect(shortcutMatches(key({ key: 'я', code: 'KeyZ', metaKey: true }), 'CmdOrCtrl+Z')).toBe(
      true,
    );
    expect(shortcutMatches(key({ key: 'я', code: 'KeyZ', metaKey: true }), 'CmdOrCtrl+W')).toBe(
      false,
    );
    // Greek
    expect(shortcutMatches(key({ key: 'ζ', code: 'KeyZ', metaKey: true }), 'CmdOrCtrl+Z')).toBe(
      true,
    );
    // Arabic
    expect(shortcutMatches(key({ key: 'ئ', code: 'KeyZ', metaKey: true }), 'CmdOrCtrl+Z')).toBe(
      true,
    );
    // CJK IME / Dead key
    expect(
      shortcutMatches(key({ key: 'Process', code: 'KeyF', metaKey: true }), 'CmdOrCtrl+F'),
    ).toBe(true);
    expect(
      shortcutMatches(key({ key: 'Dead', code: 'BracketLeft', metaKey: true }), 'CmdOrCtrl+['),
    ).toBe(true);
  });

  it('keeps special and named keys working', () => {
    expect(shortcutMatches(key({ key: ' ', code: 'Space' }), 'Space')).toBe(true);
    expect(
      shortcutMatches(key({ key: '+', code: 'NumpadAdd', metaKey: true }), 'CmdOrCtrl+Plus'),
    ).toBe(true);
    expect(shortcutMatches(key({ key: 'PageDown', code: 'PageDown' }), 'PageDown')).toBe(true);
    expect(shortcutMatches(key({ key: 'ArrowLeft', code: 'ArrowLeft' }), 'ArrowLeft')).toBe(true);
  });

  it('dispatches the intended command when contract order puts physical collisions earlier', () => {
    const open = vi.fn();
    const closeTab = vi.fn();
    const undoDelete = vi.fn();
    const rotateRight = vi.fn();
    register(() => ({
      'file.open': { run: open },
      'file.closeTab': { run: closeTab },
      'edit.undoDelete': { run: undoDelete },
      'view.rotateRight': { run: rotateRight },
    }));

    // AZERTY ⌘Z: code is KeyW (file.closeTab appears before edit.undoDelete in commands.json).
    expect(dispatchCommandKeydown(key({ key: 'z', code: 'KeyW', metaKey: true }))).toBe(true);
    expect(undoDelete).toHaveBeenCalledTimes(1);
    expect(closeTab).not.toHaveBeenCalled();

    // AZERTY ⌘W: code is KeyZ.
    expect(dispatchCommandKeydown(key({ key: 'w', code: 'KeyZ', metaKey: true }))).toBe(true);
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(undoDelete).toHaveBeenCalledTimes(1);

    // Dvorak ⌘R: code is KeyO (file.open appears before view.rotateRight).
    expect(dispatchCommandKeydown(key({ key: 'r', code: 'KeyO', metaKey: true }))).toBe(true);
    expect(rotateRight).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    // Dvorak ⌘,: code is KeyW; must not close the active tab.
    expect(dispatchCommandKeydown(key({ key: ',', code: 'KeyW', metaKey: true }))).toBe(false);
    expect(closeTab).toHaveBeenCalledTimes(1);

    // QWERTZ ⌘Y / Ctrl+Y: code is KeyZ; must not trigger edit.undoDelete.
    expect(dispatchCommandKeydown(key({ key: 'y', code: 'KeyZ', metaKey: true }))).toBe(false);
    expect(dispatchCommandKeydown(key({ key: 'y', code: 'KeyZ', ctrlKey: true }))).toBe(false);
    expect(undoDelete).toHaveBeenCalledTimes(1);

    // Cyrillic ⌘я (physical KeyZ): falls back to edit.undoDelete.
    expect(dispatchCommandKeydown(key({ key: 'я', code: 'KeyZ', metaKey: true }))).toBe(true);
    expect(undoDelete).toHaveBeenCalledTimes(2);
  });

  it('dispatches all three AZERTY number-row layout shortcuts without breaking letter or Zoom Out bindings', () => {
    const layoutSingle = vi.fn();
    const layoutTwoPage = vi.fn();
    const layoutScroll = vi.fn();
    const zoomOut = vi.fn();
    const actualSize = vi.fn();
    const zoomToFit = vi.fn();
    const zoomToWidth = vi.fn();
    const closeTab = vi.fn();
    const undoDelete = vi.fn();
    register(() => ({
      'view.layoutSingle': { run: layoutSingle },
      'view.layoutTwoPage': { run: layoutTwoPage },
      'view.layoutScroll': { run: layoutScroll },
      'view.zoomOut': { run: zoomOut },
      'view.actualSize': { run: actualSize },
      'view.zoomToFit': { run: zoomToFit },
      'view.zoomToWidth': { run: zoomToWidth },
      'file.closeTab': { run: closeTab },
      'edit.undoDelete': { run: undoDelete },
    }));

    expect(dispatchCommandKeydown(key({ key: '&', code: 'Digit1', ctrlKey: true }))).toBe(true);
    expect(dispatchCommandKeydown(key({ key: 'é', code: 'Digit2', ctrlKey: true }))).toBe(true);
    expect(dispatchCommandKeydown(key({ key: '"', code: 'Digit3', ctrlKey: true }))).toBe(true);
    expect(layoutSingle).toHaveBeenCalledTimes(1);
    expect(layoutTwoPage).toHaveBeenCalledTimes(1);
    expect(layoutScroll).toHaveBeenCalledTimes(1);

    expect(dispatchCommandKeydown(key({ key: '-', code: 'Digit6', ctrlKey: true }))).toBe(true);
    expect(dispatchCommandKeydown(key({ key: '_', code: 'Digit8', ctrlKey: true }))).toBe(true);
    expect(dispatchCommandKeydown(key({ key: 'ç', code: 'Digit9', ctrlKey: true }))).toBe(true);
    expect(dispatchCommandKeydown(key({ key: 'à', code: 'Digit0', ctrlKey: true }))).toBe(true);
    expect(zoomOut).toHaveBeenCalledTimes(1);
    expect(zoomToFit).toHaveBeenCalledTimes(1);
    expect(zoomToWidth).toHaveBeenCalledTimes(1);
    expect(actualSize).toHaveBeenCalledTimes(1);

    // AZERTY undo / closeTab and QWERTZ Ctrl+Y / undo stay isolated alongside DigitN support.
    expect(dispatchCommandKeydown(key({ key: 'z', code: 'KeyW', ctrlKey: true }))).toBe(true);
    expect(undoDelete).toHaveBeenCalledTimes(1);
    expect(closeTab).not.toHaveBeenCalled();

    expect(dispatchCommandKeydown(key({ key: 'w', code: 'KeyZ', ctrlKey: true }))).toBe(true);
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(undoDelete).toHaveBeenCalledTimes(1);

    expect(dispatchCommandKeydown(key({ key: 'y', code: 'KeyZ', ctrlKey: true }))).toBe(false);
    expect(undoDelete).toHaveBeenCalledTimes(1);
  });
});
