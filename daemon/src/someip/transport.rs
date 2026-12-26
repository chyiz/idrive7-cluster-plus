//! Trait-based SOME/IP transport abstraction plus an in-memory `MockTransport`
//! for deterministic offline unit & replay testing.

use std::collections::{BTreeSet, VecDeque};
use std::fmt;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

pub const ANY_EVENT: u16 = 0xFFFF;
pub const ANY_MAJOR: u8 = 0xFF;
pub const ANY_MINOR: u32 = 0xFFFF_FFFF;

pub const MT_REQUEST: u8 = 0x00;
pub const MT_REQUEST_NO_RETURN: u8 = 0x01;
pub const MT_NOTIFICATION: u8 = 0x02;
pub const MT_RESPONSE: u8 = 0x80;
pub const MT_ERROR: u8 = 0x81;

pub const RC_OK: u8 = 0x00;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum EventType {
    Event = 0,
    SelectiveEvent = 1,
    Field = 2,
    Unknown = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Reliability {
    Unknown = 0,
    Unreliable = 1,
    Reliable = 2,
    Both = 3,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawSomeipMessage {
    pub service_id: u16,
    pub instance_id: u16,
    pub method_or_event_id: u16,
    pub client_id: u16,
    pub session_id: u16,
    pub message_type: u8,
    pub return_code: u8,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SomeipEvent {
    Availability {
        service_id: u16,
        instance_id: u16,
        available: bool,
    },
    Message(RawSomeipMessage),
    SubscriptionStatus {
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        event_id: u16,
        error_code: u16,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    OpenFailed(String),
    Closed,
    CallFailed { op: &'static str, code: i32 },
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TransportError::OpenFailed(m) => write!(f, "vsomeip open failed: {m}"),
            TransportError::Closed => write!(f, "vsomeip transport closed"),
            TransportError::CallFailed { op, code } => {
                write!(f, "vsomeip {op} failed with code {code}")
            }
        }
    }
}

impl std::error::Error for TransportError {}

/// Safe transport interface implemented by `VsomeipTransport` (FFI) and `MockTransport` (tests).
pub trait SomeipTransport: Send + Sync {
    fn request_service(
        &self,
        service_id: u16,
        instance_id: u16,
        major_version: u8,
        minor_version: u32,
    ) -> Result<(), TransportError>;

    fn release_service(&self, service_id: u16, instance_id: u16) -> Result<(), TransportError>;

    #[allow(clippy::too_many_arguments)]
    fn request_event(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
        eventgroup_id: u16,
        event_type: EventType,
        reliability: Reliability,
    ) -> Result<(), TransportError>;

    fn release_event(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
    ) -> Result<(), TransportError>;

    fn subscribe(
        &self,
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        major_version: u8,
        event_id: u16,
    ) -> Result<(), TransportError>;

    fn unsubscribe(
        &self,
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        event_id: u16,
    ) -> Result<(), TransportError>;

    #[allow(clippy::too_many_arguments)]
    fn send_request(
        &self,
        service_id: u16,
        instance_id: u16,
        method_id: u16,
        major_version: u8,
        reliable: bool,
        expect_reply: bool,
        payload: &[u8],
    ) -> Result<u16, TransportError>;

    fn try_recv_event(&self) -> Option<SomeipEvent>;

    fn recv_event_timeout(&self, timeout: Duration) -> Option<SomeipEvent>;

    fn shutdown(&self);
}

/// Recorded outbound request captured by `MockTransport`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentRequest {
    pub service_id: u16,
    pub instance_id: u16,
    pub method_id: u16,
    pub major_version: u8,
    pub reliable: bool,
    pub expect_reply: bool,
    pub session_id: u16,
    pub payload: Vec<u8>,
}

type RequestHook = Box<dyn Fn(&SentRequest) -> Vec<SomeipEvent> + Send + Sync>;

struct MockState {
    closed: bool,
    next_session: u16,
    requested_services: BTreeSet<(u16, u16)>,
    requested_events: BTreeSet<(u16, u16, u16)>,
    subscriptions: BTreeSet<(u16, u16, u16, u16)>,
    sent_requests: Vec<SentRequest>,
    events: VecDeque<SomeipEvent>,
    auto_available: bool,
    hook: Option<RequestHook>,
}

/// Deterministic in-memory `SomeipTransport` for offline unit and replay tests.
pub struct MockTransport {
    state: Mutex<MockState>,
    cv: Condvar,
}

impl Default for MockTransport {
    fn default() -> Self {
        Self::new()
    }
}

impl MockTransport {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(MockState {
                closed: false,
                next_session: 1,
                requested_services: BTreeSet::new(),
                requested_events: BTreeSet::new(),
                subscriptions: BTreeSet::new(),
                sent_requests: Vec::new(),
                events: VecDeque::new(),
                auto_available: true,
                hook: None,
            }),
            cv: Condvar::new(),
        }
    }

    pub fn set_auto_available(&self, enabled: bool) {
        if let Ok(mut g) = self.state.lock() {
            g.auto_available = enabled;
        }
    }

    /// Install a synchronous responder hook invoked on every `send_request`.
    pub fn set_request_hook<F>(&self, hook: F)
    where
        F: Fn(&SentRequest) -> Vec<SomeipEvent> + Send + Sync + 'static,
    {
        if let Ok(mut g) = self.state.lock() {
            g.hook = Some(Box::new(hook));
        }
    }

    pub fn push_event(&self, event: SomeipEvent) {
        if let Ok(mut g) = self.state.lock() {
            g.events.push_back(event);
            self.cv.notify_all();
        }
    }

    pub fn push_notification(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
        payload: Vec<u8>,
    ) {
        self.push_event(SomeipEvent::Message(RawSomeipMessage {
            service_id,
            instance_id,
            method_or_event_id: event_id,
            client_id: 0,
            session_id: 0,
            message_type: MT_NOTIFICATION,
            return_code: RC_OK,
            payload,
        }));
    }

    pub fn requested_services(&self) -> BTreeSet<(u16, u16)> {
        self.state
            .lock()
            .map(|g| g.requested_services.clone())
            .unwrap_or_default()
    }

    pub fn requested_events(&self) -> BTreeSet<(u16, u16, u16)> {
        self.state
            .lock()
            .map(|g| g.requested_events.clone())
            .unwrap_or_default()
    }

    pub fn subscriptions(&self) -> BTreeSet<(u16, u16, u16, u16)> {
        self.state
            .lock()
            .map(|g| g.subscriptions.clone())
            .unwrap_or_default()
    }

    pub fn sent_requests(&self) -> Vec<SentRequest> {
        self.state
            .lock()
            .map(|g| g.sent_requests.clone())
            .unwrap_or_default()
    }

    pub fn clear_sent_requests(&self) {
        if let Ok(mut g) = self.state.lock() {
            g.sent_requests.clear();
        }
    }
}

