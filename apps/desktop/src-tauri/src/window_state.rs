//! Native main-window geometry persistence and restoration (#219).
//!
//! Captures the main window's normal (non-fullscreen, non-minimized) outer
//! position, inner (client) size, display, and maximized state in SQLite via
//! `synapse-core`, debouncing live drag/resize updates and flushing synchronously
//! on close/quit through a single serialized persistence path.
//!
//! Full screen is intentionally NOT persisted or auto-reentered on launch:
//! resizing/moving events while `is_fullscreen()` is true are ignored so the
//! pre-fullscreen windowed frame is preserved, and macOS/Windows/Linux full
//! screen and Focus Mode (`focusModeFullScreen`) keep their existing lifecycle.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use synapse_core::window_state::{
    DisplayInfo, FrameChrome, ResolvedWindowPlacement, SavedWindowState, WindowConstraints,
    WindowRect, default_frame_on_display, resolve_window_placement,
};
use tauri::{App, AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, Runtime, Window};

use crate::state::AppState;

pub const MAIN_WINDOW_LABEL: &str = "main";

const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);
const INITIAL_MAXIMIZE_TIMEOUT: Duration = Duration::from_millis(500);
const PENDING_CLAMP_TIMEOUT: Duration = Duration::from_millis(500);
#[cfg(target_os = "macos")]
const INITIAL_MAXIMIZE_POLL: Duration = Duration::from_millis(25);
#[cfg(any(not(target_os = "macos"), test))]
const MAX_CHROME_REFINEMENT_PASSES: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MinSizeTarget {
    /// Configured logical `minWidth × minHeight` from `tauri.conf.json`.
    Configured,
    /// Relaxed minimum inner size (in the target display's coordinate space)
    /// when a display's usable work area is smaller than the configured minimum.
    Relaxed(u32, u32),
}

impl MinSizeTarget {
    pub const fn from_override(min_override: Option<(u32, u32)>) -> Self {
        match min_override {
            Some((width, height)) => Self::Relaxed(width, height),
            None => Self::Configured,
        }
    }
}

/// Native window constraint adjustments triggered by a display or DPI change.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativeMinSizeSync {
    /// Updated native minimum inner size to apply (`None` when unchanged or
    /// deferred while the window is maximized).
    pub set_min_size: Option<MinSizeTarget>,
    /// When raising the minimum size above the window's current inner size
    /// (for example moving a small-screen window onto a large display), move and
    /// resize the live window to this full target `(outer_x, outer_y, inner_w, inner_h)`
    /// so the actual outer frame stays completely inside the target work area.
    pub clamp_frame: Option<WindowRect>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ObservationOutcome {
    pub save_generation: Option<u64>,
    pub native_sync: NativeMinSizeSync,
}

