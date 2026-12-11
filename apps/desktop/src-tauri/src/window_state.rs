//! Native main-window geometry persistence and restoration (#219).
//!
//! Captures the main window's normal (non-fullscreen, non-minimized) size,
//! position, display, and maximized state in SQLite via `synapse-core`,
//! debouncing live drag/resize updates and flushing synchronously on close/quit.
//!
//! Full screen is intentionally NOT persisted or auto-reentered on launch:
//! resizing/moving events while `is_fullscreen()` is true are ignored so the
//! pre-fullscreen windowed frame is preserved, and macOS/Windows/Linux full
//! screen and Focus Mode (`focusModeFullScreen`) keep their existing lifecycle.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use synapse_core::window_state::{
    DisplayInfo, ResolvedWindowPlacement, SavedWindowState, WindowConstraints, WindowRect,
    default_frame_on_display, resolve_window_placement,
};
use tauri::{App, AppHandle, Manager, Monitor, PhysicalPosition, PhysicalSize, Runtime, Window};

use crate::state::AppState;

pub const MAIN_WINDOW_LABEL: &str = "main";

const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);
const INITIAL_MAXIMIZE_GRACE: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct LaunchWindowPlan {
    pub placement: ResolvedWindowPlacement,
    pub seed_state: SavedWindowState,
}

#[derive(Debug, Clone)]
pub struct ObservedWindowGeometry {
    pub frame: WindowRect,
    pub is_fullscreen: bool,
    pub is_minimized: bool,
    pub is_maximized: bool,
    pub display: Option<DisplayInfo>,
}

struct TrackerInner {
    enabled: bool,
    constraints: WindowConstraints,
    current: Option<SavedWindowState>,
    dirty: bool,
    generation: u64,
    awaiting_initial_maximize_until: Option<Instant>,
}

/// Managed Tauri state that tracks live window geometry and debounces SQLite writes.
pub struct WindowStateTracker {
    inner: Mutex<TrackerInner>,
}

impl WindowStateTracker {
    pub fn new(constraints: WindowConstraints, enabled: bool) -> Self {
        Self {
            inner: Mutex::new(TrackerInner {
                enabled,
                constraints,
                current: None,
                dirty: false,
                generation: 0,
                awaiting_initial_maximize_until: None,
            }),
        }
    }

