//! Platform-neutral window geometry model and multi-display placement resolution (#219).
//!
//! Coordinates live in the desktop shell's unified desktop space (logical points
//! on macOS/Linux, physical virtual-screen pixels on Windows).
//!
//! Each saved frame records the window's **outer top-left position** paired with
//! its **inner (client) size**, so the reader's content layout width/height stays
//! exact across launches. Visibility, work-area fit, and clamping always operate
//! on the **actual outer frame** (`inner_size + frame_chrome`) so native window
//! borders, title bars, and menu bars never push the window outside the display's
//! usable work area.

/// Tolerance in desktop units for slight top-edge rounding or native frame shadows
/// when checking whether a saved frame's title bar is above a display's work area.
const TOP_EDGE_TOLERANCE: i64 = 8;

/// Axis-aligned rectangle in the desktop shell's unified coordinate space.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl WindowRect {
    pub const fn new(x: i32, y: i32, width: u32, height: u32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    pub const fn is_non_empty(self) -> bool {
        self.width > 0 && self.height > 0
    }

    pub const fn area(self) -> u64 {
        (self.width as u64) * (self.height as u64)
    }

    pub fn right(self) -> i64 {
        i64::from(self.x) + i64::from(self.width)
    }

    pub fn bottom(self) -> i64 {
        i64::from(self.y) + i64::from(self.height)
    }

    /// Returns the overlapping rectangle with `other`, or `None` when disjoint.
    pub fn intersect(self, other: Self) -> Option<Self> {
        if !self.is_non_empty() || !other.is_non_empty() {
            return None;
        }
        let left = i64::from(self.x).max(i64::from(other.x));
        let top = i64::from(self.y).max(i64::from(other.y));
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        if right <= left || bottom <= top {
            return None;
        }
        let width = u32::try_from(right - left).ok()?;
        let height = u32::try_from(bottom - top).ok()?;
        let x = i32::try_from(left).ok()?;
        let y = i32::try_from(top).ok()?;
        Some(Self {
            x,
            y,
            width,
            height,
        })
    }

    /// Whether `self` completely covers `inner`.
    pub fn contains_rect(self, inner: Self) -> bool {
        self.is_non_empty()
            && inner.is_non_empty()
            && i64::from(inner.x) >= i64::from(self.x)
            && i64::from(inner.y) >= i64::from(self.y)
            && inner.right() <= self.right()
            && inner.bottom() <= self.bottom()
    }
}

/// Non-client window frame extents (`outer_size - inner_size`) in a display's
/// coordinate space: zero on macOS overlay title bars; non-zero on Windows and
/// standard-chrome Linux windows, scaled for the target display's DPI.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FrameChrome {
    pub width: u32,
    pub height: u32,
}

impl FrameChrome {
    pub const ZERO: Self = Self {
        width: 0,
        height: 0,
    };

    pub const fn new(width: u32, height: u32) -> Self {
        Self { width, height }
    }

    pub const fn from_outer_and_inner(
        outer_width: u32,
        outer_height: u32,
        inner_width: u32,
        inner_height: u32,
    ) -> Self {
        Self {
            width: outer_width.saturating_sub(inner_width),
            height: outer_height.saturating_sub(inner_height),
        }
    }

    pub fn scaled(self, factor: f64) -> Self {
        let factor = if factor.is_finite() && factor > 0.0 {
            factor
        } else {
            1.0
        };
        Self {
            width: scale_dimension(self.width, factor),
            height: scale_dimension(self.height, factor),
        }
    }
}

/// Snapshot of a connected display reported by the desktop runtime.
#[derive(Debug, Clone, PartialEq)]
pub struct DisplayInfo {
    /// OS-reported monitor identifier, when available.
    pub name: Option<String>,
    /// Full display bounds.
    pub bounds: WindowRect,
    /// Usable work area excluding menu bar, Dock, or taskbar.
    pub work_area: WindowRect,
    /// Factor converting logical config dimensions (`width`, `minWidth`) into
    /// this display's coordinate space (`1.0` when coordinates are logical;
    /// monitor scale factor when coordinates are physical).
    pub size_scale: f64,
    /// Non-client frame extents on this display (in this display's coordinate space).
    pub frame_chrome: FrameChrome,
    /// Whether the OS marks this display as the primary display.
    pub is_primary: bool,
}

