// These run only on Windows (or Wine); elsewhere they are compile-checked.
use super::*;
use crate::pipe_windows::PipeStream;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::time::Instant;

fn name(tag: &str) -> String {
    format!(r"\\.\pipe\kairos-test-{tag}-{}", std::process::id())
}

fn pair(tag: &str) -> (Listener, PipeStream, PipeStream) {
    let path = name(tag);
    let mut listener = Listener::bind(&path).expect("bind");
    let client = PipeStream::connect(&path, Duration::from_secs(2)).expect("connect");
    let server = listener.accept().expect("accept");
    (listener, server, client)
}

#[test]
fn the_access_list_names_one_user() {
    assert_eq!(current_user_only("S-1-5-21-1-2-3-1001"), "D:P(A;;GA;;;S-1-5-21-1-2-3-1001)");
}

#[test]
fn a_second_host_is_refused() {
    let path = name("second");
    let _first = Listener::bind(&path).expect("bind");
    let error = Listener::bind(&path).err().expect("the name is taken");
    assert_eq!(error.kind(), io::ErrorKind::AddrInUse);
}

#[test]
fn a_write_passes_while_a_read_is_blocked() {
    let (_listener, server, mut client) = pair("duplex");
    let mut reader = server.try_clone().unwrap();
    let blocked = std::thread::spawn(move || {
        let mut buf = [0u8; 16];
        let n = reader.read(&mut buf).unwrap();
        buf[..n].to_vec()
    });
    std::thread::sleep(Duration::from_millis(50));
    let mut writer = server.try_clone().unwrap();
    writer.write_all(b"from server").unwrap();
    let mut buf = [0u8; 11];
    client.read_exact(&mut buf).unwrap();
    assert_eq!(&buf, b"from server");
    client.write_all(b"from client").unwrap();
    assert_eq!(blocked.join().unwrap(), b"from client");
}

#[test]
fn reads_time_out_and_the_stream_stays_usable() {
    let (_listener, mut server, mut client) = pair("timeout");
    client.set_read_timeout(Some(Duration::from_millis(40))).unwrap();
    let started = Instant::now();
    let error = client.read(&mut [0u8; 8]).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::TimedOut);
    assert!(started.elapsed() >= Duration::from_millis(30));
    server.write_all(b"late").unwrap();
    let mut buf = [0u8; 4];
    client.read_exact(&mut buf).unwrap();
    assert_eq!(&buf, b"late");
}

#[test]
fn shutdown_wakes_a_blocked_read_and_later_calls_fail() {
    let (_listener, server, _client) = pair("shutdown");
    let mut reader = server.try_clone().unwrap();
    let blocked = std::thread::spawn(move || reader.read(&mut [0u8; 8]).unwrap());
    std::thread::sleep(Duration::from_millis(50));
    server.shutdown(Shutdown::Both).unwrap();
    assert_eq!(blocked.join().unwrap(), 0);
    let mut writer = server.try_clone().unwrap();
    assert_eq!(writer.write(b"x").unwrap_err().kind(), io::ErrorKind::BrokenPipe);
}

#[test]
fn bytes_written_before_the_close_still_arrive() {
    let (_listener, mut server, mut client) = pair("close");
    server.write_all(b"last words").unwrap();
    server.shutdown(Shutdown::Both).unwrap();
    drop(server);
    let mut all = Vec::new();
    client.read_to_end(&mut all).unwrap();
    assert_eq!(all, b"last words");
}

#[test]
fn many_clients_connect_in_turn() {
    let path = name("many");
    let mut listener = Listener::bind(&path).expect("bind");
    let clients: Vec<_> = (0..8u8)
        .map(|i| {
            let path = path.clone();
            std::thread::spawn(move || {
                let mut c = PipeStream::connect(&path, Duration::from_secs(5)).unwrap();
                c.write_all(&[i]).unwrap();
                let mut back = [0u8; 1];
                c.read_exact(&mut back).unwrap();
                back[0]
            })
        })
        .collect();
    for _ in 0..8 {
        let mut s = listener.accept().unwrap();
        let mut b = [0u8; 1];
        s.read_exact(&mut b).unwrap();
        s.write_all(&[b[0] + 100]).unwrap();
    }
    let mut got: Vec<u8> = clients.into_iter().map(|c| c.join().unwrap()).collect();
    got.sort_unstable();
    assert_eq!(got, (100..108).collect::<Vec<u8>>());
}
