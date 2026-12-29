//! CPU-only noise suppression for the shared KOOK capture chain.
//! Android does not load the desktop audio effect runtime.
use nnnoiseless::{DenoiseState, FRAME_SIZE};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU8, Ordering},
};

#[derive(Clone)]
pub struct Denoise {
    enabled: Arc<AtomicBool>,
    meter: Option<Arc<AtomicU8>>,
}

impl Default for Denoise {
    fn default() -> Self {
        Self {
            enabled: Arc::new(AtomicBool::new(true)),
            meter: None,
        }
    }
}

impl Denoise {
    pub fn with_meter() -> Self {
        Self {
            meter: Some(Arc::new(AtomicU8::new(0))),
            ..Self::default()
        }
    }
    pub fn input_level(&self) -> u8 {
        self.meter
            .as_ref()
            .map_or(0, |m| m.swap(0, Ordering::Relaxed))
    }
    pub fn set(&self, on: bool) {
        self.enabled.store(on, Ordering::Relaxed);
    }
    pub fn child(&self) -> Self {
        Self::default()
    }
    pub fn on(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }
    pub fn mode(&self) -> &'static str {
        "RNNoise"
    }
    // Nothing to reload. The network is bundled with nnnoiseless.
    pub fn maintain(&self) {}
    pub fn stage(&self) -> Stage {
        Stage {
            config: self.clone(),
            was_on: self.on(),
            model: DenoiseState::new(),
            pending: Vec::with_capacity(FRAME_SIZE * 3),
        }
    }
}

pub struct Stage {
    config: Denoise,
    was_on: bool,
    model: Box<DenoiseState<'static>>,
    pending: Vec<f32>,
}

impl Stage {
    pub fn observe_input(&self, mono: &[f32]) {
        if let Some(level) = &self.config.meter {
            level.fetch_max(crate::voice_gate::input_meter(mono), Ordering::Relaxed);
        }
    }
    pub fn clear(&mut self) {
        self.pending.clear();
        self.model = DenoiseState::new();
    }

    pub fn process(&mut self, samples: &mut Vec<f32>) {
        let on = self.config.on();
        if on != self.was_on {
            self.clear();
            self.was_on = on;
        }
        if !on {
            return;
        }
        self.pending.append(samples);
        let full = self.pending.len() / FRAME_SIZE * FRAME_SIZE;
        let mut input = [0.0; FRAME_SIZE];
        let mut output = [0.0; FRAME_SIZE];
        for frame in self.pending[..full].chunks_exact_mut(FRAME_SIZE) {
            for (i, s) in input.iter_mut().zip(frame.iter()) {
                *i = s * 32768.0;
            }
            self.model.process_frame(&mut output, &input);
            for (s, o) in frame.iter_mut().zip(output) {
                *s = o / 32768.0;
            }
        }
        samples.extend(self.pending.drain(..full));
    }
}
