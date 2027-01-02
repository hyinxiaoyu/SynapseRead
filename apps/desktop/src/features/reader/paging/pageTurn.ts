import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';

import {
  DEFAULT_WHEEL_SENSITIVITY,
  MAX_WHEEL_SENSITIVITY,
  MIN_WHEEL_SENSITIVITY,
  type PageTransition,
  type WheelSensitivity,
} from '@/types/domain';

export type TurnDirection = 1 | -1;
export type TurnZone = 'previous' | 'next';
export type TurnSource = 'vertical-wheel' | 'click' | 'swipe';

/** How much of each side of the page turns it when clicked, as in Books. */
export const CLICK_ZONE_FRACTION = 0.12;
/** A pointer that moved further than this between press and release was a drag. */
const CLICK_SLOP_PX = 4;
/**
 * A scrub that travelled this fraction of the page width commits the turn when
 * the fingers lift, as a page dragged past its own edge would.
 */
export const SCRUB_COMMIT_FRACTION = 0.18;
/**
 * The release distance is clamped to this range: below it a narrow page would
 * turn on a twitch, and above it a wide page would need a drag longer than a
 * comfortable two-finger swipe.
 */
export const SCRUB_COMMIT_MIN_PX = 50;
export const SCRUB_COMMIT_MAX_PX = 160;
/** Release speed, in px/ms, that commits a turn however short the travel was. */
export const SCRUB_COMMIT_VELOCITY = 0.45;
/** How far a scrub may be dragged past the end of the document, as a fraction. */
export const RUBBER_BAND_LIMIT_FRACTION = 0.35;
/** Wheel silence that ends a scrub: the fingers lifted without a commit. */
export const SCRUB_IDLE_MS = 90;
/** Minimum travel for an isolated single-sample horizontal swipe/notch to turn a page. */
export const SWIPE_THRESHOLD_PX = 50;
/** Standard pixel size for one line-mode horizontal wheel click (e.g. tilt wheel). */
export const WHEEL_LINE_PX = 40;
/** Page size assumed for `DOM_DELTA_PAGE` wheel events when no layout width exists. */
const FALLBACK_PAGE_PX = 800;
const DOM_DELTA_PIXEL = 0;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
/**
 * Standard Windows mouse horizontal wheel notches report pixel deltas of ±100 or
 * ±120 with zero vertical component. Below this, single pixel ticks keep flowing
 * through live continuous scrub.
 */
const DISCRETE_PIXEL_WHEEL_PX = 100;
/**
 * A wheel event this much faster than the one before it is a new physical flick,
 * not the decaying inertial tail of the one before. Trackpads keep emitting
 * `wheel` events for 400–800 ms after the fingers lift, and those must not turn
 * another page; a fresh flick must, without waiting for the tail to die.
 */
const MOMENTUM_SPIKE_RATIO = 1.6;
const MOMENTUM_SPIKE_SLACK = 2;
/** How much of the gesture the release velocity is measured over. */
const VELOCITY_WINDOW_MS = 80;
/** Marks the animations this module starts, so a new turn cancels only the last one. */
export const PAGE_TURN_ANIMATION_ID = 'page-turn';

const INTERACTIVE =
  'a[href], button, input, textarea, select, summary, label, [role="button"], [role="link"], [contenteditable="true"], [data-annotation-id], [data-no-page-turn], table[data-synapse-wide-table="true"]';
const CODE_CONTENT = 'pre, code';

/** Which zone a point is in, if any. Everything beside the page counts too. */
export function zoneAt(
  x: number,
  page: { left: number; width: number },
  rtl = false,
): TurnZone | null {
  if (page.width <= 0) return null;
  const zone = page.width * CLICK_ZONE_FRACTION;
  if (x < page.left + zone) return rtl ? 'next' : 'previous';
  if (x > page.left + page.width - zone) return rtl ? 'previous' : 'next';
  return null;
}

/**
 * Whether a point is over a glyph. A click there belongs to the text (placing a
 * caret, starting a double-click), so it never turns the page. Works in any
 * document, the EPUB chapter frames included.
 */
export function isOverText(doc: Document, x: number, y: number): boolean {
  const withPosition = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  let node: Node | null = null;
  let offset = 0;
  if (typeof withPosition.caretPositionFromPoint === 'function') {
    const position = withPosition.caretPositionFromPoint(x, y);
    node = position?.offsetNode ?? null;
    offset = position?.offset ?? 0;
  } else if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(x, y);
    node = range?.startContainer ?? null;
    offset = range?.startOffset ?? 0;
  }
  if (!node || node.nodeType !== Node.TEXT_NODE) return false;
  const length = (node as Text).length;
  const range = doc.createRange();
  range.setStart(node, Math.max(0, offset - 1));
  range.setEnd(node, Math.min(length, offset + 1));
  for (const rect of range.getClientRects()) {
    if (x >= rect.left - 1 && x <= rect.right + 1 && y >= rect.top - 1 && y <= rect.bottom + 1) {
      return true;
    }
  }
  return false;
}

const SCROLLABLE_OVERFLOW_Y = new Set(['auto', 'scroll', 'overlay']);
const SCROLLABLE_OVERFLOW_X = new Set(['auto', 'scroll', 'overlay']);

function parentElementOf(node: Node): Element | null {
  const parent = node.parentElement ?? node.parentNode;
  return parent && parent.nodeType === 1 ? (parent as Element) : null;
}

/**
 * Whether `target` sits inside a horizontally scrollable nested container (such
 * as a wide EPUB table, #252) strictly inside `boundary` that still has room to
 * scroll in `direction` (`1` = physical right, `-1` = physical left). Once the
 * container reaches its scroll edge, this returns `false` so a subsequent swipe
 * turns the page.
 */
export function hasHorizontalScrollableAncestor(
  target: EventTarget | null,
  boundary: Element | null,
  direction?: TurnDirection,
): boolean {
  if (!target || typeof (target as Node).nodeType !== 'number') return false;
  const node = target as Node;
  let current: Element | null = node.nodeType === 1 ? (node as Element) : parentElementOf(node);
  while (current) {
    const doc = current.ownerDocument;
    if (current === boundary || current === doc?.body || current === doc?.documentElement) {
      break;
    }
    if (current.hasAttribute?.('data-no-page-turn')) return true;
    const view = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
    const computed =
      view && typeof view.getComputedStyle === 'function' ? view.getComputedStyle(current) : null;
    const overflowX = computed?.overflowX ?? '';
    if (SCROLLABLE_OVERFLOW_X.has(overflowX) && current.scrollWidth > current.clientWidth + 1) {
      if (direction === undefined) return true;
      const isRtlContainer = computed?.direction === 'rtl';
      if (isRtlContainer) {
        if (
          direction > 0
            ? current.scrollLeft < -1
            : Math.abs(current.scrollLeft) + current.clientWidth < current.scrollWidth - 1
        ) {
          return true;
        }
      } else if (
        direction > 0
          ? current.scrollLeft + current.clientWidth < current.scrollWidth - 1
          : current.scrollLeft > 1
      ) {
        return true;
      }
    }
    current = parentElementOf(current);
  }
  return false;
}

/**
 * Whether `target` sits inside a vertically scrollable nested container (or a
 * `[data-no-page-turn]` region) strictly inside `boundary` (or below `body` /
 * `documentElement` inside an EPUB chapter iframe). Uses `nodeType` and
 * `ownerDocument.defaultView` instead of `instanceof` so cross-realm documents
 * work reliably.
 */
export function hasScrollableAncestor(
  target: EventTarget | null,
  boundary: Element | null,
  direction?: TurnDirection,
): boolean {
  if (!target || typeof (target as Node).nodeType !== 'number') return false;
  const node = target as Node;
  let current: Element | null = node.nodeType === 1 ? (node as Element) : parentElementOf(node);
  while (current) {
    const doc = current.ownerDocument;
    if (current === boundary || current === doc?.body || current === doc?.documentElement) {
      break;
    }
    if (current.hasAttribute?.('data-no-page-turn')) return true;
    const view = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
    const overflowY =
      view && typeof view.getComputedStyle === 'function'
        ? view.getComputedStyle(current).overflowY
        : '';
    if (SCROLLABLE_OVERFLOW_Y.has(overflowY) && current.scrollHeight > current.clientHeight + 1) {
      if (
        direction === undefined ||
        (direction > 0
          ? current.scrollTop + current.clientHeight < current.scrollHeight - 1
          : current.scrollTop > 1)
      ) {
        return true;
      }
    }
    current = parentElementOf(current);
  }
  return false;
}

/** Over a link, a control, a highlight, a code block, or text: the click is the reader's. */
export function isOverContent(target: EventTarget | null, x: number, y: number): boolean {
  const node = target as Node | null;
  const element = node && node.nodeType === 3 ? parentElementOf(node) : (target as Element | null);
  if (!element || typeof element.closest !== 'function') return false;
  if (element.closest(INTERACTIVE) || element.closest(CODE_CONTENT)) return true;
  return isOverText(element.ownerDocument, x, y);
}

