import contract from '../../../../../fixtures/contract/commands.json';

import { detectPlatform, type Platform } from '@/lib/platform';

/**
 * Every app command, read from the contract the native menu is built from
 * (`fixtures/contract/commands.json`), so a title or key equivalent is defined
 * once for the menu, the keyboard, and toolbar tooltips.
 */
export type CommandId = keyof typeof contract.commands;

interface CommandSpec {
  title: string;
  shortcut?: string;
  shortcutOther?: string;
  aliases?: readonly string[];
  accelerator?: boolean;
  allowInSearch?: boolean;
}

export interface CommandDefinition {
  id: CommandId;
  title: string;
  /** The key equivalent on this platform, in accelerator syntax. */
  shortcut: string | null;
  /** Keyboard-only alternatives, such as `+` for Zoom In. */
  aliases: readonly string[];
  /** Runs while the find field has focus (Find Next from inside the field, for one). */
  allowInSearch: boolean;
}

export interface MenuDefinition {
  id: string;
  title: string;
  items: readonly (CommandId | 'separator')[];
}

const specs = contract.commands as Record<CommandId, CommandSpec>;

export const COMMAND_IDS = Object.keys(specs) as CommandId[];

export const MENUS = contract.menus as readonly MenuDefinition[];

export function isCommandId(value: string): value is CommandId {
  return Object.hasOwn(specs, value);
}

export function commandDefinition(
  id: CommandId,
  platform: Platform = detectPlatform(),
): CommandDefinition {
  const spec = specs[id];
  const shortcut =
    platform === 'mac' ? (spec.shortcut ?? null) : (spec.shortcutOther ?? spec.shortcut ?? null);
  return {
    id,
    title: spec.title,
    shortcut,
    aliases: spec.aliases ?? [],
    allowInSearch: spec.allowInSearch === true,
  };
}

// ---- Shortcuts ---------------------------------------------------------------

export interface ParsedShortcut {
  /** `CmdOrCtrl`: ⌘ on macOS and Ctrl elsewhere. */
  primary: boolean;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** The key token as written: `D`, `=`, `[`, `ArrowLeft`, `F11`, `Plus`. */
  key: string;
}

export function parseShortcut(accelerator: string): ParsedShortcut {
  // Split on `+` separators but keep a trailing `+` key; the contract writes it as
  // `Plus`, so this only guards against a hand-written accelerator.
  const tokens = accelerator.split(/\+(?!$)/);
  const parsed: ParsedShortcut = {
    primary: false,
    meta: false,
    ctrl: false,
    alt: false,
    shift: false,
    key: tokens.at(-1) ?? '',
  };
  for (const token of tokens.slice(0, -1)) {
    switch (token.toLowerCase()) {
      case 'cmdorctrl':
      case 'commandorcontrol':
        parsed.primary = true;
        break;
      case 'cmd':
      case 'command':
      case 'super':
      case 'meta':
        parsed.meta = true;
        break;
      case 'ctrl':
      case 'control':
        parsed.ctrl = true;
        break;
      case 'alt':
      case 'option':
        parsed.alt = true;
        break;
      case 'shift':
        parsed.shift = true;
        break;
      default:
        throw new Error(`Unknown modifier ${token} in ${accelerator}`);
    }
  }
  return parsed;
}

const KEY_SYMBOLS: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  PageUp: '⇞',
  PageDown: '⇟',
  Home: '↖',
  End: '↘',
  Enter: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Plus: '+',
  '=': '+',
};

const OTHER_KEY_NAMES: Record<string, string> = {
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Del',
  Plus: '+',
  '=': '+',
};

/** `⌃⌘F` on macOS, `Ctrl+Shift+G` elsewhere, in the order each platform's menus use. */
export function formatShortcut(accelerator: string, platform: Platform = detectPlatform()): string {
  const shortcut = parseShortcut(accelerator);
  const key = shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key;
  if (platform === 'mac') {
    return [
      shortcut.ctrl ? '⌃' : '',
      shortcut.alt ? '⌥' : '',
      shortcut.shift ? '⇧' : '',
      shortcut.meta || shortcut.primary ? '⌘' : '',
      KEY_SYMBOLS[shortcut.key] ?? key,
    ].join('');
  }
  return [
    shortcut.ctrl || shortcut.primary ? 'Ctrl' : '',
    shortcut.meta ? 'Win' : '',
    shortcut.alt ? 'Alt' : '',
    shortcut.shift ? 'Shift' : '',
    OTHER_KEY_NAMES[shortcut.key] ?? key,
  ]
    .filter(Boolean)
    .join('+');
}

/**
 * Keys a reader says by name rather than symbol: `Space`, `Page Up`. Only bare
 * aliases are spelled out; a modified one keeps its platform's symbols.
 */
const SPELLED_KEYS: Record<string, string> = {
  Space: 'Space',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
  Home: 'Home',
  End: 'End',
  Enter: 'Enter',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ContextMenu: 'Menu Key',
};