impl SomeipTransport for MockTransport {
    fn request_service(
        &self,
        service_id: u16,
        instance_id: u16,
        _major_version: u8,
        _minor_version: u32,
    ) -> Result<(), TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        g.requested_services.insert((service_id, instance_id));
        if g.auto_available {
            g.events.push_back(SomeipEvent::Availability {
                service_id,
                instance_id,
                available: true,
            });
            self.cv.notify_all();
        }
        Ok(())
    }

    fn release_service(&self, service_id: u16, instance_id: u16) -> Result<(), TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        g.requested_services.remove(&(service_id, instance_id));
        Ok(())
    }

    fn request_event(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
        _eventgroup_id: u16,
        _event_type: EventType,
        _reliability: Reliability,
    ) -> Result<(), TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        g.requested_events
            .insert((service_id, instance_id, event_id));
        Ok(())
    }

    fn release_event(
        &self,
        service_id: u16,
        instance_id: u16,
        event_id: u16,
    ) -> Result<(), TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        g.requested_events
            .remove(&(service_id, instance_id, event_id));
        Ok(())
    }

    fn subscribe(
        &self,
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        _major_version: u8,
        event_id: u16,
    ) -> Result<(), TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        g.subscriptions
            .insert((service_id, instance_id, eventgroup_id, event_id));
        g.events.push_back(SomeipEvent::SubscriptionStatus {
            service_id,
            instance_id,
            eventgroup_id,
            event_id,
            error_code: 0,
        });
        self.cv.notify_all();
        Ok(())
    }

    fn unsubscribe(
        &self,
        service_id: u16,
        instance_id: u16,
        eventgroup_id: u16,
        event_id: u16,
    ) -> Result<(), TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        g.subscriptions
            .remove(&(service_id, instance_id, eventgroup_id, event_id));
        Ok(())
    }

    fn send_request(
        &self,
        service_id: u16,
        instance_id: u16,
        method_id: u16,
        major_version: u8,
        reliable: bool,
        expect_reply: bool,
        payload: &[u8],
    ) -> Result<u16, TransportError> {
        let mut g = self.state.lock().map_err(|_| TransportError::Closed)?;
        if g.closed {
            return Err(TransportError::Closed);
        }
        let session_id = g.next_session;
        g.next_session = g.next_session.wrapping_add(1).max(1);
        let req = SentRequest {
            service_id,
            instance_id,
            method_id,
            major_version,
            reliable,
            expect_reply,
            session_id,
            payload: payload.to_vec(),
        };
        g.sent_requests.push(req.clone());
        let generated = g.hook.as_ref().map(|h| h(&req)).unwrap_or_default();
        for ev in generated {
            g.events.push_back(ev);
        }
        if !g.events.is_empty() {
            self.cv.notify_all();
        }
        Ok(session_id)
    }

    fn try_recv_event(&self) -> Option<SomeipEvent> {
        self.state.lock().ok()?.events.pop_front()
    }

    fn recv_event_timeout(&self, timeout: Duration) -> Option<SomeipEvent> {
        let mut g = self.state.lock().ok()?;
        if let Some(ev) = g.events.pop_front() {
            return Some(ev);
        }
        if g.closed {
            return None;
        }
        let (mut g, _) = self.cv.wait_timeout(g, timeout).ok()?;
        g.events.pop_front()
    }

    fn shutdown(&self) {
        if let Ok(mut g) = self.state.lock() {
            g.closed = true;
            self.cv.notify_all();
        }
    }
}
