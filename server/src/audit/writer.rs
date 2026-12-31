//! One FIFO per server. Request tasks wait asynchronously for capacity; only
//! the writer thread serializes, writes, rotates, and reports disk failures.

use super::AuditEvent;
use serde::Serialize;
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use tokio::sync::mpsc;

const CAPACITY: usize = 32;
const ROTATE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Default)]
struct Counters {
    cancelled: AtomicU64,
    unwritten: AtomicU64,
    storage_errors: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    pub(super) queued: usize,
    pub(super) cancelled: u64,
    pub(super) unwritten: u64,
    pub(super) storage_errors: u64,
    pub(super) running: bool,
}

struct Worker {
    tx: mpsc::Sender<AuditEvent>,
    thread: JoinHandle<()>,
}

pub(super) struct Writer {
    worker: Mutex<Option<Worker>>,
    counters: Arc<Counters>,
}

impl Writer {
    pub(super) fn open(path: PathBuf) -> Self {
        Self::start(move |rx, counters| {
            let mut disk = Disk::open(path, counters);
            disk.run(rx);
        })
    }

    fn start(run: impl FnOnce(mpsc::Receiver<AuditEvent>, Arc<Counters>) + Send + 'static) -> Self {
        let (tx, rx) = mpsc::channel(CAPACITY);
        let counters = Arc::new(Counters::default());
        let stats = counters.clone();
        let worker = thread::Builder::new()
            .name("audit-writer".into())
            .spawn(move || run(rx, stats))
            .map(|thread| Worker { tx, thread })
            .map_err(|e| {
                counters.storage_errors.fetch_add(1, Relaxed);
                tracing::error!(kind=?e.kind(),"could not start audit writer");
            })
            .ok();
        Self {
            worker: Mutex::new(worker),
            counters,
        }
    }

    pub(super) fn status(&self) -> Status {
        let guard = self.worker.lock().expect("audit worker poisoned");
        let tx = guard.as_ref().map(|w| &w.tx);
        Status {
            queued: tx.map_or(0, |s| CAPACITY - s.capacity()),
            cancelled: self.counters.cancelled.load(Relaxed),
            unwritten: self.counters.unwritten.load(Relaxed),
            storage_errors: self.counters.storage_errors.load(Relaxed),
            running: tx.is_some_and(|s| !s.is_closed()),
        }
    }

    pub(super) async fn reserve(&self) -> Option<mpsc::OwnedPermit<AuditEvent>> {
        let tx = self
            .worker
            .lock()
            .expect("audit worker poisoned")
            .as_ref()
            .map(|w| w.tx.clone());
        if let Some(tx) = tx {
            // No tracing in the saturated request path: stderr can also block.
            struct Waiting<'a>(Option<&'a AtomicU64>);
            impl Drop for Waiting<'_> {
                fn drop(&mut self) {
                    if let Some(count) = self.0 {
                        count.fetch_add(1, Relaxed);
                    }
                }
            }
            let mut waiting = Waiting(Some(&self.counters.cancelled));
            let result = tx.reserve_owned().await;
            waiting.0 = None;
            if let Ok(permit) = result {
                return Some(permit);
            }
        }
        self.counters.unwritten.fetch_add(1, Relaxed);
        None
    }

    pub(super) async fn drain(&self) -> Result<(), String> {
        let worker = self.worker.lock().expect("audit worker poisoned").take();
        if let Some(Worker { tx, thread }) = worker {
            drop(tx);
            tokio::task::spawn_blocking(move || thread.join().is_ok())
                .await
                .ok()
                .filter(|ok| *ok)
                .ok_or("audit writer stopped unexpectedly")?;
        }
        Ok(())
    }
}

struct Disk {
    path: PathBuf,
    file: Option<File>,
    counters: Arc<Counters>,
}

impl Disk {
    fn open(path: PathBuf, counters: Arc<Counters>) -> Self {
        let mut disk = Self {
            path,
            file: None,
            counters,
        };
        if let Err(e) = disk.ensure_open() {
            disk.error("open", e);
        }
        disk
    }

