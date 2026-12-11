//! Platform-neutral window geometry model and multi-display placement resolution (#219).
//!
//! Coordinates live in the desktop shell's unified desktop space (logical points
//! on macOS/Linux, physical virtual-screen pixels on Windows). Keeping the
//! display matching and bounds validation here lets `cargo test -p synapse-core`
//! verify every display and edge-case invariant without a windowing runtime.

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
}

/// Persisted main-window geometry (normal non-fullscreen frame plus maximized flag).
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
    pub frame: WindowRect,
    pub maximized: bool,
    /// `true` when the saved geometry was restored; `false` when using default placement.
    pub restored: bool,
}

/// Computes a centered, fully visible default window frame on `display`.
pub fn default_frame_on_display(
    display: &DisplayInfo,
    constraints: WindowConstraints,
) -> WindowRect {
    let work = display.effective_work_area();
    let scale = display.effective_size_scale();
    let desired_w = scale_dimension(constraints.default_width, scale);
    let desired_h = scale_dimension(constraints.default_height, scale);
    let width = desired_w.min(work.width).max(1);
    let height = desired_h.min(work.height).max(1);
    let x = (i64::from(work.x) + (i64::from(work.width) - i64::from(width)) / 2) as i32;
    let y = (i64::from(work.y) + (i64::from(work.height) - i64::from(height)) / 2) as i32;
    WindowRect {
        x,
        y,
        width,
        height,
    }
}

