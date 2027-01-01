//! Tauri adapter: wires `synapse-core` to IPC commands. Keep logic in the core crate.

mod access;
mod close_flush;
mod commands;
mod error;
mod menu;
#[cfg(not(target_os = "macos"))]
mod menu_bar;
mod open_files;
#[cfg(feature = "perf-smoke")]
mod perf_smoke;
mod state;
mod window_state;

use std::time::Instant;

use tauri::{Builder, Manager, Runtime, Url};

use close_flush::{
    BEFORE_CLOSE_EVENT, BeforeClosePayload, CloseDecision, CloseFlushCoordinator, FLUSH_TIMEOUT,
};
use state::AppState;

const DATABASE_FILE: &str = "synapseread.sqlite3";

macro_rules! build_invoke_handler {
    ($($extra:path),* $(,)?) => {
        tauri::generate_handler![
            commands::db::pick_document,
            commands::db::list_documents,
            commands::db::update_document_cursor,
            commands::db::create_notebook,
            commands::db::list_notebooks,
            commands::db::save_notebook_viewport,
            commands::db::load_notebook_graph,
            commands::db::create_excerpt,
            commands::db::create_card,
            commands::db::create_card_for_annotation,
            commands::db::create_annotation,
            commands::db::update_annotation,
            commands::db::reanchor_annotation,
            commands::db::delete_annotation,
            commands::db::restore_annotation,
            commands::db::capture_path,
            commands::db::update_card,
            commands::db::delete_card,
            commands::db::restore_card,
            commands::db::update_node_layout,
            commands::db::create_edge,
            commands::db::delete_edge,
            commands::db::restore_edge,
            commands::db::get_reading_preferences,
            commands::db::save_reading_preferences,
            commands::db::get_pdf_layout,
            commands::db::save_pdf_layout,
            commands::db::list_bookmarks,
            commands::db::create_bookmark,
            commands::db::delete_bookmark,
            commands::db::restore_bookmark,
            commands::db::touch_document_opened,
            commands::db::hide_document_from_recent,
            commands::db::restore_document_to_recent,
            commands::db::delete_managed_document_copy,
            commands::db::set_document_display_title,
            commands::db::set_document_bilingual_swapped,
            commands::db::get_workspace_session,
            commands::db::save_workspace_session,
            commands::db::verify_document_source,
            commands::db::relink_document,
            commands::db::open_as_new_document,
            commands::db::export_notebook_markdown,
            commands::fs_reader::read_text_stream,
            commands::fs_reader::cancel_text_stream,
            commands::fs_reader::open_text_window_session,
            commands::fs_reader::read_text_window,
            commands::fs_reader::resolve_text_window_offset,
            commands::fs_reader::read_text_window_slice,
            commands::fs_reader::search_text_window,
            commands::fs_reader::close_text_window_session,
            commands::lan::lan_list_interfaces,
            commands::lan::lan_share_start,
            commands::lan::lan_share_status,
            commands::lan::lan_share_regenerate_code,
            commands::lan::lan_share_stop,
            commands::lan::lan_share_disconnect_peer,
            commands::lan::lan_share_list_trusted_receivers,
            commands::lan::lan_share_update_trusted_receiver,
            commands::lan::lan_share_forget_trusted_receiver,
            commands::lan::lan_import_list_recent_addresses,
            commands::lan::lan_import_has_saved_pairings,
            commands::lan::lan_import_connect,
            commands::lan::lan_import_catalog,
            commands::lan::lan_import_commit_recent_address,
            commands::lan::lan_import_plan,
            commands::lan::lan_import_execute,
            commands::lan::lan_import_cancel,
            commands::lan::lan_import_disconnect,
            menu::set_menu_item_states,
            close_flush::confirm_flush_before_close,
            open_files::flush_pending_open_files,
            $($extra,)*
        ]
    };
}

