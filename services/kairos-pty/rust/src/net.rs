// The local stream the host serves KSP-PTY on: a Unix socket, or a named pipe on
// Windows. Both offer the same calls (read, write, try_clone, shutdown, timeouts).
#[cfg(windows)]
pub use crate::pipe_windows::PipeStream as Stream;
#[cfg(unix)]
pub use std::os::unix::net::UnixStream as Stream;
