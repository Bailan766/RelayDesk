use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionPhase {
    Disconnected,
    Starting,
    EntryReady,
    Verified,
    VerificationFailed,
    Recovering,
    Stopping,
    Error,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionState {
    pub state: ConnectionPhase,
    pub session_id: Option<String>,
    pub operation_id: u64,
    pub failure_stage: Option<&'static str>,
    pub recoverable: bool,
    pub attempts: usize,
    pub reason: Option<String>,
}