    fn ensure_open(&mut self) -> io::Result<&mut File> {
        if self.file.is_none() {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&self.path)?;
            // A crash or a partial write (e.g. disk full) must not consume
            // the first good record after recovery. A blank line is valid
            // even for append-only permissions where a read is refused.
            if file.metadata()?.len() > 0 && !self.ends_in_newline().unwrap_or(false) {
                file.write_all(b"\n")?;
            }
            self.file = Some(file);
        }
        Ok(self.file.as_mut().expect("opened"))
    }

    fn ends_in_newline(&self) -> io::Result<bool> {
        let mut file = File::open(&self.path)?;
        file.seek(SeekFrom::End(-1))?;
        let mut last = [0];
        file.read_exact(&mut last)?;
        Ok(last[0] == b'\n')
    }

    fn error(&self, operation: &str, e: io::Error) {
        let failures = self.counters.storage_errors.fetch_add(1, Relaxed) + 1;
        if failures.is_power_of_two() {
            tracing::warn!(operation,failures,kind=?e.kind(),"audit disk failure");
        }
    }

    fn run(&mut self, mut rx: mpsc::Receiver<AuditEvent>) {
        while let Some(event) = rx.blocking_recv() {
            if let Err(e) = self.append(&event) {
                self.counters.unwritten.fetch_add(1, Relaxed);
                self.file.take();
                self.error("append", e);
            }
        }
        if let Some(file) = self.file.take() {
            if let Err(e) = file.sync_all() {
                self.error("sync", e);
            }
        }
    }

    fn append(&mut self, event: &AuditEvent) -> io::Result<()> {
        let mut line = serde_json::to_vec(event)?;
        line.push(b'\n');
        let file = self.ensure_open()?;
        file.write_all(&line)?;
        // Losing a rotation must not classify the completed write as missing.
        match file.metadata() {
            Ok(m) if m.len() > ROTATE_BYTES => {
                if let Err(e) = file.sync_all() {
                    self.error("sync", e);
                }
                self.file.take();
                if let Err(e) = std::fs::rename(&self.path, self.path.with_extension("log.1")) {
                    self.error("rotate", e);
                } else if let Err(e) = self.ensure_open() {
                    self.error("reopen", e);
                }
            }
            Err(e) => self.error("metadata", e),
            Ok(_) => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::{read_tail, AuditLog};

    fn event(id: u64) -> AuditEvent {
        AuditEvent {
            at_ms: 1000 - id,
            action: id.to_string(),
            kb: None,
            path: None,
            device: None,
            token: None,
            status: 200,
            detail: None,
        }
    }

    #[tokio::test]
    async fn full_queue_wait_is_cancellable_and_shutdown_drains_fifo() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("audit.log");
        let output = path.clone();
        let (release, gate) = std::sync::mpsc::channel();
        let writer = Writer::start(move |rx, stats| {
            gate.recv().unwrap();
            Disk::open(output, stats).run(rx);
        });
        let log = Arc::new(AuditLog {
            recent: Mutex::default(),
            writer,
        });
        for id in 0..CAPACITY {
            log.record(event(id as u64)).await;
        }
        assert_eq!(log.writer.status().queued, CAPACITY);
        let extra = log.record(event(42));
        tokio::select! {
            biased;
            _=extra=>panic!("full writer accepted event"),
            _=tokio::task::yield_now()=>()
        }
        assert_eq!(log.writer.status().cancelled, 1);
        let handle = Arc::clone(&log);
        let shutdown = tokio::spawn(async move { handle.shutdown().await });
        while log.writer.status().running {
            tokio::task::yield_now().await;
        }
        assert!(!shutdown.is_finished());
        release.send(()).unwrap();
        shutdown.await.unwrap().unwrap();
        let disk = read_tail(&path, CAPACITY + 1);
        let recent = log.snapshot();
        assert_eq!(disk.len(), CAPACITY);
        assert_eq!(recent.len(), CAPACITY);
        for (id, (a, b)) in disk.iter().zip(&recent).enumerate() {
            assert_eq!(a.action, id.to_string());
            assert_eq!(a.action, b.action);
            assert_eq!(a.at_ms, 1000);
        }
    }

    #[tokio::test]
    async fn disk_unavailable_preserves_memory_and_reports_unwritten() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("audit.log")).unwrap();
        let log = AuditLog::open(dir.path());
        log.record(event(0)).await;
        log.shutdown().await.unwrap();
        let status = log.writer.status();
        assert_eq!(status.unwritten, 1);
        assert!(status.storage_errors >= 2);
        assert_eq!(log.snapshot().len(), 1);
    }

    #[test]
    fn failed_write_reopens_and_retries_on_next_event() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("audit.log");
        let stats = Arc::new(Counters::default());
        let mut disk = Disk::open(path.clone(), stats.clone());
        disk.file = Some(File::open(&path).unwrap()); // read-only descriptor
        let (tx, rx) = mpsc::channel(2);
        tx.try_send(event(1)).unwrap();
        tx.try_send(event(2)).unwrap();
        drop(tx);
        disk.run(rx);
        assert_eq!(stats.unwritten.load(Relaxed), 1);
        assert_eq!(stats.storage_errors.load(Relaxed), 1);
        assert_eq!(read_tail(&path, 10)[0].action, "2");
    }

    #[test]
    fn rotation_failure_keeps_completed_write_and_recovers() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("audit.log");
        let older = dir.path().join("audit.log.1");
        std::fs::create_dir(&older).unwrap();
        File::create(&path).unwrap().set_len(ROTATE_BYTES).unwrap();
        let stats = Arc::new(Counters::default());
        let mut disk = Disk::open(path.clone(), stats.clone());
        disk.append(&event(1)).unwrap();
        assert_eq!(stats.storage_errors.load(Relaxed), 1);
        assert_eq!(stats.unwritten.load(Relaxed), 0);
        std::fs::remove_dir(&older).unwrap();
        disk.append(&event(2)).unwrap();
        assert!(older.metadata().unwrap().len() > ROTATE_BYTES);
        disk.append(&event(3)).unwrap();
        assert_eq!(read_tail(&path, 10)[0].action, "3");
    }

    #[tokio::test]
    async fn drop_releases_last_sender_and_worker_exits() {
        let (done, finished) = tokio::sync::oneshot::channel();
        let writer = Writer::start(move |mut rx, _| {
            assert_eq!(rx.blocking_recv().unwrap().action, "1");
            assert!(rx.blocking_recv().is_none());
            done.send(()).unwrap();
        });
        writer.reserve().await.unwrap().send(event(1));
        drop(writer);
        tokio::time::timeout(std::time::Duration::from_secs(5), finished)
            .await
            .unwrap()
            .unwrap();
    }
}
