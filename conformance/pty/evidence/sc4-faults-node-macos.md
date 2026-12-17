# SC4 fault evidence (backend: node)

Recorded 2026-11-11T01:59:58.640Z on darwin-arm64, Node 24.22.2.

| Fault | Named tests | Fake host: failed | Bare candidate: passed | Verdict |
|---|---|---|---|---|
| `drop-final-chunk` | EX-07 | EX-07 | EX-07 | fault detected |
| `reorder-resize` | RS-01, RS-02 | RS-01, RS-02 | RS-01, RS-02 | fault detected |
| `leak-child` | EX-04 | EX-04 | EX-04 | fault detected |
| `ignore-pause` | ST-06 | ST-06 | ST-06 | fault detected |
| `hang-terminate` | EX-03, EX-04 | EX-03, EX-04 | EX-03, EX-04 | fault detected |

## drop-final-chunk

First failure lines from the fake-host run:

```
M2 §7.6, M2-C3 small] every payload arrives complete before stream.exit (50 short-lived children)
M2-C3: child 0 payload of 0 bytes arrived as 0 bytes
```

## reorder-resize

First failure lines from the fake-host run:

```
M2 §7.5] pty.resize returns the seq of a matching stream.resize, and the child sees the size
timed out after 3000 ms waiting for: stream.resize with the returned seq
M2 §8.1 O2] output the child wrote after observing a resize carries a later seq
O2: output reporting 60x30 has seq 2, not after resize seq 2
```

## leak-child

First failure lines from the fake-host run:

```
M2 §7.6 steps 3-4, M2-C6] a child ignoring HUP and TERM is force-killed with every descendant inside grace + 1,000 ms
```

## ignore-pause

First failure lines from the fake-host run:

```
M2 §8.2 F1-F2, M2-C10 small] a stalled lossless reader pauses reads at ring_high and loses no byte
timed out after 10000 ms waiting for: M2 §8.2 F2: flow.state reads_paused at ring_high
AU-01 audit: M2 §8.1 O4: expected seq 247, got 8194 (exit)
```

## hang-terminate

First failure lines from the fake-host run:

```
M2 §7.6 steps 1-2] terminate asks with SIGHUP and SIGTERM; a cooperative child ends within grace_ms
timed out after 5000 ms waiting for: M2 §7.6: stream.exit after terminate
M2 §7.6 steps 3-4, M2-C6] a child ignoring HUP and TERM is force-killed with every descendant inside grace + 1,000 ms
timed out after 4500 ms waiting for: M2 §7.6 step 4: tree gone within grace + 1,000 ms
```