impl DisplayInfo {
    pub fn effective_work_area(&self) -> WindowRect {
        if self.work_area.is_non_empty() {
            self.work_area
        } else {
            self.bounds
        }
    }

    pub fn effective_size_scale(&self) -> f64 {
        if self.size_scale.is_finite() && self.size_scale > 0.0 {
            self.size_scale
        } else {
            1.0
        }
    }

    /// Expands a `(outer_x, outer_y, inner_w, inner_h)` rectangle into the
    /// actual native outer frame `(outer_x, outer_y, outer_w, outer_h)`.
    pub fn outer_frame(&self, inner_frame: WindowRect) -> WindowRect {
        WindowRect::new(
            inner_frame.x,
            inner_frame.y,
            inner_frame.width.saturating_add(self.frame_chrome.width),
            inner_frame.height.saturating_add(self.frame_chrome.height),
        )
    }

    /// Largest inner (client) width and height whose outer frame still fits
    /// within this display's usable work area.
    pub fn max_inner_size(&self) -> (u32, u32) {
        let work = self.effective_work_area();
        (
            work.width.saturating_sub(self.frame_chrome.width).max(1),
            work.height.saturating_sub(self.frame_chrome.height).max(1),
        )
    }

    /// Effective minimum inner size on this display (in the display's coordinate
    /// space), clamped down to `max_inner_size()` when the display's usable work
    /// area is smaller than the configured minimum plus non-client chrome.
    pub fn effective_min_inner_size(&self, constraints: WindowConstraints) -> (u32, u32) {
        let scale = self.effective_size_scale();
        let (max_w, max_h) = self.max_inner_size();
        let scaled_min_w = scale_dimension(constraints.min_width, scale);
        let scaled_min_h = scale_dimension(constraints.min_height, scale);
        (scaled_min_w.min(max_w), scaled_min_h.min(max_h))
    }

    /// Returns `Some((effective_min_w, effective_min_h))` when the display's
    /// usable work area cannot fit the configured minimum inner size plus
    /// non-client chrome, so the desktop shell must relax the native min-size
    /// constraint to keep the outer frame inside the work area.
    pub fn min_inner_size_override(&self, constraints: WindowConstraints) -> Option<(u32, u32)> {
        let scale = self.effective_size_scale();
        let scaled_min_w = scale_dimension(constraints.min_width, scale);
        let scaled_min_h = scale_dimension(constraints.min_height, scale);
        let (eff_w, eff_h) = self.effective_min_inner_size(constraints);
        (eff_w < scaled_min_w || eff_h < scaled_min_h).then_some((eff_w, eff_h))
    }
}

/// Persisted main-window geometry (normal non-fullscreen outer position + inner
/// client size, plus maximized flag and display identity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedWindowState {
    pub frame: WindowRect,
    pub maximized: bool,
    pub display_name: Option<String>,
    pub display_bounds: Option<WindowRect>,
}

/// Logical default and minimum inner window sizes from `tauri.conf.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowConstraints {
    pub default_width: u32,
    pub default_height: u32,
    pub min_width: u32,
    pub min_height: u32,
}

/// Resolved launch placement for the desktop shell to apply before showing the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedWindowPlacement {
    /// Target outer top-left position `(x, y)` and inner (client) size `(width, height)`.
    pub frame: WindowRect,
    /// Actual outer window frame (`frame` expanded by the target display's `frame_chrome`).
    pub outer_frame: WindowRect,
    /// Relaxed minimum inner size (in the display's coordinate space) when the target
    /// display's work area is smaller than the configured minimum plus non-client chrome.
    pub min_inner_size_override: Option<(u32, u32)>,
    pub maximized: bool,
    /// `true` when the saved geometry was restored; `false` when using default placement.
    pub restored: bool,
}

/// Computes a centered, fully visible default `(outer_pos, inner_size)` frame on `display`,
/// accounting for non-client `frame_chrome` so the resulting outer frame fits inside `work_area`.
pub fn default_frame_on_display(
    display: &DisplayInfo,
    constraints: WindowConstraints,
) -> WindowRect {
    default_placement(display, constraints).frame
}

