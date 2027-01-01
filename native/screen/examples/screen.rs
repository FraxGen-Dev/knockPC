//! Runs the screen helper alone: `screen` speaks the protocol, `screen awake` keeps a plugged-in PC awake.
#[cfg(windows)]
fn main() {
    if std::env::args().nth(1).as_deref() == Some("awake") {
        knock_screen::awake();
    } else {
        knock_screen::run();
    }
}

#[cfg(not(windows))]
fn main() {}
