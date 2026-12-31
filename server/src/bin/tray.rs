//! Windows tray launcher (`aiw-kb-tray`).
//!
//! The same server as `aiw-kb-server`, run **in-process** behind a tray icon:
//! no console window, start/stop from the menu, run-at-login via the HKCU Run
//! key, and the first-run credentials shown in a dialog instead of printed to
//! a console nobody is watching. Everything more complicated than that — config
//! editing, tokens, logs — is a menu item away in the `/admin` console, which
//! is why this file stays small.
//!
//! Design and the rejected alternatives:
//! `docs/feature/knowledge-base/kb-server-tray.md`.

#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(any(windows, test))]
#[path = "tray/data_dir.rs"]
mod data_dir;

#[cfg(not(windows))]
fn main() {
    // Compiled on every platform so the ubuntu CI job's `clippy --all-targets`
    // covers the file; useful on none but Windows.
    eprintln!(
        "aiw-kb-tray 只在 Windows 上提供（托盘 + 开机自启）。\n\
         在这个平台上请直接运行 aiw-kb-server，部署方式见 server/DEPLOY.md。"
    );
    std::process::exit(2);
}

#[cfg(windows)]
fn main() {
    app::run();
}

#[cfg(windows)]
mod app {
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use std::path::{Path, PathBuf};

    use super::data_dir::Selection;
    use aiw_kb_server::confedit;
    use aiw_kb_server::config::{self, Config, Source};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use tao::event::{Event, StartCause};
    use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
    use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{TrayIcon, TrayIconBuilder, TrayIconEvent};

    enum UserEvent {
        Pick(Result<Box<Config>, String>),
        Confirm(Result<Box<Change>, String>),
        Changed {
            result: Result<Box<Config>, String>,
            migrate: bool,
            restart: bool,
        },
        Menu(MenuEvent),
        /// Any interaction with the icon itself — used to re-read the Run key
        /// right before the menu shows, so a key deleted elsewhere doesn't
        /// leave a lying checkmark.
        Tray,
        /// The serve task and audit writer have finished.
        /// Carries the generation so a report from an already-replaced run is
        /// recognised as stale and dropped.
        Stopped {
            gen: u64,
            error: Option<String>,
        },
    }

    struct Ui {
        tray: TrayIcon,
        toggle: MenuItem,
        admin: MenuItem,
        status: MenuItem,
        datadir: MenuItem,
        autostart: CheckMenuItem,
        quit: MenuItem,
    }

    enum AfterStop {
        Idle,
        Quit,
        Move(Box<Change>),
    }

    struct Change {
        config: Box<Config>,
        picked: PathBuf,
        selection: Selection,
        migrate: bool,
    }

    struct Running {
        shutdown: Option<tokio::sync::oneshot::Sender<()>>,
        then: AfterStop,
        gen: u64,
        bind: SocketAddr,
    }

    struct App {
        rt: tokio::runtime::Runtime,
        argv: Vec<String>,
        proxy: EventLoopProxy<UserEvent>,
        /// The configuration the current (or last) run was started with. Kept
        /// for the status dialog; reloaded from disk on every start so a
        /// stop/start cycle picks up edits made in the admin console.
        config: Option<Config>,
        running: Option<Running>,
        directory_job: Option<Arc<AtomicBool>>,
        gen: u64,
        ui: Option<Ui>,
        log_guard: Option<tracing_appender::non_blocking::WorkerGuard>,
    }

    pub fn run() {
        // A GUI-subsystem process has no stderr, so a panic would otherwise
        // vanish without a trace.
        std::panic::set_hook(Box::new(|info| {
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Error)
                .set_title("aiw-kb-tray")
                .set_description(format!("aiw-kb-tray 崩溃了：{info}"))
                .show();
        }));