    /// Seeds the tracker with the launch placement without marking it dirty,
    /// so launching without moving/resizing avoids redundant DB writes and does
    /// not overwrite a disconnected external display's saved frame.
    pub fn seed(&self, state: SavedWindowState, awaiting_maximize: bool, now: Instant) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if !inner.enabled {
            return;
        }
        inner.current = Some(state);
        inner.dirty = false;
        inner.awaiting_initial_maximize_until =
            awaiting_maximize.then(|| now + INITIAL_MAXIMIZE_GRACE);
    }

    /// Records a live geometry observation from a move, resize, or close event.
    /// Returns `Some(generation)` when state changed and a debounced write should run.
    pub fn record_observation(&self, obs: ObservedWindowGeometry, now: Instant) -> Option<u64> {
        let Ok(mut inner) = self.inner.lock() else {
            return None;
        };
        if !inner.enabled || obs.is_fullscreen || obs.is_minimized {
            return None;
        }

        let next = if obs.is_maximized {
            inner.awaiting_initial_maximize_until = None;
            let normal_frame = choose_normal_frame_while_maximized(
                inner.current.as_ref().map(|state| state.frame),
                obs.display.as_ref(),
                obs.frame,
                inner.constraints,
            )?;
            let (display_name, display_bounds) = match obs.display.as_ref() {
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
            if let Some(deadline) = inner.awaiting_initial_maximize_until {
                if now < deadline {
                    return None;
                }
                inner.awaiting_initial_maximize_until = None;
            }
            let scale = obs
                .display
                .as_ref()
                .map_or(1.0, DisplayInfo::effective_size_scale);
            let min_width = scale_u32(inner.constraints.min_width, scale);
            let min_height = scale_u32(inner.constraints.min_height, scale);
            if !obs.frame.is_non_empty()
                || obs.frame.width < min_width
                || obs.frame.height < min_height
            {
                return None;
            }
            SavedWindowState {
                frame: obs.frame,
                maximized: false,
                display_name: obs.display.as_ref().and_then(|d| d.name.clone()),
                display_bounds: obs.display.as_ref().map(|d| d.bounds),
            }
        };

        if inner.current.as_ref() == Some(&next) {
            return None;
        }

        inner.current = Some(next);
        inner.dirty = true;
        inner.generation = inner.generation.wrapping_add(1);
        Some(inner.generation)
    }

    /// Returns a snapshot to persist if the tracker is dirty (and, for debounced
    /// saves, still at `expected_generation`).
    pub fn snapshot_for_flush(&self, expected_generation: Option<u64>) -> Option<SavedWindowState> {
        let Ok(inner) = self.inner.lock() else {
            return None;
        };
        if !inner.enabled || !inner.dirty {
            return None;
        }
        if let Some(expected) = expected_generation
            && inner.generation != expected
        {
            return None;
        }
        inner.current.clone()
    }

    /// Marks `saved` as persisted if nothing newer has superseded it.
    pub fn mark_persisted(&self, saved: &SavedWindowState) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if inner.current.as_ref() == Some(saved) {
            inner.dirty = false;
        }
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
            if prev.width <= work.width
                && prev.height <= work.height
                && prev.intersect(work).is_some()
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

/// Loads saved window state from SQLite and resolves it against connected monitors.
pub fn plan_initial_placement<R: Runtime>(
    app: &App<R>,
    constraints: WindowConstraints,
) -> Option<LaunchWindowPlan> {
    let saved = app
        .state::<AppState>()
        .database()
        .ok()
        .and_then(|db| db.get_window_state().ok().flatten());
    let displays = collect_displays(app);
    let placement = resolve_window_placement(saved.as_ref(), &displays, constraints)?;
    let target_display = display_for_frame(placement.frame, &displays);
    let seed_state = SavedWindowState {
        frame: placement.frame,
        maximized: placement.maximized,
        display_name: target_display.and_then(|d| d.name.clone()),
        display_bounds: target_display.map(|d| d.bounds),
    };
    Some(LaunchWindowPlan {
        placement,
        seed_state,
    })
}

/// Records a `Moved`, `Resized`, or `ScaleFactorChanged` event on the main window
/// and schedules a debounced SQLite write.
pub fn handle_window_geometry_event<R: Runtime>(window: &Window<R>) {
    if window.label() != MAIN_WINDOW_LABEL {
        return;
    }
    let Some(obs) = observe_window(window) else {
        return;
    };
    let app = window.app_handle();
    let Some(generation) = app
        .state::<WindowStateTracker>()
        .record_observation(obs, Instant::now())
    else {
        return;
    };
    schedule_debounced_save(app.clone(), generation);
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

/// Flushes any dirty in-memory window state synchronously to SQLite.
pub fn flush_pending<R: Runtime>(app: &AppHandle<R>) {
    let tracker = app.state::<WindowStateTracker>();
    let Some(snapshot) = tracker.snapshot_for_flush(None) else {
        return;
    };
    if let Ok(db) = app.state::<AppState>().database()
        && db.save_window_state(&snapshot).is_ok()
    {
        tracker.mark_persisted(&snapshot);
    }
}

fn schedule_debounced_save<R: Runtime>(app: AppHandle<R>, generation: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SAVE_DEBOUNCE).await;
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let tracker = app.state::<WindowStateTracker>();
            let Some(snapshot) = tracker.snapshot_for_flush(Some(generation)) else {
                return;
            };
            if let Ok(db) = app.state::<AppState>().database()
                && db.save_window_state(&snapshot).is_ok()
            {
                tracker.mark_persisted(&snapshot);
            }
        })
        .await;
    });
}