fn default_placement(
    display: &DisplayInfo,
    constraints: WindowConstraints,
) -> ResolvedWindowPlacement {
    let work = display.effective_work_area();
    let scale = display.effective_size_scale();
    let (max_inner_w, max_inner_h) = display.max_inner_size();
    let (effective_min_w, effective_min_h) = display.effective_min_inner_size(constraints);
    let desired_inner_w = scale_dimension(constraints.default_width, scale);
    let desired_inner_h = scale_dimension(constraints.default_height, scale);

    // Shrink below configured defaults (and, if needed, below configured minimums)
    // so `inner + frame_chrome` stays inside `work_area`.
    let inner_w = desired_inner_w.min(max_inner_w).max(effective_min_w).max(1);
    let inner_h = desired_inner_h.min(max_inner_h).max(effective_min_h).max(1);
    let outer_w = inner_w.saturating_add(display.frame_chrome.width);
    let outer_h = inner_h.saturating_add(display.frame_chrome.height);

    let x = (i64::from(work.x) + i64::from(work.width.saturating_sub(outer_w)) / 2) as i32;
    let y = (i64::from(work.y) + i64::from(work.height.saturating_sub(outer_h)) / 2) as i32;

    ResolvedWindowPlacement {
        frame: WindowRect::new(x, y, inner_w, inner_h),
        outer_frame: WindowRect::new(x, y, outer_w, outer_h),
        min_inner_size_override: display.min_inner_size_override(constraints),
        maximized: false,
        restored: false,
    }
}

/// Resolves the initial window placement against the currently connected displays.
///
/// Restores `saved` when its display is still connected, its inner size meets
/// the effective minimum, its **actual outer frame** (`inner_size + frame_chrome`)
/// fits within the display's usable work area, and it is not off screen (nudging
/// slightly overlapping edges so the entire outer frame sits inside the work area
/// while preserving the exact inner size). Otherwise falls back to the default
/// size, centered with its actual outer frame fully visible on the primary display.
///
/// Returns `None` only when no non-empty display is reported.
pub fn resolve_window_placement(
    saved: Option<&SavedWindowState>,
    displays: &[DisplayInfo],
    constraints: WindowConstraints,
) -> Option<ResolvedWindowPlacement> {
    let valid_displays: Vec<&DisplayInfo> = displays
        .iter()
        .filter(|display| display.bounds.is_non_empty())
        .collect();
    let primary = valid_displays
        .iter()
        .copied()
        .find(|display| display.is_primary)
        .or_else(|| valid_displays.first().copied())?;

    if let Some(saved) = saved
        && let Some(restored) = restore_saved_frame(saved, &valid_displays, constraints)
    {
        return Some(restored);
    }

    Some(default_placement(primary, constraints))
}

fn restore_saved_frame(
    saved: &SavedWindowState,
    displays: &[&DisplayInfo],
    constraints: WindowConstraints,
) -> Option<ResolvedWindowPlacement> {
    if !saved.frame.is_non_empty() {
        return None;
    }

    let display = find_saved_display(saved, displays)?;
    let work = display.effective_work_area();
    let (effective_min_w, effective_min_h) = display.effective_min_inner_size(constraints);

    if saved.frame.width < effective_min_w || saved.frame.height < effective_min_h {
        return None;
    }

    let saved_outer = display.outer_frame(saved.frame);
    if saved_outer.width > work.width || saved_outer.height > work.height {
        return None;
    }

    let visible = saved_outer.intersect(work)?;
    if visible.area().saturating_mul(2) < saved_outer.area() {
        return None;
    }
    if i64::from(saved_outer.y) < i64::from(work.y) - TOP_EDGE_TOLERANCE {
        return None;
    }

    let max_x = i64::from(work.x) + i64::from(work.width) - i64::from(saved_outer.width);
    let max_y = i64::from(work.y) + i64::from(work.height) - i64::from(saved_outer.height);
    let x = i64::from(saved_outer.x).clamp(i64::from(work.x), max_x) as i32;
    let y = i64::from(saved_outer.y).clamp(i64::from(work.y), max_y) as i32;

    Some(ResolvedWindowPlacement {
        frame: WindowRect::new(x, y, saved.frame.width, saved.frame.height),
        outer_frame: WindowRect::new(x, y, saved_outer.width, saved_outer.height),
        min_inner_size_override: display.min_inner_size_override(constraints),
        maximized: saved.maximized,
        restored: true,
    })
}