/// Registers every IPC command. Generic over the runtime so tests can exercise
/// the real command layer on Tauri's mock runtime, without a webview.
fn with_commands<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    #[cfg(feature = "perf-smoke")]
    {
        builder.invoke_handler(build_invoke_handler![
            perf_smoke::perf_smoke_get_plan,
            perf_smoke::perf_smoke_checkpoint,
            perf_smoke::perf_smoke_finish,
        ])
    }
    #[cfg(not(feature = "perf-smoke"))]
    {
        builder.invoke_handler(build_invoke_handler![])
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = with_commands(
        Builder::default()
            .plugin(tauri_plugin_dialog::init())
            // Managed on the builder (not inside `setup`) because macOS can
            // deliver cold-launch `RunEvent::Opened` before `setup` runs (#215).
            .manage(open_files::PendingOpenFiles::default()),
    )
    .setup(|app| {
        #[cfg(feature = "perf-smoke")]
        let smoke_config = perf_smoke::load_config_from_env()
            .map_err(|msg| std::io::Error::new(std::io::ErrorKind::InvalidInput, msg))?;

        #[cfg(feature = "perf-smoke")]
        let data_dir = match &smoke_config {
            Some(config) => config.data_dir.clone(),
            None => app.path().app_data_dir()?,
        };
        #[cfg(not(feature = "perf-smoke"))]
        let data_dir = app.path().app_data_dir()?;

        std::fs::create_dir_all(&data_dir)?;
        let state = AppState::open(&data_dir.join(DATABASE_FILE))?;
        access::grant_all(app, &state)?;
        app.manage(state);
        app.manage(CloseFlushCoordinator::default());

        #[cfg(feature = "perf-smoke")]
        let smoke_active = if let Some(config) = &smoke_config {
            let smoke_state =
                perf_smoke::prepare_state(app.handle(), config).map_err(std::io::Error::other)?;
            app.manage(smoke_state);
            true
        } else {
            app.manage(perf_smoke::PerfSmokeState::inactive());
            false
        };
        #[cfg(not(feature = "perf-smoke"))]
        let smoke_active = false;

        let (menu, menu_items) = menu::build(app)?;
        app.set_menu(menu)?;
        app.manage(menu_items);
        let constraints = app
            .config()
            .app
            .windows
            .first()
            .map(window_state::constraints_from_config)
            .unwrap_or(synapse_core::window_state::WindowConstraints {
                default_width: 1440,
                default_height: 900,
                min_width: 960,
                min_height: 600,
            });
        app.manage(window_state::WindowStateTracker::new(
            constraints,
            !smoke_active,
        ));
        create_main_window(app, smoke_active)?;
        Ok(())
    })
    .on_menu_event(|app, event| {
        if event.id().as_ref() == menu::QUIT_MENU_ID {
            request_app_exit(app);
            return;
        }
        if let Some(payload) = menu::menu_command_payload(event.id().as_ref()) {
            let _ = tauri::Emitter::emit(app, menu::MENU_COMMAND_EVENT, &payload);
        }
    })
    .on_window_event(|window, event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            window_state::capture_and_flush(window);
            let app = window.app_handle().clone();
            // Tear down active LAN sharing and receiver imports immediately
            // so closing the last window on macOS never leaves a socket or
            // background import running (`R2-03`, `R3-05`, `T-10`).
            app.state::<AppState>().lan.shutdown_all();
            let coordinator = app.state::<CloseFlushCoordinator>();
            match coordinator.begin_close() {
                CloseDecision::Proceed => {}
                CloseDecision::AlreadyWaiting => {
                    api.prevent_close();
                }
                CloseDecision::StartFlush(token) => {
                    api.prevent_close();
                    let _ = tauri::Emitter::emit(
                        window,
                        BEFORE_CLOSE_EVENT,
                        &BeforeClosePayload { token },
                    );
                    let window = window.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let coordinator = app.state::<CloseFlushCoordinator>();
                        coordinator.wait_for_flush(token, FLUSH_TIMEOUT);
                        app.state::<AppState>().lan.shutdown_all();
                        coordinator.mark_allow_close();
                        let _ = window.close();
                    });
                }
            }
        }
        if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
            let app = window.app_handle().clone();
            open_files::dispatch_paths(&app, paths.clone());
        }
        if matches!(
            event,
            tauri::WindowEvent::Moved(_)
                | tauri::WindowEvent::Resized(_)
                | tauri::WindowEvent::ScaleFactorChanged { .. }
        ) {
            window_state::handle_window_geometry_event(window);
        }
        // Full screen has no window event of its own: entering and leaving it
        // both arrive as a resize.
        #[cfg(not(target_os = "macos"))]
        {
            if matches!(event, tauri::WindowEvent::Resized(_)) {
                menu_bar::follow_fullscreen(window);
            }
        }
    })
    .build(tauri::generate_context!())
    .expect("failed to build SynapseRead");

    app.run(|app_handle, event| {
        match event {
            #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
            tauri::RunEvent::Opened { urls } => {
                open_files::handle_os_open_paths(app_handle, open_files::urls_to_paths(&urls));
            }
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                window_state::capture_and_flush_main_window(app_handle);
                // Always tear down active LAN sharing and receiver imports
                // before any early return (including programmatic `code.is_some()`
                // exits from `request_app_exit`: `R2-03`, `R3-05`, `T-10`).
                app_handle.state::<AppState>().lan.shutdown_all();
                // Programmatic exit or no live windows: proceed immediately.
                if code.is_some() || app_handle.webview_windows().is_empty() {
                    return;
                }
                let coordinator = app_handle.state::<CloseFlushCoordinator>();
                match coordinator.begin_exit() {
                    CloseDecision::Proceed => {}
                    CloseDecision::AlreadyWaiting => {
                        api.prevent_exit();
                    }
                    CloseDecision::StartFlush(token) => {
                        api.prevent_exit();
                        spawn_exit_flush(app_handle, token);
                    }
                }
            }
            tauri::RunEvent::Exit => {
                window_state::flush_pending(app_handle);
                app_handle.state::<AppState>().lan.shutdown_all();
            }
            _ => {}
        }
    });
}

