use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};

use crate::error::{AppError, AppResult};

type Job = Box<dyn FnOnce() + Send>;

static NATIVE: OnceLock<mpsc::UnboundedSender<Job>> = OnceLock::new();
const READY_TIMEOUT: Duration = Duration::from_secs(15);

pub(super) async fn startup<T>(
    operation: impl Future<Output = AppResult<T>>,
    ready: impl Future<Output = ()>,
    message: &'static str,
) -> AppResult<T> {
    tokio::pin!(operation);
    tokio::select! {
        result = &mut operation => result,
        signal = tokio::time::timeout(READY_TIMEOUT, ready) => {
            signal.map_err(|_| AppError::Other(message.into()))?;
            operation.await
        }
    }
}

struct Pending<T> {
    result: Arc<Mutex<Option<AppResult<T>>>>,
    consumed: std::sync::mpsc::Sender<()>,
}

impl<T> Pending<T> {
    fn take(self) -> AppResult<T> {
        let result = self
            .result
            .lock()
            .map_err(|_| AppError::Cancelled)?
            .take()
            .ok_or(AppError::Cancelled)?;
        let _ = self.consumed.send(());
        result
    }
}

fn dispatch(job: Job) -> AppResult<()> {
    let queue = NATIVE.get_or_init(|| {
        let (tx, mut rx) = mpsc::unbounded_channel::<Job>();
        tauri::async_runtime::spawn(async move {
            while let Some(job) = rx.recv().await {
                if let Err(error) = tauri::async_runtime::spawn_blocking(job).await {
                    log::warn!("原生共享任务失败：{error}");
                }
            }
        });
        tx
    });
    queue.send(job).map_err(|_| AppError::Cancelled)
}

pub(super) fn retire(value: impl Send + 'static) {
    if let Err(error) = dispatch(Box::new(move || drop(value))) {
        log::warn!("原生共享清理失败：{error}");
    }
}

pub(super) async fn native<T: Send + 'static>(
    init: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let (tx, rx) = oneshot::channel();
    dispatch(Box::new(move || {
        if tx.is_closed() {
            return;
        }
        let result = Arc::new(Mutex::new(Some(init())));
        let (consumed, done) = std::sync::mpsc::channel();
        let _ = tx.send(Pending {
            result: result.clone(),
            consumed,
        });
        let _ = done.recv();
        if let Ok(mut held) = result.lock() {
            drop(held.take());
        }
    }))?;
    rx.await.map_err(|_| AppError::Cancelled)?.take()
}

pub(super) async fn native_start<T: Send + 'static>(
    op: &mut crate::diag::Operation,
    init: impl FnOnce(mpsc::UnboundedSender<&'static str>) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let task = native(move || init(tx));
    tokio::pin!(task);
    loop {
        tokio::select! {
            biased;
            Some(stage) = rx.recv() => op.step(stage),
            result = &mut task => {
                while let Ok(stage) = rx.try_recv() {
                    op.step(stage);
                }
                return result;
            }
        }
    }
}