#[derive(Debug, Clone)]
pub struct LaunchWindowPlan {
    pub placement: ResolvedWindowPlacement,
    pub seed_state: SavedWindowState,
    pub applied_min_target: MinSizeTarget,
    pub applied_min_inner: (u32, u32),
    pub applied_min_scale: f64,
    #[cfg(any(not(target_os = "macos"), test))]
    pub saved: Option<SavedWindowState>,
    #[cfg(any(not(target_os = "macos"), test))]
    pub displays: Vec<DisplayInfo>,
    #[cfg(any(not(target_os = "macos"), test))]
    pub target_display_index: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct ObservedWindowGeometry {
    /// Outer top-left position + inner (client) width/height in desktop space.
    pub frame: WindowRect,
    /// Actual non-client frame chrome (`outer_size - inner_size`) in desktop space.
    pub frame_chrome: FrameChrome,
    pub is_fullscreen: bool,
    pub is_minimized: bool,
    pub is_maximized: bool,
    pub display: Option<DisplayInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StartupPhase {
    /// Window is being constructed and positioned while hidden; ignore all geometry events.
    Initializing,
    Ready,
    /// Window was created hidden at its saved normal frame with maximize requested;
    /// transitional events are filtered until native maximization confirms and we reveal it.
    AwaitingInitialMaximize {
        deadline: Instant,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartupEventDecision {
    /// Startup has finished; process this event normally.
    ProcessNormal,
    /// Startup maximization is still pending; filter this transitional event.
    IgnoreTransitional,
    /// Native maximization just confirmed (or bounded timeout expired); reveal & focus now.
    RevealWindowNow,
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct PendingMinClamp {
    previous_relaxed_min: (u32, u32),
    previous_relaxed_scale: f64,
    original_pos: (i32, i32),
    target_frame: WindowRect,
    deadline: Instant,
}

struct TrackerInner {
    enabled: bool,
    constraints: WindowConstraints,
    current: Option<SavedWindowState>,
    generation: u64,
    persisted_generation: u64,
    startup_phase: StartupPhase,
    applied_min_target: MinSizeTarget,
    applied_min_inner: (u32, u32),
    applied_min_scale: f64,
    pending_min_clamp: Option<PendingMinClamp>,
}

/// Managed Tauri state that tracks live window geometry and serializes all
/// debounced and synchronous SQLite writes behind one write lock.
pub struct WindowStateTracker {
    /// Held across snapshot validation, SQLite write, and generation confirmation
    /// so a stale debounced task can never overwrite a newer synchronous flush.
    persist_lock: Mutex<()>,
    inner: Mutex<TrackerInner>,
}

impl WindowStateTracker {
    pub fn new(constraints: WindowConstraints, enabled: bool) -> Self {
        Self {
            persist_lock: Mutex::new(()),
            inner: Mutex::new(TrackerInner {
                enabled,
                constraints,
                current: None,
                generation: 0,
                persisted_generation: 0,
                startup_phase: if enabled {
                    StartupPhase::Initializing
                } else {
                    StartupPhase::Ready
                },
                applied_min_target: MinSizeTarget::Configured,
                applied_min_inner: (constraints.min_width, constraints.min_height),
                applied_min_scale: 1.0,
                pending_min_clamp: None,
            }),
        }
    }

    pub fn constraints(&self) -> WindowConstraints {
        self.inner
            .lock()
            .map(|inner| inner.constraints)
            .unwrap_or(WindowConstraints {
                default_width: 1440,
                default_height: 900,
                min_width: 960,
                min_height: 600,
            })
    }

    /// Transitions from `Initializing` directly to `Ready` when no initial launch
    /// plan was applied (for example, when no monitors were reported).
    pub fn mark_ready(&self) {
        if let Ok(mut inner) = self.inner.lock()
            && matches!(inner.startup_phase, StartupPhase::Initializing)
        {
            inner.startup_phase = StartupPhase::Ready;
        }
    }

    /// Seeds the tracker with the launch placement without marking it dirty,
    /// so launching without moving/resizing avoids redundant DB writes and does
    /// not overwrite a disconnected external display's saved frame.
    pub fn seed(
        &self,
        state: SavedWindowState,
        applied_min_target: MinSizeTarget,
        applied_min_inner: (u32, u32),
        applied_min_scale: f64,
        await_initial_maximize: bool,
        now: Instant,
    ) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if !inner.enabled {
            return;
        }
        inner.current = Some(state);
        inner.persisted_generation = inner.generation;
        inner.applied_min_target = applied_min_target;
        inner.applied_min_inner = applied_min_inner;
        inner.applied_min_scale = sanitize_scale(applied_min_scale);
        inner.pending_min_clamp = None;
        inner.startup_phase = if await_initial_maximize {
            StartupPhase::AwaitingInitialMaximize {
                deadline: now + INITIAL_MAXIMIZE_TIMEOUT,
            }
        } else {
            StartupPhase::Ready
        };
    }

    /// Evaluates startup-phase filtering for a live geometry event or reveal poll.
    /// Guarantees `RevealWindowNow` is returned at most once.
    pub fn check_startup_phase(&self, is_maximized: bool, now: Instant) -> StartupEventDecision {
        let Ok(mut inner) = self.inner.lock() else {
            return StartupEventDecision::ProcessNormal;
        };
        match inner.startup_phase {
            StartupPhase::Initializing => StartupEventDecision::IgnoreTransitional,
            StartupPhase::Ready => StartupEventDecision::ProcessNormal,
            StartupPhase::AwaitingInitialMaximize { deadline } => {
                if is_maximized || now >= deadline {
                    inner.startup_phase = StartupPhase::Ready;
                    StartupEventDecision::RevealWindowNow
                } else {
                    StartupEventDecision::IgnoreTransitional
                }
            }
        }
    }

    pub fn is_awaiting_initial_maximize(&self) -> bool {
        self.inner.lock().is_ok_and(|inner| {
            matches!(
                inner.startup_phase,
                StartupPhase::AwaitingInitialMaximize { .. }
            )
        })
    }

    pub fn is_initializing(&self) -> bool {
        self.inner
            .lock()
            .is_ok_and(|inner| matches!(inner.startup_phase, StartupPhase::Initializing))
    }

    #[cfg(test)]
    pub fn is_dirty(&self) -> bool {
        self.inner
            .lock()
            .is_ok_and(|inner| inner.generation != inner.persisted_generation)
    }

    /// Records a live geometry observation from a move, resize, DPI change, or
    /// close event, keeping the native `min_inner_size` and save validation in
    /// sync whenever the window moves across displays or scale factors.
    ///
    /// While maximized, native `set_min_size` updates are deferred because
    /// Tao 0.37.2 on Windows calls `set_inner_size` / `SW_RESTORE` on constraint
    /// changes, which would un-maximize the window. Once the window returns to
    /// normal state, the target display's constraints are recomputed and applied.
    pub fn record_observation_with_sync(
        &self,
        obs: ObservedWindowGeometry,
        now: Instant,
    ) -> ObservationOutcome {
        let Ok(mut inner) = self.inner.lock() else {
            return ObservationOutcome::default();
        };
        if !inner.enabled
            || obs.is_fullscreen
            || obs.is_minimized
            || !matches!(inner.startup_phase, StartupPhase::Ready)
        {
            return ObservationOutcome::default();
        }

        let display_with_chrome = obs.display.map(|mut display| {
            display.frame_chrome = obs.frame_chrome;
            display
        });

        let mut native_sync = NativeMinSizeSync::default();

        let next = if obs.is_maximized {
            // Defer native `set_min_size` updates while maximized: leave
            // `applied_min_target` / `applied_min_inner` untouched so the first
            // unmaximized observation applies the current display's constraints.
            inner.pending_min_clamp = None;
            let Some(normal_frame) = choose_normal_frame_while_maximized(
                inner.current.as_ref().map(|state| state.frame),
                display_with_chrome.as_ref(),
                obs.frame,
                inner.constraints,
            ) else {
                return ObservationOutcome::default();
            };
            let (display_name, display_bounds) = match display_with_chrome.as_ref() {
                Some(display) => (display.name.clone(), Some(display.bounds)),
                None => (
                    inner
                        .current
                        .as_ref()
                        .and_then(|state| state.display_name.clone()),
                    inner
                        .current
                        .as_ref()
                        .and_then(|state| state.display_bounds),
                ),
            };
            SavedWindowState {
                frame: normal_frame,
                maximized: true,
                display_name,
                display_bounds,
            }
        } else {
            let prev_min = inner.applied_min_inner;
            let prev_scale = inner.applied_min_scale;
            let (effective_min, next_target, next_scale) = match display_with_chrome.as_ref() {
                Some(display) => (
                    display.effective_min_inner_size(inner.constraints),
                    MinSizeTarget::from_override(
                        display.min_inner_size_override(inner.constraints),
                    ),
                    display.effective_size_scale(),
                ),
                None => (
                    inner.applied_min_inner,
                    inner.applied_min_target,
                    inner.applied_min_scale,
                ),
            };
            if next_target != inner.applied_min_target {
                inner.applied_min_target = next_target;
                native_sync.set_min_size = Some(next_target);
            }
            inner.applied_min_inner = effective_min;
            inner.applied_min_scale = next_scale;

            let (min_width, min_height) = effective_min;
            if !obs.frame.is_non_empty() {
                return ObservationOutcome {
                    save_generation: None,
                    native_sync,
                };
            }
            let frame_to_save = if obs.frame.width >= min_width && obs.frame.height >= min_height {
                // If an earlier clamp dispatched both `set_position` and `set_size`
                // and `Resized` arrived before `Moved`, preserve the clamped target
                // frame until the position update lands (or the bounded deadline passes).
                let position_move_pending = inner.pending_min_clamp.and_then(|clamp| {
                    let moved_position = clamp.target_frame.x != clamp.original_pos.0
                        || clamp.target_frame.y != clamp.original_pos.1;
                    let still_at_original_pos =
                        obs.frame.x == clamp.original_pos.0 && obs.frame.y == clamp.original_pos.1;
                    (moved_position && still_at_original_pos && now < clamp.deadline)
                        .then_some(clamp.target_frame)
                });
                if let Some(target_frame) = position_move_pending {
                    target_frame
                } else {
                    inner.pending_min_clamp = None;
                    obs.frame
                }
            } else {
                // Convert the source display's minimum into the current display's
                // coordinate space before comparing so cross-DPI moves (both
                // 150% -> 100% and 100% -> 150%, whether position or DPI resize
                // arrives first) share the exact same transition floor.
                let (rescaled_prev_min, transition_floor) =
                    cross_dpi_transition_floor(prev_min, prev_scale, next_scale);
                let raised_from_relaxed = (rescaled_prev_min.0 < min_width
                    || rescaled_prev_min.1 < min_height)
                    && obs.frame.width >= transition_floor.0
                    && obs.frame.height >= transition_floor.1;
                let matching_pending_clamp = inner.pending_min_clamp.filter(|clamp| {
                    if now >= clamp.deadline {
                        return false;
                    }
                    let (_, floor) = cross_dpi_transition_floor(
                        clamp.previous_relaxed_min,
                        clamp.previous_relaxed_scale,
                        next_scale,
                    );
                    obs.frame.width >= floor.0 && obs.frame.height >= floor.1
                });
                let (previous_relaxed_min, previous_relaxed_scale) = if raised_from_relaxed {
                    (prev_min, prev_scale)
                } else if let Some(clamp) = matching_pending_clamp {
                    (clamp.previous_relaxed_min, clamp.previous_relaxed_scale)
                } else {
                    return ObservationOutcome {
                        save_generation: None,
                        native_sync,
                    };
                };

                let clamped_w = obs.frame.width.max(min_width);
                let clamped_h = obs.frame.height.max(min_height);
                let mut adjusted = WindowRect::new(obs.frame.x, obs.frame.y, clamped_w, clamped_h);
                if let Some(display) = display_with_chrome.as_ref() {
                    let work = display.effective_work_area();
                    let outer = display.outer_frame(adjusted);
                    if outer.width <= work.width && outer.height <= work.height {
                        let max_x = work.right() - i64::from(outer.width);
                        let max_y = work.bottom() - i64::from(outer.height);
                        adjusted.x = i64::from(adjusted.x).clamp(i64::from(work.x), max_x) as i32;
                        adjusted.y = i64::from(adjusted.y).clamp(i64::from(work.y), max_y) as i32;
                    }
                }

                // Avoid re-dispatching an identical clamp while the first async
                // move/resize is already in flight.
                let already_in_flight =
                    matching_pending_clamp.is_some_and(|clamp| clamp.target_frame == adjusted);
                if !already_in_flight {
                    native_sync.clamp_frame = Some(adjusted);
                    inner.pending_min_clamp = Some(PendingMinClamp {
                        previous_relaxed_min,
                        previous_relaxed_scale,
                        original_pos: (obs.frame.x, obs.frame.y),
                        target_frame: adjusted,
                        deadline: now + PENDING_CLAMP_TIMEOUT,
                    });
                }
                adjusted
            };
            SavedWindowState {
                frame: frame_to_save,
                maximized: false,
                display_name: display_with_chrome
                    .as_ref()
                    .and_then(|display| display.name.clone()),
                display_bounds: display_with_chrome.as_ref().map(|display| display.bounds),
            }
        };

        if inner.current.as_ref() == Some(&next) {
            return ObservationOutcome {
                save_generation: None,
                native_sync,
            };
        }

        inner.current = Some(next);
        inner.generation = inner.generation.saturating_add(1);
        ObservationOutcome {
            save_generation: Some(inner.generation),
            native_sync,
        }
    }

    #[cfg(test)]
    pub fn record_observation(&self, obs: ObservedWindowGeometry, now: Instant) -> Option<u64> {
        self.record_observation_with_sync(obs, now).save_generation
    }

    /// Single serialized persistence entry point shared by debounced background
    /// saves (`expected_generation = Some(gen)`) and synchronous close/exit
    /// flushes (`expected_generation = None`).
    ///
    /// Acquires `persist_lock` first, checks dirty state and `expected_generation`,
    /// performs `write(&snapshot)` while still holding `persist_lock`, and only
    /// confirms the exact generation written on `Ok(())` (leaving dirty set on `Err`).
    pub fn persist_with<E, F>(&self, expected_generation: Option<u64>, write: F) -> Result<bool, E>
    where
        F: FnOnce(&SavedWindowState) -> Result<(), E>,
    {
        let Ok(_persist_guard) = self.persist_lock.lock() else {
            return Ok(false);
        };

        let (snapshot, snap_generation) = {
            let Ok(inner) = self.inner.lock() else {
                return Ok(false);
            };
            if !inner.enabled || inner.generation == inner.persisted_generation {
                return Ok(false);
            }
            if let Some(expected) = expected_generation
                && inner.generation != expected
            {
                return Ok(false);
            }
            let Some(snapshot) = inner.current.clone() else {
                return Ok(false);
            };
            (snapshot, inner.generation)
        };

        write(&snapshot)?;

        if let Ok(mut inner) = self.inner.lock() {
            inner.persisted_generation = inner.persisted_generation.max(snap_generation);
        }
        Ok(true)
    }
}

fn choose_normal_frame_while_maximized(
    previous_frame: Option<WindowRect>,
    display: Option<&DisplayInfo>,
    observed_frame: WindowRect,
    constraints: WindowConstraints,
) -> Option<WindowRect> {
    if let Some(prev) = previous_frame
        && prev.is_non_empty()
    {
        if let Some(display) = display {
            let work = display.effective_work_area();
            let (min_w, min_h) = display.effective_min_inner_size(constraints);
            let prev_outer = display.outer_frame(prev);
            if prev.width >= min_w
                && prev.height >= min_h
                && prev_outer.width <= work.width
                && prev_outer.height <= work.height
                && prev_outer.intersect(work).is_some()
            {
                return Some(prev);
            }
            return Some(default_frame_on_display(display, constraints));
        }
        return Some(prev);
    }

    if let Some(display) = display {
        return Some(default_frame_on_display(display, constraints));
    }

    observed_frame.is_non_empty().then_some(observed_frame)
}

/// Extracts logical default and minimum dimensions from `tauri.conf.json`.
pub fn constraints_from_config(config: &tauri::utils::config::WindowConfig) -> WindowConstraints {
    WindowConstraints {
        default_width: round_positive_f64(config.width, 1440),
        default_height: round_positive_f64(config.height, 900),
        min_width: config.min_width.map_or(0, |v| round_positive_f64(v, 0)),
        min_height: config.min_height.map_or(0, |v| round_positive_f64(v, 0)),
    }
}

/// Loads saved window state from SQLite and resolves it against connected monitors
/// using `base_chrome` (measured at `base_chrome_scale`).
pub fn plan_initial_placement<R: Runtime>(
    app: &App<R>,
    constraints: WindowConstraints,
    base_chrome: FrameChrome,
    base_chrome_scale: f64,
) -> Option<LaunchWindowPlan> {
    let saved = app
        .state::<AppState>()
        .database()
        .ok()
        .and_then(|db| db.get_window_state().ok().flatten());
    let displays = collect_displays(app, base_chrome, base_chrome_scale);
    build_launch_plan(saved, displays, constraints)
}

/// Iteratively applies a launch plan to a hidden window and re-measures real
/// non-client chrome on whichever display the plan currently targets until
/// measured chrome matches the target display's plan (bounded by
/// `MAX_CHROME_REFINEMENT_PASSES`).
///
/// Covers both single-monitor chrome refinement and dual-monitor fallback
/// (secondary passes estimated chrome -> real secondary chrome overflows ->
/// falls back to primary -> primary real chrome measured & refined -> confirmed).
#[cfg(any(not(target_os = "macos"), test))]
pub fn converge_hidden_window_plan<F>(
    mut plan: LaunchWindowPlan,
    constraints: WindowConstraints,
    mut apply_and_measure: F,
) -> LaunchWindowPlan
where
    F: FnMut(ResolvedWindowPlacement) -> FrameChrome,
{
    let mut measured_chrome = apply_and_measure(plan.placement);
    for _ in 0..MAX_CHROME_REFINEMENT_PASSES {
        let Some(refined) = refine_plan_with_measured_chrome(&plan, measured_chrome, constraints)
        else {
            break;
        };
        plan = refined;
        measured_chrome = apply_and_measure(plan.placement);
    }
    plan
}

/// Re-resolves a launch plan once the actual non-client chrome on the target
/// monitor is measured on a hidden window (handles Windows mixed-DPI chrome changes).
#[cfg(any(not(target_os = "macos"), test))]
pub fn refine_plan_with_measured_chrome(
    plan: &LaunchWindowPlan,
    measured_chrome: FrameChrome,
    constraints: WindowConstraints,
) -> Option<LaunchWindowPlan> {
    let target_idx = plan.target_display_index?;
    let current = plan.displays.get(target_idx)?;
    if current.frame_chrome == measured_chrome {
        return None;
    }
    let mut displays = plan.displays.clone();
    displays[target_idx].frame_chrome = measured_chrome;
    build_launch_plan(plan.saved.clone(), displays, constraints)
}

fn build_launch_plan(
    saved: Option<SavedWindowState>,
    displays: Vec<DisplayInfo>,
    constraints: WindowConstraints,
) -> Option<LaunchWindowPlan> {
    let placement = resolve_window_placement(saved.as_ref(), &displays, constraints)?;
    let target_display_index = display_index_for_outer_frame(placement.outer_frame, &displays);
    let target_display = target_display_index.and_then(|idx| displays.get(idx));
    let applied_min_target = MinSizeTarget::from_override(placement.min_inner_size_override);
    let applied_min_inner = target_display
        .map(|display| display.effective_min_inner_size(constraints))
        .unwrap_or((constraints.min_width, constraints.min_height));
    let applied_min_scale = target_display
        .map(DisplayInfo::effective_size_scale)
        .unwrap_or(1.0);
    let seed_state = SavedWindowState {
        frame: placement.frame,
        maximized: placement.maximized,
        display_name: target_display.and_then(|display| display.name.clone()),
        display_bounds: target_display.map(|display| display.bounds),
    };
    #[cfg(not(any(not(target_os = "macos"), test)))]
    let _ = saved;
    Some(LaunchWindowPlan {
        placement,
        seed_state,
        applied_min_target,
        applied_min_inner,
        applied_min_scale,
        #[cfg(any(not(target_os = "macos"), test))]
        saved,
        #[cfg(any(not(target_os = "macos"), test))]
        displays,
        #[cfg(any(not(target_os = "macos"), test))]
        target_display_index,
    })
}

/// Measures the real non-client chrome (`outer_size - inner_size`) of a live or
/// hidden window in the desktop coordinate space, along with its scale factor.
#[cfg(not(target_os = "macos"))]
pub fn measure_window_chrome<R: Runtime>(window: &tauri::WebviewWindow<R>) -> (FrameChrome, f64) {
    let scale = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let (Ok(outer), Ok(inner)) = (window.outer_size(), window.inner_size()) else {
        return (FrameChrome::ZERO, scale);
    };
    (frame_chrome_in_desktop_space(outer, inner, scale), scale)
}

/// Records a `Moved`, `Resized`, or `ScaleFactorChanged` event on the main window.
/// While awaiting macOS initial maximization on a hidden window, filters transitional
/// events and reveals/focuses the window once native maximization is confirmed.
pub fn handle_window_geometry_event<R: Runtime>(window: &Window<R>) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }
    let app = window.app_handle();
    let tracker = app.state::<WindowStateTracker>();
    let now = Instant::now();

    if tracker.is_initializing() {
        return;
    }
    if tracker.is_awaiting_initial_maximize() {
        let is_maximized = window.is_maximized().unwrap_or(false);
        match tracker.check_startup_phase(is_maximized, now) {
            StartupEventDecision::IgnoreTransitional => return,
            StartupEventDecision::RevealWindowNow => {
                let _ = window.show();
                let _ = window.set_focus();
                return;
            }
            StartupEventDecision::ProcessNormal => {}
        }
    }

    let Some(obs) = observe_window(window) else {
        return;
    };
    let outcome = tracker.record_observation_with_sync(obs, now);
    apply_native_min_size_sync(window, &outcome.native_sync, tracker.constraints());
    let Some(generation) = outcome.save_generation else {
        return;
    };
    schedule_debounced_save(app.clone(), generation);
}

/// Bounded safety-net poller for hidden maximized launches (e.g. macOS when the
/// normal frame already matched `visibleFrame` and `zoom:` emitted no `Resized`,
/// or if the WM declines maximization).
#[cfg(target_os = "macos")]
pub fn schedule_initial_maximize_reveal<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(INITIAL_MAXIMIZE_POLL).await;
            if !app
                .state::<WindowStateTracker>()
                .is_awaiting_initial_maximize()
            {
                return;
            }
            let app_for_main = app.clone();
            let _ = app.run_on_main_thread(move || {
                let tracker = app_for_main.state::<WindowStateTracker>();
                if !tracker.is_awaiting_initial_maximize() {
                    return;
                }
                let Some(window) = app_for_main.get_webview_window(MAIN_WINDOW_LABEL) else {
                    let _ = tracker.check_startup_phase(true, Instant::now());
                    return;
                };
                let is_maximized = window.is_maximized().unwrap_or(false);
                if tracker.check_startup_phase(is_maximized, Instant::now())
                    == StartupEventDecision::RevealWindowNow
                {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            });
        }
    });
}

