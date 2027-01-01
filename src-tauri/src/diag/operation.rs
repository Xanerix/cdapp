use std::fmt::{self, Display};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Instant;

use crate::error::{AppError, AppResult};

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

#[derive(Clone)]
pub(crate) struct Operation {
    name: &'static str,
    id: u32,
    started: Instant,
    stage: &'static str,
    since: Instant,
}

impl Display for Operation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}#{}", self.name, self.id)
    }
}

impl Operation {
    pub(crate) fn start(name: &'static str, stage: &'static str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        log::info!("{name}#{id} 开始{stage}");
        let started = Instant::now();
        Self {
            name,
            id,
            started,
            stage,
            since: started,
        }
    }

    #[cfg(test)]
    pub(crate) fn stage(&self) -> &'static str {
        self.stage
    }

    pub(crate) fn step(&mut self, next: &'static str) {
        if self.stage == next {
            return;
        }
        let now = Instant::now();
        let ms = now.duration_since(self.since).as_millis();
        if ms == 0 {
            log::info!("{self} → {next}");
        } else {
            log::info!("{self} {} {ms}ms → {next}", self.stage);
        }
        self.stage = next;
        self.since = now;
    }

    pub(crate) fn finish(&self, outcome: &str) {
        log::info!(
            "{self} {} {}ms，{outcome}，共 {}ms",
            self.stage,
            self.since.elapsed().as_millis(),
            self.started.elapsed().as_millis()
        );
    }

    pub(crate) fn fail(&self, error: &impl Display) {
        log::warn!(
            "{self} {}失败，阶段 {}ms，共 {}ms，原因={error}",
            self.stage,
            self.since.elapsed().as_millis(),
            self.started.elapsed().as_millis()
        );
    }

    pub(crate) fn complete<T>(self, result: AppResult<T>) -> AppResult<T> {
        match &result {
            Ok(_) => self.finish("完成"),
            Err(AppError::Cancelled) => self.finish("已取消"),
            Err(e) => self.fail(e),
        }
        result
    }
}
