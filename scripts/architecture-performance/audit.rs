// Appended to the isolated routes module by audit.mjs.
static DELAY_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn audit_delay() {
    let ms = DELAY_MS.load(std::sync::atomic::Ordering::Relaxed);
    if ms > 0 {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn b3_probe() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};
    for delay in [0u64, 5] {
        DELAY_MS.store(delay, Ordering::Relaxed);
        let each = if delay == 0 { 200 } else { 10 };
        for round in 0..=if delay == 0 { 6 } else { 3 } {
            for queued in [round % 2 == 1, round % 2 == 0] {
                let tmp = tempfile::tempdir().unwrap();
                let idle = tempfile::tempdir().unwrap();
                let cfg = Config::edited(
                    tmp.path().join("fixture.toml"),
                    crate::config::PathOrigin::Cli,
                    "[server]\nbind='127.0.0.1:0'\nallow_anonymous=true\n",
                )
                .unwrap();
                let store = Store::new(tmp.path().to_owned()).unwrap();
                let kb = store.create_kb("sample", None).unwrap().meta.id;
                store
                    .put_entry(
                        &kb,
                        "characters",
                        "alice",
                        EntryWrite {
                            hash: &"a".repeat(64),
                            bytes: &[123; 4096],
                            precondition: Precondition::Absent,
                            device: None,
                        },
                    )
                    .unwrap();
                let state = Arc::new(AppState {
                    store,
                    config: RwLock::new(cfg),
                    audit: AuditLog::open(if queued { tmp.path() } else { idle.path() }),
                    baseline: (!queued).then(|| crate::baseline::AuditLog::open(tmp.path())),
                    sessions: SessionStore::default(),
                    started_at_ms: 0,
                    restart: tokio::sync::watch::channel(false).0,
                });
                let finished = Arc::new(AtomicBool::new(false));
                let stop = Arc::clone(&finished);
                let (ready, started) = tokio::sync::oneshot::channel();
                let heartbeat = tokio::spawn(async move {
                    let mut max = 0;
                    ready.send(()).unwrap();
                    while !stop.load(Ordering::Relaxed) {
                        let t = Instant::now();
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        max = max.max(t.elapsed().as_micros());
                    }
                    max
                });
                started.await.unwrap();
                let start = Instant::now();
                let mut tasks = vec![];
                for _ in 0..16 {
                    let state = Arc::clone(&state);
                    let kb = kb.clone();
                    tasks.push(tokio::spawn(async move {
                        let mut timings = vec![];
                        for _ in 0..each {
                            let before = Instant::now();
                            let response = get_entry(
                                State(state.clone()),
                                Extension(TokenPrefix(None)),
                                HeaderMap::new(),
                                Path((kb.clone(), "characters".into(), "alice".into())),
                            )
                            .await
                            .ok()
                            .unwrap();
                            assert_eq!(response.status(), 200);
                            timings.push(before.elapsed().as_micros());
                        }
                        timings
                    }));
                }
                let mut latency = vec![];
                for task in tasks {
                    latency.extend(task.await.unwrap());
                }
                let elapsed = start.elapsed();
                let status = serde_json::to_value(state.audit.writer_status()).unwrap();
                state.audit.shutdown().await.unwrap();
                let drained = start.elapsed();
                finished.store(true, Ordering::Relaxed);
                let beat = heartbeat.await.unwrap();
                let count = match &state.baseline {
                    Some(old) => old.snapshot().len(),
                    None => state.audit.snapshot().len(),
                };
                assert_eq!(count, 16 * each);
                let lines = std::fs::read_to_string(tmp.path().join("audit.log")).unwrap();
                assert_eq!(lines.lines().count(), 16 * each);
                for line in lines.lines() {
                    let event: crate::audit::AuditEvent = serde_json::from_str(line).unwrap();
                    assert_eq!(event.status, 200);
                }
                let n = (16 * each) as f64;
                println!(
                    "{}",
                    serde_json::json!({
                        "round":round,"queued":queued,"delay":delay,"latency":latency,
                        "rps":(n/elapsed.as_secs_f64()) as u64,
                        "drainedRps":(n/drained.as_secs_f64()) as u64,
                        "maxBeat":beat,"backlog":status["queued"]
                    })
                );
            }
        }
    }
}