        // The config's default data_dir ("./data") and the exe-dir config file
        // lookup are both only sane relative to the executable — and a Run-key
        // launch starts us in a system directory, not beside the exe. Pin the
        // working directory first so double-click and login-autostart agree on
        // where everything lives.
        if let Some(dir) = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_owned()))
        {
            let _ = std::env::set_current_dir(dir);
        }

        let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
        {
            let proxy = event_loop.create_proxy();
            MenuEvent::set_event_handler(Some(move |e| {
                let _ = proxy.send_event(UserEvent::Menu(e));
            }));
        }
        {
            let proxy = event_loop.create_proxy();
            TrayIconEvent::set_event_handler(Some(move |_e: TrayIconEvent| {
                let _ = proxy.send_event(UserEvent::Tray);
            }));
        }

        let mut app = App {
            rt: tokio::runtime::Runtime::new().expect("tokio runtime"),
            argv: std::env::args().collect(),
            proxy: event_loop.create_proxy(),
            config: None,
            running: None,
            directory_job: None,
            gen: 0,
            ui: None,
            log_guard: None,
        };

        event_loop.run(move |event, _, control_flow| {
            *control_flow = ControlFlow::Wait;
            match event {
                // The tray icon must be created on the event-loop thread once
                // the loop is live — this is the earliest such moment.
                Event::NewEvents(StartCause::Init) => {
                    app.build_tray();
                    app.start();
                }
                Event::UserEvent(ev) => {
                    if app.handle(ev) {
                        *control_flow = ControlFlow::Exit;
                    }
                }
                _ => {}
            }
        });
    }

    impl App {
        fn build_tray(&mut self) {
            let toggle = MenuItem::new("启动服务器", true, None);
            let admin = MenuItem::new("打开管理后台", false, None);
            let status = MenuItem::new("服务器状态…", true, None);
            let datadir = MenuItem::new("数据目录…", true, None);
            let autostart = CheckMenuItem::new("开机自启", true, autostart::enabled(), None);
            let quit = MenuItem::new("退出", true, None);
            let menu = Menu::new();
            menu.append_items(&[
                &toggle,
                &admin,
                &status,
                &PredefinedMenuItem::separator(),
                &datadir,
                &autostart,
                &PredefinedMenuItem::separator(),
                &quit,
            ])
            .expect("assemble tray menu");
            let tray = TrayIconBuilder::new()
                .with_menu(Box::new(menu))
                .with_tooltip("aiw-kb-server · 已停止")
                .with_icon(icon(false))
                .build()
                .expect("create tray icon");
            self.ui = Some(Ui {
                tray,
                toggle,
                admin,
                status,
                datadir,
                autostart,
                quit,
            });
        }

        fn handle_menu(&mut self, e: MenuEvent) -> bool {
            let Some(ui) = &self.ui else { return false };
            if let Some(cancel) = &self.directory_job {
                if e.id() == ui.quit.id() {
                    cancel.store(true, Ordering::Release);
                    self.apply_state();
                    return false;
                }
                if e.id() == ui.toggle.id() || e.id() == ui.datadir.id() {
                    return false;
                }
            }
            if e.id() == ui.toggle.id() {
                if self.running.is_some() {
                    self.stop(AfterStop::Idle);
                } else {
                    self.start();
                }
            } else if e.id() == ui.admin.id() {
                self.open_admin();
            } else if e.id() == ui.status.id() {
                self.show_status();
            } else if e.id() == ui.datadir.id() {
                self.change_data_dir();
            } else if e.id() == ui.autostart.id() {
                // A CheckMenuItem toggles itself before the event
                // arrives; is_checked() is already the desired state.
                let want = ui.autostart.is_checked();
                if let Err(err) = autostart::set(want) {
                    ui.autostart.set_checked(!want);
                    error_dialog("开机自启", &format!("写注册表失败：{err}"));
                }
            } else if e.id() == ui.quit.id() {
                if self.running.is_none() {
                    return true;
                }
                self.stop(AfterStop::Quit);
            }
            false
        }

        /// Returns true when the app should exit.
        fn handle(&mut self, ev: UserEvent) -> bool {
            match ev {
                UserEvent::Menu(e) => {
                    return self.handle_menu(e);
                }
                UserEvent::Pick(result) => {
                    if self.quit_requested() {
                        return self.finish_quit();
                    }
                    match result {
                        Ok(config) => self.pick_directory(config),
                        Err(e) => self.directory_error(&e),
                    }
                }
                UserEvent::Confirm(result) => {
                    if self.quit_requested() {
                        return self.finish_quit();
                    }
                    match result {
                        Ok(change) => self.confirm_directory(change),
                        Err(e) => self.directory_error(&e),
                    }
                }
                UserEvent::Changed {
                    result,
                    migrate,
                    restart,
                } => {
                    let quit = self.quit_requested();
                    self.clear_job();
                    self.finish_move(result, migrate, restart, quit);
                    return quit;
                }
                UserEvent::Tray => {
                    if let Some(ui) = &self.ui {
                        ui.autostart.set_checked(autostart::enabled());
                    }
                }
                UserEvent::Stopped { gen, error } => {
                    if self.running.as_ref().map(|r| r.gen) != Some(gen) {
                        return false;
                    }
                    let run = self.running.take().expect("current generation");
                    self.apply_state();
                    if let Some(error) = error {
                        let quit = self.quit_requested() || matches!(run.then, AfterStop::Quit);
                        if matches!(run.then, AfterStop::Move(_)) {
                            self.clear_job();
                        }
                        error_dialog("服务器已停止", &format!("服务器意外退出：{error}"));
                        return quit;
                    } else if run.shutdown.is_some() {
                        // Admin restart requested process exit.
                        return true;
                    } else {
                        match run.then {
                            AfterStop::Idle => (),
                            AfterStop::Quit => return true,
                            AfterStop::Move(change) => self.move_data(*change, true),
                        }
                    }
                }
            }
            false
        }

        fn start(&mut self) {
            if self.running.is_some() {
                return;
            }
            // Reloaded every time: the admin console edits the file, and a
            // stop/start from the menu must pick the edits up.
            let config = match Config::load(&self.argv) {
                Ok(c) => c,
                Err(e) => {
                    error_dialog("无法读取配置", &e);
                    return;
                }
            };
            self.init_logging(&config);
            let first_run = config.file_created;
            let bind_addr = config.server.bind;
            self.config = Some(config.clone());

            let bound = match self.rt.block_on(aiw_kb_server::bind(config)) {
                Ok(b) => b,
                Err(e) => {
                    // The reason `bind` exists as its own step: this dialog.
                    error_dialog("启动失败", &e);
                    self.apply_state();
                    return;
                }
            };

            self.gen += 1;
            let gen = self.gen;
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            let proxy = self.proxy.clone();
            let done = self.rt.spawn(async move {
                bound
                    .run(async {
                        let _ = rx.await;
                    })
                    .await
            });
            self.rt.spawn(async move {
                let result = done.await.unwrap_or_else(|_| Err("服务器任务中断".into()));
                let _ = proxy.send_event(UserEvent::Stopped {
                    gen,
                    error: result.err(),
                });
            });
            tracing::info!("tray: server started on {bind_addr}");
            self.running = Some(Running {
                shutdown: Some(tx),
                then: AfterStop::Idle,
                gen,
                bind: bind_addr,
            });
            self.apply_state();
            if first_run {
                self.show_credentials();
            }
        }

        // Keep the event loop live while requests and the audit writer drain.
        fn stop(&mut self, then: AfterStop) {
            if let Some(run) = &mut self.running {
                if let Some(tx) = run.shutdown.take() {
                    run.then = then;
                    let _ = tx.send(());
                    self.apply_state();
                }
            }
        }

        fn apply_state(&self) {
            let Some(ui) = &self.ui else { return };
            let running = self.running.as_ref();
            let stopping = running.is_some_and(|r| r.shutdown.is_none());
            let busy = self.directory_job.is_some();
            ui.toggle.set_enabled(!stopping && !busy);
            ui.datadir.set_enabled(!stopping && !busy);
            ui.quit.set_enabled(if busy {
                !self.quit_requested()
            } else {
                !stopping
            });
            ui.toggle.set_text(if self.quit_requested() {
                "正在等待目录操作结束后退出…"
            } else if busy {
                "正在处理数据目录…"
            } else if stopping {
                "正在停止服务器…"
            } else if running.is_some() {
                "停止服务器"
            } else {
                "启动服务器"
            });
            ui.admin.set_enabled(!stopping && running.is_some());
            let _ = ui.tray.set_icon(Some(icon(running.is_some())));
            let tip = match running {
                Some(_) if stopping => "aiw-kb-server · 正在等待请求和活动日志写入完成".to_string(),
                Some(r) => format!("aiw-kb-server · 运行中 · {}", r.bind),
                None => "aiw-kb-server · 已停止".to_string(),
            };
            let _ = ui.tray.set_tooltip(Some(tip));
        }

        fn open_admin(&self) {
            if let Some(r) = &self.running {
                let _ = open::that(admin_url(r.bind));
            }
        }

        fn show_status(&self) {
            let mut lines = Vec::new();
            if self.quit_requested() {
                lines.push("已请求退出，正在等待当前磁盘操作结束。".to_string());
            } else if self.directory_job.is_some() {
                lines.push(
                    "正在处理数据目录。退出会取消尚未提交的复制，目标目录可能留下部分文件。"
                        .to_string(),
                );
            }
            match &self.running {
                Some(r) if r.shutdown.is_none() => lines.push("正在等待请求结束和活动日志写入完成。若长时间没有结束，请检查磁盘和网络连接。强制退出可能丢失未写完的内容。".to_string()),
                Some(r) => {
                    lines.push("状态：运行中".to_string());
                    lines.push(format!("监听地址：{}", r.bind));
                    lines.push(format!("管理后台：{}", admin_url(r.bind)));
                }
                None => lines.push("状态：已停止".to_string()),
            }
            if let Some(c) = &self.config {
                lines.push(format!("数据目录：{}", c.server.data_dir.display()));
                lines.push(format!("配置文件：{}", c.file_path.display()));
                if let Some(err) = &c.file_error {
                    lines.push(format!("⚠ 配置文件解析失败，正运行在默认值上：{err}"));
                }
                if c.server.allow_anonymous {
                    lines.push("⚠ allow_anonymous 已开启——同步 API 不需要 token".to_string());
                }
            }
            lines.push(format!("版本：{}", env!("CARGO_PKG_VERSION")));
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Info)
                .set_title("服务器状态")
                .set_description(lines.join("\n"))
                .show();
        }

        /// Move the data directory: pick a folder, optionally copy the current
        /// data over, write `server.data_dir` back through `confedit` (the same
        /// comment-preserving writer the admin console uses), restart.
        ///
        /// Every question is asked *before* the server stops, so a 取消 at any
        /// point leaves a running server running. The copy never deletes the
        /// old directory — a migration that ends with "and then it removed the
        /// only copy" is not a migration anyone asked for.
        fn quit_requested(&self) -> bool {
            self.directory_job
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
        }

        fn clear_job(&mut self) {
            self.directory_job = None;
            self.apply_state();
        }

        fn finish_quit(&mut self) -> bool {
            self.clear_job();
            if self.running.is_none() {
                return true;
            }
            self.stop(AfterStop::Quit);
            false
        }

        fn directory_error(&mut self, error: &str) {
            self.clear_job();
            error_dialog("数据目录", error);
        }

        fn disk_task<T: Send + 'static>(
            &self,
            job: impl FnOnce() -> Result<T, String> + Send + 'static,
            done: impl FnOnce(Result<T, String>) -> UserEvent + Send + 'static,
        ) {
            let proxy = self.proxy.clone();
            let work = self.rt.spawn_blocking(job);
            self.rt.spawn(async move {
                let result = work.await.unwrap_or_else(|_| {
                    Err("目录操作异常中断，请检查配置文件和目标目录。".to_string())
                });
                let _ = proxy.send_event(done(result));
            });
        }

        fn change_data_dir(&mut self) {
            if self.directory_job.is_some()
                || self
                    .running
                    .as_ref()
                    .is_some_and(|run| run.shutdown.is_none())
            {
                return;
            }
            self.directory_job = Some(Arc::new(AtomicBool::new(false)));
            self.apply_state();
            let argv = self.argv.clone();
            self.disk_task(
                move || {
                    let config = Config::load(&argv)?;
                    if let Some(err) = &config.file_error {
                        return Err(format!(
                            "配置文件解析失败，先修好它再改数据目录（管理后台或手工编辑）：\n{err}"
                        ));
                    }
                    if config.source_of("server.data_dir") == Source::Env {
                        return Err(
                            "数据目录由环境变量 AIW_KB_DATA_DIR 指定。请先移除或修改该变量。"
                                .into(),
                        );
                    }
                    Ok(Box::new(config))
                },
                UserEvent::Pick,
            );
        }

        fn pick_directory(&mut self, config: Box<Config>) {
            if self.running.is_some()
                && self
                    .config
                    .as_ref()
                    .is_some_and(|live| !same_path(&live.server.data_dir, &config.server.data_dir))
            {
                self.directory_error(
                    "配置文件中的数据目录与运行中的目录不同，请先重启服务器再操作。",
                );
                return;
            }
            let current = absolute(&config.server.data_dir);
            let Some(picked) = rfd::FileDialog::new()
                .set_title("选择新的数据目录")
                .set_directory(&current)
                .pick_folder()
            else {
                self.clear_job();
                return;
            };
            if same_path(&picked, &current) {
                self.directory_error("已经是这个目录了。");
                return;
            }
            self.disk_task(
                move || {
                    let selection =
                        Selection::inspect(&current, &picked).map_err(|e| e.to_string())?;
                    Ok(Box::new(Change {
                        config,
                        picked,
                        selection,
                        migrate: false,
                    }))
                },
                UserEvent::Confirm,
            );
        }

        fn confirm_directory(&mut self, mut change: Box<Change>) {
            let picked = &change.picked;
            let current = absolute(&change.config.server.data_dir);
            let old_has_data = change.selection.old_has_data;
            let target_clean = change.selection.target_clean;
            let migrate = if old_has_data && target_clean {
                let result = rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Warning)
                    .set_title("数据目录")
                    .set_description(format!(
                        "把数据目录改为：\n{}\n\n现有数据在：\n{}\n\n\
                         「搬运并切换」：复制现有数据到新目录再切换，原目录保留，\
                         确认无误后可自行删除。\n\
                         「只切换」：直接指向新目录，原数据留在原处（服务器将看不到它们）。",
                        picked.display(),
                        current.display(),
                    ))
                    .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
                        "搬运并切换".to_string(),
                        "只切换".to_string(),
                        "取消".to_string(),
                    ))
                    .show();
                match result {
                    rfd::MessageDialogResult::Custom(ref s) if s == "搬运并切换" => true,
                    rfd::MessageDialogResult::Yes => true,
                    rfd::MessageDialogResult::Custom(ref s) if s == "只切换" => false,
                    rfd::MessageDialogResult::No => false,
                    _ => {
                        self.clear_job();
                        return;
                    }
                }
            } else {
                let note = if old_has_data {
                    // A non-empty target is not a copy destination: merging two
                    // data trees silently is how entries get half-overwritten.
                    "目标目录已有内容，不做搬运——现有数据留在原处。"
                } else {
                    "当前数据目录是空的，直接切换。"
                };
                let result = rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Info)
                    .set_title("数据目录")
                    .set_description(format!("把数据目录改为：\n{}\n\n{note}", picked.display()))
                    .set_buttons(rfd::MessageButtons::OkCancelCustom(
                        "切换".to_string(),
                        "取消".to_string(),
                    ))
                    .show();
                let ok = matches!(result, rfd::MessageDialogResult::Ok)
                    || matches!(result, rfd::MessageDialogResult::Custom(ref s) if s == "切换");
                if !ok {
                    self.clear_job();
                    return;
                }
                false
            };

            change.migrate = migrate;
            if self.running.is_some() {
                self.stop(AfterStop::Move(change));
            } else {
                self.move_data(*change, false);
            }
        }

        fn move_data(&self, change: Change, restart: bool) {
            let Change {
                config,
                picked,
                selection,
                migrate,
            } = change;
            let cancel = self
                .directory_job
                .as_ref()
                .expect("directory action")
                .clone();
            self.disk_task(
                move || {
                    let current = absolute(&config.server.data_dir);
                    selection
                        .prepare(&current, &picked, migrate, &cancel)
                        .map_err(|e| {
                            format!("未切换目录：{e}\n原目录保留，目标目录可能有部分副本。")
                        })?;
                    let path = picked
                        .to_str()
                        .ok_or("目录名无法保存到配置文件")?
                        .replace('\\', "/");
                    confedit::switch_data_dir(*config, path).map(Box::new)
                },
                move |result| UserEvent::Changed {
                    result,
                    migrate,
                    restart,
                },
            );
        }

        fn finish_move(
            &mut self,
            result: Result<Box<Config>, String>,
            migrate: bool,
            restart: bool,
            quit: bool,
        ) {
            let changed = result.is_ok();
            match result {
                Ok(next) => self.config = Some(*next),
                Err(e) => error_dialog("数据目录", &e),
            }
            if restart && !quit {
                self.start();
            }
            if !changed || quit {
                return;
            }
            let Some(config) = &self.config else {
                return;
            };
            rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Info)
                .set_title("数据目录")
                .set_description(format!(
                    "数据目录已改为：\n{}\n\n{}日志文件（tray.log）在下次启动 aiw-kb-tray 后跟过去。",
                    config.server.data_dir.display(),
                    if migrate { "数据已复制，原目录保留。\n" } else { "" },
                ))
                .show();
        }

        /// The tray-side twin of `main.rs`'s `announce_new_config`: the one
        /// moment the generated password exists anywhere a person can read it,
        /// shown where a tray user actually looks.
        fn show_credentials(&self) {
            let Some(config) = &self.config else { return };
            let username = config
                .admin
                .as_ref()
                .map(|a| a.username.as_str())
                .unwrap_or("admin");
            let password = config
                .admin
                .as_ref()
                .map(|a| a.password.as_str())
                .unwrap_or("(未生成)");
            let token = config
                .tokens
                .first()
                .map(|t| t.value.as_str())
                .unwrap_or("(未生成)");
            let text = format!(
                "已生成配置文件：{}\n\n\
                 管理后台   {}\n\
                 用户名     {username}\n\
                 密码       {password}\n\n\
                 app 里填的同步 token：\n{token}\n\n\
                 这些值也躺在配置文件里，随时可以改（管理后台里就能改）。",
                config.file_path.display(),
                admin_url(config.server.bind),
            );
            let result = rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Info)
                .set_title("aiw-kb-server 已就绪")
                .set_description(text)
                .set_buttons(rfd::MessageButtons::OkCancelCustom(
                    "打开管理后台".to_string(),
                    "知道了".to_string(),
                ))
                .show();
            let open_it = matches!(result, rfd::MessageDialogResult::Ok)
                || matches!(result, rfd::MessageDialogResult::Custom(ref s) if s == "打开管理后台");
            if open_it {
                self.open_admin();
            }
        }

        /// Once, on the first successful config load: a GUI-subsystem process
        /// has no stderr, so tracing goes to `<data_dir>/tray.log` instead.
        fn init_logging(&mut self, config: &Config) {
            if self.log_guard.is_some() {
                return;
            }
            let dir = &config.server.data_dir;
            let _ = std::fs::create_dir_all(dir);
            let appender = tracing_appender::rolling::never(dir, "tray.log");
            let (writer, guard) = tracing_appender::non_blocking(appender);
            let filter = tracing_subscriber::EnvFilter::try_new(&config.server.log)
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(config::DEFAULT_LOG));
            if tracing_subscriber::fmt()
                .with_env_filter(filter)
                .with_writer(writer)
                .with_ansi(false)
                .try_init()
                .is_ok()
            {
                self.log_guard = Some(guard);
            }
        }
    }

    /// Resolve a possibly-relative path against the working directory — which
    /// `run()` pinned to the exe's directory, so "./data" means the same thing
    /// here as it does to the server.
    fn absolute(p: &Path) -> PathBuf {
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(p))
                .unwrap_or_else(|_| p.to_path_buf())
        }
    }

    /// "Is this the directory we already use" — for a no-op guard, not for
    /// security, so a lossy case-insensitive compare of the absolute forms is
    /// the right amount of effort on a case-insensitive filesystem.
    fn same_path(a: &Path, b: &Path) -> bool {
        let norm = |p: &Path| {
            absolute(p)
                .to_string_lossy()
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_lowercase()
        };
        norm(a) == norm(b)
    }

    /// The address a browser should open — an unspecified bind (0.0.0.0)
    /// listens everywhere but is not itself somewhere to navigate to.
    fn admin_url(addr: SocketAddr) -> String {
        let shown = if addr.ip().is_unspecified() {
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), addr.port())
        } else {
            addr
        };
        format!("http://{shown}/admin")
    }

    fn error_dialog(title: &str, message: &str) {
        rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title(title)
            .set_description(message.to_string())
            .show();
    }

    /// The two tray glyphs live in the exe's own resources: `build.rs` embeds
    /// `icons/tray-running.ico` as id 2 and `icons/tray-stopped.ico` as id 3
    /// (id 1 is the exe icon Explorer shows), each with frames from 16 to
    /// 64 px. Asking for the shell's small-icon size picks the frame drawn for
    /// this DPI instead of letting the shell scale whatever it was handed.
    /// State lives in the glyph (solid diamond = running, hollow = stopped),
    /// not in a badge; the design is in `icons/build.py`.
    fn icon(running: bool) -> tray_icon::Icon {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXSMICON, SM_CYSMICON,
        };
        let (w, h) = unsafe { (GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)) };
        let size = (w > 0 && h > 0).then_some((w as u32, h as u32));
        tray_icon::Icon::from_resource(if running { 2 } else { 3 }, size).unwrap_or_else(|e| {
            // Only reachable from a build that had no resource compiler (the
            // build script warns about it): a flat sienna square keeps the
            // tray usable rather than taking the server down with it.
            tracing::warn!("tray icon resource missing ({e}); using a placeholder");
            let alpha = if running { 255 } else { 96 };
            let px = [201, 122, 71, alpha];
            tray_icon::Icon::from_rgba(px.repeat(16 * 16), 16, 16).expect("placeholder icon")
        })
    }

    /// Run-at-login via the per-user Run key: no elevation, follows the user's
    /// login, deleting the value is the whole uninstall story. A stored command
    /// that doesn't match the current exe path counts as *disabled*, so a moved
    /// binary shows unchecked and re-checking repairs the path.
    mod autostart {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE};
        use winreg::RegKey;

        const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE: &str = "aiw-kb-tray";

        fn command() -> Option<String> {
            let exe = std::env::current_exe().ok()?;
            Some(format!("\"{}\"", exe.display()))
        }

        pub fn enabled() -> bool {
            let Some(cmd) = command() else { return false };
            RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(RUN_KEY, KEY_QUERY_VALUE)
                .and_then(|k| k.get_value::<String, _>(VALUE))
                .map(|v| v == cmd)
                .unwrap_or(false)
        }

        pub fn set(on: bool) -> std::io::Result<()> {
            let key = RegKey::predef(HKEY_CURRENT_USER)
                .open_subkey_with_flags(RUN_KEY, KEY_QUERY_VALUE | KEY_SET_VALUE)?;
            if on {
                let cmd = command()
                    .ok_or_else(|| std::io::Error::other("could not resolve the exe path"))?;
                key.set_value(VALUE, &cmd)
            } else {
                match key.delete_value(VALUE) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    other => other,
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn same_path_ignores_case_and_separators() {
            assert!(same_path(
                Path::new("C:\\Data\\KB"),
                Path::new("c:/data/kb/")
            ));
            assert!(!same_path(Path::new("C:\\Data\\KB"), Path::new("C:\\Data")));
        }

        #[test]
        fn admin_url_replaces_unspecified_bind_with_loopback() {
            assert_eq!(
                admin_url("0.0.0.0:8787".parse().unwrap()),
                "http://127.0.0.1:8787/admin"
            );
            assert_eq!(
                admin_url("192.168.1.5:9000".parse().unwrap()),
                "http://192.168.1.5:9000/admin"
            );
        }
    }
}
