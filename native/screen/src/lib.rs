//! Shows the current desktop and applies input. Talks over stdin/stdout only; no network, no files.
//! out: [u32 length][type 1: picture | type 2: JSON status | type 6: what was copied]   in: one short command per line
//! Protocol: docs/platform.md. Windows only; empty elsewhere.
#![cfg(windows)]

mod capture;
mod cells;
pub mod clip;
mod ffi;
mod input;
mod jpeg;
mod show;
mod simd;
pub mod sound;

pub use show::{awake, run};