/** What a page reports about the pointer, in the top window's client coordinates. */
export type PageGestureSample =
  | { kind: 'down'; x: number; y: number; hasSelection: boolean }
  | { kind: 'move'; x: number; y: number; overContent: boolean }
  | { kind: 'leave' }
  | { kind: 'click'; x: number; y: number; overContent: boolean; hasSelection: boolean };

export interface WheelSample {
  deltaX: number;
  deltaY: number;
  deltaMode?: number | undefined;
  ctrlKey: boolean;
  metaKey?: boolean | undefined;
  altKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  buttons?: number | undefined;
  defaultPrevented?: boolean | undefined;
  target?: EventTarget | null | undefined;
}

/** Converts a wheel delta in pixel, line, or page units into CSS pixels. */
export function normalizeWheelDelta(
  delta: number,
  deltaMode: number | undefined,
  pageSize: number,
): number {
  if (deltaMode === DOM_DELTA_LINE) return delta * WHEEL_LINE_PX;
  if (deltaMode === DOM_DELTA_PAGE) return delta * (pageSize > 0 ? pageSize : FALLBACK_PAGE_PX);
  return delta;
}

function isDiscreteWheel(wheel: WheelSample, mode: number, scrubIdle: boolean): boolean {
  if (mode === DOM_DELTA_LINE || mode === DOM_DELTA_PAGE) return true;
  return scrubIdle && wheel.deltaY === 0 && Math.abs(wheel.deltaX) >= DISCRETE_PIXEL_WHEEL_PX;
}

/** What the page should do next about one wheel gesture. */
export type ScrubUpdate =
  | { kind: 'start' }
  | { kind: 'move'; displacement: number }
  | { kind: 'end'; velocity: number; committed: TurnDirection | null };

/**
 * A scrub is dragged past the end of the document: it still follows the fingers,
 * but ever less, so the page never leaves the pane and never tears away.
 */
export function rubberBand(displacement: number, limit: number): number {
  if (limit <= 0) return 0;
  const magnitude = Math.abs(displacement);
  const damped = limit * (1 - Math.exp(-magnitude / limit));
  return displacement < 0 ? -damped : damped;
}

/** The direction a displacement of the strip means: positive travels forward. */
export function directionOf(displacement: number): TurnDirection {
  return displacement < 0 ? -1 : 1;
}

/**
 * The release travel, in px, that commits a scrub on a page `pageWidth` wide:
 * `18%` of the width, kept within `SCRUB_COMMIT_MIN_PX`–`SCRUB_COMMIT_MAX_PX`.
 */
export function scrubCommitDistance(pageWidth: number): number {
  const fraction = Math.max(pageWidth, 0) * SCRUB_COMMIT_FRACTION;
  return Math.min(Math.max(fraction, SCRUB_COMMIT_MIN_PX), SCRUB_COMMIT_MAX_PX);
}

const IDLE = 0;
const SCRUBBING = 1;
const SETTLING = 2;

interface Sample {
  deltaX: number;
  at: number;
}

export interface WheelScrubContext {
  /** The page width in px, measured once per gesture; thresholds scale with it. */
  pageWidth: () => number;
  /**
   * The width of the surface the fingers move, when it differs from the page —
   * a full-area slide pane inside a narrower reading measure. Defaults to
   * `pageWidth`, so a whole-page drag still ends the gesture at the right edge.
   */
  surfaceWidth?: () => number;
  /** Whether a page exists in that direction; a scrub toward nothing rubber-bands. */
  canTurn: (direction: TurnDirection) => boolean;
}

/**
 * Turns horizontal trackpad travel into a page scrub.
 *
 * The old controller waited for 50 px of travel, turned once, then ignored every
 * wheel event for 300 ms of silence. That made the page jump instead of following
 * the fingers, and it swallowed a second flick made while the first one's
 * momentum was still decaying. This one reports every event so the page can move
 * 1:1, commits while the fingers are still down once a whole page has been
 * dragged, and then absorbs the decaying inertial tail — starting a new scrub the
 * moment a faster event or a reversed one shows a new physical flick.
 *
 * It is a plain state machine over `(deltaX, timestamp)` pairs so the physics can
 * be tested without a DOM or a clock.
 */
export class WheelScrub {
  private phase = IDLE;
  private travel = 0;
  private samples: Sample[] = [];
  private width = 0;
  private surfaceWidth = 0;
  private lastDeltaX = 0;
  private lastAbs = 0;
  private lastAt = 0;
  private context: WheelScrubContext | null = null;

  /** Whether a continuous scrub or active inertial tail is still in progress. */
  isScrubbing(at = this.lastAt): boolean {
    this.expireSettling(at);
    return this.phase !== IDLE;
  }

  /**
   * Whether the fingers are still down on a scrub that has not been released.
   * A settled turn is not dragging: it has already committed and must be left
   * alone.
   */
  isDragging(): boolean {
    return this.phase === SCRUBBING;
  }

  /** Feeds one horizontal wheel event, and says what the page should do. */
  push(deltaX: number, at: number, context: WheelScrubContext): readonly ScrubUpdate[] {
    this.expireSettling(at);
    if (this.phase === SETTLING) {
      if (!this.isNewFlick(deltaX)) {
        this.lastDeltaX = deltaX;
        this.lastAbs = Math.abs(deltaX);
        this.lastAt = at;
        return [];
      }
      return this.start(deltaX, at, context);
    }
    if (this.phase === IDLE) return this.start(deltaX, at, context);
    return this.advance(deltaX, at);
  }

  /** The wheel has been quiet for `SCRUB_IDLE_MS`: the fingers are off the pad. */
  release(at: number): readonly ScrubUpdate[] {
    if (this.phase === SETTLING) {
      this.phase = IDLE;
      this.travel = 0;
      return [];
    }
    if (this.phase === IDLE) return [];
    const velocity = this.velocity(at);
    const committed = this.commitDirection(velocity);
    // `release` only runs after `SCRUB_IDLE_MS` of silence, so a commit here ends
    // the gesture directly instead of entering `SETTLING` with no timer to clear it.
    this.phase = IDLE;
    this.travel = 0;
    return [{ kind: 'end', velocity, committed }];
  }

  /** Forgets any gesture, as when the reader is deactivated mid-scrub. */
  reset(): void {
    this.phase = IDLE;
    this.travel = 0;
    this.samples = [];
    this.lastDeltaX = 0;
    this.lastAbs = 0;
    this.lastAt = 0;
    this.context = null;
  }

  /** Refreshes the settling timestamp after synchronous turn/capture callbacks finish. */
  touch(at: number): void {
    if (this.phase === SETTLING && at > this.lastAt) {
      this.lastAt = at;
    }
  }

  private expireSettling(at: number): void {
    if (this.phase === SETTLING && at - this.lastAt >= SCRUB_IDLE_MS) {
      this.phase = IDLE;
      this.travel = 0;
    }
  }

  private start(deltaX: number, at: number, context: WheelScrubContext): readonly ScrubUpdate[] {
    this.phase = SCRUBBING;
    this.travel = 0;
    this.samples = [];
    this.lastDeltaX = 0;
    this.lastAbs = 0;
    this.lastAt = at;
    this.context = context;
    // One layout read per gesture, not one per wheel event.
    this.width = Math.max(context.pageWidth(), 1);
    this.surfaceWidth = Math.max(context.surfaceWidth?.() ?? this.width, 1);
    return [{ kind: 'start' }, ...this.advance(deltaX, at)];
  }

  private advance(deltaX: number, at: number): readonly ScrubUpdate[] {
    this.travel += deltaX;
    this.samples.push({ deltaX, at });
    if (this.samples.length > 32) this.samples.shift();
    this.lastDeltaX = deltaX;
    this.lastAbs = Math.abs(deltaX);
    this.lastAt = at;
    const direction = directionOf(this.travel);
    if (Math.abs(this.travel) >= this.surfaceWidth && this.canTurn(direction)) {
      // A whole surface has been dragged: the turn is made under the fingers, and
      // everything after this in the same gesture is inertia.
      return this.finish(this.velocity(at), direction, at);
    }
    return [{ kind: 'move', displacement: this.displacement() }];
  }

  private canTurn(direction: TurnDirection): boolean {
    return this.context?.canTurn(direction) ?? true;
  }

  private displacement(): number {
    if (this.canTurn(directionOf(this.travel))) return this.travel;
    return rubberBand(this.travel, this.width * RUBBER_BAND_LIMIT_FRACTION);
  }

  private commitDirection(velocity: number): TurnDirection | null {
    if (this.travel === 0) return null;
    const direction = directionOf(this.travel);
    if (!this.canTurn(direction)) return null;
    if (Math.abs(this.travel) >= scrubCommitDistance(this.width)) return direction;
    // Isolated single-sample flicks or notches have no time span for velocity.
    if (this.samples.length === 1 && Math.abs(this.travel) >= SWIPE_THRESHOLD_PX) {
      return direction;
    }
    // A short but fast flick still turns, as it does in Books.
    if (Math.abs(velocity) >= SCRUB_COMMIT_VELOCITY && directionOf(velocity) === direction) {
      return direction;
    }
    return null;
  }