pub(super) async fn until_stopped<T>(
    stop: &mut oneshot::Receiver<()>,
    operation: impl Future<Output = AppResult<T>>,
) -> AppResult<T> {
    tokio::select! {
        biased;
        _ = stop => Err(AppError::Cancelled),
        result = operation => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    struct Resource(Arc<AtomicBool>);

    impl Drop for Resource {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn initialization_and_join_share_one_deadline() {
        let started = tokio::time::Instant::now();
        let operation = async {
            tokio::time::sleep(Duration::from_secs(9)).await;
            tokio::time::sleep(Duration::from_secs(8)).await;
            Ok(())
        };
        let error = startup(operation, std::future::pending(), "未就绪")
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "未就绪");
        assert_eq!(started.elapsed(), READY_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn a_joined_viewer_is_no_longer_on_the_startup_timer() {
        let joined = tokio::sync::Notify::new();
        let operation = async {
            tokio::time::sleep(Duration::from_secs(12)).await;
            joined.notify_one();
            tokio::time::sleep(Duration::from_secs(30)).await;
            Ok(42)
        };
        assert_eq!(
            startup(operation, joined.notified(), "未加入")
                .await
                .unwrap(),
            42
        );
    }

    #[tokio::test]
    async fn a_timeout_reaps_a_late_native_handle_before_restarting() {
        let dropped = Arc::new(AtomicBool::new(false));
        let old = dropped.clone();
        let (entered, running) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let task = tokio::spawn(startup(
            native(move || {
                let _ = entered.send(());
                let _ = wait.recv();
                Ok(Resource(old))
            }),
            std::future::pending(),
            "未就绪",
        ));
        running.await.unwrap();
        tokio::time::pause();
        tokio::time::advance(READY_TIMEOUT).await;
        assert!(matches!(task.await.unwrap(), Err(AppError::Other(s)) if s == "未就绪"));
        assert!(!dropped.load(Ordering::SeqCst));
        release.send(()).unwrap();
        native(move || {
            assert!(dropped.load(Ordering::SeqCst));
            Ok(())
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn stop_interrupts_pending_startup() {
        let (tx, mut rx) = oneshot::channel();
        tx.send(()).unwrap();
        let result = tokio::time::timeout(
            Duration::from_millis(100),
            until_stopped(&mut rx, std::future::pending::<AppResult<()>>()),
        )
        .await;
        assert!(matches!(result, Ok(Err(AppError::Cancelled))));
    }

    #[tokio::test]
    async fn cancelled_native_start_is_reaped_before_the_next_start() {
        let dropped = Arc::new(AtomicBool::new(false));
        let old = dropped.clone();
        let (entered, running) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let task = tauri::async_runtime::spawn(native(move || {
            let _ = entered.send(());
            wait.recv().unwrap();
            Ok(Resource(old))
        }));
        running.await.unwrap();
        task.abort();
        let _ = task.await;
        let next = tauri::async_runtime::spawn(native(move || {
            assert!(dropped.load(Ordering::SeqCst));
            Ok(())
        }));
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), next)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
    #[tokio::test]
    async fn progress_survives_native_failure_before_returning_a_handle() {
        let mut op = crate::diag::Operation::start("开播测试", "排队");
        let result = native_start(&mut op, |progress| {
            progress.send("推流引擎").unwrap();
            progress.send("启动 WGC 采集").unwrap();
            Err::<(), _>(AppError::Other("测试错误".into()))
        })
        .await;
        assert_eq!(result.unwrap_err().to_string(), "测试错误");
        assert_eq!(op.stage(), "启动 WGC 采集");
    }

    #[tokio::test]
    async fn cancelling_native_progress_detaches_the_late_callback() {
        let mut op = crate::diag::Operation::start("开播测试", "排队");
        let (tx, rx) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let (done, ack) = oneshot::channel();
        let progress = {
            let starting = native_start(&mut op, move |progress| {
                let _ = tx.send(progress.clone());
                let _ = wait.recv();
                let _ = done.send(progress.send("迟到的回调").is_err());
                Ok(())
            });
            tokio::pin!(starting);
            tokio::select! {
                _ = &mut starting => panic!("任务过早完成"),
                progress = rx => progress.unwrap(),
            }
        };
        release.send(()).unwrap();
        assert!(ack.await.unwrap());
        assert!(progress.is_closed());
        assert_eq!(op.stage(), "排队");
    }

    #[tokio::test]
    async fn waiting_native_start_can_be_cancelled_without_running() {
        let (entered, running) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let first = tauri::async_runtime::spawn(native(move || {
            let _ = entered.send(());
            wait.recv().unwrap();
            Ok(())
        }));
        running.await.unwrap();
        let ran = Arc::new(AtomicBool::new(false));
        let called = ran.clone();
        let task = tauri::async_runtime::spawn(native(move || {
            called.store(true, Ordering::SeqCst);
            Ok(())
        }));
        tokio::task::yield_now().await;
        task.abort();
        let _ = task.await;
        release.send(()).unwrap();
        first.await.unwrap().unwrap();
        native(|| Ok(())).await.unwrap();
        assert!(!ran.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn stop_cancels_a_stalled_http_response() {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (stop, mut stopped) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = [0; 4096];
            assert!(socket.read(&mut bytes).await.unwrap() > 0);
            stop.send(()).unwrap();
            tokio::time::timeout(Duration::from_secs(2), socket.read(&mut bytes))
                .await
                .unwrap()
                .unwrap()
        });
        let result = until_stopped(&mut stopped, async {
            reqwest::Client::builder()
                .no_proxy()
                .build()?
                .get(format!("http://{addr}/sdk"))
                .send()
                .await?
                .bytes()
                .await?;
            Ok(())
        })
        .await;
        assert!(matches!(result, Err(AppError::Cancelled)));
        assert_eq!(server.await.unwrap(), 0);
    }
    #[tokio::test]
    async fn cancelled_native_update_is_reaped_before_new_start() {
        let dropped = Arc::new(AtomicBool::new(false));
        let resource = Resource(dropped.clone());
        let (entered, running) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let task = tauri::async_runtime::spawn(native(move || {
            let _ = entered.send(());
            wait.recv().unwrap();
            Ok(((), resource))
        }));
        running.await.unwrap();
        task.abort();
        let _ = task.await;
        let next = tauri::async_runtime::spawn(native(move || {
            assert!(dropped.load(Ordering::SeqCst));
            Ok(())
        }));
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), next)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}