/// Captures the main window's live geometry and flushes any dirty state synchronously.
pub fn capture_and_flush<R: Runtime>(window: &Window<R>) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }
    let app = window.app_handle();
    let tracker = app.state::<WindowStateTracker>();
    if let Some(obs) = observe_window(window) {
        let _ = tracker.record_observation_with_sync(obs, Instant::now());
    }
    flush_pending(app);
}

/// Captures the main window (if still open) and flushes any dirty state synchronously.
pub fn capture_and_flush_main_window<R: Runtime>(app: &AppHandle<R>) {
    let tracker = app.state::<WindowStateTracker>();
    if let Some(webview_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let window = webview_window.as_ref().window();
        if let Some(obs) = observe_window(&window) {
            let _ = tracker.record_observation_with_sync(obs, Instant::now());
        }
    }
    flush_pending(app);
}

fn apply_native_min_size_sync<R: Runtime>(
    window: &Window<R>,
    sync: &NativeMinSizeSync,
    constraints: WindowConstraints,
) {
    if let Some(target) = sync.set_min_size {
        match target {
            MinSizeTarget::Configured => {
                let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                    f64::from(constraints.min_width),
                    f64::from(constraints.min_height),
                )));
            }
            MinSizeTarget::Relaxed(min_w, min_h) => {
                #[cfg(target_os = "windows")]
                let _ = window.set_min_size(Some(PhysicalSize::new(min_w, min_h)));
                #[cfg(not(target_os = "windows"))]
                let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                    f64::from(min_w),
                    f64::from(min_h),
                )));
            }
        }
    }
    if let Some(frame) = sync.clamp_frame {
        // Move to the clamped position before expanding so the OS does not
        // transiently clip the enlarged outer frame against the screen edge.
        #[cfg(target_os = "windows")]
        {
            let _ = window.set_position(PhysicalPosition::new(frame.x, frame.y));
            let _ = window.set_size(PhysicalSize::new(frame.width, frame.height));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = window.set_position(tauri::LogicalPosition::new(
                f64::from(frame.x),
                f64::from(frame.y),
            ));
            let _ = window.set_size(tauri::LogicalSize::new(
                f64::from(frame.width),
                f64::from(frame.height),
            ));
        }
    }
}

/// Flushes any dirty in-memory window state synchronously to SQLite through
/// the shared serialized persistence lock.
pub fn flush_pending<R: Runtime>(app: &AppHandle<R>) {
    let _ = persist_to_app_db(app, None);
}

fn schedule_debounced_save<R: Runtime>(app: AppHandle<R>, generation: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SAVE_DEBOUNCE).await;
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = persist_to_app_db(&app, Some(generation));
        })
        .await;
    });
}

fn persist_to_app_db<R: Runtime>(
    app: &AppHandle<R>,
    expected_generation: Option<u64>,
) -> Result<bool, ()> {
    let tracker = app.state::<WindowStateTracker>();
    tracker.persist_with(expected_generation, |snapshot| {
        let state = app.state::<AppState>();
        let db = state.database().map_err(|_| ())?;
        db.save_window_state(snapshot).map_err(|_| ())
    })
}

fn observe_window<R: Runtime>(window: &Window<R>) -> Option<ObservedWindowGeometry> {
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);
    let is_minimized = window.is_minimized().unwrap_or(false);
    if is_fullscreen || is_minimized {
        return Some(ObservedWindowGeometry {
            frame: WindowRect::new(0, 0, 0, 0),
            frame_chrome: FrameChrome::ZERO,
            is_fullscreen,
            is_minimized,
            is_maximized: false,
            display: None,
        });
    }
    let is_maximized = window.is_maximized().unwrap_or(false);
    let outer_pos = window.outer_position().ok()?;
    let inner_size = window.inner_size().ok()?;
    let outer_size = window.outer_size().unwrap_or(inner_size);
    let scale_factor = sanitize_scale(window.scale_factor().unwrap_or(1.0));
    let frame_chrome = frame_chrome_in_desktop_space(outer_size, inner_size, scale_factor);
    let display = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_to_display_info(&monitor, None, frame_chrome, scale_factor));
    Some(ObservedWindowGeometry {
        frame: window_frame_in_desktop_space(outer_pos, inner_size, scale_factor),
        frame_chrome,
        is_fullscreen: false,
        is_minimized: false,
        is_maximized,
        display,
    })
}

type MonitorKey = (Option<String>, (i32, i32), (u32, u32));

fn monitor_key(monitor: &Monitor) -> MonitorKey {
    let pos = monitor.position();
    let size = monitor.size();
    (
        monitor.name().cloned(),
        (pos.x, pos.y),
        (size.width, size.height),
    )
}