  private finish(velocity: number, committed: TurnDirection, at: number): readonly ScrubUpdate[] {
    this.phase = SETTLING;
    this.travel = 0;
    this.lastAt = at;
    return [{ kind: 'end', velocity, committed }];
  }

  private isNewFlick(deltaX: number): boolean {
    if (Math.abs(deltaX) > this.lastAbs * MOMENTUM_SPIKE_RATIO + MOMENTUM_SPIKE_SLACK) return true;
    // Inertia only ever decays one way; a reversal is a new gesture.
    return (
      deltaX !== 0 && this.lastDeltaX !== 0 && Math.sign(deltaX) !== Math.sign(this.lastDeltaX)
    );
  }

  private velocity(at: number): number {
    return measureWheelVelocity(this.samples, (sample) => sample.deltaX, at);
  }
}

function measureWheelVelocity<T extends { at: number }>(
  samples: readonly T[],
  deltaOf: (sample: T) => number,
  at: number,
): number {
  // Measured over the last moments of the gesture, not up to `at`: the release
  // fires after the wheel has been quiet, and would otherwise average in nothing.
  const end = samples.at(-1)?.at ?? at;
  const recent = samples.filter((sample) => end - sample.at <= VELOCITY_WINDOW_MS);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last) return 0;
  const span = last.at - first.at;
  if (span <= 0) return 0;
  let travel = 0;
  for (let index = 1; index < recent.length; index += 1) {
    const sample = recent[index];
    if (sample) travel += deltaOf(sample);
  }
  return travel / span;
}

const VERTICAL_ACCUMULATING = 1;

/** Vertical wheel gesture thresholds derived from a `1..=5` sensitivity level. */
export interface VerticalWheelThresholds {
  readonly value: WheelSensitivity;
  readonly label: string;
  /** Accumulated vertical px required to commit mid-gesture (and discrete line/page travel). */
  readonly travelPx: number;
  /** Minimum pure-vertical single-sample delta (px) committed on idle release. */
  readonly singleDetentMinPx: number;
  /** Minimum accumulated px required alongside `SCRUB_COMMIT_VELOCITY` on idle release. */
  readonly fastFlickMinPx: number;
}

const THRESHOLDS_VERY_LOW: VerticalWheelThresholds = {
  value: 1,
  label: 'Very low',
  travelPx: 64,
  singleDetentMinPx: 24,
  fastFlickMinPx: 38,
};

const THRESHOLDS_LOW: VerticalWheelThresholds = {
  value: 2,
  label: 'Low',
  travelPx: 48,
  singleDetentMinPx: 16,
  fastFlickMinPx: 28,
};

const THRESHOLDS_NORMAL: VerticalWheelThresholds = {
  value: 3,
  label: 'Normal',
  travelPx: 32,
  singleDetentMinPx: 10,
  fastFlickMinPx: 20,
};

const THRESHOLDS_HIGH: VerticalWheelThresholds = {
  value: 4,
  label: 'High',
  travelPx: 20,
  singleDetentMinPx: 6,
  fastFlickMinPx: 12,
};

const THRESHOLDS_VERY_HIGH: VerticalWheelThresholds = {
  value: 5,
  label: 'Very high',
  travelPx: 12,
  singleDetentMinPx: 4,
  fastFlickMinPx: 8,
};

export const WHEEL_SENSITIVITY_OPTIONS: readonly VerticalWheelThresholds[] = [
  THRESHOLDS_VERY_LOW,
  THRESHOLDS_LOW,
  THRESHOLDS_NORMAL,
  THRESHOLDS_HIGH,
  THRESHOLDS_VERY_HIGH,
];

/** Clamps any incoming numeric sensitivity to a valid `1..=5` level (`3` fallback). */
export function clampWheelSensitivity(value: number | undefined): WheelSensitivity {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_WHEEL_SENSITIVITY;
  const rounded = Math.round(value);
  if (rounded <= MIN_WHEEL_SENSITIVITY) return 1;
  if (rounded === 2) return 2;
  if (rounded === 3) return 3;
  if (rounded === 4) return 4;
  return MAX_WHEEL_SENSITIVITY >= 5 ? 5 : 3;
}

/** Resolves vertical wheel thresholds for sensitivity `1..=5` (`3` = `Normal` default). */
export function resolveVerticalWheelThresholds(
  sensitivity?: number | undefined,
): VerticalWheelThresholds {
  switch (clampWheelSensitivity(sensitivity)) {
    case 1:
      return THRESHOLDS_VERY_LOW;
    case 2:
      return THRESHOLDS_LOW;
    case 3:
      return THRESHOLDS_NORMAL;
    case 4:
      return THRESHOLDS_HIGH;
    case 5:
      return THRESHOLDS_VERY_HIGH;
  }
}

interface VerticalSample {
  deltaY: number;
  deltaX: number;
  at: number;
}

/**
 * Turns vertical trackpad and low-delta wheel streams into single committed page
 * turns (`IDLE -> ACCUMULATING -> SETTLING`), absorbing the remainder of the
 * active same-direction scroll gesture (including fluctuations and inertial
 * tails) while breaking immediately on direction reversals or after `SCRUB_IDLE_MS`
 * of quiet.
 */
export class VerticalWheelTurn {
  private phase = IDLE;
  private travel = 0;
  private samples: VerticalSample[] = [];
  private lastDeltaY = 0;
  private lastAt = 0;
  private thresholds: VerticalWheelThresholds;

  constructor(sensitivity?: number | undefined) {
    this.thresholds = resolveVerticalWheelThresholds(sensitivity);
  }

  /**
   * Updates sensitivity thresholds and clears any accumulated travel so stale
   * partial movement from an earlier setting cannot trigger an unexpected turn.
   */
  setSensitivity(sensitivity: number | undefined): void {
    const next = resolveVerticalWheelThresholds(sensitivity);
    if (next.value !== this.thresholds.value) {
      this.thresholds = next;
      this.reset();
    }
  }

  /** Whether an active accumulation or momentum latch is still in progress. */
  isActive(at = this.lastAt): boolean {
    if (this.phase === SETTLING && at - this.lastAt >= SCRUB_IDLE_MS) {
      this.reset();
    }
    return this.phase !== IDLE && at - this.lastAt < SCRUB_IDLE_MS;
  }

  /**
   * Flushes any expired accumulation as an isolated detent or fast flick before
   * resetting. Prevents slow detents from being dropped when an input event
   * arrives ahead of the idle timer.
   */
  flushExpired(at: number): TurnDirection | null {
    if (this.phase === IDLE || at - this.lastAt < SCRUB_IDLE_MS) return null;
    const committed =
      this.phase === VERTICAL_ACCUMULATING
        ? this.commitOnRelease(this.lastAt + SCRUB_IDLE_MS)
        : null;
    this.reset();
    return committed;
  }

  /**
   * Absorbs a wheel event if this controller is actively settling a committed
   * flick's ramp-up or decaying inertial tail without starting a new gesture.
   */
  absorbSettling(deltaY: number, at: number): boolean {
    if (this.phase !== SETTLING || deltaY === 0) return false;
    if (at - this.lastAt >= SCRUB_IDLE_MS) {
      this.reset();
      return false;
    }
    return this.tryAbsorbSettling(deltaY, at);
  }

  /** Feeds one vertical pixel-mode wheel event, returning a committed direction if any. */
  push(deltaY: number, at: number, deltaX = 0): TurnDirection | null {
    this.expire(at);
    if (deltaY === 0) return null;
    if (this.phase === SETTLING) {
      if (this.tryAbsorbSettling(deltaY, at)) return null;
      return this.start(deltaY, at, deltaX);
    }
    if (this.phase === IDLE) {
      return this.start(deltaY, at, deltaX);
    }
    return this.advance(deltaY, at, deltaX);
  }

  /** Called after `SCRUB_IDLE_MS` of quiet: commits isolated detents or fast flicks. */
  release(at: number): TurnDirection | null {
    if (this.phase === SETTLING) {
      this.reset();
      return null;
    }
    if (this.phase === IDLE) return null;
    const committed = this.commitOnRelease(at);
    this.reset();
    return committed;
  }

  /** Clears all accumulated travel and momentum latch state. */
  reset(): void {
    this.phase = IDLE;
    this.travel = 0;
    this.samples = [];
    this.lastDeltaY = 0;
    this.lastAt = 0;
  }

  /** Refreshes the settling timestamp after synchronous turn/capture callbacks finish. */
  touch(at: number): void {
    if (this.phase === SETTLING && at > this.lastAt) {
      this.lastAt = at;
    }
  }

  private expire(at: number): void {
    if (this.phase !== IDLE && at - this.lastAt >= SCRUB_IDLE_MS) {
      this.reset();
    }
  }