/// Flushes unsaved webview drafts before exiting the app (used by the explicit
/// Quit menu item / `⌘Q`, since macOS `PredefinedMenuItem::quit` invokes AppKit
/// `terminate:` directly and bypasses `RunEvent::ExitRequested`: #117).
fn request_app_exit<R: Runtime>(app: &tauri::AppHandle<R>) {
    window_state::capture_and_flush_main_window(app);
    app.state::<AppState>().lan.shutdown_all();
    if app.webview_windows().is_empty() {
        app.exit(0);
        return;
    }
    let coordinator = app.state::<CloseFlushCoordinator>();
    match coordinator.begin_exit() {
        CloseDecision::Proceed => app.exit(0),
        CloseDecision::AlreadyWaiting => {}
        CloseDecision::StartFlush(token) => spawn_exit_flush(app, token),
    }
}

fn spawn_exit_flush<R: Runtime>(app: &tauri::AppHandle<R>, token: u64) {
    let _ = tauri::Emitter::emit(app, BEFORE_CLOSE_EVENT, &BeforeClosePayload { token });
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let coordinator = app.state::<CloseFlushCoordinator>();
        coordinator.wait_for_flush(token, FLUSH_TIMEOUT);
        app.state::<AppState>().lan.shutdown_all();
        coordinator.mark_allow_exit();
        app.exit(0);
    });
}

