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
#[cfg(target_os = "macos")]
const INITIAL_MAXIMIZE_POLL: Duration = Duration::from_millis(25);

#[derive(Debug, Clone)]
pub struct LaunchWindowPlan {
    pub placement: ResolvedWindowPlacement,
    pub seed_state: SavedWindowState,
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

struct TrackerInner {
    enabled: bool,
    constraints: WindowConstraints,
    current: Option<SavedWindowState>,
    generation: u64,
    persisted_generation: u64,
    startup_phase: StartupPhase,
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
            }),
        }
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
    pub fn seed(&self, state: SavedWindowState, await_initial_maximize: bool, now: Instant) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if !inner.enabled {
            return;
        }
        inner.current = Some(state);
        inner.persisted_generation = inner.generation;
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

    /// Records a live geometry observation from a move, resize, or close event.
    /// Returns `Some(generation)` when state changed and a debounced write should run.
    pub fn record_observation(&self, obs: ObservedWindowGeometry, _now: Instant) -> Option<u64> {
        let Ok(mut inner) = self.inner.lock() else {
            return None;
        };
        if !inner.enabled
            || obs.is_fullscreen
            || obs.is_minimized
            || !matches!(inner.startup_phase, StartupPhase::Ready)
        {
            return None;
        }

        let display_with_chrome = obs.display.map(|mut display| {
            display.frame_chrome = obs.frame_chrome;
            display
        });

        let next = if obs.is_maximized {
            let normal_frame = choose_normal_frame_while_maximized(
                inner.current.as_ref().map(|state| state.frame),
                display_with_chrome.as_ref(),
                obs.frame,
                inner.constraints,
            )?;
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
            let (min_width, min_height) = match display_with_chrome.as_ref() {
                Some(display) => display.effective_min_inner_size(inner.constraints),
                None => (inner.constraints.min_width, inner.constraints.min_height),
            };
            if !obs.frame.is_non_empty()
                || obs.frame.width < min_width
                || obs.frame.height < min_height
            {
                return None;
            }
            SavedWindowState {
                frame: obs.frame,
                maximized: false,
                display_name: display_with_chrome
                    .as_ref()
                    .and_then(|display| display.name.clone()),
                display_bounds: display_with_chrome.as_ref().map(|display| display.bounds),
            }
        };

        if inner.current.as_ref() == Some(&next) {
            return None;
        }

        inner.current = Some(next);
        inner.generation = inner.generation.saturating_add(1);
        Some(inner.generation)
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
            let prev_outer = display.outer_frame(prev);
            if prev_outer.width <= work.width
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
    let Some(generation) = tracker.record_observation(obs, now) else {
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
    if let Some(obs) = observe_window(window) {
        let _ = app
            .state::<WindowStateTracker>()
            .record_observation(obs, Instant::now());
    }
    flush_pending(app);
}

/// Captures the main window (if still open) and flushes any dirty state synchronously.
pub fn capture_and_flush_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL)
        && let Some(obs) = observe_window(&window.as_ref().window())
    {
        let _ = app
            .state::<WindowStateTracker>()
            .record_observation(obs, Instant::now());
    }
    flush_pending(app);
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
        tracker.seed(seeded, true, t0);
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
            let final_plan =
                refine_plan_with_measured_chrome(&initial_plan, real_chrome, CONSTRAINTS)
                    .unwrap_or(initial_plan);

            let mut native = SimulatedNativeWindow {
                min_inner: (960, 600),
                chrome: real_chrome,
                outer_pos: (0, 0),
                inner_size: (1440, 900),
            };
            native.apply(final_plan.placement, CONSTRAINTS, scale);

            let actual_outer = native.actual_outer_frame();
            assert!(
                work_area.contains_rect(actual_outer),
                "expected actual outer frame {actual_outer:?} inside work_area {work_area:?} (scale={scale})"
            );
            assert_eq!(actual_outer, final_plan.placement.outer_frame);
        }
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