  private tryAbsorbSettling(deltaY: number, at: number): boolean {
    const reversed = this.lastDeltaY !== 0 && Math.sign(deltaY) !== Math.sign(this.lastDeltaY);
    if (reversed) return false;
    this.lastDeltaY = deltaY;
    this.lastAt = at;
    return true;
  }

  private start(deltaY: number, at: number, deltaX: number): TurnDirection | null {
    this.phase = VERTICAL_ACCUMULATING;
    this.travel = 0;
    this.samples = [];
    this.lastDeltaY = 0;
    this.lastAt = at;
    return this.advance(deltaY, at, deltaX);
  }

  private advance(deltaY: number, at: number, deltaX: number): TurnDirection | null {
    if (this.travel !== 0 && Math.sign(deltaY) !== Math.sign(this.travel)) {
      this.travel = 0;
      this.samples = [];
    }
    this.travel += deltaY;
    this.samples.push({ deltaY, deltaX, at });
    if (this.samples.length > 32) this.samples.shift();
    this.lastDeltaY = deltaY;
    this.lastAt = at;
    if (Math.abs(this.travel) >= this.thresholds.travelPx) {
      const direction = directionOf(this.travel);
      this.phase = SETTLING;
      this.travel = 0;
      this.samples = [];
      return direction;
    }
    return null;
  }

  private commitOnRelease(at: number): TurnDirection | null {
    if (this.travel === 0) return null;
    const direction = directionOf(this.travel);
    const first = this.samples[0];
    if (
      this.samples.length === 1 &&
      first !== undefined &&
      first.deltaX === 0 &&
      Math.abs(this.travel) >= this.thresholds.singleDetentMinPx
    ) {
      return direction;
    }
    const velocity = measureWheelVelocity(this.samples, (sample) => sample.deltaY, at);
    if (
      Math.abs(this.travel) >= this.thresholds.fastFlickMinPx &&
      Math.abs(velocity) >= SCRUB_COMMIT_VELOCITY &&
      directionOf(velocity) === direction
    ) {
      return direction;
    }
    return null;
  }
}

export interface PageTurnGestures {
  /** The zone under the pointer, for a direction cursor. */
  zone: TurnZone | null;
  /** For pages in another document (EPUB chapters), which forward their events. */
  handleSample: (sample: PageGestureSample) => void;
  /** Whether a wheel event was a swipe the page used; the caller then cancels it. */
  handleWheel: (wheel: WheelSample) => boolean;
}

export interface UsePageTurnGesturesOptions {
  enabled: boolean;
  /**
   * Whether left/right edge click zones and hover cursors are active.
   * Defaults to `true`; continuous-scroll modes set `false` so only wheel
   * boundary turns participate (#258).
   */
  clickZones?: boolean | undefined;
  /** Mirrors click zones and horizontal swipes for right-to-left books. */
  rtl?: boolean | undefined;
  areaRef: RefObject<HTMLElement | null>;
  pageRef?: RefObject<HTMLElement | null> | undefined;
  /**
   * The width of the surface a slide scrub moves, when it differs from the page
   * (a full-area slide pane inside a narrower reading measure). Defaults to the
   * page width.
   */
  scrubWidth?: (() => number) | undefined;
  onTurn: (direction: TurnDirection, meta: { source: TurnSource }) => void;
  /** False while the page scrolls sideways itself (a zoomed PDF). */
  canSwipe?: (() => boolean) | undefined;
  /** Whether a page exists in that direction, for the end-of-document rubber band. */
  canTurn?: ((direction: TurnDirection) => boolean) | undefined;
  /** Additional selection check (e.g. an EPUB chapter iframe) beyond the host document. */
  hasSelection?: (() => boolean) | undefined;
  /**
   * Whether vertical wheel events turn pages instead of scrolling natively.
   * Defaults to `false` so continuous-scrolling readers keep native vertical scroll.
   */
  verticalWheel?: boolean | ((direction: TurnDirection, wheel: WheelSample) => boolean) | undefined;
  /** Vertical wheel turn sensitivity (`1..=5`, default `3`). Higher turns with less movement. */
  wheelSensitivity?: number | undefined;
  onScrubStart?: (() => void) | undefined;
  /** Follows the fingers: px of travel, signed, already rubber-banded. */
  onScrubMove?: ((displacement: number) => void) | undefined;
  onScrubEnd?: ((velocity: number, committed: TurnDirection | null) => void) | undefined;
}

interface DiscreteWheelState {
  mode: number | undefined;
  travel: number;
  timer: number | undefined;
  fractionalStream: boolean;
  settledDirection: TurnDirection | 0;
  settledAt: number;
}

interface NotchTail {
  delta: number;
  peak: number;
  at: number;
}

function clearDiscreteState(state: DiscreteWheelState): void {
  state.mode = undefined;
  state.travel = 0;
  state.fractionalStream = false;
  state.settledDirection = 0;
  state.settledAt = 0;
  window.clearTimeout(state.timer);
  state.timer = undefined;
}

function absorbTailInto(
  tailRef: { current: NotchTail | null },
  delta: number,
  at: number,
): boolean {
  const tail = tailRef.current;
  if (!tail || at - tail.at > SCRUB_IDLE_MS) return false;
  if (Math.sign(delta) !== Math.sign(tail.delta)) return false;
  if (Math.abs(delta) >= tail.peak) return false;
  tailRef.current = { delta, peak: tail.peak, at };
  return true;
}

/** Whether `selection` spans non-whitespace text rather than a caret or blank click snap. */
export function hasTextSelection(selection: Selection | null | undefined): selection is Selection {
  if (!selection || selection.isCollapsed) return false;
  if (typeof selection.rangeCount === 'number' && selection.rangeCount === 0) return false;
  return selection.toString().trim() !== '';
}

/** Whether `doc` currently holds a non-whitespace text selection. */
export function hasSelectionIn(doc: Document): boolean {
  return hasTextSelection(doc.getSelection());
}

/** The clock the scrub runs on. Wall time, so fake timers drive it in tests. */
function now(): number {
  return Date.now();
}

/**
 * Page turns from the page itself: clicks in the outer edges of the page and
 * wheel swipes/notches. Neither click turn ever starts on top of text, so
 * selecting text works everywhere, edges included.
 *
 * A horizontal swipe is reported live through `onScrubStart` / `onScrubMove` /
 * `onScrubEnd`, so the page can follow the fingers and only then commit or
 * spring back. Without those callbacks a swipe turns one page, as before.
 *
 * `areaRef` is where gestures are heard; zones are measured on `pageRef` (the
 * page, which can be narrower than the area) or else the area.
 */