fn collect_displays<R: Runtime>(
    app: &App<R>,
    base_chrome: FrameChrome,
    base_chrome_scale: f64,
) -> Vec<DisplayInfo> {
    let primary_key = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_key(&monitor));
    let Ok(monitors) = app.available_monitors() else {
        return Vec::new();
    };
    monitors
        .iter()
        .map(|monitor| {
            monitor_to_display_info(
                monitor,
                primary_key.as_ref(),
                base_chrome,
                base_chrome_scale,
            )
        })
        .collect()
}

fn monitor_to_display_info(
    monitor: &Monitor,
    primary_key: Option<&MonitorKey>,
    base_chrome: FrameChrome,
    base_chrome_scale: f64,
) -> DisplayInfo {
    let is_primary = primary_key.is_some_and(|key| *key == monitor_key(monitor));
    let scale = sanitize_scale(monitor.scale_factor());
    let base_scale = sanitize_scale(base_chrome_scale);
    let pos = monitor.position();
    let size = monitor.size();
    let work = monitor.work_area();

    #[cfg(target_os = "windows")]
    let (bounds, work_area, size_scale, frame_chrome) = (
        WindowRect::new(pos.x, pos.y, size.width, size.height),
        WindowRect::new(
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
        ),
        scale,
        base_chrome.scaled(scale / base_scale),
    );

    #[cfg(not(target_os = "windows"))]
    let (bounds, work_area, size_scale, frame_chrome) = {
        let _ = base_scale;
        (
            physical_to_logical_rect(*pos, *size, scale),
            physical_to_logical_rect(work.position, work.size, scale),
            1.0,
            base_chrome,
        )
    };

    DisplayInfo {
        name: monitor.name().cloned().filter(|name| !name.is_empty()),
        bounds,
        work_area,
        size_scale,
        frame_chrome,
        is_primary,
    }
}

fn window_frame_in_desktop_space(
    outer_pos: PhysicalPosition<i32>,
    inner_size: PhysicalSize<u32>,
    scale_factor: f64,
) -> WindowRect {
    #[cfg(target_os = "windows")]
    {
        let _ = scale_factor;
        WindowRect::new(
            outer_pos.x,
            outer_pos.y,
            inner_size.width,
            inner_size.height,
        )
    }

    #[cfg(not(target_os = "windows"))]
    {
        physical_to_logical_rect(outer_pos, inner_size, sanitize_scale(scale_factor))
    }
}

fn frame_chrome_in_desktop_space(
    outer_size: PhysicalSize<u32>,
    inner_size: PhysicalSize<u32>,
    scale_factor: f64,
) -> FrameChrome {
    #[cfg(target_os = "windows")]
    {
        let _ = scale_factor;
        FrameChrome::from_outer_and_inner(
            outer_size.width,
            outer_size.height,
            inner_size.width,
            inner_size.height,
        )
    }

    #[cfg(not(target_os = "windows"))]
    {
        let scale = sanitize_scale(scale_factor);
        let outer = physical_to_logical_rect(PhysicalPosition::new(0, 0), outer_size, scale);
        let inner = physical_to_logical_rect(PhysicalPosition::new(0, 0), inner_size, scale);
        FrameChrome::from_outer_and_inner(outer.width, outer.height, inner.width, inner.height)
    }
}

#[cfg(not(target_os = "windows"))]
fn physical_to_logical_rect(
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    scale: f64,
) -> WindowRect {
    let x = (f64::from(pos.x) / scale).round() as i32;
    let y = (f64::from(pos.y) / scale).round() as i32;
    let width = (f64::from(size.width) / scale).round().max(0.0) as u32;
    let height = (f64::from(size.height) / scale).round().max(0.0) as u32;
    WindowRect::new(x, y, width, height)
}

fn display_index_for_outer_frame(
    outer_frame: WindowRect,
    displays: &[DisplayInfo],
) -> Option<usize> {
    displays
        .iter()
        .enumerate()
        .filter_map(|(idx, display)| {
            let area = outer_frame.intersect(display.effective_work_area())?.area();
            Some((area, idx))
        })
        .max_by_key(|(area, _)| *area)
        .map(|(_, idx)| idx)
        .or_else(|| displays.iter().position(|display| display.is_primary))
        .or_else(|| (!displays.is_empty()).then_some(0))
}

fn cross_dpi_transition_floor(
    source_min: (u32, u32),
    source_scale: f64,
    target_scale: f64,
) -> ((u32, u32), (u32, u32)) {
    let rescaled = rescale_min_floor(source_min, source_scale, target_scale);
    let floor = (rescaled.0.min(source_min.0), rescaled.1.min(source_min.1));
    (rescaled, floor)
}

fn rescale_min_floor(min_inner: (u32, u32), from_scale: f64, to_scale: f64) -> (u32, u32) {
    let from = sanitize_scale(from_scale);
    let to = sanitize_scale(to_scale);
    if (from - to).abs() < f64::EPSILON {
        return min_inner;
    }
    let ratio = to / from;
    let width = (f64::from(min_inner.0) * ratio)
        .floor()
        .max(1.0)
        .min(f64::from(u32::MAX)) as u32;
    let height = (f64::from(min_inner.1) * ratio)
        .floor()
        .max(1.0)
        .min(f64::from(u32::MAX)) as u32;
    (width, height)
}

fn sanitize_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    }
}

