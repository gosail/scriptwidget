//! Process-wide native interface lifecycle. No per-window logind children.
//! A system suspension revokes every outstanding lease before notifying GPUI.
use std::sync::{Arc, Mutex, OnceLock, Weak, atomic::{AtomicBool, Ordering}};
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use sw_host::SessionEvent;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Change {
    pub blocked: bool,
    pub reset: bool,
}

#[derive(Default)]
struct Monitor {
    locked: bool,
    display_locked: bool,
    sleeping: bool,
    leases: Vec<Weak<AtomicBool>>,
    subscribers: Vec<UnboundedSender<Change>>,
}
impl Monitor {
    fn blocked(&self) -> bool { self.locked || self.display_locked || self.sleeping }
    fn register(&mut self, alive: &Arc<AtomicBool>) -> bool {
        if self.blocked() { alive.store(false, Ordering::Release); return false; }
        self.leases.retain(|lease| lease.upgrade().is_some_and(|alive| alive.load(Ordering::Acquire)));
        self.leases.push(Arc::downgrade(alive));
        true
    }
    fn change(&mut self, event: SessionEvent) {
        let before = self.blocked();
        let reset = matches!(event, SessionEvent::ClockChanged);
        match event {
            SessionEvent::Locked(value) => self.locked = value,
            SessionEvent::DisplayLocked(value) => self.display_locked = value,
            SessionEvent::Sleeping => self.sleeping = true,
            SessionEvent::Resumed => self.sleeping = false,
            SessionEvent::ClockChanged => {}
        }
        let blocked = self.blocked();
        if (blocked && !before) || reset {
            for alive in self.leases.drain(..).filter_map(|lease| lease.upgrade()) {
                alive.store(false, Ordering::Release);
            }
        }
        if before != blocked || reset {
            let change = Change { blocked, reset };
            self.subscribers.retain(|sender| sender.unbounded_send(change).is_ok());
        }
    }
}
static MONITOR: OnceLock<Mutex<Monitor>> = OnceLock::new();
fn monitor() -> &'static Mutex<Monitor> {
    MONITOR.get_or_init(|| {
        sw_host::session::watch_logind(report);
        sw_host::session::watch_clock(report);
        Mutex::new(Monitor::default())
    })
}
fn report(event: SessionEvent) {
    if let Ok(mut state) = monitor().lock() { state.change(event); }
}
pub(super) fn subscribe() -> (bool, UnboundedReceiver<Change>) {
    let (send, receive) = unbounded();
    let mut state = monitor().lock().unwrap_or_else(|error| error.into_inner());
    state.subscribers.retain(|sender| !sender.is_closed());
    state.subscribers.push(send);
    (state.blocked(), receive)
}
pub(super) fn register(alive: &Arc<AtomicBool>) -> bool {
    monitor().lock().is_ok_and(|mut state| state.register(alive))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sleeping_and_lock_revoke_all_leases_and_never_regrant_old_ones() {
        let mut state = Monitor::default();
        let a = Arc::new(AtomicBool::new(true));
        let b = Arc::new(AtomicBool::new(true));
        assert!(state.register(&a) && state.register(&b));
        state.change(SessionEvent::Sleeping);
        assert!(!a.load(Ordering::Acquire) && !b.load(Ordering::Acquire));
        state.change(SessionEvent::Locked(true));
        state.change(SessionEvent::Resumed);
        assert!(state.blocked());
        let refused = Arc::new(AtomicBool::new(true));
        assert!(!state.register(&refused) && !refused.load(Ordering::Acquire));
        state.change(SessionEvent::Locked(false));
        let fresh = Arc::new(AtomicBool::new(true));
        assert!(state.register(&fresh) && !a.load(Ordering::Acquire));
        state.change(SessionEvent::ClockChanged);
        assert!(!fresh.load(Ordering::Acquire));
    }
}