export function usePageTurnGestures({
  enabled,
  clickZones = true,
  rtl = false,
  areaRef,
  pageRef,
  scrubWidth,
  onTurn,
  canSwipe,
  canTurn,
  hasSelection,
  verticalWheel = false,
  wheelSensitivity,
  onScrubStart,
  onScrubMove,
  onScrubEnd,
}: UsePageTurnGesturesOptions): PageTurnGestures {
  const [zone, setZone] = useState<TurnZone | null>(null);
  const resolvedSensitivity = clampWheelSensitivity(wheelSensitivity);
  const verticalThresholds = resolveVerticalWheelThresholds(resolvedSensitivity);
  const latest = useRef({
    enabled,
    clickZones,
    rtl,
    onTurn,
    canSwipe,
    canTurn,
    hasSelection,
    verticalWheel,
    verticalThresholds,
    onScrubStart,
    onScrubMove,
    onScrubEnd,
  });
  useEffect(() => {
    latest.current = {
      enabled,
      clickZones,
      rtl,
      onTurn,
      canSwipe,
      canTurn,
      hasSelection,
      verticalWheel,
      verticalThresholds,
      onScrubStart,
      onScrubMove,
      onScrubEnd,
    };
  });
  const press = useRef<{ x: number; y: number; hadSelection: boolean } | null>(null);
  const idleTimer = useRef<number | undefined>(undefined);
  const discreteState = useRef<DiscreteWheelState>({
    mode: undefined,
    travel: 0,
    timer: undefined,
    fractionalStream: false,
    settledDirection: 0,
    settledAt: 0,
  });
  /**
   * The notch that last turned a page, while the events after it may still be that
   * gesture's inertia. A mouse notch is a single event; a trackpad flick is a
   * decaying stream at about one event a frame, and its first events are as large
   * as a notch. Without this, every event of a fast flick reads as its own notch.
   * `peak` is the magnitude the gesture started at, which inertia never exceeds.
   */
  const notchTail = useRef<NotchTail | null>(null);
  const verticalIdleTimer = useRef<number | undefined>(undefined);
  const verticalDiscreteState = useRef<DiscreteWheelState>({
    mode: undefined,
    travel: 0,
    timer: undefined,
    fractionalStream: false,
    settledDirection: 0,
    settledAt: 0,
  });
  const verticalNotchTail = useRef<NotchTail | null>(null);
  const [scrub] = useState(() => new WheelScrub());
  const [verticalTurn] = useState(() => new VerticalWheelTurn(resolvedSensitivity));
  const appliedSensitivityRef = useRef<WheelSensitivity>(resolvedSensitivity);

  const zoneFor = useCallback(
    (x: number): TurnZone | null => {
      const page = pageRef?.current ?? areaRef.current;
      if (!page) return null;
      const rect = page.getBoundingClientRect();
      return zoneAt(x, rect, latest.current.rtl);
    },
    [areaRef, pageRef],
  );

  const handleSample = useCallback(
    (sample: PageGestureSample) => {
      if (!latest.current.enabled || !latest.current.clickZones) {
        setZone(null);
        return;
      }
      const externalSelection = latest.current.hasSelection?.() ?? false;
      switch (sample.kind) {
        case 'down':
          press.current = {
            x: sample.x,
            y: sample.y,
            hadSelection: sample.hasSelection || externalSelection,
          };
          return;
        case 'move':
          setZone(sample.overContent ? null : zoneFor(sample.x));
          return;
        case 'leave':
          setZone(null);
          return;
        case 'click': {
          const pressed = press.current;
          press.current = null;
          if (sample.overContent || sample.hasSelection || externalSelection) return;
          // The click that dismisses a selection does only that.
          if (pressed?.hadSelection) return;
          if (pressed && Math.hypot(sample.x - pressed.x, sample.y - pressed.y) > CLICK_SLOP_PX) {
            return;
          }
          const turnZone = zoneFor(sample.x);
          if (turnZone) latest.current.onTurn(turnZone === 'next' ? 1 : -1, { source: 'click' });
        }
      }
    },
    [zoneFor],
  );

  const emit = useCallback((updates: readonly ScrubUpdate[]) => {
    for (const update of updates) {
      switch (update.kind) {
        case 'start':
          latest.current.onScrubStart?.();
          break;
        case 'move':
          latest.current.onScrubMove?.(update.displacement);
          break;
        case 'end': {
          const { onScrubEnd: end, onTurn: turn } = latest.current;
          // A page that cannot follow the fingers still turns on a committed swipe.
          if (end) end(update.velocity, update.committed);
          else if (update.committed !== null) turn(update.committed, { source: 'swipe' });
          break;
        }
      }
    }
  }, []);

  const clearDiscreteWheel = useCallback(() => {
    clearDiscreteState(discreteState.current);
  }, []);

  const resetVerticalWheel = useCallback(() => {
    verticalTurn.reset();
    verticalNotchTail.current = null;
    window.clearTimeout(verticalIdleTimer.current);
    verticalIdleTimer.current = undefined;
    clearDiscreteState(verticalDiscreteState.current);
  }, [verticalTurn]);

  const armIdle = useCallback(() => {
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => {
      emit(scrub.release(now()));
    }, SCRUB_IDLE_MS);
  }, [emit, scrub]);

  const commitTurn = useCallback((direction: TurnDirection, source: TurnSource): boolean => {
    if (latest.current.canTurn?.(direction) ?? true) {
      latest.current.onTurn(direction, { source });
      return true;
    }
    return false;
  }, []);

  const armVerticalIdle = useCallback(() => {
    window.clearTimeout(verticalIdleTimer.current);
    verticalIdleTimer.current = window.setTimeout(() => {
      const committed = verticalTurn.release(now());
      if (committed !== null) {
        commitTurn(committed, 'vertical-wheel');
      }
    }, SCRUB_IDLE_MS);
  }, [commitTurn, verticalTurn]);

  const pushDiscreteAxis = useCallback(
    (
      state: DiscreteWheelState,
      rawDelta: number,
      mode: number,
      pageSize: number,
      thresholdPx: number,
      onCommit: (direction: TurnDirection) => void,
      latchFractionalStream = false,
    ): boolean => {
      const delta = normalizeWheelDelta(rawDelta, mode, mode === DOM_DELTA_PAGE ? pageSize : 0);
      if (delta === 0) return false;
      const timestamp = now();
      if (state.mode !== undefined && state.mode !== mode) {
        clearDiscreteState(state);
      }
      state.mode = mode;
      if (latchFractionalStream && state.settledDirection !== 0) {
        if (
          timestamp - state.settledAt < SCRUB_IDLE_MS &&
          Math.sign(delta) === state.settledDirection
        ) {
          state.settledAt = timestamp;
          window.clearTimeout(state.timer);
          state.timer = window.setTimeout(() => clearDiscreteState(state), SCRUB_IDLE_MS);
          return true;
        }
        state.settledDirection = 0;
        state.settledAt = 0;
      }
      if (state.travel !== 0 && Math.sign(delta) !== Math.sign(state.travel)) {
        state.travel = 0;
        state.fractionalStream = false;
      }
      if (latchFractionalStream && !Number.isInteger(rawDelta)) {
        state.fractionalStream = true;
      }
      state.travel += delta;
      if (Math.abs(state.travel) >= thresholdPx) {
        const direction = directionOf(state.travel);
        // Latch only when the committed travel came from a fractional stream so
        // rapid whole-line/whole-page mouse detents turn once per click.
        const shouldLatch = latchFractionalStream && state.fractionalStream;
        clearDiscreteState(state);
        onCommit(direction);
        if (shouldLatch) {
          state.mode = mode;
          state.settledDirection = direction;
          state.settledAt = now();
          state.timer = window.setTimeout(() => clearDiscreteState(state), SCRUB_IDLE_MS);
        }
      } else {
        window.clearTimeout(state.timer);
        state.timer = window.setTimeout(() => clearDiscreteState(state), SCRUB_IDLE_MS);
      }
      return true;
    },
    [],
  );

  const handleWheel = useCallback(
    (wheel: WheelSample): boolean => {
      const {
        enabled: on,
        canSwipe: swipeAllowed,
        verticalWheel: allowVertical,
        verticalThresholds: activeThresholds,
      } = latest.current;
      if (!on || wheel.defaultPrevented) return false;
      const mode = wheel.deltaMode ?? DOM_DELTA_PIXEL;
      const timestamp = now();

      if (Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY) * 1.5) {
        if (wheel.ctrlKey) return false;
        if (swipeAllowed && !swipeAllowed()) return false;
        // Let a horizontally scrollable container (e.g. a wide EPUB table, #252)
        // consume horizontal swipes while it still has scroll travel in that direction.
        if (
          !scrub.isDragging() &&
          hasHorizontalScrollableAncestor(
            wheel.target ?? null,
            areaRef.current,
            directionOf(wheel.deltaX),
          )
        ) {
          return false;
        }
        // In RTL books, dragging the left-hand next page onto screen moves fingers
        // right (`deltaX < 0`), so flip horizontal travel into logical forward/back.
        const deltaX = latest.current.rtl ? -wheel.deltaX : wheel.deltaX;
        const pageWidth = () =>
          (pageRef?.current ?? areaRef.current)?.getBoundingClientRect().width ?? 0;
        // Read before `isDiscreteWheel`: the tail of a flick decays below the notch
        // size partway through, and those events must not start a scrub either.
        if (absorbTailInto(notchTail, deltaX, timestamp)) return true;
        notchTail.current = null;
        if (isDiscreteWheel(wheel, mode, !scrub.isScrubbing(timestamp))) {
          return pushDiscreteAxis(
            discreteState.current,
            deltaX,
            mode,
            mode === DOM_DELTA_PAGE ? pageWidth() : 0,
            WHEEL_LINE_PX,
            (direction) => {
              if (commitTurn(direction, 'swipe')) {
                notchTail.current = {
                  delta: deltaX,
                  peak: Math.abs(deltaX),
                  at: now(),
                };
              }
            },
          );
        }
        clearDiscreteWheel();
        // Built here, in the event, so nothing that reads a ref is handed to the
        // tracker while React is rendering.
        emit(
          scrub.push(deltaX, timestamp, {
            pageWidth,
            ...(scrubWidth === undefined ? {} : { surfaceWidth: scrubWidth }),
            canTurn: (direction) => latest.current.canTurn?.(direction) ?? true,
          }),
        );
        scrub.touch(now());
        armIdle();
        return true;
      }

      if (!allowVertical || scrub.isDragging()) return false;
      if (appliedSensitivityRef.current !== activeThresholds.value) {
        appliedSensitivityRef.current = activeThresholds.value;
        verticalTurn.setSensitivity(activeThresholds.value);
        resetVerticalWheel();
      }
      if (Math.abs(wheel.deltaY) <= Math.abs(wheel.deltaX) * 1.5 || wheel.deltaY === 0) {
        return false;
      }
      if (wheel.ctrlKey || wheel.metaKey || wheel.altKey || wheel.shiftKey) return false;
      if ((wheel.buttons ?? 0) !== 0) return false;
      const direction = directionOf(wheel.deltaY);
      if (hasScrollableAncestor(wheel.target ?? null, areaRef.current, direction)) return false;
      if (mode !== DOM_DELTA_LINE && mode !== DOM_DELTA_PAGE) {
        if (absorbTailInto(verticalNotchTail, wheel.deltaY, timestamp)) return true;
        if (verticalTurn.absorbSettling(wheel.deltaY, timestamp)) {
          armVerticalIdle();
          return true;
        }
      }
      if (typeof allowVertical === 'function' && !allowVertical(direction, wheel)) {
        resetVerticalWheel();
        return false;
      }

      if (mode === DOM_DELTA_LINE || mode === DOM_DELTA_PAGE) {
        verticalTurn.reset();
        verticalNotchTail.current = null;
        window.clearTimeout(verticalIdleTimer.current);
        verticalIdleTimer.current = undefined;
        const pageHeight = () =>
          (pageRef?.current ?? areaRef.current)?.getBoundingClientRect().height ?? 0;
        return pushDiscreteAxis(
          verticalDiscreteState.current,
          wheel.deltaY,
          mode,
          mode === DOM_DELTA_PAGE ? pageHeight() : 0,
          activeThresholds.travelPx,
          (committedDirection) => {
            commitTurn(committedDirection, 'vertical-wheel');
          },
          true,
        );
      }

      clearDiscreteState(verticalDiscreteState.current);
      verticalNotchTail.current = null;
      const expiredTurn = verticalTurn.flushExpired(timestamp);
      if (expiredTurn !== null) {
        commitTurn(expiredTurn, 'vertical-wheel');
      }
      if (
        wheel.deltaX === 0 &&
        Math.abs(wheel.deltaY) >= DISCRETE_PIXEL_WHEEL_PX &&
        !verticalTurn.isActive(timestamp)
      ) {
        if (commitTurn(direction, 'vertical-wheel')) {
          verticalNotchTail.current = {
            delta: wheel.deltaY,
            peak: Math.abs(wheel.deltaY),
            at: now(),
          };
        }
        return true;
      }
      const committed = verticalTurn.push(wheel.deltaY, timestamp, wheel.deltaX);
      if (committed !== null) {
        commitTurn(committed, 'vertical-wheel');
        verticalTurn.touch(now());
      }
      armVerticalIdle();
      return true;
    },
    [
      areaRef,
      armIdle,
      armVerticalIdle,
      clearDiscreteWheel,
      commitTurn,
      emit,
      pageRef,
      pushDiscreteAxis,
      resetVerticalWheel,
      scrub,
      scrubWidth,
      verticalTurn,
    ],
  );

  useEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const doc = area.ownerDocument;
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      handleSample({
        kind: 'down',
        x: event.clientX,
        y: event.clientY,
        hasSelection: hasSelectionIn(doc),
      });
    };
    // Multi-click mousedown on blank turn margins snaps to adjacent whitespace or words in Chromium/WebKit
    // before click fires; prevent default only when turning is active, no selection exists, and pointer is in a blank zone.
    const onMouseDown = (event: MouseEvent) => {
      if (
        !latest.current.enabled ||
        !latest.current.clickZones ||
        event.button !== 0 ||
        event.shiftKey ||
        event.detail <= 1 ||
        event.defaultPrevented
      ) {
        return;
      }
      if (hasSelectionIn(doc) || (latest.current.hasSelection?.() ?? false)) return;
      if (isOverContent(event.target, event.clientX, event.clientY)) return;
      if (zoneFor(event.clientX) !== null) event.preventDefault();
    };
    let frame = 0;
    const onPointerMove = (event: PointerEvent) => {
      if (event.buttons !== 0) return;
      const { clientX: x, clientY: y, target } = event;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() =>
        handleSample({ kind: 'move', x, y, overContent: isOverContent(target, x, y) }),
      );
    };
    const onPointerLeave = () => {
      window.cancelAnimationFrame(frame);
      handleSample({ kind: 'leave' });
    };
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.shiftKey || event.defaultPrevented) return;
      handleSample({
        kind: 'click',
        x: event.clientX,
        y: event.clientY,
        overContent: isOverContent(event.target, event.clientX, event.clientY),
        hasSelection: hasSelectionIn(doc),
      });
    };
    const onWheel = (event: WheelEvent) => {
      if (handleWheel(event)) event.preventDefault();
    };
    area.addEventListener('pointerdown', onPointerDown);
    area.addEventListener('mousedown', onMouseDown);
    area.addEventListener('pointermove', onPointerMove);
    area.addEventListener('pointerleave', onPointerLeave);
    area.addEventListener('click', onClick);
    area.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.cancelAnimationFrame(frame);
      area.removeEventListener('pointerdown', onPointerDown);
      area.removeEventListener('mousedown', onMouseDown);
      area.removeEventListener('pointermove', onPointerMove);
      area.removeEventListener('pointerleave', onPointerLeave);
      area.removeEventListener('click', onClick);
      area.removeEventListener('wheel', onWheel);
    };
  }, [areaRef, handleSample, handleWheel, zoneFor]);

  useEffect(() => {
    if (enabled) return;
    // A reader that loses focus mid-scrub must not keep the page off its mark: the
    // viewer only undoes the displacement it applied when the scrub ends, so a
    // dropped gesture has to be reported as a cancelled one. A turn already
    // committed is left alone — it is settling, not dragging.
    if (scrub.isDragging()) latest.current.onScrubEnd?.(0, null);
    scrub.reset();
    notchTail.current = null;
    window.clearTimeout(idleTimer.current);
    idleTimer.current = undefined;
    clearDiscreteWheel();
    resetVerticalWheel();
  }, [clearDiscreteWheel, enabled, resetVerticalWheel, scrub]);

  const verticalActive = enabled && Boolean(verticalWheel);
  useEffect(() => {
    if (!verticalActive) resetVerticalWheel();
  }, [resetVerticalWheel, verticalActive]);

  // Switching between paginated and continuous-scroll modes must not carry over
  // a paginated vertical-wheel settling latch into native scrolling (#258).
  useEffect(() => {
    resetVerticalWheel();
  }, [clickZones, resetVerticalWheel]);

  useEffect(() => {
    if (appliedSensitivityRef.current !== resolvedSensitivity) {
      appliedSensitivityRef.current = resolvedSensitivity;
      verticalTurn.setSensitivity(resolvedSensitivity);
      resetVerticalWheel();
    }
  }, [resetVerticalWheel, resolvedSensitivity, verticalTurn]);

  useEffect(() => {
    const discrete = discreteState.current;
    const verticalDiscrete = verticalDiscreteState.current;
    return () => {
      window.clearTimeout(idleTimer.current);
      window.clearTimeout(discrete.timer);
      window.clearTimeout(verticalIdleTimer.current);
      window.clearTimeout(verticalDiscrete.timer);
    };
  }, []);

  return { zone: enabled && clickZones ? zone : null, handleSample, handleWheel };
}