fn observe_window<R: Runtime>(window: &Window<R>) -> Option<ObservedWindowGeometry> {
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);
    let is_minimized = window.is_minimized().unwrap_or(false);
    if is_fullscreen || is_minimized {
        return Some(ObservedWindowGeometry {
            frame: WindowRect::new(0, 0, 0, 0),
            is_fullscreen,
            is_minimized,
            is_maximized: false,
            display: None,
        });
    }
    let is_maximized = window.is_maximized().unwrap_or(false);
    let outer_pos = window.outer_position().ok()?;
    let inner_size = window.inner_size().ok()?;
    let scale_factor = window.scale_factor().unwrap_or(1.0);
    let display = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor_to_display_info(&monitor, None));
    Some(ObservedWindowGeometry {
        frame: window_frame_in_desktop_space(outer_pos, inner_size, scale_factor),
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

fn collect_displays<R: Runtime>(app: &App<R>) -> Vec<DisplayInfo> {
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
        .map(|monitor| monitor_to_display_info(monitor, primary_key.as_ref()))
        .collect()
}

fn monitor_to_display_info(monitor: &Monitor, primary_key: Option<&MonitorKey>) -> DisplayInfo {
    let is_primary = primary_key.is_some_and(|key| *key == monitor_key(monitor));
    let scale = sanitize_scale(monitor.scale_factor());
    let pos = monitor.position();
    let size = monitor.size();
    let work = monitor.work_area();

    #[cfg(target_os = "windows")]
    let (bounds, work_area, size_scale) = (
        WindowRect::new(pos.x, pos.y, size.width, size.height),
        WindowRect::new(
            work.position.x,
            work.position.y,
            work.size.width,
            work.size.height,
        ),
        scale,
    );

    #[cfg(not(target_os = "windows"))]
    let (bounds, work_area, size_scale) = (
        physical_to_logical_rect(*pos, *size, scale),
        physical_to_logical_rect(work.position, work.size, scale),
        1.0,
    );

    DisplayInfo {
        name: monitor.name().cloned().filter(|name| !name.is_empty()),
        bounds,
        work_area,
        size_scale,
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

fn display_for_frame(frame: WindowRect, displays: &[DisplayInfo]) -> Option<&DisplayInfo> {
    displays
        .iter()
        .filter_map(|display| {
            let area = frame.intersect(display.effective_work_area())?.area();
            Some((area, display))
        })
        .max_by_key(|(area, _)| *area)
        .map(|(_, display)| display)
        .or_else(|| displays.iter().find(|display| display.is_primary))
        .or_else(|| displays.first())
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

fn scale_u32(logical: u32, scale: f64) -> u32 {
    let scaled = (f64::from(logical) * scale).round();
    if !scaled.is_finite() || scaled <= 0.0 {
        0
    } else {
        scaled.min(f64::from(u32::MAX)) as u32
    }
}

#[cfg(test)]
mod tests {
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
            is_primary: true,
        }
    }

    fn external_display() -> DisplayInfo {
        DisplayInfo {
            name: Some("Monitor #200".to_owned()),
            bounds: WindowRect::new(1512, 0, 2560, 1440),
            work_area: WindowRect::new(1512, 25, 2560, 1415),
            size_scale: 1.0,
            is_primary: false,
        }
    }

    #[test]
    fn ignores_fullscreen_and_minimized_events_preserving_normal_frame() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        let display = external_display();

        let normal = ObservedWindowGeometry {
            frame: WindowRect::new(1700, 80, 2000, 1200),
            is_fullscreen: false,
            is_minimized: false,
            is_maximized: false,
            display: Some(display.clone()),
        };
        let gen1 = tracker.record_observation(normal, t0).unwrap();

        // Entering fullscreen reports screen-filling geometry; must not overwrite normal frame.
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(1512, 0, 2560, 1440),
                    is_fullscreen: true,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(50),
            ),
            None
        );

        // Minimizing reports off-screen / tiny geometry on Windows; must not overwrite.
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(-32000, -32000, 160, 28),
                    is_fullscreen: false,
                    is_minimized: true,
                    is_maximized: false,
                    display: Some(display),
                },
                t0 + Duration::from_millis(100),
            ),
            None
        );

        let snapshot = tracker.snapshot_for_flush(Some(gen1)).unwrap();
        assert_eq!(snapshot.frame, WindowRect::new(1700, 80, 2000, 1200));
        assert!(!snapshot.maximized);
    }

    #[test]
    fn preserves_normal_frame_when_maximized_and_guards_async_launch_maximize() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        let display = primary_display();

        let seeded = SavedWindowState {
            frame: WindowRect::new(80, 70, 1200, 800),
            maximized: true,
            display_name: display.name.clone(),
            display_bounds: Some(display.bounds),
        };
        tracker.seed(seeded.clone(), true, t0);

        // Transient unmaximized creation event before async set_maximized completes is ignored.
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(80, 70, 1200, 800),
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(50),
            ),
            None
        );
        assert_eq!(tracker.snapshot_for_flush(None), None);

        // Async maximize finishes -> clears grace guard without changing the saved state.
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: display.work_area,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: true,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(100),
            ),
            None
        );

        // User un-maximizes and resizes -> now tracked and marked dirty.
        let gen1 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(100, 80, 1300, 850),
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display.clone()),
                },
                t0 + Duration::from_millis(200),
            )
            .unwrap();
        let unmax = tracker.snapshot_for_flush(Some(gen1)).unwrap();
        assert!(!unmax.maximized);
        assert_eq!(unmax.frame, WindowRect::new(100, 80, 1300, 850));

        // User re-maximizes -> keeps 1300x850 as the restored normal frame!
        let gen2 = tracker
            .record_observation(
                ObservedWindowGeometry {
                    frame: display.work_area,
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: true,
                    display: Some(display),
                },
                t0 + Duration::from_millis(300),
            )
            .unwrap();
        assert_eq!(tracker.snapshot_for_flush(Some(gen1)), None);
        let max_snap = tracker.snapshot_for_flush(Some(gen2)).unwrap();
        assert!(max_snap.maximized);
        assert_eq!(max_snap.frame, WindowRect::new(100, 80, 1300, 850));
    }

    #[test]
    fn skips_below_minimum_teardown_sizes_and_clears_dirty_after_persist() {
        let tracker = WindowStateTracker::new(CONSTRAINTS, true);
        let t0 = Instant::now();
        let display = primary_display();

        // Degenerate teardown size is ignored.
        assert_eq!(
            tracker.record_observation(
                ObservedWindowGeometry {
                    frame: WindowRect::new(0, 0, 300, 200),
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
                    is_fullscreen: false,
                    is_minimized: false,
                    is_maximized: false,
                    display: Some(display),
                },
                t0 + Duration::from_millis(10),
            )
            .unwrap();
        let snap = tracker.snapshot_for_flush(Some(gen1)).unwrap();
        tracker.mark_persisted(&snap);
        assert_eq!(tracker.snapshot_for_flush(None), None);
    }
}