/// The window is created here rather than from `tauri.conf.json` so that only
/// macOS gets the unified title bar: the toolbar draws under the traffic lights,
/// while Windows and Linux keep their standard frame. It is also where the webview
/// is kept inside the app: no second window, and no navigation off the app's own
/// content (#84).
fn create_main_window(app: &tauri::App, smoke_active: bool) -> tauri::Result<()> {
    let Some(config) = app.config().app.windows.first().cloned() else {
        return Ok(());
    };
    // Only a dev build loads from the Vite server. A release build refuses it even
    // though the embedded config still names it.
    let dev_server = if cfg!(debug_assertions) {
        app.config().build.dev_url.clone()
    } else {
        None
    };
    let constraints = window_state::constraints_from_config(&config);
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
        // A document link or `window.open` must not open a second webview: the
        // app's own tabs are the only way to another document.
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_navigation(move |url| is_app_navigation(url, dev_server.as_ref()));
    #[cfg(feature = "perf-smoke")]
    let builder = if smoke_active {
        builder
            .initialization_script(perf_smoke::DRIVER_SCRIPT)
            .focused(true)
            .always_on_top(true)
    } else {
        builder
    };
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 22.0));

    if smoke_active {
        builder.build()?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        // macOS overlay title bars use `NSWindowStyleMask::FullSizeContentView`,
        // where outer and inner frames coincide (`FrameChrome::ZERO`).
        let launch_plan = window_state::plan_initial_placement(
            app,
            constraints,
            synapse_core::window_state::FrameChrome::ZERO,
            1.0,
        );
        let Some(plan) = launch_plan else {
            app.state::<window_state::WindowStateTracker>().mark_ready();
            builder.build()?;
            return Ok(());
        };
        // Seed before `build()` so transitional creation/zoom events are filtered
        // and the saved normal frame + active min-size are already recorded (#219).
        app.state::<window_state::WindowStateTracker>().seed(
            plan.seed_state,
            plan.applied_min_target,
            plan.applied_min_inner,
            plan.applied_min_scale,
            plan.placement.maximized,
            Instant::now(),
        );
        let mut builder = builder
            .inner_size(
                f64::from(plan.placement.frame.width),
                f64::from(plan.placement.frame.height),
            )
            .position(
                f64::from(plan.placement.frame.x),
                f64::from(plan.placement.frame.y),
            );
        if let Some((min_w, min_h)) = plan.placement.min_inner_size_override {
            builder = builder.min_inner_size(f64::from(min_w), f64::from(min_h));
        }
        if plan.placement.maximized {
            // Tao 0.37.2 calls `makeKeyAndOrderFront` before dispatching async
            // `zoom:` on visible windows. Keep the window hidden while applying
            // the normal frame + maximize, then reveal & focus once maximized.
            builder.visible(false).maximized(true).build()?;
            window_state::schedule_initial_maximize_reveal(app.handle().clone());
        } else {
            builder.build()?;
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        // On Windows and Linux, native borders/title bars/menu bars add non-client
        // chrome outside `inner_size`. Build hidden first (while the tracker is in
        // `Initializing`), measure real chrome, place & refine on the target
        // monitor, then reveal so the actual outer frame is visible from frame 1.
        let window = builder.visible(false).build()?;
        let (initial_chrome, initial_scale) = window_state::measure_window_chrome(&window);
        let launch_plan =
            window_state::plan_initial_placement(app, constraints, initial_chrome, initial_scale);
        if let Some(plan) = launch_plan {
            // Re-measure and refine until the *final* target display's measured
            // non-client chrome matches the plan (covering both single-display
            // refinement and secondary -> primary fallback).
            let plan = window_state::converge_hidden_window_plan(plan, constraints, |placement| {
                apply_hidden_window_geometry(&window, placement, constraints);
                window_state::measure_window_chrome(&window).0
            });
            if plan.placement.maximized {
                let _ = window.maximize();
            }
            app.state::<window_state::WindowStateTracker>().seed(
                plan.seed_state,
                plan.applied_min_target,
                plan.applied_min_inner,
                plan.applied_min_scale,
                false,
                Instant::now(),
            );
        } else {
            app.state::<window_state::WindowStateTracker>().mark_ready();
        }
        window.show()?;
        let _ = window.set_focus();
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn apply_hidden_window_geometry<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    placement: synapse_core::window_state::ResolvedWindowPlacement,
    constraints: synapse_core::window_state::WindowConstraints,
) {
    #[cfg(target_os = "windows")]
    {
        if let Some((min_w, min_h)) = placement.min_inner_size_override {
            let _ = window.set_min_size(Some(tauri::PhysicalSize::new(min_w, min_h)));
        } else {
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                f64::from(constraints.min_width),
                f64::from(constraints.min_height),
            )));
        }
        let _ = window.set_position(tauri::PhysicalPosition::new(
            placement.frame.x,
            placement.frame.y,
        ));
        let _ = window.set_size(tauri::PhysicalSize::new(
            placement.frame.width,
            placement.frame.height,
        ));
    }

    #[cfg(not(target_os = "windows"))]
    {
        if let Some((min_w, min_h)) = placement.min_inner_size_override {
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                f64::from(min_w),
                f64::from(min_h),
            )));
        } else {
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(
                f64::from(constraints.min_width),
                f64::from(constraints.min_height),
            )));
        }
        let _ = window.set_position(tauri::LogicalPosition::new(
            f64::from(placement.frame.x),
            f64::from(placement.frame.y),
        ));
        let _ = window.set_size(tauri::LogicalSize::new(
            f64::from(placement.frame.width),
            f64::from(placement.frame.height),
        ));
    }
}

/// Whether the main webview may follow `url`.
///
/// Only the app's own content may replace it. `about:` covers the `srcdoc` frames
/// EPUB chapters are rendered into, and `blob:` and `data:` the URLs PDF.js and
/// packaged images draw from; none of them leaves the app. A remote page,
/// `view-source:`, or `javascript:` is refused, so a stray link or a browser
/// accelerator cannot navigate away from the app.
fn is_app_navigation(url: &Url, dev_server: Option<&Url>) -> bool {
    match url.scheme() {
        // The bundled app: `tauri://localhost`, and the asset protocol it serves
        // documents and captures from.
        "tauri" | "asset" => true,
        "http" | "https" => {
            matches!(url.host_str(), Some("tauri.localhost" | "asset.localhost"))
                || dev_server.is_some_and(|dev| dev.origin() == url.origin())
        }
        "about" | "blob" | "data" => true,
        _ => false,
    }
}

#[cfg(test)]
mod ipc_tests;

#[cfg(test)]
mod window_tests;