/** The cursor that hints which way a click turns. */
export function zoneCursor(zone: TurnZone | null, rtl = false): string {
  if (zone === 'previous') return rtl ? 'e-resize' : 'w-resize';
  if (zone === 'next') return rtl ? 'w-resize' : 'e-resize';
  return '';
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** The easing a whole-page strip slide uses, as in Books. */
export const PAGE_SLIDE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
/** How long a committed slide takes to cross the page. */
export const PAGE_SLIDE_MS = 260;
/** How long a committed conical paper curl takes to sweep across the page. */
export const PAGE_CURL_MS = 360;
/** How long a cancelled scrub takes to spring back. */
export const PAGE_SPRING_BACK_MS = 200;

/** How one mode draws the incoming page. */
export interface PageTurnMotion {
  duration: number;
  easing: string;
  keyframes: (direction: TurnDirection, spread?: boolean) => Keyframe[];
}

/** Points sampled vertically to draw the curved crease and conical leaf outline. */
const CURL_STEPS = 10;

/** Computed CSS geometry and multi-layer shading for one frame of a paper curl. */
export interface PaperCurlGeometry {
  active: boolean;
  progress: number;
  direction: TurnDirection;
  unpeeledClip: string;
  leafClip: string;
  leafBackground: string;
  leafOpacity: number;
  castClip: string;
  castBackground: string;
  castOpacity: number;
  underClip: string;
  underBackground: string;
  underOpacity: number;
  spineBackground: string;
  spineOpacity: number;
}

function clampPct(value: number): number {
  return Math.min(Math.max(value, 0), 100);
}

function formatPolygon(points: readonly (readonly [number, number])[]): string {
  return `polygon(${points.map(([x, y]) => `${x.toFixed(2)}% ${y.toFixed(2)}%`).join(', ')})`;
}

function normalizedStop(start: number, end: number, fraction: number): string {
  const span = Math.max(end - start, 0.05);
  return `${(start + span * fraction).toFixed(2)}%`;
}

/**
 * Computes the geometry and optical shading for a conical paper-curl peel at
 * `progress` (`0` = flat outgoing page, `1` = completely peeled away).
 *
 * Both the outgoing and incoming pages stay stationary at `(0, 0)`. An angled,
 * gently arched crease sweeps across the page with the lower outer corner
 * leading naturally, clipping the outgoing page (`unpeeledClip`) while painting
 * a flared conical paper backside (`leaf`), soft cast shadow onto the incoming
 * page (`cast-shadow`), tight ambient occlusion ahead of the lifted edge
 * (`under-shadow`), and a center `50%` spine valley for two-page spreads.
 */
export function computePaperCurl(
  progress: number,
  direction: TurnDirection,
  { spread = false }: { spread?: boolean | undefined } = {},
): PaperCurlGeometry {
  const p = Math.min(Math.max(progress, 0), 1);
  if (p <= 0.001 || p >= 0.999) {
    const hingeX = direction > 0 ? 0 : 100;
    // Keep the outgoing page collapsed at 0 area through tail rAF frames (easeOut reaches 0.999
    // before t = 1) so it never flashes back full-screen right before `resetPaperCurl`.
    const unpeeledClip =
      p >= 0.999
        ? `polygon(${hingeX}% 0%, ${hingeX}% 0%, ${hingeX}% 100%, ${hingeX}% 100%)`
        : 'none';
    return {
      active: false,
      progress: p,
      direction,
      unpeeledClip,
      leafClip: 'none',
      leafBackground: 'none',
      leafOpacity: 0,
      castClip: 'none',
      castBackground: 'none',
      castOpacity: 0,
      underClip: 'none',
      underBackground: 'none',
      underOpacity: 0,
      spineBackground: 'none',
      spineOpacity: 0,
    };
  }

  const s = Math.sin(Math.PI * p);
  const tilt = 6.0 * s;
  const arch = 1.6 * s;
  const curlSpan = 21 * s;

  const ys: number[] = [];
  const creaseXs: number[] = [];
  const freeXs: number[] = [];
  const castXs: number[] = [];
  const underXs: number[] = [];

  for (let step = 0; step <= CURL_STEPS; step += 1) {
    const y = step / CURL_STEPS;
    const sineY = Math.sin(Math.PI * y);
    const fwdCrease = clampPct((1 - p) * 100 + tilt * (1 - 2 * y) - arch * sineY);
    const crease = direction > 0 ? fwdCrease : 100 - fwdCrease;
    const leafWidth = curlSpan * (0.76 + 0.4 * y + 0.08 * sineY);
    const free = clampPct(crease - direction * leafWidth);
    const castWidth = s * (8.5 + 8.5 * y);
    const cast = clampPct(crease + direction * castWidth);
    const underWidth = s * (3.2 + 2.2 * y);
    const under = clampPct(free - direction * underWidth);

    ys.push(y * 100);
    creaseXs.push(crease);
    freeXs.push(free);
    castXs.push(cast);
    underXs.push(under);
  }

  const anchorX = direction > 0 ? 0 : 100;
  const unpeeledPoints: [number, number][] = [
    [anchorX, 0],
    ...ys.map((y, index): [number, number] => [creaseXs[index] ?? anchorX, y]),
    [anchorX, 100],
  ];
  const unpeeledClip = formatPolygon(unpeeledPoints);

  const traceBand = (left: readonly number[], right: readonly number[]): string => {
    const down = ys.map((y, index): [number, number] => [left[index] ?? 0, y]);
    const up: [number, number][] = [];
    for (let index = CURL_STEPS; index >= 0; index -= 1) {
      up.push([right[index] ?? 0, ys[index] ?? 0]);
    }
    return formatPolygon([...down, ...up]);
  };

  const leafClip = traceBand(creaseXs, freeXs);
  const castClip = traceBand(creaseXs, castXs);
  const underClip = traceBand(underXs, freeXs);

  const midIndex = CURL_STEPS / 2;
  const cMid = creaseXs[midIndex] ?? 50;
  const fMid = freeXs[midIndex] ?? 50;
  const castMid = castXs[midIndex] ?? 50;
  const underMid = underXs[midIndex] ?? 50;

  const tiltDeg = (Math.atan2(2 * tilt, 100) * 180) / Math.PI;
  const gradAngle = direction > 0 ? 90 + tiltDeg : 270 - tiltDeg;
  const axisPct = (x: number) => (direction > 0 ? x : 100 - x);

  const leafStart = axisPct(fMid);
  const leafEnd = axisPct(cMid);
  const sheenLayer = `linear-gradient(${gradAngle.toFixed(1)}deg, transparent ${normalizedStop(leafStart, leafEnd, -0.02)}, var(--page-turn-rim, rgba(255, 255, 255, 0.96)) ${normalizedStop(leafStart, leafEnd, 0)}, var(--page-turn-rim, rgba(255, 255, 255, 0.96)) ${normalizedStop(leafStart, leafEnd, 0.04)}, transparent ${normalizedStop(leafStart, leafEnd, 0.09)}, transparent ${normalizedStop(leafStart, leafEnd, 0.54)}, var(--page-turn-highlight, rgba(255, 255, 255, 0.92)) ${normalizedStop(leafStart, leafEnd, 0.74)}, transparent ${normalizedStop(leafStart, leafEnd, 0.87)}, var(--page-turn-roll-shade, rgba(38, 32, 24, 0.17)) ${normalizedStop(leafStart, leafEnd, 1)})`;
  const bleedAngle = (180 - direction * 2 * tiltDeg).toFixed(1);
  const bleedLayer = `repeating-linear-gradient(${bleedAngle}deg, transparent 0px, transparent 15px, var(--page-turn-bleed, rgba(28, 25, 23, 0.048)) 15px, var(--page-turn-bleed, rgba(28, 25, 23, 0.048)) 20px, transparent 20px, transparent 26px)`;
  const stockLayer = `linear-gradient(${gradAngle.toFixed(1)}deg, var(--page-turn-paper, #f7f5ef), var(--page-turn-paper, #f7f5ef))`;
  const leafBackground = `${sheenLayer}, ${bleedLayer}, ${stockLayer}`;

  const castStart = axisPct(cMid);
  const castEnd = axisPct(castMid);
  const castBackground = `linear-gradient(${gradAngle.toFixed(1)}deg, var(--page-turn-cast, rgba(20, 16, 12, 0.25)) ${normalizedStop(castStart, castEnd, 0)}, color-mix(in srgb, var(--page-turn-cast, rgba(20, 16, 12, 0.25)) 32%, transparent) ${normalizedStop(castStart, castEnd, 0.42)}, transparent ${normalizedStop(castStart, castEnd, 1)})`;

  const underStart = axisPct(underMid);
  const underEnd = axisPct(fMid);
  const underBackground = `linear-gradient(${gradAngle.toFixed(1)}deg, transparent ${normalizedStop(underStart, underEnd, 0)}, color-mix(in srgb, var(--page-turn-under, rgba(20, 16, 12, 0.18)) 40%, transparent) ${normalizedStop(underStart, underEnd, 0.55)}, var(--page-turn-under, rgba(20, 16, 12, 0.18)) ${normalizedStop(underStart, underEnd, 1)})`;

  const spineOpacity = spread
    ? Number((s * (0.35 + 0.65 * Math.exp(-Math.pow((p - 0.5) / 0.28, 2)))).toFixed(3))
    : 0;
  const spineBackground = spread
    ? 'linear-gradient(to right, transparent, var(--page-turn-spine, rgba(28, 25, 23, 0.16)) 50%, transparent)'
    : 'none';

  return {
    active: true,
    progress: p,
    direction,
    unpeeledClip,
    leafClip,
    leafBackground,
    leafOpacity: Number(Math.min(1, s * 6).toFixed(3)),
    castClip,
    castBackground,
    castOpacity: Number((0.95 * s).toFixed(3)),
    underClip,
    underBackground,
    underOpacity: Number((0.9 * s).toFixed(3)),
    spineBackground,
    spineOpacity,
  };
}

function curlPart(shadow: HTMLElement | null, name: string): HTMLElement | null {
  return shadow?.querySelector<HTMLElement>(`[data-curl-part="${name}"]`) ?? null;
}

function applyCurlLayer(
  layer: HTMLElement | null,
  clip: string,
  background: string,
  opacity: number,
): void {
  if (!layer) return;
  layer.style.clipPath = clip === 'none' ? '' : clip;
  layer.style.backgroundImage = background === 'none' ? '' : background;
  layer.style.opacity = String(opacity);
}

/**
 * Applies one frame of `computePaperCurl` to a stationary outgoing surface and
 * its sibling `PageTurnShadow` overlay.
 */
export function applyPaperCurl(
  outgoing: HTMLElement | null,
  shadow: HTMLElement | null,
  progress: number,
  direction: TurnDirection,
  options: { spread?: boolean | undefined } = {},
): PaperCurlGeometry {
  const curl = computePaperCurl(progress, direction, options);
  if (outgoing) {
    outgoing.style.clipPath = curl.unpeeledClip === 'none' ? '' : curl.unpeeledClip;
  }
  applyCurlLayer(curlPart(shadow, 'leaf'), curl.leafClip, curl.leafBackground, curl.leafOpacity);
  applyCurlLayer(
    curlPart(shadow, 'cast-shadow'),
    curl.castClip,
    curl.castBackground,
    curl.castOpacity,
  );
  applyCurlLayer(
    curlPart(shadow, 'under-shadow'),
    curl.underClip,
    curl.underBackground,
    curl.underOpacity,
  );
  const spine = curlPart(shadow, 'spine');
  if (spine) {
    spine.style.backgroundImage = curl.spineBackground === 'none' ? '' : curl.spineBackground;
    spine.style.opacity = String(curl.spineOpacity);
  }
  return curl;
}

/** Clears every curl clip and shading layer so zero geometry state remains after settle. */
export function resetPaperCurl(outgoing: HTMLElement | null, shadow: HTMLElement | null): void {
  if (outgoing) outgoing.style.clipPath = '';
  for (const name of ['leaf', 'cast-shadow', 'under-shadow', 'spine'] as const) {
    const layer = curlPart(shadow, name);
    if (!layer) continue;
    layer.style.opacity = '0';
    layer.style.clipPath = '';
    layer.style.backgroundImage = '';
  }
}

const activeCurlAnimations = new WeakMap<HTMLElement, () => void>();

/**
 * Runs a rAF-interpolated conical paper curl between `from` and `to`, returning
 * an idempotent cancel handle. Resolves immediately to flat under reduced motion.
 */
export function animatePaperCurl({
  outgoing = null,
  shadow,
  direction,
  from = 0,
  to = 1,
  duration = PAGE_CURL_MS,
  spread = false,
  onFinish,
}: {
  outgoing?: HTMLElement | null | undefined;
  shadow: HTMLElement | null;
  direction: TurnDirection;
  from?: number | undefined;
  to?: number | undefined;
  duration?: number | undefined;
  spread?: boolean | undefined;
  onFinish?: (() => void) | undefined;
}): () => void {
  const key = outgoing ?? shadow;
  if (key) activeCurlAnimations.get(key)?.();

  let frame = 0;
  let finished = false;
  const finish = (notify: boolean) => {
    if (finished) return;
    finished = true;
    if (frame !== 0) {
      window.cancelAnimationFrame(frame);
      frame = 0;
    }
    if (key) activeCurlAnimations.delete(key);
    resetPaperCurl(outgoing, shadow);
    if (notify) onFinish?.();
  };

  if (
    (!outgoing && !shadow) ||
    prefersReducedMotion() ||
    duration <= 0 ||
    Math.abs(to - from) < 0.001 ||
    typeof window.requestAnimationFrame !== 'function'
  ) {
    finish(true);
    return () => undefined;
  }

  const cancel = () => finish(false);
  if (key) activeCurlAnimations.set(key, cancel);

  applyPaperCurl(outgoing, shadow, from, direction, { spread });
  const started = performance.now();
  const step = () => {
    if (finished) return;
    const t = Math.min((performance.now() - started) / duration, 1);
    const current = from + (to - from) * easeOut(t);
    if (t >= 1) {
      finish(true);
      return;
    }
    applyPaperCurl(outgoing, shadow, current, direction, { spread });
    frame = window.requestAnimationFrame(step);
  };
  frame = window.requestAnimationFrame(step);
  return cancel;
}

/**
 * How each single-surface fallback mode draws the incoming page (`slide`, `fade`,
 * `stack`). `curl` is driven across stationary dual-page surfaces by `animatePaperCurl`
 * rather than rotating the page with `rotateY`.
 */
export const PAGE_TURN_MOTION = {
  slide: {
    duration: 220,
    easing: PAGE_SLIDE_EASING,
    keyframes: (direction: TurnDirection): Keyframe[] => [
      { transform: `translateX(${direction * 32}px)` },
      { transform: 'translateX(0)' },
    ],
  },
  fade: {
    duration: 200,
    easing: 'cubic-bezier(0.2, 0, 0, 1)',
    keyframes: (): Keyframe[] => [{ opacity: 0.2 }, { opacity: 1 }],
  },
  stack: {
    duration: 240,
    easing: PAGE_SLIDE_EASING,
    keyframes: (direction: TurnDirection): Keyframe[] => [
      { transform: `scale(0.965) translateX(${direction * 16}px)`, opacity: 0.6 },
      { transform: 'scale(1) translateX(0)', opacity: 1 },
    ],
  },
} satisfies Record<Exclude<PageTransition, 'none' | 'curl'>, PageTurnMotion>;

/**
 * Stops the turn still running on an element, so fast keyboard repeats replace
 * it instead of stacking. Only our own animations are cancelled: CSS
 * transitions and the readers' own effects are left alone.
 */
export function cancelPageTurn(element: HTMLElement): void {
  if (typeof element.getAnimations !== 'function') return;
  for (const animation of element.getAnimations()) {
    if (animation.id === PAGE_TURN_ANIMATION_ID) animation.cancel();
  }
}

/**
 * Shows which way the page turned: the new page slides in from that side, fades
 * in, curls across a stationary surface, or rises from behind. Instant with
 * reduced motion, and never delays the turn itself.
 *
 * `shadow` is the overlay the viewer owns beside the page; only `curl` uses it.
 * Nothing fills forwards, so hit-testing and selection geometry are accurate
 * again as soon as the animation ends.
 */
export function animatePageTurn(
  element: HTMLElement | null,
  direction: TurnDirection,
  transition: PageTransition,
  shadow: HTMLElement | null = null,
  { spread = false }: { spread?: boolean | undefined } = {},
): void {
  if (transition === 'none' || prefersReducedMotion()) return;
  if (transition === 'curl') {
    if (element) cancelPageTurn(element);
    if (shadow) animatePaperCurl({ shadow, direction, spread });
    return;
  }
  if (!element || typeof element.animate !== 'function') return;
  const motion = PAGE_TURN_MOTION[transition];
  cancelPageTurn(element);
  const animation = element.animate(motion.keyframes(direction), {
    duration: motion.duration,
    easing: motion.easing,
  });
  animation.id = PAGE_TURN_ANIMATION_ID;
}

/**
 * Moves a scroll container one page's width — or height — with the same eased
 * whole-page motion the strip readers use, so both pages travel together at full
 * opacity instead of the incoming one being nudged after a cut.
 *
 * Resolves when the motion has settled, or at once with reduced motion. The
 * caller keeps the element's own scroll position authoritative: nothing is
 * transformed and nothing is left behind. Aborting `signal` stops the motion
 * where it is, so a jump the reader asked for is never overwritten by a frame of
 * a slide they started before it.
 *
 * `from` starts the motion from a position the container is not at yet, which is
 * how a second turn made during the first one's animation still travels a whole
 * page: it lands where the first was heading rather than from half-way.
 *
 * A reader who scrolls by hand takes the container over: the browser applies their
 * scroll before the next frame, so a position that no longer matches what this
 * motion last wrote stops it there instead of dragging them back to the turn's
 * target. Programmatic writes are the only ones that match, so they never cancel it.
 */
export function slideScroll(
  scroller: HTMLElement | null,
  delta: { left?: number; top?: number },
  duration = PAGE_SLIDE_MS,
  signal?: AbortSignal,
  from?: { left?: number; top?: number } | undefined,
): Promise<void> {
  const left = delta.left ?? 0;
  const top = delta.top ?? 0;
  if (!scroller || (left === 0 && top === 0)) return Promise.resolve();
  const fromLeft = from?.left ?? scroller.scrollLeft;
  const fromTop = from?.top ?? scroller.scrollTop;
  if (typeof scroller.scrollTo !== 'function' || prefersReducedMotion()) {
    scroller.scrollTo({ left: fromLeft + left, top: fromTop + top });
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const started = performance.now();
    /** What this motion last wrote; anything else moved the container. */
    let written: { left: number; top: number } | null = null;
    const step = () => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      if (
        written !== null &&
        (Math.abs(scroller.scrollLeft - written.left) > 1 ||
          Math.abs(scroller.scrollTop - written.top) > 1)
      ) {
        resolve();
        return;
      }
      const progress = Math.min((performance.now() - started) / duration, 1);
      const eased = easeOut(progress);
      written = { left: fromLeft + left * eased, top: fromTop + top * eased };
      scroller.scrollTo(written);
      if (progress < 1) {
        window.requestAnimationFrame(step);
      } else {
        resolve();
      }
    };
    window.requestAnimationFrame(step);
  });
}

/**
 * The curve `PAGE_SLIDE_EASING` draws, solved here because motion driven from
 * script cannot hand the browser a CSS easing function.
 */
export function easeOut(t: number): number {
  const x = Math.min(Math.max(t, 0), 1);
  if (x === 0) return 0;
  if (x === 1) return 1;
  // cubic-bezier(0.22, 1, 0.36, 1): x is monotonic, so bisection finds the
  // parameter whose x matches the time we were asked about.
  let low = 0;
  let high = 1;
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2;
    if (bezierAxis(mid, 0.22, 0.36) < x) low = mid;
    else high = mid;
  }
  return bezierAxis((low + high) / 2, 1, 1);
}

function bezierAxis(t: number, first: number, second: number): number {
  const inverse = 1 - t;
  return 3 * inverse * inverse * t * first + 3 * inverse * t * t * second + t * t * t;
}
