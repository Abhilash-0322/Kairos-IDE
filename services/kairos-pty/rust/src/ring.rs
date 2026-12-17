// M2 section 8.2: one ring of events per session, serving as tail buffer and
// model queue at once. seq starts at 1 and increases by exactly 1 (rule O1).
use crate::limits::RING_EVENT_OVERHEAD;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::Arc;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Dims {
    pub cols: u16,
    pub rows: u16,
}

pub enum EventKind {
    Output(Arc<[u8]>),
    Resize(Dims),
    Exit(Value),
}

pub struct RingEvent {
    pub seq: u64,
    pub size: usize,
    /// Cumulative ring bytes through this event.
    pub cum: u64,
    pub kind: EventKind,
}

pub struct Ring {
    events: VecDeque<RingEvent>,
    bytes_held: usize,
    cum_head: u64,
    cum_before_oldest: u64,
    pub head: u64,
    /// Dimensions in force at the oldest retained event (M2 section 9, "Open and close").
    pub dims_at_oldest: Dims,
    capacity: usize,
}

impl Ring {
    pub fn new(capacity: usize, initial: Dims) -> Ring {
        Ring { events: VecDeque::new(), bytes_held: 0, cum_head: 0, cum_before_oldest: 0, head: 0, dims_at_oldest: initial, capacity }
    }

    pub fn oldest(&self) -> u64 {
        self.events.front().map_or(self.head + 1, |e| e.seq)
    }

    /// Cumulative bytes through seq; seq may be oldest - 1 or later.
    fn cum_through(&self, seq: u64) -> u64 {
        if seq == 0 {
            return 0;
        }
        if seq >= self.head {
            return self.cum_head;
        }
        if seq < self.oldest() {
            return self.cum_before_oldest;
        }
        self.get(seq).map_or(self.cum_before_oldest, |e| e.cum)
    }

    /// Bytes from a pointer (events through `seq` consumed) to the head.
    pub fn distance(&self, seq: u64) -> usize {
        (self.cum_head - self.cum_through(seq)) as usize
    }

    pub fn get(&self, seq: u64) -> Option<&RingEvent> {
        let oldest = self.oldest();
        if seq < oldest || seq > self.head {
            return None;
        }
        self.events.get((seq - oldest) as usize)
    }

    /// Appends one event, evicting the oldest to stay within capacity but never
    /// one after `protected_through` (rule F1). Returns the new seq.
    pub fn append(&mut self, kind: EventKind, protected_through: u64) -> u64 {
        let payload = match &kind {
            EventKind::Output(bytes) => bytes.len(),
            _ => 0,
        };
        let size = payload + RING_EVENT_OVERHEAD;
        while self.bytes_held + size > self.capacity {
            match self.events.front() {
                Some(first) if first.seq <= protected_through => self.evict_first(),
                _ => break,
            }
        }
        self.head += 1;
        self.cum_head += size as u64;
        self.bytes_held += size;
        self.events.push_back(RingEvent { seq: self.head, size, cum: self.cum_head, kind });
        self.head
    }

    fn evict_first(&mut self) {
        if let Some(first) = self.events.pop_front() {
            if let EventKind::Resize(dims) = first.kind {
                self.dims_at_oldest = dims;
            }
            self.bytes_held -= first.size;
            self.cum_before_oldest = first.cum;
        }
    }
}

#[cfg(test)]
#[path = "tests/ring.test.rs"]
mod tests;