fn round_positive_f64(value: f64, fallback: u32) -> u32 {
    if value.is_finite() && value > 0.0 {
        value.round().min(f64::from(u32::MAX)) as u32
    } else {
        fallback
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Barrier, Mutex};
    use std::thread;

    use synapse_core::db::Database;

    use super::*;

    const CONSTRAINTS: WindowConstraints = WindowConstraints {
        default_width: 1440,
        default_height: 900,
        min_width: 960,
        min_height: 600,
    };

    fn primary_display() -> DisplayInfo {
        DisplayInfo {
            name: Some("Monitor #100".to_owned()),
            bounds: WindowRect::new(0, 0, 1512, 982),
            work_area: WindowRect::new(0, 38, 1512, 944),
            size_scale: 1.0,
            frame_chrome: FrameChrome::ZERO,
            is_primary: true,
        }
    }

    fn external_display() -> DisplayInfo {
        DisplayInfo {
            name: Some("Monitor #200".to_owned()),
            bounds: WindowRect::new(1512, 0, 2560, 1440),
            work_area: WindowRect::new(1512, 25, 2560, 1415),
            size_scale: 1.0,
            frame_chrome: FrameChrome::ZERO,
            is_primary: false,
        }
    }

    #[test]
    fn ignores_fullscreen_and_minimized_events_preserving_normal_frame() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        tracker.mark_ready();
        let t0 = Instant::now();
        let display = external_display();

        let normal = ObservedWindowGeometry {
            frame: WindowRect::new(1700, 80, 2000, 1200),
            frame_chrome: FrameChrome::ZERO,
            is_fullscreen: false,
            is_minimized: false,
            is_maximized: false,
            display: Some(display.clone()),
        };
        let gen1 = tracker.record_observation(normal, t0).unwrap();

        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(1512, 0, 2560, 1440),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: true,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(50),
            ),
            None
        );

        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(-32000, -32000, 160, 28),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: true,
                    is_maximized: false,
                    display: Some(display),
                },
                t0 + Duration::from_millis(100),
            ),
            None
        );

        let mut captured = None;
        let wrote = tracker
            .persist_with(Some(gen1), |snap| -> Result<(), ()> {
                captured = Some(snap.clone());
                Ok(())
            })
            .unwrap();
        assert!(wrote);
        let snapshot = captured.unwrap();
        assert_eq!(snapshot.frame, WindowRect::new(1700, 80, 2000, 1200));
        assert!(!snapshot.maximized);
        assert!(!tracker.is_dirty());
    }

    #[test]
    fn stale_background_save_cannot_overwrite_close_flush_in_sqlite() {
        // Regression test for Finding 1:
        // Background task wakes for x=100 (gen1) and pauses at a barrier before entering
        // the serialized persistence path. Close path writes x=200 (gen2) and clears dirty.
        // Releasing the stale task must NOT overwrite x=200 in SQLite.
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapseread.sqlite3");
        let db = Arc::new(Mutex::new(Database::open(&db_path).unwrap()));
        let tracker = Arc::new(WindowStateTracker::new(CONSTRAINTS, true));
        tracker.mark_ready();
        let display = primary_display();
        let t0 = Instant::now();

        let gen1 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(100, 60, 1200, 800),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0,
            )
            .unwrap();

        let stale_ready = Arc::new(Barrier::new(2));
        let release_stale = Arc::new(Barrier::new(2));

        let stale_tracker = Arc::clone(&tracker);
        let stale_db = Arc::clone(&db);
        let ready_clone = Arc::clone(&stale_ready);
        let release_clone = Arc::clone(&release_stale);
        let stale_handle = thread::spawn(move || {
            // Pause the debounced task after waking for gen1, right before persisting.
            ready_clone.wait();
            release_clone.wait();
            stale_tracker
                .persist_with(Some(gen1), |snap| {
                    stale_db.lock().unwrap().save_window_state(snap)
                })
                .unwrap()
        });

        stale_ready.wait();

        // User moves to x=200 and closes the window before the stale task runs.
        let _gen2 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(200, 60, 1200, 800),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display),
                },
                t0 + Duration::from_millis(50),
            )
            .unwrap();
        let close_wrote = tracker
            .persist_with(None, |snap| db.lock().unwrap().save_window_state(snap))
            .unwrap();
        assert!(close_wrote);
        assert!(!tracker.is_dirty());

        // Release the stale task; it must see gen1 != gen2 (and clean state) and skip writing.
        release_stale.wait();
        let stale_wrote = stale_handle.join().unwrap();
        assert!(!stale_wrote);

        // Final Exit flush sees clean state, and reopening SQLite confirms x=200.
        let exit_wrote = tracker
            .persist_with(None, |snap| db.lock().unwrap().save_window_state(snap))
            .unwrap();
        assert!(!exit_wrote);
        drop(db);

        let reopened = Database::open(&db_path).unwrap();
        let saved = reopened.get_window_state().unwrap().unwrap();
        assert_eq!(saved.frame.x, 200);
    }

    #[test]
    fn in_flight_background_write_serializes_before_close_flush_and_preserves_x_200() {
        // Also cover the interleaving where gen1 (x=100) ALREADY holds persist_lock inside
        // its DB write when x=200 arrives and close calls persist_with(None).
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapseread.sqlite3");
        let db = Arc::new(Mutex::new(Database::open(&db_path).unwrap()));
        let tracker = Arc::new(WindowStateTracker::new(CONSTRAINTS, true));
        tracker.mark_ready();
        let display = primary_display();
        let t0 = Instant::now();

        let gen1 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(100, 60, 1200, 800),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0,
            )
            .unwrap();

        let entered_write = Arc::new(Barrier::new(2));
        let finish_write = Arc::new(Barrier::new(2));

        let bg_tracker = Arc::clone(&tracker);
        let bg_db = Arc::clone(&db);
        let entered_clone = Arc::clone(&entered_write);
        let finish_clone = Arc::clone(&finish_write);
        let bg_handle = thread::spawn(move || {
            bg_tracker
                .persist_with(Some(gen1), |snap| {
                    entered_clone.wait();
                    finish_clone.wait();
                    bg_db.lock().unwrap().save_window_state(snap)
                })
                .unwrap()
        });

        entered_write.wait();

        // While gen1 is mid-write, user moves to x=200 (record_observation never blocks on persist_lock).
        let _gen2 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(200, 60, 1200, 800),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display),
                },
                t0 + Duration::from_millis(20),
            )
            .unwrap();

        let close_tracker = Arc::clone(&tracker);
        let close_db = Arc::clone(&db);
        let close_handle = thread::spawn(move || {
            close_tracker
                .persist_with(None, |snap| {
                    close_db.lock().unwrap().save_window_state(snap)
                })
                .unwrap()
        });

        // Release gen1's write; gen1 confirms only gen1, leaving gen2 dirty for close_handle!
        finish_write.wait();
        assert!(bg_handle.join().unwrap());
        assert!(close_handle.join().unwrap());
        assert!(!tracker.is_dirty());
        drop(db);

        let reopened = Database::open(&db_path).unwrap();
        let saved = reopened.get_window_state().unwrap().unwrap();
        assert_eq!(saved.frame.x, 200);
    }

    #[test]
    fn failed_persist_retains_dirty_until_retry_succeeds() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        tracker.mark_ready();
        let display = primary_display();
        let t0 = Instant::now();

        let gen1 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(80, 70, 1200, 800),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display),
                },
                t0,
            )
            .unwrap();

        let failed = tracker.persist_with(Some(gen1), |_| Err::<(), &str>("disk busy"));
        assert_eq!(failed, Err("disk busy"));
        assert!(tracker.is_dirty());

        let retried = tracker.persist_with(None, |_| Ok::<(), &str>(())).unwrap();
        assert!(retried);
        assert!(!tracker.is_dirty());
    }

    #[test]
    fn maximized_launch_stays_hidden_until_native_maximize_then_restores_normal_frame_on_unmaximize()
     {
        // Regression test for Finding 3:
        // Simulates a macOS maximized launch where the window starts hidden at the saved
        // normal frame, filters pre-maximize transitional events, reveals & focuses only
        // once native maximization is confirmed, and returns to the normal frame on unmaximize.
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        tracker.mark_ready();
        let display = primary_display();
        let t0 = Instant::now();
        let saved_normal = WindowRect::new(80, 70, 1200, 800);

        let seeded = SavedWindowState {
            frame: saved_normal,
            maximized: true,
            display_name: display.name.clone(),
            display_bounds: Some(display.bounds),
        };
        tracker.seed(seeded, MinSizeTarget::Configured, (960, 600), 1.0, true, t0);
        assert!(tracker.is_awaiting_initial_maximize());

        // Track simulated native window state.
        let mut visible = false;
        let mut focused = false;
        let mut is_maximized = false;
        let mut first_visible_was_maximized: Option<bool> = None;

        // Transitional pre-maximize event arrives while hidden -> filtered; stays hidden.
        assert_eq!(
            tracker.check_startup_phase(is_maximized, t0 + Duration::from_millis(20)),
            StartupEventDecision::IgnoreTransitional
        );
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: saved_normal,
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(20),
            ),
            None
        );
        assert!(!visible);
        assert!(!focused);
        assert_eq!(first_visible_was_maximized, None);
        assert!(!tracker.is_dirty());

        // Native `zoom(None)` finishes while window is still hidden -> reveals & focuses now.
        is_maximized = true;
        assert_eq!(
            tracker.check_startup_phase(is_maximized, t0 + Duration::from_millis(60)),
            StartupEventDecision::RevealWindowNow
        );
        visible = true;
        focused = true;
        first_visible_was_maximized = Some(is_maximized);

        assert!(visible);
        assert!(focused);
        assert_eq!(first_visible_was_maximized, Some(true));
        assert!(!tracker.is_awaiting_initial_maximize());
        assert!(!tracker.is_dirty());

        // Subsequent maximized resize after reveal is processed normally without dirtying state.
        assert_eq!(
            tracker.check_startup_phase(true, t0 + Duration::from_millis(80)),
            StartupEventDecision::ProcessNormal
        );
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: display.work_area,
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: true,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(80),
            ),
            None
        );

        // User un-maximizes -> native window returns to saved_normal (80, 70, 1200, 800).
        let gen1 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: saved_normal,
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(200),
            )
            .unwrap();
        let mut persisted = None;
        assert!(
            tracker
                .persist_with(Some(gen1), |snap| -> Result<(), ()> {
                    persisted = Some(snap.clone());
                    Ok(())
                })
                .unwrap()
        );
        let unmax = persisted.unwrap();
        assert!(!unmax.maximized);
        assert_eq!(unmax.frame, saved_normal);

        // Re-maximizing preserves saved_normal as the restored frame.
        let gen2 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: display.work_area,
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: true,
                    display: Some(display),
                },
                t0 + Duration::from_millis(300),
            )
            .unwrap();
        let mut max_persisted = None;
        assert!(
            tracker
                .persist_with(Some(gen2), |snap| -> Result<(), ()> {
                    max_persisted = Some(snap.clone());
                    Ok(())
                })
                .unwrap()
        );
        let max_snap = max_persisted.unwrap();
        assert!(max_snap.maximized);
        assert_eq!(max_snap.frame, saved_normal);
    }

    #[test]
    fn hidden_maximized_launch_reveals_once_after_timeout_if_wm_declines_maximize() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        tracker.mark_ready();
        let display = primary_display();
        let t0 = Instant::now();
        tracker.seed(
            SavedWindowState {
                frame: WindowRect::new(80, 70, 1200, 800),
                maximized: true,
                display_name: display.name,
                display_bounds: Some(display.bounds),
            },
            MinSizeTarget::Configured,
            (960, 600),
            1.0,
            true,
            t0,
        );

        assert_eq!(
            tracker.check_startup_phase(false, t0 + Duration::from_millis(100)),
            StartupEventDecision::IgnoreTransitional
        );
        assert_eq!(
            tracker.check_startup_phase(false, t0 + INITIAL_MAXIMIZE_TIMEOUT),
            StartupEventDecision::RevealWindowNow
        );
        // Never fires a second reveal.
        assert_eq!(
            tracker.check_startup_phase(
                false,
                t0 + INITIAL_MAXIMIZE_TIMEOUT + Duration::from_secs(1)
            ),
            StartupEventDecision::ProcessNormal
        );
    }

    #[test]
    fn windows_hidden_restore_refines_measured_chrome_and_keeps_actual_outer_frame_in_work_area() {
        // Regression test for Finding 2:
        // Simulates a native Windows window enforcing `min_inner_size` and adding real
        // non-client chrome on top of `inner_size` across:
        //   (a) client area == work area (1280x720 @ 100%)
        //   (b) 125% and 150% DPI scaling with refined target-monitor chrome
        //   (c) work area smaller than configured 960x600 minimum
        struct SimulatedNativeWindow {
            min_inner: (u32, u32),
            chrome: FrameChrome,
            outer_pos: (i32, i32),
            inner_size: (u32, u32),
        }

        impl SimulatedNativeWindow {
            fn apply(
                &mut self,
                placement: ResolvedWindowPlacement,
                constraints: WindowConstraints,
                scale: f64,
            ) {
                self.min_inner = placement.min_inner_size_override.unwrap_or((
                    (f64::from(constraints.min_width) * scale).round() as u32,
                    (f64::from(constraints.min_height) * scale).round() as u32,
                ));
                self.outer_pos = (placement.frame.x, placement.frame.y);
                // Native OS enforces `min_inner` on `set_size`.
                self.inner_size = (
                    placement.frame.width.max(self.min_inner.0),
                    placement.frame.height.max(self.min_inner.1),
                );
            }

            fn actual_outer_frame(&self) -> WindowRect {
                WindowRect::new(
                    self.outer_pos.0,
                    self.outer_pos.1,
                    self.inner_size.0 + self.chrome.width,
                    self.inner_size.1 + self.chrome.height,
                )
            }
        }

        let cases = [
            // (work_area, scale, initial_estimated_chrome, real_target_chrome, saved)
            (
                WindowRect::new(0, 0, 1280, 720),
                1.0,
                FrameChrome::new(16, 39),
                FrameChrome::new(16, 59), // real Win32 HMENU adds 20px height
                Some(SavedWindowState {
                    frame: WindowRect::new(0, 0, 1280, 720),
                    maximized: false,
                    display_name: Some(r"\\.\DISPLAY1".to_owned()),
                    display_bounds: Some(WindowRect::new(0, 0, 1280, 760)),
                }),
            ),
            (
                WindowRect::new(0, 0, 1920, 1030),
                1.25,
                FrameChrome::new(16, 59),
                FrameChrome::new(20, 74),
                None,
            ),
            (
                WindowRect::new(0, 0, 1920, 1020),
                1.5,
                FrameChrome::new(16, 59),
                FrameChrome::new(24, 88),
                None,
            ),
            (
                WindowRect::new(0, 0, 900, 560),
                1.0,
                FrameChrome::new(16, 59),
                FrameChrome::new(16, 59),
                None,
            ),
            (
                WindowRect::new(0, 0, 1280, 660),
                1.5,
                FrameChrome::new(20, 74),
                FrameChrome::new(24, 88),
                None,
            ),
        ];

        for (work_area, scale, estimated_chrome, real_chrome, saved) in cases {
            let display = DisplayInfo {
                name: Some(r"\\.\DISPLAY1".to_owned()),
                bounds: WindowRect::new(0, 0, work_area.width, work_area.height + 40),
                work_area,
                size_scale: scale,
                frame_chrome: estimated_chrome,
                is_primary: true,
            };
            let initial_plan = build_launch_plan(saved, vec![display], CONSTRAINTS).unwrap();
            let mut native = SimulatedNativeWindow {
                min_inner: (960, 600),
                chrome: real_chrome,
                outer_pos: (0, 0),
                inner_size: (1440, 900),
            };
            let final_plan = converge_hidden_window_plan(initial_plan, CONSTRAINTS, |placement| {
                native.apply(placement, CONSTRAINTS, scale);
                real_chrome
            });

            let actual_outer = native.actual_outer_frame();
            assert!(
                work_area.contains_rect(actual_outer),
                "expected actual outer frame {actual_outer:?} inside work_area {work_area:?} (scale={scale})"
            );
            assert_eq!(actual_outer, final_plan.placement.outer_frame);
        }
    }

    #[test]
    fn dual_display_fallback_remeasures_and_refines_primary_chrome_before_showing() {
        // Reproduces dual-display fallback:
        // - Secondary display (1920x1040): saved inner width 1902 + estimated chrome 16 = 1918 <= 1920 (passes initially).
        // - Measuring real chrome on secondary yields width 24 -> outer 1926 > 1920 (fails -> falls back to primary).
        // - Primary display (1280x760): estimated chrome (16, 59) would plan inner (1264, 701),
        //   but real chrome on primary is (22, 67) — without re-measuring primary, the actual outer
        //   frame would overflow to 1286x768!
        // `converge_hidden_window_plan` must re-measure on primary and refine so actual outer fits 1280x760.
        let primary_work = WindowRect::new(0, 0, 1280, 760);
        let secondary_work = WindowRect::new(1280, 0, 1920, 1040);

        let estimated_chrome = FrameChrome::new(16, 59);
        let real_primary_chrome = FrameChrome::new(22, 67);
        let real_secondary_chrome = FrameChrome::new(24, 67);

        let primary = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 1280, 800),
            work_area: primary_work,
            size_scale: 1.0,
            frame_chrome: estimated_chrome,
            is_primary: true,
        };
        let secondary = DisplayInfo {
            name: Some(r"\\.\DISPLAY2".to_owned()),
            bounds: WindowRect::new(1280, 0, 1920, 1080),
            work_area: secondary_work,
            size_scale: 1.0,
            frame_chrome: estimated_chrome,
            is_primary: false,
        };

        let saved = SavedWindowState {
            frame: WindowRect::new(1281, 20, 1902, 950),
            maximized: false,
            display_name: secondary.name.clone(),
            display_bounds: Some(secondary.bounds),
        };

        let initial_plan =
            build_launch_plan(Some(saved), vec![primary, secondary], CONSTRAINTS).unwrap();
        // Initial estimate accepts the saved frame on secondary (outer 1918 <= 1920).
        assert!(initial_plan.placement.restored);
        assert_eq!(initial_plan.target_display_index, Some(1));
        assert_eq!(initial_plan.placement.outer_frame.width, 1918);

        // Simulated dual-monitor native window: reports real chrome of whichever monitor it sits on.
        struct DualMonitorWindow {
            outer_pos: (i32, i32),
            inner_size: (u32, u32),
            min_inner: (u32, u32),
            primary_work: WindowRect,
            real_primary_chrome: FrameChrome,
            real_secondary_chrome: FrameChrome,
            apply_count: usize,
        }

        impl DualMonitorWindow {
            fn current_chrome(&self) -> FrameChrome {
                if self.outer_pos.0 < self.primary_work.right() as i32 {
                    self.real_primary_chrome
                } else {
                    self.real_secondary_chrome
                }
            }

            fn apply(&mut self, placement: ResolvedWindowPlacement) {
                self.apply_count += 1;
                self.min_inner = placement.min_inner_size_override.unwrap_or((960, 600));
                self.outer_pos = (placement.frame.x, placement.frame.y);
                self.inner_size = (
                    placement.frame.width.max(self.min_inner.0),
                    placement.frame.height.max(self.min_inner.1),
                );
            }

            fn actual_outer_frame(&self) -> WindowRect {
                let chrome = self.current_chrome();
                WindowRect::new(
                    self.outer_pos.0,
                    self.outer_pos.1,
                    self.inner_size.0 + chrome.width,
                    self.inner_size.1 + chrome.height,
                )
            }
        }

        let mut win = DualMonitorWindow {
            outer_pos: (0, 0),
            inner_size: (1440, 900),
            min_inner: (960, 600),
            primary_work,
            real_primary_chrome,
            real_secondary_chrome,
            apply_count: 0,
        };

        let final_plan = converge_hidden_window_plan(initial_plan, CONSTRAINTS, |placement| {
            win.apply(placement);
            win.current_chrome()
        });

        // Pass 1 applied secondary -> Pass 2 fell back to primary (estimated) -> Pass 3 refined primary (real).
        assert_eq!(win.apply_count, 3);
        assert!(!final_plan.placement.restored);
        assert_eq!(final_plan.target_display_index, Some(0));
        assert_eq!(final_plan.displays[0].frame_chrome, real_primary_chrome);

        let actual_outer = win.actual_outer_frame();
        assert_eq!(actual_outer, WindowRect::new(0, 0, 1280, 760));
        assert!(primary_work.contains_rect(actual_outer));
    }

    #[test]
    fn small_screen_relaxed_min_size_syncs_on_move_to_large_screen_and_back() {
        // Covers:
        // 1. Launch on small display (work 900x560, chrome 16x59) -> min relaxed to (884, 501).
        // 2. Move to large display (work 1920x1040) while still 884x501 -> native min restored to
        //    Configured (960x600), live size clamped up to (960, 600), state saved (not dropped).
        // 3. Immediate close (even if async resize hasn't landed yet) + reopen SQLite ->
        //    relaunch restores on the large display at (1100, 100, 960, 600).
        // 4. Reverse move back to small display -> native min relaxed again to (884, 501),
        //    shrinking to (884, 501) saves cleanly and relaunches on the small display.
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapseread.sqlite3");
        let db = Database::open(&db_path).unwrap();
        let chrome = FrameChrome::new(16, 59);

        let small = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 900, 600),
            work_area: WindowRect::new(0, 0, 900, 560),
            size_scale: 1.0,
            frame_chrome: chrome,
            is_primary: true,
        };
        let large = DisplayInfo {
            name: Some(r"\\.\DISPLAY2".to_owned()),
            bounds: WindowRect::new(900, 0, 1920, 1080),
            work_area: WindowRect::new(900, 0, 1920, 1040),
            size_scale: 1.0,
            frame_chrome: chrome,
            is_primary: false,
        };
        let displays = vec![small.clone(), large.clone()];

        // Step 1: Launch on small display.
        let launch_plan = build_launch_plan(None, displays.clone(), CONSTRAINTS).unwrap();
        assert_eq!(launch_plan.placement.frame, WindowRect::new(0, 0, 884, 501));
        assert_eq!(
            launch_plan.applied_min_target,
            MinSizeTarget::Relaxed(884, 501)
        );
        assert_eq!(launch_plan.applied_min_inner, (884, 501));

        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        tracker.seed(
            launch_plan.seed_state,
            launch_plan.applied_min_target,
            launch_plan.applied_min_inner,
            launch_plan.applied_min_scale,
            false,
            t0,
        );

        // Step 2: Drag 884x501 window onto large display at (1100, 100).
        let move_to_large = tracker.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1100, 100, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t0 + Duration::from_millis(50),
        );
        assert_eq!(
            move_to_large.native_sync.set_min_size,
            Some(MinSizeTarget::Configured)
        );
        assert_eq!(
            move_to_large.native_sync.clamp_frame,
            Some(WindowRect::new(1100, 100, 960, 600))
        );
        assert!(move_to_large.save_generation.is_some());

        // Step 3: Immediate close even if live inner_size is still transiently 884x501 (async resize).
        let close_obs = tracker.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1105, 102, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t0 + Duration::from_millis(60),
        );
        assert!(close_obs.save_generation.is_some());
        assert!(
            tracker
                .persist_with(None, |snap| db.save_window_state(snap))
                .unwrap()
        );
        drop(db);

        // Relaunch: restores on the LARGE display at (1105, 102, 960, 600) with Configured min!
        let db = Database::open(&db_path).unwrap();
        let saved_after_large = db.get_window_state().unwrap().unwrap();
        let relaunch_large =
            build_launch_plan(Some(saved_after_large), displays.clone(), CONSTRAINTS).unwrap();
        assert!(relaunch_large.placement.restored);
        assert_eq!(relaunch_large.target_display_index, Some(1));
        assert_eq!(
            relaunch_large.placement.frame,
            WindowRect::new(1105, 102, 960, 600)
        );
        assert_eq!(relaunch_large.applied_min_target, MinSizeTarget::Configured);
        assert!(
            large
                .work_area
                .contains_rect(relaunch_large.placement.outer_frame)
        );

        // Step 4: Reverse move back to small display -> min relaxes back to (884, 501).
        let tracker2 = WindowStateTracker::new(CONSTRAINTS, true);
        let t1 = Instant::now();
        tracker2.seed(
            relaunch_large.seed_state,
            relaunch_large.applied_min_target,
            relaunch_large.applied_min_inner,
            relaunch_large.applied_min_scale,
            false,
            t1,
        );
        let move_back_small = tracker2.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(0, 0, 960, 600),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(small.clone()),
            },
            t1 + Duration::from_millis(50),
        );
        assert_eq!(
            move_back_small.native_sync.set_min_size,
            Some(MinSizeTarget::Relaxed(884, 501))
        );
        assert_eq!(move_back_small.native_sync.clamp_frame, None);

        // Now user shrinks the window on the small display down to (884, 501) and closes.
        let shrink_on_small = tracker2.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(0, 0, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(small.clone()),
            },
            t1 + Duration::from_millis(100),
        );
        assert!(shrink_on_small.save_generation.is_some());
        assert_eq!(shrink_on_small.native_sync.set_min_size, None);
        assert!(
            tracker2
                .persist_with(None, |snap| db.save_window_state(snap))
                .unwrap()
        );
        drop(db);

        let db = Database::open(&db_path).unwrap();
        let saved_after_small = db.get_window_state().unwrap().unwrap();
        let relaunch_small =
            build_launch_plan(Some(saved_after_small), displays, CONSTRAINTS).unwrap();
        assert!(relaunch_small.placement.restored);
        assert_eq!(relaunch_small.target_display_index, Some(0));
        assert_eq!(
            relaunch_small.placement.frame,
            WindowRect::new(0, 0, 884, 501)
        );
        assert_eq!(
            relaunch_small.applied_min_target,
            MinSizeTarget::Relaxed(884, 501)
        );
        assert!(
            small
                .work_area
                .contains_rect(relaunch_small.placement.outer_frame)
        );
    }

    #[test]
    fn maximized_display_switch_defers_min_size_until_unmaximized() {
        // Regression test: moving a maximized window across displays with different
        // min-size rules must NOT emit `set_min_size` while maximized (which would
        // trigger `SW_RESTORE` in Tao 0.37.2 on Windows), and must apply the target
        // display's constraints once the user returns the window to normal state.
        let chrome = FrameChrome::new(16, 59);
        let normal_display = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 1920, 1080),
            work_area: WindowRect::new(0, 0, 1920, 1040),
            size_scale: 1.0,
            frame_chrome: chrome,
            is_primary: true,
        };
        let small_display = DisplayInfo {
            name: Some(r"\\.\DISPLAY2".to_owned()),
            bounds: WindowRect::new(1920, 0, 900, 600),
            work_area: WindowRect::new(1920, 0, 900, 560),
            size_scale: 1.0,
            frame_chrome: chrome,
            is_primary: false,
        };

        // Direction A: Normal screen (Configured) -> maximized move to Small screen -> unmaximize.
        let tracker_a = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        tracker_a.seed(
            SavedWindowState {
                frame: WindowRect::new(100, 80, 1200, 800),
                maximized: true,
                display_name: normal_display.name.clone(),
                display_bounds: Some(normal_display.bounds),
            },
            MinSizeTarget::Configured,
            (960, 600),
            1.0,
            false,
            t0,
        );

        let moved_max_to_small = tracker_a.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: small_display.work_area,
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: true,
                display: Some(small_display.clone()),
            },
            t0 + Duration::from_millis(50),
        );
        // Stays maximized: zero native constraint calls emitted while maximized.
        assert_eq!(moved_max_to_small.native_sync.set_min_size, None);
        assert_eq!(moved_max_to_small.native_sync.clamp_frame, None);

        // User un-maximizes on the small screen -> now relaxes min_size to (884, 501).
        let unmax_on_small = tracker_a.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1920, 0, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(small_display.clone()),
            },
            t0 + Duration::from_millis(120),
        );
        assert_eq!(
            unmax_on_small.native_sync.set_min_size,
            Some(MinSizeTarget::Relaxed(884, 501))
        );
        assert_eq!(unmax_on_small.native_sync.clamp_frame, None);
        assert!(unmax_on_small.save_generation.is_some());

        // Direction B: Small screen (Relaxed) -> maximized move to Normal screen -> unmaximize.
        let tracker_b = WindowStateTracker::new(CONSTRAINTS, true);
        let t1 = Instant::now();
        tracker_b.seed(
            SavedWindowState {
                frame: WindowRect::new(1920, 0, 884, 501),
                maximized: true,
                display_name: small_display.name.clone(),
                display_bounds: Some(small_display.bounds),
            },
            MinSizeTarget::Relaxed(884, 501),
            (884, 501),
            1.0,
            false,
            t1,
        );

        let moved_max_to_normal = tracker_b.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: normal_display.work_area,
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: true,
                display: Some(normal_display.clone()),
            },
            t1 + Duration::from_millis(50),
        );
        // Stays maximized: zero native constraint calls emitted while maximized.
        assert_eq!(moved_max_to_normal.native_sync.set_min_size, None);
        assert_eq!(moved_max_to_normal.native_sync.clamp_frame, None);

        // User un-maximizes on the normal screen -> restores Configured min_size and clamps 884x501 up to 960x600.
        let unmax_on_normal = tracker_b.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(200, 100, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(normal_display),
            },
            t1 + Duration::from_millis(120),
        );
        assert_eq!(
            unmax_on_normal.native_sync.set_min_size,
            Some(MinSizeTarget::Configured)
        );
        assert_eq!(
            unmax_on_normal.native_sync.clamp_frame,
            Some(WindowRect::new(200, 100, 960, 600))
        );
        assert!(unmax_on_normal.save_generation.is_some());
    }

    #[test]
    fn edge_aligned_expansion_moves_and_resizes_native_window_and_preserves_target_on_early_close()
    {
        // Covers:
        // (a) Right-edge flush (work right=2700, 884x501 at x=1800 -> target x=1724, 960x600)
        // (b) Bottom-edge flush (work bottom=1040, 884x501 at y=480 -> target y=381, 960x600)
        // (c) Immediate close while native move/resize is still in flight preserves the corrected rect
        let chrome = FrameChrome::new(16, 59);
        let small = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 900, 600),
            work_area: WindowRect::new(0, 0, 900, 560),
            size_scale: 1.0,
            frame_chrome: chrome,
            is_primary: true,
        };
        let large = DisplayInfo {
            name: Some(r"\\.\DISPLAY2".to_owned()),
            bounds: WindowRect::new(900, 0, 1800, 1080),
            work_area: WindowRect::new(900, 0, 1800, 1040), // right = 2700, bottom = 1040
            size_scale: 1.0,
            frame_chrome: chrome,
            is_primary: false,
        };

        // --- (a) Flush right edge ---
        let tracker_right = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        tracker_right.seed(
            SavedWindowState {
                frame: WindowRect::new(0, 0, 884, 501),
                maximized: false,
                display_name: small.name.clone(),
                display_bounds: Some(small.bounds),
            },
            MinSizeTarget::Relaxed(884, 501),
            (884, 501),
            1.0,
            false,
            t0,
        );

        let right_outcome = tracker_right.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1800, 100, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t0 + Duration::from_millis(20),
        );
        // Outer width = 960 + 16 = 976 -> x = 2700 - 976 = 1724.
        let expected_right = WindowRect::new(1724, 100, 960, 600);
        assert_eq!(
            right_outcome.native_sync.set_min_size,
            Some(MinSizeTarget::Configured)
        );
        assert_eq!(right_outcome.native_sync.clamp_frame, Some(expected_right));

        // Replay an intermediate Resized before set_position lands (still x=1800, size=960x600):
        // must NOT revert saved position back to x=1800 (which would overflow right=2776).
        let intermediate_resize = tracker_right.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1800, 100, 960, 600),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t0 + Duration::from_millis(40),
        );
        assert_eq!(intermediate_resize.save_generation, None);

        // Once native move + resize both complete at (1724, 100, 960, 600), outer frame fits work_area.
        let _confirmed_right = tracker_right.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: expected_right,
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t0 + Duration::from_millis(60),
        );
        let mut persisted_right = None;
        assert!(
            tracker_right
                .persist_with(None, |snap| -> Result<(), ()> {
                    persisted_right = Some(snap.clone());
                    Ok(())
                })
                .unwrap()
        );
        let saved_right = persisted_right.unwrap();
        assert_eq!(saved_right.frame, expected_right);
        assert!(
            large
                .work_area
                .contains_rect(large.outer_frame(saved_right.frame))
        );

        // --- (b) Flush bottom edge ---
        let tracker_bottom = WindowStateTracker::new(CONSTRAINTS, true);
        let t1 = Instant::now();
        tracker_bottom.seed(
            SavedWindowState {
                frame: WindowRect::new(0, 0, 884, 501),
                maximized: false,
                display_name: small.name.clone(),
                display_bounds: Some(small.bounds),
            },
            MinSizeTarget::Relaxed(884, 501),
            (884, 501),
            1.0,
            false,
            t1,
        );

        // Outer height = 600 + 59 = 659 -> y = 1040 - 659 = 381.
        let bottom_outcome = tracker_bottom.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1200, 480, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t1 + Duration::from_millis(20),
        );
        let expected_bottom = WindowRect::new(1200, 381, 960, 600);
        assert_eq!(
            bottom_outcome.native_sync.clamp_frame,
            Some(expected_bottom)
        );
        // Intermediate resize still at y=480 must not revert y=381.
        let _ = tracker_bottom.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1200, 480, 960, 600),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t1 + Duration::from_millis(40),
        );
        // Final native position + size settles at (1200, 381, 960, 600).
        let _ = tracker_bottom.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: expected_bottom,
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t1 + Duration::from_millis(60),
        );
        let mut persisted_bottom = None;
        assert!(
            tracker_bottom
                .persist_with(None, |snap| -> Result<(), ()> {
                    persisted_bottom = Some(snap.clone());
                    Ok(())
                })
                .unwrap()
        );
        let saved_bottom = persisted_bottom.unwrap();
        assert_eq!(saved_bottom.frame, expected_bottom);
        assert!(
            large
                .work_area
                .contains_rect(large.outer_frame(saved_bottom.frame))
        );

        // --- (c) Immediate close mid-adjustment persists corrected target rect to SQLite ---
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapseread.sqlite3");
        let db = Database::open(&db_path).unwrap();
        let tracker_close = WindowStateTracker::new(CONSTRAINTS, true);
        let t2 = Instant::now();
        tracker_close.seed(
            SavedWindowState {
                frame: WindowRect::new(0, 0, 884, 501),
                maximized: false,
                display_name: small.name,
                display_bounds: Some(small.bounds),
            },
            MinSizeTarget::Relaxed(884, 501),
            (884, 501),
            1.0,
            false,
            t2,
        );
        let _ = tracker_close.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1800, 100, 884, 501),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t2 + Duration::from_millis(20),
        );
        // Close fires before native set_position finishes (window still reports x=1800, 960x600).
        let _ = tracker_close.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1800, 100, 960, 600),
                frame_chrome: chrome,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large.clone()),
            },
            t2 + Duration::from_millis(30),
        );
        assert!(
            tracker_close
                .persist_with(None, |snap| db.save_window_state(snap))
                .unwrap()
        );
        drop(db);

        let reopened = Database::open(&db_path).unwrap();
        let saved = reopened.get_window_state().unwrap().unwrap();
        assert_eq!(saved.frame, expected_right);
        assert!(
            large
                .work_area
                .contains_rect(large.outer_frame(saved.frame))
        );
    }

    #[test]
    fn hidpi_small_screen_to_lodpi_large_screen_immediate_exit_restores_on_target_display() {
        // Reproduces 150% small screen (884x501 physical) -> 100% large screen (960x600 physical):
        // Tao rescales 884x501 proportionally to 589x334 on the 100% display. Even if the user
        // exits immediately before the native compensation resize lands, the target display's
        // valid clamped rect is saved to SQLite and restored on the target display on relaunch.
        let chrome_150 = FrameChrome::new(24, 88);
        let chrome_100 = FrameChrome::new(16, 59);
        let small_hidpi = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 908, 630),
            work_area: WindowRect::new(0, 0, 908, 589), // max_inner = 884x501 at 150%
            size_scale: 1.5,
            frame_chrome: chrome_150,
            is_primary: true,
        };
        let large_lodpi = DisplayInfo {
            name: Some(r"\\.\DISPLAY2".to_owned()),
            bounds: WindowRect::new(908, 0, 1920, 1080),
            work_area: WindowRect::new(908, 0, 1920, 1040), // effective_min = 960x600 at 100%
            size_scale: 1.0,
            frame_chrome: chrome_100,
            is_primary: false,
        };
        let displays = vec![small_hidpi.clone(), large_lodpi.clone()];

        // Scenario A: Move/DPI-change event observes 589x334 on target screen, then immediate close.
        let dir_a = tempfile::tempdir().unwrap();
        let db_path_a = dir_a.path().join("synapseread.sqlite3");
        let db_a = Database::open(&db_path_a).unwrap();

        let launch_a = build_launch_plan(None, displays.clone(), CONSTRAINTS).unwrap();
        assert_eq!(launch_a.placement.frame, WindowRect::new(0, 0, 884, 501));
        assert_eq!(
            launch_a.applied_min_target,
            MinSizeTarget::Relaxed(884, 501)
        );
        assert_eq!(launch_a.applied_min_inner, (884, 501));
        assert_eq!(launch_a.applied_min_scale, 1.5);

        let tracker_a = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        tracker_a.seed(
            launch_a.seed_state,
            launch_a.applied_min_target,
            launch_a.applied_min_inner,
            launch_a.applied_min_scale,
            false,
            t0,
        );

        let dpi_switched = tracker_a.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1100, 100, 589, 334),
                frame_chrome: chrome_100,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large_lodpi.clone()),
            },
            t0 + Duration::from_millis(30),
        );
        assert_eq!(
            dpi_switched.native_sync.set_min_size,
            Some(MinSizeTarget::Configured)
        );
        assert_eq!(
            dpi_switched.native_sync.clamp_frame,
            Some(WindowRect::new(1100, 100, 960, 600))
        );
        assert!(dpi_switched.save_generation.is_some());

        // Immediate close before native compensation resize completes (still 589x334).
        let _close_obs = tracker_a.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1100, 100, 589, 334),
                frame_chrome: chrome_100,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large_lodpi.clone()),
            },
            t0 + Duration::from_millis(40),
        );
        assert!(
            tracker_a
                .persist_with(None, |snap| db_a.save_window_state(snap))
                .unwrap()
        );
        drop(db_a);

        let reopened_a = Database::open(&db_path_a).unwrap();
        let saved_a = reopened_a.get_window_state().unwrap().unwrap();
        let relaunch_a = build_launch_plan(Some(saved_a), displays.clone(), CONSTRAINTS).unwrap();
        assert!(relaunch_a.placement.restored);
        assert_eq!(relaunch_a.target_display_index, Some(1));
        assert_eq!(
            relaunch_a.placement.frame,
            WindowRect::new(1100, 100, 960, 600)
        );
        assert!(
            large_lodpi
                .work_area
                .contains_rect(relaunch_a.placement.outer_frame)
        );

        // Scenario B: Close path is the *very first* observation after DPI switched to 100%.
        let dir_b = tempfile::tempdir().unwrap();
        let db_path_b = dir_b.path().join("synapseread.sqlite3");
        let db_b = Database::open(&db_path_b).unwrap();

        let launch_b = build_launch_plan(None, displays.clone(), CONSTRAINTS).unwrap();
        let tracker_b = WindowStateTracker::new(CONSTRAINTS, true);
        let t1 = Instant::now();
        tracker_b.seed(
            launch_b.seed_state,
            launch_b.applied_min_target,
            launch_b.applied_min_inner,
            launch_b.applied_min_scale,
            false,
            t1,
        );
        // Close observes 589x334 near the right edge of large_lodpi (right = 2828, outer_w = 976 -> x = 1852).
        let first_close = tracker_b.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(2200, 120, 589, 334),
                frame_chrome: chrome_100,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large_lodpi.clone()),
            },
            t1 + Duration::from_millis(20),
        );
        assert!(first_close.save_generation.is_some());
        assert!(
            tracker_b
                .persist_with(None, |snap| db_b.save_window_state(snap))
                .unwrap()
        );
        drop(db_b);

        let reopened_b = Database::open(&db_path_b).unwrap();
        let saved_b = reopened_b.get_window_state().unwrap().unwrap();
        let relaunch_b = build_launch_plan(Some(saved_b), displays, CONSTRAINTS).unwrap();
        assert!(relaunch_b.placement.restored);
        assert_eq!(relaunch_b.target_display_index, Some(1));
        assert_eq!(
            relaunch_b.placement.frame,
            WindowRect::new(1852, 120, 960, 600)
        );
        assert!(
            large_lodpi
                .work_area
                .contains_rect(relaunch_b.placement.outer_frame)
        );
    }

    #[test]
    fn lodpi_small_screen_to_hidpi_large_screen_move_before_resize_saves_latest_position() {
        // Reproduces 100% small screen (884x501) -> 150% large screen (effective min 1440x900):
        // Position updates first (x=1100, then x=1340) while client size is still 884x501
        // before native resize lands, followed by immediate close. Reopening SQLite must
        // restore on the 150% target screen at x=1340 with size 1440x900 (not stale x=1100).
        let chrome_100 = FrameChrome::new(16, 59);
        let chrome_150 = FrameChrome::new(24, 88);
        let small_lodpi = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 900, 600),
            work_area: WindowRect::new(0, 0, 900, 560), // max_inner = 884x501 at 100%
            size_scale: 1.0,
            frame_chrome: chrome_100,
            is_primary: true,
        };
        let large_hidpi = DisplayInfo {
            name: Some(r"\\.\DISPLAY2".to_owned()),
            bounds: WindowRect::new(900, 0, 2880, 1620),
            work_area: WindowRect::new(900, 0, 2880, 1560), // effective_min = 1440x900 at 150%
            size_scale: 1.5,
            frame_chrome: chrome_150,
            is_primary: false,
        };
        let displays = vec![small_lodpi, large_hidpi.clone()];

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("synapseread.sqlite3");
        let db = Database::open(&db_path).unwrap();

        let launch = build_launch_plan(None, displays.clone(), CONSTRAINTS).unwrap();
        assert_eq!(launch.placement.frame, WindowRect::new(0, 0, 884, 501));
        assert_eq!(launch.applied_min_target, MinSizeTarget::Relaxed(884, 501));
        assert_eq!(launch.applied_min_inner, (884, 501));
        assert_eq!(launch.applied_min_scale, 1.0);

        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        tracker.seed(
            launch.seed_state,
            launch.applied_min_target,
            launch.applied_min_inner,
            launch.applied_min_scale,
            false,
            t0,
        );

        // First move onto 150% target screen at x=1100 while client size is still 884x501.
        let first_move = tracker.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1100, 100, 884, 501),
                frame_chrome: chrome_150,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large_hidpi.clone()),
            },
            t0 + Duration::from_millis(20),
        );
        assert_eq!(
            first_move.native_sync.set_min_size,
            Some(MinSizeTarget::Configured)
        );
        assert_eq!(
            first_move.native_sync.clamp_frame,
            Some(WindowRect::new(1100, 100, 1440, 900))
        );
        assert!(first_move.save_generation.is_some());

        // Continues moving to x=1340 before native resize updates size, then immediately closes.
        let second_move_and_close = tracker.record_observation_with_sync(
            ObservedWindowGeometry {
                frame: WindowRect::new(1340, 100, 884, 501),
                frame_chrome: chrome_150,
                is_fullscreen: false,
                is_minimized: false,
                is_maximized: false,
                display: Some(large_hidpi.clone()),
            },
            t0 + Duration::from_millis(40),
        );
        assert_eq!(
            second_move_and_close.native_sync.clamp_frame,
            Some(WindowRect::new(1340, 100, 1440, 900))
        );
        assert!(second_move_and_close.save_generation.is_some());
        assert!(
            tracker
                .persist_with(None, |snap| db.save_window_state(snap))
                .unwrap()
        );
        drop(db);

        let reopened = Database::open(&db_path).unwrap();
        let saved = reopened.get_window_state().unwrap().unwrap();
        let relaunch = build_launch_plan(Some(saved), displays, CONSTRAINTS).unwrap();
        assert!(relaunch.placement.restored);
        assert_eq!(relaunch.target_display_index, Some(1));
        assert_eq!(
            relaunch.placement.frame,
            WindowRect::new(1340, 100, 1440, 900)
        );
        assert!(
            large_hidpi
                .work_area
                .contains_rect(relaunch.placement.outer_frame)
        );
    }

    #[test]
    fn skips_below_minimum_teardown_sizes_and_clears_dirty_after_persist() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        tracker.mark_ready();
        let t0 = Instant::now();
        let display = primary_display();

        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(0, 0, 300, 200),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0,
            ),
            None
        );

        let gen1 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(50, 60, 1100, 750),
                    frame_chrome: FrameChrome::ZERO,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display),
                },
                t0 + Duration::from_millis(10),
            )
            .unwrap();
        assert!(
            tracker
                .persist_with(Some(gen1), |_| Ok::<(), ()>(()))
                .unwrap()
        );
        assert!(!tracker.is_dirty());
    }
}