/// Resolves the initial window placement against the currently connected displays.
///
/// Restores `saved` when its display is still connected, its size meets the
/// minimum and fits the display's usable work area, and it is not off screen
/// (nudging slightly overlapping edges fully inside the work area while leaving
/// in-bounds frames untouched). Otherwise falls back to the default size,
/// centered and fully visible on the primary display.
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

    Some(ResolvedWindowPlacement {
        frame: default_frame_on_display(primary, constraints),
        maximized: false,
        restored: false,
    })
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
    let scale = display.effective_size_scale();
    let min_width = scale_dimension(constraints.min_width, scale);
    let min_height = scale_dimension(constraints.min_height, scale);

    if saved.frame.width < min_width || saved.frame.height < min_height {
        return None;
    }
    if saved.frame.width > work.width || saved.frame.height > work.height {
        return None;
    }

    let visible = saved.frame.intersect(work)?;
    if visible.area().saturating_mul(2) < saved.frame.area() {
        return None;
    }
    if i64::from(saved.frame.y) < i64::from(work.y) - TOP_EDGE_TOLERANCE {
        return None;
    }

    let max_x = i64::from(work.x) + i64::from(work.width) - i64::from(saved.frame.width);
    let max_y = i64::from(work.y) + i64::from(work.height) - i64::from(saved.frame.height);
    let x = i64::from(saved.frame.x).clamp(i64::from(work.x), max_x) as i32;
    let y = i64::from(saved.frame.y).clamp(i64::from(work.y), max_y) as i32;

    Some(ResolvedWindowPlacement {
        frame: WindowRect {
            x,
            y,
            width: saved.frame.width,
            height: saved.frame.height,
        },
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
            let area = frame.intersect(display.effective_work_area())?.area();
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
            is_primary: true,
        }
    }

    fn external_right() -> DisplayInfo {
        DisplayInfo {
            name: Some("Monitor #200".to_owned()),
            bounds: WindowRect::new(1512, 0, 2560, 1440),
            work_area: WindowRect::new(1512, 25, 2560, 1415),
            size_scale: 1.0,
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
        // Saved on the external display (even if coordinates happened to overlap primary).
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
        assert!(primary.work_area.contains_rect(resolved.frame));
    }

    #[test]
    fn falls_back_to_default_when_saved_frame_is_off_screen() {
        let primary = macbook_primary();
        let displays = vec![primary.clone()];

        for off_screen in [
            // Completely past the right edge
            WindowRect::new(3000, 80, 1200, 800),
            // Completely past the left edge
            WindowRect::new(-1800, 80, 1200, 800),
            // Mostly off screen (>50% outside work area)
            WindowRect::new(1100, 80, 1200, 800),
            // Title bar above the menu bar / screen top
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
            assert!(primary.work_area.contains_rect(resolved.frame));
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
            // Wider/taller than the current display's usable work area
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
            assert!(primary.work_area.contains_rect(resolved.frame));
        }
    }

    #[test]
    fn nudges_slightly_dock_clipped_frame_back_inside_work_area_while_keeping_size() {
        let primary = macbook_primary();
        let displays = vec![primary.clone()];
        // Bottom extends 30pt into the Dock area (y=120 + h=892 = 1012 > work bottom 982),
        // but >96% of the frame is still inside work_area and size fits.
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
        assert!(primary.work_area.contains_rect(resolved.frame));
    }

    #[test]
    fn disambiguates_two_identical_display_models_using_saved_bounds() {
        let left = DisplayInfo {
            name: Some("Monitor #44606".to_owned()),
            bounds: WindowRect::new(0, 0, 2560, 1440),
            work_area: WindowRect::new(0, 25, 2560, 1415),
            size_scale: 1.0,
            is_primary: true,
        };
        let right = DisplayInfo {
            name: Some("Monitor #44606".to_owned()),
            bounds: WindowRect::new(2560, 0, 2560, 1440),
            work_area: WindowRect::new(2560, 25, 2560, 1415),
            size_scale: 1.0,
            is_primary: false,
        };
        let saved = SavedWindowState {
            frame: WindowRect::new(2700, 100, 1800, 1100),
            maximized: false,
            display_name: Some("Monitor #44606".to_owned()),
            display_bounds: Some(right.bounds),
        };

        // Both connected: restores on the right monitor.
        let both =
            resolve_window_placement(Some(&saved), &[left.clone(), right], DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(both.restored);
        assert_eq!(both.frame, WindowRect::new(2700, 100, 1800, 1100));

        // Right monitor unplugged: only the left monitor remains, saved frame is off it -> fallback.
        let left_only = resolve_window_placement(
            Some(&saved),
            std::slice::from_ref(&left),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(!left_only.restored);
        assert_eq!(left_only.frame.width, 1440);
        assert_eq!(left_only.frame.height, 900);
        assert!(left.work_area.contains_rect(left_only.frame));
    }

    #[test]
    fn clamps_default_fallback_to_small_display_so_it_stays_fully_visible() {
        let small = DisplayInfo {
            name: Some("Small".to_owned()),
            bounds: WindowRect::new(0, 0, 1280, 800),
            work_area: WindowRect::new(0, 25, 1280, 755),
            size_scale: 1.0,
            is_primary: true,
        };
        let resolved =
            resolve_window_placement(None, std::slice::from_ref(&small), DEFAULT_CONSTRAINTS)
                .unwrap();
        assert!(!resolved.restored);
        assert_eq!(resolved.frame, WindowRect::new(0, 25, 1280, 755));
        assert!(small.work_area.contains_rect(resolved.frame));
    }

    #[test]
    fn enforces_scaled_minimum_and_default_sizes_in_physical_coordinate_space() {
        // Simulates Windows physical coordinates at 1.5x DPI (150% scaling).
        let hidpi = DisplayInfo {
            name: Some(r"\\.\DISPLAY1".to_owned()),
            bounds: WindowRect::new(0, 0, 3840, 2160),
            work_area: WindowRect::new(0, 0, 3840, 2100),
            size_scale: 1.5,
            is_primary: true,
        };
        // Logical min is 960x600 -> 1440x900 physical. 1400x900 is below minimum!
        let too_small = SavedWindowState {
            frame: WindowRect::new(100, 100, 1400, 900),
            maximized: false,
            display_name: hidpi.name.clone(),
            display_bounds: Some(hidpi.bounds),
        };
        let fallback = resolve_window_placement(
            Some(&too_small),
            std::slice::from_ref(&hidpi),
            DEFAULT_CONSTRAINTS,
        )
        .unwrap();
        assert!(!fallback.restored);
        // Default 1440x900 logical -> 2160x1350 physical.
        assert_eq!(fallback.frame.width, 2160);
        assert_eq!(fallback.frame.height, 1350);
        assert!(hidpi.work_area.contains_rect(fallback.frame));

        // Valid physical size (>= 1440x900) restores cleanly.
        let valid = SavedWindowState {
            frame: WindowRect::new(200, 120, 2400, 1500),
            maximized: false,
            display_name: hidpi.name.clone(),
            display_bounds: Some(hidpi.bounds),
        };
        let restored =
            resolve_window_placement(Some(&valid), &[hidpi], DEFAULT_CONSTRAINTS).unwrap();
        assert!(restored.restored);
        assert_eq!(restored.frame, WindowRect::new(200, 120, 2400, 1500));
    }
}