/** `Space` or `Page Down`: a keyboard-only binding, as a reader would name it. */
export function formatKeyAlias(accelerator: string, platform: Platform = detectPlatform()): string {
  const binding = parseShortcut(accelerator);
  const spelled = SPELLED_KEYS[binding.key];
  const modified = binding.primary || binding.meta || binding.ctrl || binding.alt || binding.shift;
  return !modified && spelled !== undefined ? spelled : formatShortcut(accelerator, platform);
}

/** `Add Bookmark (⌘D)`: a tooltip naming a control and its key equivalent. */
export function commandTooltip(
  label: string,
  id: CommandId,
  platform: Platform = detectPlatform(),
): string {
  const { shortcut } = commandDefinition(id, platform);
  return shortcut ? `${label} (${formatShortcut(shortcut, platform)})` : label;
}

/** The physical key for a token. Matching on `code` survives ⌥ turning `S` into `ß`. */
function keyCode(key: string): string | null {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  switch (key) {
    case '=':
      return 'Equal';
    case '-':
      return 'Minus';
    case '[':
      return 'BracketLeft';
    case ']':
      return 'BracketRight';
    case '/':
      return 'Slash';
    case 'Plus':
      return 'NumpadAdd';
    default:
      return /^(Arrow\w+|F\d+|Page(Up|Down)|Home|End|Space|ContextMenu|Enter|Backspace|Delete)$/.test(
        key,
      )
        ? key
        : null;
  }
}

/** Shifted characters produced by punctuation keys on standard layouts (e.g. ⇧⌘[ emits `{`). */
const SHIFTED_PUNCTUATION: Record<string, string> = {
  '[': '{',
  ']': '}',
  '=': '+',
};

/**
 * Printable ASCII characters owned by letter, digit, or punctuation bindings that
 * must stay logical rather than falling back to physical `DigitN` (e.g. AZERTY
 * `Digit6` produces `-` for Zoom Out, Programmer Dvorak `Digit2` produces `[`).
 */
const DIGIT_FALLBACK_BLOCKED_KEY = /^[a-z0-9=+\-[\]/]$/i;

function isPrintableAscii(value: string): boolean {
  if (value.length !== 1) return false;
  const code = value.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}

function keyMatches(event: KeyboardEvent, key: string): boolean {
  if (key === 'Plus') return event.key === '+' || event.code === 'NumpadAdd';
  if (key === 'Space') return event.key === ' ' || event.code === 'Space';
  const code = keyCode(key);

  if (key.length === 1) {
    // When Option/Alt is held, macOS turns letters and digits into composed or
    // alternate characters (e.g. ⌥S → `ß`, German ⌥5 → `[`), so match the physical key.
    if (event.altKey) {
      return code !== null && event.code === code;
    }
    // Prefer the layout's logical character whenever the key produces printable ASCII,
    // so non-QWERTY layouts (AZERTY, QWERTZ, Dvorak, Colemak) do not misfire on `event.code` (#222).
    if (isPrintableAscii(event.key)) {
      if (event.key.toLowerCase() === key.toLowerCase()) return true;
      if (event.shiftKey && SHIFTED_PUNCTUATION[key] === event.key) return true;
      // Traditional AZERTY (and similar layouts) place unshifted symbols such as `&`,
      // `"`, `'`, `(`, `_` on the number row. Allow bounded `DigitN` fallback for digit
      // bindings as long as `event.key` is not itself a letter, digit, or bound punctuation.
      if (
        /^[0-9]$/.test(key) &&
        !event.shiftKey &&
        code !== null &&
        event.code === code &&
        !DIGIT_FALLBACK_BLOCKED_KEY.test(event.key)
      ) {
        return true;
      }
      return false;
    }
    // Non-Latin layouts and IMEs (e.g. Cyrillic `я`, Greek, Arabic, `Process`, `Dead`)
    // fall back to the physical key.
    return code !== null && event.code === code;
  }

  // Special / named keys (arrows, PageUp/PageDown, Function keys, Enter, Backspace, etc.).
  if (event.key.toLowerCase() === key.toLowerCase()) return true;
  return code !== null && event.code === code;
}

export function shortcutMatches(event: KeyboardEvent, accelerator: string): boolean {
  const shortcut = parseShortcut(accelerator);
  if (!keyMatches(event, shortcut.key)) return false;
  if (event.altKey !== shortcut.alt) return false;
  // `+` is a shifted key on most layouts, so Plus matches with or without Shift.
  if (shortcut.key !== 'Plus' && event.shiftKey !== shortcut.shift) return false;
  if (shortcut.primary && !shortcut.meta && !shortcut.ctrl) {
    // ⌘ or Ctrl, but not both: the app accepts either on any platform, as it always has.
    return event.metaKey !== event.ctrlKey;
  }
  return event.metaKey === shortcut.meta && event.ctrlKey === shortcut.ctrl;
}

/** Every binding for a command: its shortcut first, then keyboard-only aliases. */
export function commandBindings(definition: CommandDefinition): readonly string[] {
  return definition.shortcut ? [definition.shortcut, ...definition.aliases] : definition.aliases;
}