fn find_saved_display<'a>(
    saved: &SavedWindowState,
    displays: &[&'a DisplayInfo],
) -> Option<&'a DisplayInfo> {
    if let Some(saved_name) = saved.display_name.as_deref() {
        let matching: Vec<&DisplayInfo> = displays
            .iter()
            .copied()
            .filter(|display| display.name.as_deref() == Some(saved_name))
            .collect();
        return match matching.as_slice() {
            [] => None,
            [only] => Some(*only),
            multiple => {
                if let Some(saved_bounds) = saved.display_bounds
                    && let Some(exact) = multiple
                        .iter()
                        .copied()
                        .find(|display| display.bounds == saved_bounds)
                {
                    return Some(exact);
                }
                largest_overlap_display(saved.frame, multiple)
            }
        };
    }

    if let Some(saved_bounds) = saved.display_bounds
        && let Some(exact) = displays
            .iter()
            .copied()
            .find(|display| display.bounds == saved_bounds)
    {
        return Some(exact);
    }

    largest_overlap_display(saved.frame, displays)
}

fn largest_overlap_display<'a>(
    frame: WindowRect,
    displays: &[&'a DisplayInfo],
) -> Option<&'a DisplayInfo> {
    displays
        .iter()
        .copied()
        .filter_map(|display| {
            let outer = display.outer_frame(frame);
            let area = outer.intersect(display.effective_work_area())?.area();
            Some((area, display))
        })
        .max_by_key(|(area, _)| *area)
        .map(|(_, display)| display)
}

