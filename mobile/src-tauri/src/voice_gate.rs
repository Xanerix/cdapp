//! Android may keep a permission dialog open while a room's state changes.
//! Never carry an old grant across a mute, lost connection or moderation action.

// Same 60 dB scale as the shared PCM meter, without copying the input.
pub(crate) fn input_meter(mono: &[f32]) -> u8 {
    if mono.is_empty() {
        return 0;
    }
    let power = mono.iter().map(|v| v * v).sum::<f32>() / mono.len() as f32;
    if !power.is_finite() || power <= 0.0 {
        return 0;
    }
    let attenuation = (-10.0 * power.log10()).round().clamp(0.0, 60.0) as u16;
    ((60 - attenuation) * 100 / 60) as u8
}
#[derive(Default)]
pub(crate) struct MicGate {
    connected: bool,
    me: Option<String>,
    can_speak: bool,
    server_muted: bool,
    revision: u64,
}

impl MicGate {
    fn allowed(&self) -> bool {
        self.connected && self.me.is_some() && self.can_speak && !self.server_muted
    }

    fn update(&mut self, apply: impl FnOnce(&mut Self)) -> bool {
        let before = self.allowed();
        apply(self);
        let revoked = before && !self.allowed();
        if revoked {
            self.revision = self.revision.wrapping_add(1);
        }
        revoked
    }

    pub fn connection(&mut self, connected: bool) -> bool {
        self.update(|s| s.connected = connected)
    }

    pub fn joined(&mut self, id: &str, say: bool, muted: bool) -> bool {
        self.update(|s| {
            s.me = Some(id.to_owned());
            s.can_speak = say;
            s.server_muted = muted;
        })
    }

    pub fn patch(&mut self, id: &str, say: Option<bool>, muted: Option<bool>) -> bool {
        if self.me.as_deref() != Some(id) {
            return false;
        }
        self.update(|s| {
            s.can_speak = say.unwrap_or(s.can_speak);
            s.server_muted = muted.unwrap_or(s.server_muted);
        })
    }

    pub fn begin(&mut self, paused: bool) -> Option<u64> {
        if !paused && !self.allowed() {
            return None;
        }
        self.revision = self.revision.wrapping_add(1);
        Some(self.revision)
    }

    pub fn current(&self, ticket: u64) -> bool {
        self.revision == ticket
    }

    pub fn ticket(&self) -> u64 {
        self.revision
    }
}

#[cfg(test)]
mod tests {
    use super::MicGate;

    #[test]
    fn input_meter_handles_silence_quiet_speech_and_clipping() {
        for samples in [&[][..], &[0.0], &[f32::NAN]] {
            assert_eq!(super::input_meter(samples), 0);
        }
        assert_eq!(super::input_meter(&[0.01, -0.01]), 33);
        assert_eq!(super::input_meter(&[0.1, -0.1]), 66);
        assert_eq!(super::input_meter(&[-1.0, 1.0]), 100);
        assert_eq!(super::input_meter(&[1.3]), 100);
    }

    #[test]
    fn connect_and_self_permissions_required_in_either_event_order() {
        let mut gate = MicGate::default();
        assert!(gate.begin(false).is_none());
        gate.joined("me", true, false);
        assert!(gate.begin(false).is_none());
        gate.connection(true);
        assert!(gate.begin(false).is_some());
        let mut gate = MicGate::default();
        gate.connection(true);
        assert!(gate.begin(false).is_none());
        gate.joined("me", false, false);
        assert!(gate.begin(false).is_none());
        assert!(gate.begin(true).is_some());
        gate.patch("me", Some(true), None);
        assert!(gate.begin(false).is_some());
    }

    #[test]
    fn late_grant_cannot_cross_a_notification_mute_or_reconnect() {
        let mut gate = MicGate::default();
        gate.connection(true);
        gate.joined("me", true, false);
        let grant = gate.begin(false).unwrap();
        assert_eq!(gate.ticket(), grant);
        gate.begin(true).unwrap();
        assert!(!gate.current(grant));
        let grant = gate.begin(false).unwrap();
        assert!(gate.connection(false));
        gate.connection(true);
        assert!(!gate.current(grant));
    }

    #[test]
    fn moderation_only_blocks_the_affected_microphone() {
        let mut gate = MicGate::default();
        gate.connection(true);
        gate.joined("me", true, false);
        let grant = gate.begin(false).unwrap();
        assert!(!gate.patch("someone", None, Some(true)));
        assert!(gate.current(grant));
        assert!(gate.patch("me", None, Some(true)));
        assert!(gate.begin(false).is_none());
        gate.patch("me", None, Some(false));
        assert!(!gate.current(grant));
        assert!(gate.begin(false).is_some());
    }
}
