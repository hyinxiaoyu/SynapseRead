//! Platform-neutral core of SynapseRead.
//!
//! Nothing here depends on Tauri, so the persistence layer and the decoding
//! pipeline build and test on any host without a webview. The desktop crate
//! only adapts these APIs to Tauri commands.

pub mod captures;
pub mod db;
pub mod domain;
pub mod error;
pub mod export;
pub mod fs_reader;
pub mod library;
mod text_search_unicode;
pub mod text_window;
pub mod window_state;

pub use error::{CoreError, CoreResult};