fn scale_dimension(logical: u32, scale: f64) -> u32 {
    let scaled = (f64::from(logical) * scale).round();
    if !scaled.is_finite() || scaled <= 0.0 {
        return 0;
    }
    scaled.min(f64::from(u32::MAX)) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEFAULT_CONSTRAINTS: WindowConstraints = WindowConstraints {
        default_width: 1440,
        default_height: 900,
        min_width: 960,
        min_height: 600,
    };

    fn macbook_primary() -> DisplayInfo {
        DisplayInfo {
            name: Some("Monitor #100".to_owned()),
            bounds: WindowRect::new(0, 0, 1512, 982),
            work_area: WindowRect::new(0, 38, 1512, 944),
            size_scale: 1.0,
            frame_chrome: FrameChrome::ZERO,
            is_primary: true,
        }
    }

    fn external_right() -> DisplayInfo {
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
    fn restores_exact_frame_and_maximized_state_on_connected_external_display() {
        let displays = vec![macbook_primary(), external_right()];
        let saved = SavedWindowState {
            frame: WindowRect::new(1872, 60, 2200, 1300),
            maximized: false,
            display_name: Some("Monitor #200".to_owned()),
            display_bounds: Some(WindowRect::new(1512, 0, 2560, 1440)),
        };

        let resolved =
            resolve_window_placement(Some(&saved), &displays, DEFAULT_CONSTRAINTS).unwrap();
        assert_eq!(
            resolved,
            ResolvedWindowPlacement {
                frame: WindowRect::new(1872, 60, 2200, 1300),
                outer_frame: WindowRect::new(1872, 60, 2200, 1300),
                min_inner_size_override: None,
                maximized: false,
                restored: true,
            }
        );

        let maximized_saved = SavedWindowState {
            maximized: true,
            ..saved
        };
        let resolved_max =
            resolve_window_placement(Some(&maximized_saved), &displays, DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(resolved_max.maximized);
        assert!(resolved_max.restored);
        assert_eq!(resolved_max.frame, WindowRect::new(1872, 60, 2200, 1300));
    }

    #[test]
    fn restores_frame_on_negative_coordinate_display_left_or_above_primary() {
        let left_display = DisplayInfo {
            name: Some("Monitor #300".to_owned()),
            bounds: WindowRect::new(-2560, -200, 2560, 1440),
            work_area: WindowRect::new(-2560, -175, 2560, 1415),
            size_scale: 1.0,
            frame_chrome: FrameChrome::ZERO,
            is_primary: false,
        };
        let displays = vec![macbook_primary(), left_display];
        let saved = SavedWindowState {
            frame: WindowRect::new(-2400, -100, 1800, 1100),
            maximized: false,
            display_name: Some("Monitor #300".to_owned()),
            display_bounds: Some(WindowRect::new(-2560, -200, 2560, 1440)),
        };

        let resolved =
            resolve_window_placement(Some(&saved), &displays, DEFAULT_CONSTRAINTS).unwrap();
        assert!(resolved.restored);
        assert_eq!(resolved.frame, WindowRect::new(-2400, -100, 1800, 1100));
    }

    #[test]
    fn falls_back_to_default_fully_visible_when_saved_display_is_disconnected() {
        let primary = macbook_primary();
        let displays = vec![primary.clone()];
        let saved = SavedWindowState {
            frame: WindowRect::new(100, 60, 1200, 800),
            maximized: true,
            display_name: Some("Monitor #200".to_owned()),
            display_bounds: Some(WindowRect::new(0, 0, 2560, 1440)),
        };

        let resolved =
            resolve_window_placement(Some(&saved), &displays, DEFAULT_CONSTRAINTS).unwrap();
        assert!(!resolved.restored);
        assert!(!resolved.maximized);
        assert_eq!(resolved.frame.width, 1440);
        assert_eq!(resolved.frame.height, 900);
        assert!(primary.work_area.contains_rect(resolved.outer_frame));
    }

    #[test]
    fn falls_back_to_default_when_saved_frame_is_off_screen() {
        let primary = macbook_primary();
        let displays = vec![primary.clone()];

        for off_screen in [
            WindowRect::new(3000, 80, 1200, 800),
            WindowRect::new(-1800, 80, 1200, 800),
            WindowRect::new(1100, 80, 1200, 800),
            WindowRect::new(100, -40, 1200, 800),
        ] {
            let saved = SavedWindowState {
                frame: off_screen,
                maximized: false,
                display_name: primary.name.clone(),
                display_bounds: Some(primary.bounds),
            };
            let resolved =
                resolve_window_placement(Some(&saved), &displays, DEFAULT_CONSTRAINTS).unwrap();
            assert!(!resolved.restored, "expected fallback for {off_screen:?}");
            assert!(!resolved.maximized);
            assert_eq!(resolved.frame.width, 1440);
            assert_eq!(resolved.frame.height, 900);
            assert!(primary.work_area.contains_rect(resolved.outer_frame));
        }
    }

    #[test]
    fn falls_back_to_default_when_saved_size_is_below_minimum_or_larger_than_work_area() {
        let primary = macbook_primary();
        let displays = vec![primary.clone()];

        for invalid_size in [
            (959, 600),
            (960, 599),
            (0, 900),
            (1440, 0),
            (2200, 900),
            (1200, 1200),
        ] {
            let saved = SavedWindowState {
                frame: WindowRect::new(40, 50, invalid_size.0, invalid_size.1),
                maximized: false,
                display_name: primary.name.clone(),
                display_bounds: Some(primary.bounds),
            };
            let resolved =
                resolve_window_placement(Some(&saved), &displays, DEFAULT_CONSTRAINTS).unwrap();
            assert!(!resolved.restored, "expected fallback for {invalid_size:?}");
            assert_eq!(resolved.frame.width, 1440);
            assert_eq!(resolved.frame.height, 900);
            assert!(primary.work_area.contains_rect(resolved.outer_frame));
        }
    }

    #[test]
    fn nudges_slightly_dock_clipped_frame_back_inside_work_area_while_keeping_size() {
        let primary = macbook_primary();
        let displays = vec![primary.clone()];
        let saved = SavedWindowState {
            frame: WindowRect::new(80, 120, 1200, 892),
            maximized: false,
            display_name: primary.name.clone(),
            display_bounds: Some(primary.bounds),
        };

        let resolved =
            resolve_window_placement(Some(&saved), &displays, DEFAULT_CONSTRAINTS).unwrap();
        assert!(resolved.restored);
        assert_eq!(resolved.frame.width, 1200);
        assert_eq!(resolved.frame.height, 892);
        assert_eq!(resolved.frame.x, 80);
        assert_eq!(resolved.frame.y, 90);
        assert!(primary.work_area.contains_rect(resolved.outer_frame));
    }

    #[test]
    fn disambiguates_two_identical_display_models_using_saved_bounds() {
        let left = DisplayInfo {
            name: Some("Monitor #44606".to_owned()),
            bounds: WindowRect::new(0, 0, 2560, 1440),
            work_area: WindowRect::new(0, 25, 2560, 1415),
            size_scale: 1.0,
            frame_chrome: FrameChrome::ZERO,
            is_primary: true,
        };
        let right = DisplayInfo {
            name: Some("Monitor #44606".to_owned()),
            bounds: WindowRect::new(2560, 0, 2560, 1440),
            work_area: WindowRect::new(2560, 25, 2560, 1415),
            size_scale: 1.0,
            frame_chrome: FrameChrome::ZERO,
            is_primary: false,
        };
        let saved = SavedWindowState {
            frame: WindowRect::new(2700, 100, 1800, 1100),
            maximized: false,
            display_name: Some("Monitor #44606".to_owned()),
            display_bounds: Some(right.bounds),
        };

        let both =
            resolve_window_placement(Some(&saved), &[left.clone(), right], DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(both.restored);
        assert_eq!(both.frame, WindowRect::new(2700, 100, 1800, 1100));

        let left_only = resolve_window_placement(
            Some(&saved),
            std::slice::from_ref(&left),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(!left_only.restored);
        assert_eq!(left_only.frame.width, 1440);
        assert_eq!(left_only.frame.height, 900);
        assert!(left.work_area.contains_rect(left_only.outer_frame));
    }

    #[test]
    fn windows_fallback_accounts_for_non_client_chrome_when_client_equals_work_area() {
        // 1280x720 work area at 100% DPI with standard Windows borders + title/menu bar.
        let win_1280 = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 1280, 760),
            work_area: WindowRect::new(0, 0, 1280, 720),
            size_scale: 1.0,
            frame_chrome: FrameChrome::new(16, 59),
            is_primary: true,
        };

        // Saved client size equals work area (1280x720), so actual outer frame (1296x779) overflows!
        let overflowing_saved = SavedWindowState {
            frame: WindowRect::new(0, 0, 1280, 720),
            maximized: false,
            display_name: win_1280.name.clone(),
            display_bounds: Some(win_1280.bounds),
        };
        let resolved = resolve_window_placement(
            Some(&overflowing_saved),
            std::slice::from_ref(&win_1280),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(!resolved.restored);
        assert_eq!(resolved.frame, WindowRect::new(0, 0, 1264, 661));
        assert_eq!(resolved.outer_frame, WindowRect::new(0, 0, 1280, 720));
        assert!(win_1280.work_area.contains_rect(resolved.outer_frame));
        assert_eq!(resolved.min_inner_size_override, None);

        // A saved frame whose *outer* size equals work_area (client 1264x661) restores cleanly.
        let exact_fit_saved = SavedWindowState {
            frame: WindowRect::new(0, 0, 1264, 661),
            maximized: false,
            display_name: win_1280.name.clone(),
            display_bounds: Some(win_1280.bounds),
        };
        let restored = resolve_window_placement(
            Some(&exact_fit_saved),
            std::slice::from_ref(&win_1280),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(restored.restored);
        assert_eq!(restored.frame, WindowRect::new(0, 0, 1264, 661));
        assert_eq!(restored.outer_frame, WindowRect::new(0, 0, 1280, 720));
        assert!(win_1280.work_area.contains_rect(restored.outer_frame));
    }

    #[test]
    fn windows_125_and_150_percent_scaling_keeps_actual_outer_frame_inside_work_area() {
        // 1920x1080 display at 125% DPI (1.25x): default 1440x900 -> 1800x1125 physical,
        // chrome (20, 74) -> max inner is 1900x956 so height clamps to 956 (outer 1820x1030).
        let win_125 = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 1920, 1080),
            work_area: WindowRect::new(0, 0, 1920, 1030),
            size_scale: 1.25,
            frame_chrome: FrameChrome::new(20, 74),
            is_primary: true,
        };
        let fallback_125 =
            resolve_window_placement(None, std::slice::from_ref(&win_125), DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(!fallback_125.restored);
        assert_eq!(fallback_125.frame, WindowRect::new(50, 0, 1800, 956));
        assert_eq!(fallback_125.outer_frame, WindowRect::new(50, 0, 1820, 1030));
        assert!(win_125.work_area.contains_rect(fallback_125.outer_frame));
        assert_eq!(fallback_125.min_inner_size_override, None);

        // 1920x1080 display at 150% DPI (1.5x): default 1440x900 -> 2160x1350 physical,
        // min 960x600 -> 1440x900 physical, chrome (24, 88) -> max inner 1896x932.
        let win_150 = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 1920, 1080),
            work_area: WindowRect::new(0, 0, 1920, 1020),
            size_scale: 1.5,
            frame_chrome: FrameChrome::new(24, 88),
            is_primary: true,
        };
        // Below 150% scaled minimum (1440x900) falls back with outer frame inside work_area.
        let too_small = SavedWindowState {
            frame: WindowRect::new(40, 40, 1400, 900),
            maximized: false,
            display_name: win_150.name.clone(),
            display_bounds: Some(win_150.bounds),
        };
        let fallback_150 = resolve_window_placement(
            Some(&too_small),
            std::slice::from_ref(&win_150),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(!fallback_150.restored);
        assert_eq!(fallback_150.frame, WindowRect::new(0, 0, 1896, 932));
        assert_eq!(fallback_150.outer_frame, WindowRect::new(0, 0, 1920, 1020));
        assert!(win_150.work_area.contains_rect(fallback_150.outer_frame));
        assert_eq!(fallback_150.min_inner_size_override, None);

        // Valid saved frame slightly clipped at right/bottom nudges so the *outer* frame fits.
        let slightly_clipped = SavedWindowState {
            frame: WindowRect::new(450, 120, 1500, 910),
            maximized: false,
            display_name: win_150.name.clone(),
            display_bounds: Some(win_150.bounds),
        };
        let restored_150 = resolve_window_placement(
            Some(&slightly_clipped),
            std::slice::from_ref(&win_150),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(restored_150.restored);
        // Preserves exact client size 1500x910; outer is 1524x998 -> clamped to (396, 22).
        assert_eq!(restored_150.frame, WindowRect::new(396, 22, 1500, 910));
        assert_eq!(
            restored_150.outer_frame,
            WindowRect::new(396, 22, 1524, 998)
        );
        assert!(win_150.work_area.contains_rect(restored_150.outer_frame));
    }

    #[test]
    fn relaxes_min_inner_size_when_work_area_is_smaller_than_configured_minimum() {
        // Case 1: 100% DPI work area smaller than configured 960x600 + chrome (16, 59).
        let tiny_100 = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 900, 600),
            work_area: WindowRect::new(0, 0, 900, 560),
            size_scale: 1.0,
            frame_chrome: FrameChrome::new(16, 59),
            is_primary: true,
        };
        let fallback_100 =
            resolve_window_placement(None, std::slice::from_ref(&tiny_100), DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(!fallback_100.restored);
        assert_eq!(fallback_100.frame, WindowRect::new(0, 0, 884, 501));
        assert_eq!(fallback_100.outer_frame, WindowRect::new(0, 0, 900, 560));
        assert_eq!(fallback_100.min_inner_size_override, Some((884, 501)));
        assert!(tiny_100.work_area.contains_rect(fallback_100.outer_frame));

        // Case 2: 1280x720 laptop screen at 150% DPI where scaled min (1440x900) exceeds work area.
        let tiny_150 = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 1280, 720),
            work_area: WindowRect::new(0, 0, 1280, 660),
            size_scale: 1.5,
            frame_chrome: FrameChrome::new(24, 88),
            is_primary: true,
        };
        let fallback_150 =
            resolve_window_placement(None, std::slice::from_ref(&tiny_150), DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(!fallback_150.restored);
        assert_eq!(fallback_150.frame, WindowRect::new(0, 0, 1256, 572));
        assert_eq!(fallback_150.outer_frame, WindowRect::new(0, 0, 1280, 660));
        assert_eq!(fallback_150.min_inner_size_override, Some((1256, 572)));
        assert!(tiny_150.work_area.contains_rect(fallback_150.outer_frame));
    }
}
