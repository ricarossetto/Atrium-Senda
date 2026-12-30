//! Camada de biblioteca do ATRIUM Senda desktop (Tauri 2).
//! Sobe o servidor local (Node empacotado), espera `/api/health` e abre a janela.
//! Se o servidor não responder em até 20 segundos ou for encerrado na abertura, a
//! janela mostra a tela local de erro (`www/index.html`) com o motivo, o caminho
//! completo do `server.log` e o botão "Tentar de novo" — nunca fecha calada.

mod navigation;
mod process_guard;
mod startup;

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};

use startup::{Attempt, Decision, Failure, RetryBudget, ServerRecord, StartupStatus};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Estado da abertura e do servidor Node desta sessão.
struct ShellState {
    child: Option<Child>,
    status: StartupStatus,
    /// Cada abertura (inclusive "Tentar de novo") ganha uma geração nova; threads
    /// de aberturas antigas param ao perceber a troca.
    generation: u64,
    busy: bool,
}

/// Estado gerenciado pelo Tauri.
struct Shell {
    state: Mutex<ShellState>,
    /// Porta do servidor pronto (0 enquanto não houver), lida pela regra de navegação.
    active_port: Arc<AtomicU16>,
    /// Windows: todo servidor entra neste Job Object com KILL_ON_JOB_CLOSE. O handle
    /// vive até o fim do processo do shell; se o shell morrer à força, o Windows
    /// fecha o handle e encerra o Node (e o coletor/Chromium) junto.
    #[cfg(windows)]
    job: Result<process_guard::JobObject, String>,
}

impl Shell {
    fn new(active_port: Arc<AtomicU16>) -> Self {
        Self {
            state: Mutex::new(ShellState {
                child: None,
                status: StartupStatus::starting(log_path_text(), 0),
                generation: 0,
                busy: false,
            }),
            active_port,
            #[cfg(windows)]
            job: process_guard::JobObject::kill_on_close(),
        }
    }
}

fn non_empty_env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn config_root() -> Result<PathBuf, String> {
    // Uma raiz por sistema, sempre no diretório de dados do usuário:
    //   Windows  %APPDATA%\ATRIUM
    //   macOS    ~/Library/Application Support/ATRIUM
    //   Linux    $XDG_DATA_HOME/atrium (somente absoluto) ou ~/.local/share/atrium
    // Nunca recorre a diretórios temporários voláteis (/tmp).
    #[cfg(windows)]
    {
        return non_empty_env_path("APPDATA")
            .map(|dir| dir.join("ATRIUM"))
            .ok_or_else(|| {
                "Não foi possível localizar a pasta de dados do ATRIUM: variável de ambiente APPDATA ausente ou vazia."
                    .to_string()
            });
    }
    #[cfg(target_os = "macos")]
    {
        return non_empty_env_path("HOME")
            .map(|dir| dir.join("Library").join("Application Support").join("ATRIUM"))
            .ok_or_else(|| {
                "Não foi possível localizar a pasta de dados do ATRIUM: variável de ambiente HOME ausente ou vazia."
                    .to_string()
            });
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = non_empty_env_path("XDG_DATA_HOME").filter(|path| path.is_absolute()) {
            return Ok(xdg.join("atrium"));
        }
        return non_empty_env_path("HOME")
            .map(|home| home.join(".local").join("share").join("atrium"))
            .ok_or_else(|| {
                "Não foi possível localizar a pasta de dados do ATRIUM: defina XDG_DATA_HOME (caminho absoluto) ou HOME."
                    .to_string()
            });
    }
}

fn logs_dir() -> Result<PathBuf, String> {
    Ok(config_root()?.join("logs"))
}

fn data_dir() -> Result<PathBuf, String> {
    Ok(config_root()?.join("data"))
}

/// Cria a pasta se faltar e a deixa acessível só ao usuário (0700). No Windows, a
/// pasta herda as permissões de `%APPDATA%`, já restritas ao usuário.
fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(dir)
        .map_err(|e| format!("Não foi possível criar a pasta {}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Não foi possível restringir o acesso à pasta {}: {e}", dir.display()))?;
    }
    Ok(())
}

/// Raiz, dados e registros do ATRIUM. A raiz vem primeiro: ela protege o restante.
fn ensure_private_dirs() -> Result<(), String> {
    for dir in [config_root()?, data_dir()?, logs_dir()?] {
        ensure_private_dir(&dir)?;
    }
    Ok(())
}

fn find_free_port() -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    drop(listener);
    Some(port)
}

const OUTPUT_TAIL_LINES: usize = 40;
type OutputTail = Arc<Mutex<VecDeque<String>>>;

fn server_log_path() -> Result<PathBuf, String> {
    Ok(logs_dir()?.join("server.log"))
}

fn server_record_path() -> Result<PathBuf, String> {
    Ok(config_root()?.join("server.pid"))
}

const SERVER_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

fn rotate_log_if_oversized(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() >= SERVER_LOG_MAX_BYTES {
            let rotated = path.with_extension("log.1");
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(path, &rotated);
        }
    }
}

fn try_open_log() -> Option<fs::File> {
    let root = config_root().ok()?;
    let logs = logs_dir().ok()?;
    let _ = ensure_private_dir(&root);
    let _ = ensure_private_dir(&logs);
    let path = logs.join("server.log");
    rotate_log_if_oversized(&path);
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(&path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    Some(file)
}

/// Abre o `server.log` com novas tentativas curtas (arquivo preso por antivírus
/// ou por outro processo no Windows).
fn open_log_with_retry() -> Option<fs::File> {
    for attempt in 0..5u64 {
        if let Some(file) = try_open_log() {
            return Some(file);
        }
        thread::sleep(Duration::from_millis(50 * (attempt + 1)));
    }
    None
}

/// Registra uma linha do shell no `server.log`, com data e hora (UTC).
fn shell_log(message: &str) {
    if let Some(mut file) = open_log_with_retry() {
        let _ = writeln!(file, "[shell] {} {}", startup::now_utc_timestamp(), message);
        let _ = file.flush();
    }
}

/// Verificação mínima de /api/health sem depender de cliente HTTP.
/// Confere status 200 e identidade `"service":"atrium-api"` para não navegar
/// para outro serviço local que tenha ocupado a porta na corrida pós-bind.
fn http_health_ok(port: u16) -> bool {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let request = b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(request).is_err() {
        return false;
    }
    let mut response = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while response.len() < 4096 {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => response.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&response);
    let status_ok = text.starts_with("HTTP/1.0 200") || text.starts_with("HTTP/1.1 200");
    let identity_ok = text.contains("\"service\":\"atrium-api\"") || text.contains("\"service\": \"atrium-api\"");
    status_ok && identity_ok
}

/// Copia a saída do servidor para o `server.log` e guarda as últimas linhas para
/// a tela de erro. A leitura nunca para por falta de arquivo: pipe cheio travaria
/// o servidor.
fn drain_to_log<R: Read + Send + 'static>(reader: R, label: &'static str, tail: OutputTail) {
    thread::spawn(move || {
        let mut file = open_log_with_retry();
        let mut reader = BufReader::new(reader);
        let mut raw = Vec::new();
        loop {
            raw.clear();
            match reader.read_until(b'\n', &mut raw) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let text = String::from_utf8_lossy(&raw);
            let line = text.trim_end_matches(['\r', '\n']);
            if file.is_none() {
                file = try_open_log();
            }
            if let Some(file) = file.as_mut() {
                let _ = writeln!(file, "[{label}] {line}");
                let _ = file.flush();
            }
            if let Ok(mut tail) = tail.lock() {
                if tail.len() >= OUTPUT_TAIL_LINES {
                    tail.pop_front();
                }
                tail.push_back(format!("[{label}] {line}"));
            }
        }
    });
}

struct BundledServer {
    node: PathBuf,
    app_dir: PathBuf,
    server: PathBuf,
}

fn bundled_server(app: &tauri::AppHandle) -> Result<BundledServer, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Diretório de recursos indisponível: {e}"))?;
    let node_bin = if cfg!(windows) { "node.exe" } else { "node" };
    let node = resource_dir.join("node").join(node_bin);
    let app_dir = resource_dir.join("app");
    let server = app_dir.join("server.mjs");
    if !node.exists() {
        return Err(format!("Node empacotado não encontrado em {}", node.display()));
    }
    if !server.exists() {
        return Err(format!("Servidor empacotado não encontrado em {}", server.display()));
    }
    Ok(BundledServer { node, app_dir, server })
}

fn spawn_server(paths: &BundledServer, port: u16, tail: OutputTail) -> Result<Child, String> {
    ensure_private_dirs()?;

    let mut command = Command::new(&paths.node);
    command
        .arg(&paths.server)
        .current_dir(&paths.app_dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("ATRIUM_DATA_DIR", data_dir()?)
        .env("ATRIUM_ENV_FILE", config_root()?.join(".env"))
        // O servidor lê primeiro os nomes legados: um valor herdado do sistema
        // levaria os dados para outra pasta.
        .env_remove("JURISFLOW_DATA_DIR")
        .env_remove("KELLER_DATA_DIR")
        .env("KELLER_SKIP_COLLECTOR_ENV", "true")
        .env("COOKIE_SECURE", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    // No Unix, o servidor inicia o próprio grupo de processos; assim o
    // encerramento atinge também coletor e Chromium, como o taskkill /T no Windows.
    #[cfg(unix)]
    command.process_group(0);

    ensure_runtime_env()?
        .iter()
        .for_each(|(key, value)| { command.env(key, value); });
    let mut child = command
        .spawn()
        .map_err(|e| format!("Não foi possível iniciar o servidor local: {e}"))?;
    if let Some(stdout) = child.stdout.take() {
        drain_to_log(stdout, "out", tail.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        drain_to_log(stderr, "err", tail);
    }
    Ok(child)
}

fn lock_state(app: &tauri::AppHandle) -> MutexGuard<'_, ShellState> {
    let shell = app.state::<Shell>().inner();
    shell.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn log_path_text() -> String {
    server_log_path()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|_| "server.log".to_string())
}

/// Associa o servidor ao Job Object (Windows). Falha não impede o uso, mas fica no log.
fn attach_to_job(app: &tauri::AppHandle, child: &Child) {
    #[cfg(windows)]
    {
        match &app.state::<Shell>().inner().job {
            Ok(job) => {
                if let Err(error) = job.assign(child) {
                    shell_log(&format!("Aviso: o servidor não entrou no Job Object ({error})."));
                }
            }
            Err(error) => shell_log(&format!("Aviso: Job Object indisponível ({error}).")),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (app, child);
    }
}

/// Encerra um servidor órfão registrado em `server.pid` por uma abertura anterior,
/// somente se o processo for de fato o Node empacotado desta instalação.
fn cleanup_recorded_orphan(node: &Path) {
    let Ok(path) = server_record_path() else {
        return;
    };
    let Some(record) = fs::read_to_string(&path).ok().and_then(|text| ServerRecord::parse(&text)) else {
        return;
    };
    if process_guard::is_bundled_node(record.pid, node) {
        shell_log(&format!(
            "Servidor de uma abertura anterior ainda em execução (processo {}, porta {}); encerrando antes de abrir um novo.",
            record.pid, record.port
        ));
        process_guard::terminate_tree(record.pid);
        if !process_guard::wait_until_gone(record.pid, Duration::from_secs(5)) {
            shell_log(&format!("Aviso: o processo {} não encerrou em 5 segundos.", record.pid));
        }
    }
    let _ = fs::remove_file(&path);
}

/// Inicia uma abertura em segundo plano. Devolve o estado inicial.
fn start_boot(app: &tauri::AppHandle) -> StartupStatus {
    let mut guard = lock_state(app);
    if guard.busy {
        return guard.status.clone();
    }
    guard.busy = true;
    guard.generation += 1;
    let generation = guard.generation;
    guard.status = StartupStatus::starting(log_path_text(), generation as u32);
    let previous = guard.child.take();
    let status = guard.status.clone();
    drop(guard);
    app.state::<Shell>().active_port.store(0, Ordering::SeqCst);

    let app = app.clone();
    thread::spawn(move || {
        if let Some(mut child) = previous {
            shell_log(&format!("Encerrando o servidor da tentativa anterior (processo {}).", child.id()));
            process_guard::terminate_child(&mut child);
            if let Ok(path) = server_record_path() {
                let _ = fs::remove_file(path);
            }
        }
        run_boot(&app, generation);
    });
    status
}

fn run_boot(app: &tauri::AppHandle, generation: u64) {
    let started = Instant::now();
    shell_log(&format!(
        "Abertura do ATRIUM {} (tentativa {generation}).",
        app.package_info().version
    ));
    let paths = match bundled_server(app) {
        Ok(paths) => paths,
        Err(message) => return finish_failed(app, generation, Failure::Spawn(message)),
    };
    cleanup_recorded_orphan(&paths.node);

    let deadline = Instant::now() + startup::STARTUP_TIMEOUT;
    let mut budget = RetryBudget::default();
    loop {
        let Some(port) = find_free_port() else {
            return finish_failed(app, generation, Failure::NoPort);
        };
        let tail: OutputTail = Arc::default();
        let child = match spawn_server(&paths, port, tail.clone()) {
            Ok(child) => child,
            Err(message) => return finish_failed(app, generation, Failure::Spawn(message)),
        };
        let pid = child.id();
        attach_to_job(app, &child);
        if let Ok(path) = server_record_path() {
            let _ = fs::write(path, ServerRecord { pid, port }.to_text());
        }
        shell_log(&format!("Servidor local iniciado (processo {pid}, porta {port})."));
        {
            let mut guard = lock_state(app);
            if guard.generation != generation {
                drop(guard);
                let mut child = child;
                process_guard::terminate_child(&mut child);
                return;
            }
            guard.child = Some(child);
        }

        let Some(attempt) = wait_for_attempt(app, generation, port, deadline, &tail) else {
            return;
        };
        let decision = startup::decide(&attempt, &mut budget, |holder| {
            process_guard::is_bundled_node(holder, &paths.node)
        });
        match decision {
            Decision::Ready => {
                shell_log(&format!(
                    "Servidor local pronto em {:.1} s (porta {port}).",
                    started.elapsed().as_secs_f32()
                ));
                return finish_ready(app, generation, port);
            }
            Decision::RetryWithNewPort => {
                shell_log(&format!("A porta {port} foi ocupada antes do servidor abrir; tentando outra porta."));
            }
            Decision::TerminateOrphanAndRetry(orphan) => {
                shell_log(&format!(
                    "Um servidor anterior do ATRIUM (processo {orphan}) ainda segura os dados; encerrando esse processo e abrindo um servidor limpo."
                ));
                process_guard::terminate_tree(orphan);
                if !process_guard::wait_until_gone(orphan, Duration::from_secs(5)) {
                    return finish_failed(app, generation, Failure::LockHeld { pid: orphan });
                }
            }
            Decision::Fail(failure) => {
                let keep_watching = failure == Failure::Timeout;
                finish_failed(app, generation, failure);
                if keep_watching {
                    watch_late_ready(app, generation, port);
                }
                return;
            }
        }
    }
}

fn snapshot(tail: &OutputTail) -> Vec<String> {
    tail.lock().map(|lines| lines.iter().cloned().collect()).unwrap_or_default()
}

/// Espera o servidor desta tentativa: pronto, encerrado ou fora do prazo.
/// `None` quando outra abertura assumiu (geração trocada).
fn wait_for_attempt(
    app: &tauri::AppHandle,
    generation: u64,
    port: u16,
    deadline: Instant,
    tail: &OutputTail,
) -> Option<Attempt> {
    loop {
        {
            let mut guard = lock_state(app);
            if guard.generation != generation {
                return None;
            }
            let exited = guard.child.as_mut().and_then(|child| child.try_wait().ok().flatten());
            if let Some(status) = exited {
                guard.child = None;
                drop(guard);
                if let Ok(path) = server_record_path() {
                    let _ = fs::remove_file(path);
                }
                // Dá tempo para os drenos gravarem as últimas linhas do processo.
                thread::sleep(Duration::from_millis(250));
                return Some(Attempt::Exited { code: status.code(), output_tail: snapshot(tail) });
            }
        }
        if http_health_ok(port) {
            return Some(Attempt::Ready);
        }
        if Instant::now() >= deadline {
            return Some(Attempt::TimedOut);
        }
        thread::sleep(Duration::from_millis(200));
    }
}

fn finish_ready(app: &tauri::AppHandle, generation: u64, port: u16) {
    {
        let mut guard = lock_state(app);
        if guard.generation != generation {
            return;
        }
        guard.status = StartupStatus::ready(log_path_text(), generation as u32);
        guard.busy = false;
        // Antes de navegar: a regra de navegação só aceita a porta já registrada.
        app.state::<Shell>().active_port.store(port, Ordering::SeqCst);
    }
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(url) = tauri::Url::parse(&format!("http://127.0.0.1:{port}/")) {
            let _ = window.navigate(url);
        }
    }
}

fn finish_failed(app: &tauri::AppHandle, generation: u64, failure: Failure) {
    let reason = failure.reason();
    {
        let mut guard = lock_state(app);
        if guard.generation != generation {
            return;
        }
        guard.status = StartupStatus::failed(&failure, log_path_text(), generation as u32);
        guard.busy = false;
    }
    shell_log(&format!("Falha na abertura: {reason}"));
    if let Ok(logs) = logs_dir() {
        let _ = ensure_private_dir(&logs);
        let _ = fs::write(
            logs.join("startup-error.log"),
            format!("{} {reason}\nRegistro completo: {}\n", startup::now_utc_timestamp(), log_path_text()),
        );
    }
}

/// Depois do prazo, se o servidor seguir vivo, a janela ainda abre sozinha quando
/// ele ficar pronto; se ele cair, o motivo da tela de erro é atualizado.
fn watch_late_ready(app: &tauri::AppHandle, generation: u64, port: u16) {
    let start = Instant::now();
    while start.elapsed() < startup::LATE_READY_WINDOW {
        thread::sleep(Duration::from_millis(500));
        {
            let mut guard = lock_state(app);
            if guard.generation != generation || guard.busy {
                return;
            }
            let exited = guard.child.as_mut().and_then(|child| child.try_wait().ok().flatten());
            match (exited, guard.child.is_some()) {
                (Some(status), _) => {
                    guard.child = None;
                    let failure = Failure::Exited { code: status.code(), detail: None };
                    guard.status = StartupStatus::failed(&failure, log_path_text(), generation as u32);
                    drop(guard);
                    if let Ok(path) = server_record_path() {
                        let _ = fs::remove_file(path);
                    }
                    shell_log(&format!("Falha na abertura: {}", failure.reason()));
                    return;
                }
                (None, false) => return,
                (None, true) => {}
            }
        }
        if http_health_ok(port) {
            shell_log(&format!("Servidor local respondeu depois do prazo (porta {port}); abrindo a janela."));
            return finish_ready(app, generation, port);
        }
    }
}

/// Estado da abertura para a tela local (`www/startup.js`).
#[tauri::command]
fn startup_status(app: tauri::AppHandle) -> StartupStatus {
    lock_state(&app).status.clone()
}

/// Botão "Tentar de novo": só reinicia a abertura depois de uma falha.
#[tauri::command]
fn retry_startup(app: tauri::AppHandle) -> StartupStatus {
    {
        let guard = lock_state(&app);
        if guard.busy || guard.status.phase != "failed" {
            return guard.status.clone();
        }
    }
    shell_log("Nova tentativa pedida pela tela de erro.");
    start_boot(&app)
}

fn shutdown_server(app: &tauri::AppHandle) {
    let child = {
        let mut guard = lock_state(app);
        guard.generation += 1;
        guard.child.take()
    };
    if let Some(mut child) = child {
        process_guard::terminate_child(&mut child);
    }
    if let Ok(path) = server_record_path() {
        let _ = fs::remove_file(path);
    }
    shell_log("ATRIUM encerrado; servidor local finalizado.");
}

/// Grava um arquivo privado de forma atômica: temporário na mesma pasta, já criado
/// com 0600 no Unix, e troca por `rename`. Quem lê encontra o conteúdo antigo ou o
/// novo, nunca um arquivo pela metade nem uma cópia legível por outros usuários.
fn write_private_file(path: &Path, contents: &str) -> std::io::Result<()> {
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("arquivo");
    let temporary = path.with_file_name(format!("{name}.tmp-{}", std::process::id()));
    // Sobra de uma gravação interrompida; `create_new` recusaria o nome repetido.
    let _ = fs::remove_file(&temporary);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(&temporary).and_then(|mut file| {
        file.write_all(contents.as_bytes())?;
        file.sync_all()
    });
    let result = written.and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// O servidor decodifica `AUTH_SESSION_SECRET` em base64url e exige 32 bytes, o que
/// pede ao menos 43 caracteres (acima do mínimo de 32 caracteres do segredo).
fn is_valid_session_secret(value: &str) -> bool {
    let encoded = value
        .trim_end_matches('=')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '-' | '_'))
        .count();
    encoded * 6 / 8 >= 32
}

fn strip_env_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn is_valid_encryption_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 44 || bytes[43] != b'=' {
        return false;
    }
    if !bytes[..43].iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/')) {
        return false;
    }
    // Em Base64 de 32 bytes (256 bits), os 2 bits finais do 43º caractere são sempre zero.
    matches!(
        bytes[42],
        b'A' | b'E' | b'I' | b'M' | b'Q' | b'U' | b'Y' | b'c'
            | b'g' | b'k' | b'o' | b's' | b'w' | b'0' | b'4' | b'8'
    )
}

/// Garante os segredos de runtime do servidor. Gera uma vez e persiste em
/// `%APPDATA%\ATRIUM\.env` (sobrevive a atualizações); devolve o mapa de
/// chave→valor para ser injetado diretamente no processo Node.
fn ensure_runtime_env() -> Result<Vec<(String, String)>, String> {
    use std::collections::BTreeMap;
    use std::fmt::Write as _;
    let root = config_root()?;
    ensure_private_dir(&root)?;
    let env_path = root.join(".env");
    // Só a ausência do arquivo autoriza gerar segredos novos. Diante de outra falha
    // de leitura, gerar de novo trocaria a chave que decifra os dados existentes.
    let existing = match fs::read_to_string(&env_path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(format!("Não foi possível ler {}: {error}", env_path.display())),
    };
    let mut values: BTreeMap<String, String> = existing
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(name, _)| !name.trim().starts_with('#'))
        .map(|(name, value)| (name.trim().to_string(), strip_env_quotes(value).to_string()))
        .filter(|(_, value)| !value.is_empty())
        .collect();
    // Se AUTH_ENCRYPTION_KEY já existir com valor não vazio porém inválido/corrompido,
    // falha fechado em vez de sobrescrever a chave e destruir acesso aos dados cifrados.
    if let Some(existing_key) = values.get("AUTH_ENCRYPTION_KEY") {
        if !is_valid_encryption_key(existing_key) {
            return Err(format!(
                "AUTH_ENCRYPTION_KEY em {} possui formato inválido (esperado Base64 de 32 bytes). A chave não foi sobrescrita para preservar o acesso aos dados cifrados.",
                env_path.display()
            ));
        }
    }
    let mut missing = Vec::new();
    for key in SECRET_KEYS {
        let valid = values.get(key).is_some_and(|value| match key {
            "AUTH_ENCRYPTION_KEY" => is_valid_encryption_key(value),
            _ => is_valid_session_secret(value),
        });
        if !valid {
            missing.push(key);
        }
    }
    if !missing.is_empty() {
        for key in &missing {
            values.insert((*key).to_string(), generate_secret()?);
        }
        let mut contents = String::new();
        writeln!(contents, "# Segredos locais gerados automaticamente. Nunca envie este arquivo ao GitHub.")
            .map_err(|e| e.to_string())?;
        for (key, value) in &values {
            writeln!(contents, "{key}={value}").map_err(|e| e.to_string())?;
        }
        write_private_file(&env_path, &contents)
            .map_err(|e| format!("Não foi possível gravar {}: {e}", env_path.display()))?;
    }
    // Arquivo criado por versões anteriores pode ter ficado legível por outros usuários.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&env_path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Não foi possível restringir o acesso a {}: {e}", env_path.display()))?;
    }
    Ok(values
        .into_iter()
        .filter(|(key, _)| SECRET_KEYS.contains(&key.as_str()))
        .collect())
}

const SECRET_KEYS: [&str; 3] = [
    "AUTH_SESSION_SECRET",
    "AUTH_ENCRYPTION_KEY",
    "COLLECTOR_INGEST_TOKEN",
];

/// Preenche o buffer com o gerador criptográfico do sistema. Sem ele não há
/// alternativa: um segredo previsível seria pior do que não abrir.
#[cfg(windows)]
fn fill_random(bytes: &mut [u8]) -> Result<(), String> {
    // BCryptGenRandom com o gerador do sistema (bcryptprimitives).
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut core::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(format!("código {status:#010x}"))
    }
}

#[cfg(not(windows))]
fn fill_random(bytes: &mut [u8]) -> Result<(), String> {
    fs::File::open("/dev/urandom")
        .and_then(|mut source| source.read_exact(bytes))
        .map_err(|e| format!("/dev/urandom: {e}"))
}

/// 32 bytes do gerador do sistema em base64 (44 caracteres, com '=' final), o
/// formato exigido por `AUTH_ENCRYPTION_KEY`.
fn generate_secret() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    fill_random(&mut bytes).map_err(|detail| {
        format!("O gerador de números aleatórios do sistema falhou ({detail}); os segredos locais não foram criados.")
    })?;
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(44);
    for chunk in bytes.chunks(3) {
        if chunk.len() == 3 {
            let triple = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | chunk[2] as u32;
            out.push(ALPHABET[((triple >> 18) & 63) as usize] as char);
            out.push(ALPHABET[((triple >> 12) & 63) as usize] as char);
            out.push(ALPHABET[((triple >> 6) & 63) as usize] as char);
            out.push(ALPHABET[(triple & 63) as usize] as char);
        } else {
            let two = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8);
            out.push(ALPHABET[((two >> 18) & 63) as usize] as char);
            out.push(ALPHABET[((two >> 12) & 63) as usize] as char);
            out.push(ALPHABET[((two >> 6) & 63) as usize] as char);
            out.push('=');
        }
    }
    Ok(out)
}

/// Avisa que há versão nova, sem baixar nem instalar: registro no `server.log`,
/// evento `atrium:update-available` e título da janela. A instalação é decisão do
/// usuário. Um reinício futuro pelo próprio aplicativo deve chamar
/// `shutdown_server` antes, para não deixar o servidor local aberto.
fn announce_update(app: &tauri::AppHandle, version: &str) {
    shell_log(&format!(
        "Atualização disponível: ATRIUM {version} (instalada: {}). Nada foi baixado.",
        app.package_info().version
    ));
    let _ = app.emit("atrium:update-available", serde_json::json!({ "version": version }));
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(&format!("ATRIUM — versão {version} disponível"));
    }
}

/// Verifica uma vez por dia, em segundo plano, se há atualização, e só avisa: nunca
/// baixa, instala ou reinicia sozinho. Falhas não bloqueiam o uso.
fn spawn_update_check(app: tauri::AppHandle) {
    thread::spawn(move || {
        let Ok(root) = config_root() else {
            return;
        };
        let marker = root.join("update-check.txt");
        let due = fs::read_to_string(&marker)
            .ok()
            .map(|text| text.trim().parse::<u64>().unwrap_or(0))
            .map(|last| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs().saturating_sub(last) > 86_400)
                    .unwrap_or(true)
            })
            .unwrap_or(true);
        if !due {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            use tauri_plugin_updater::UpdaterExt;
            let result = async {
                let updater = app.updater()?;
                if let Some(update) = updater.check().await? {
                    announce_update(&app, &update.version);
                }
                Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
            }
            .await;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let _ = fs::write(&marker, now.to_string());
            if let Err(error) = result {
                if let Ok(logs) = logs_dir() {
                    let _ = ensure_private_dir(&logs);
                    let _ = fs::write(logs.join("update-check.log"), format!("{error}"));
                }
            }
        });
    });
}

/// Guarda de navegação. A janela `main` nasce do `tauri.conf.json`; como plugin, a
/// regra vale para ela sem recriar a janela em código.
fn navigation_guard(active_port: Arc<AtomicU16>) -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("atrium-navigation-guard")
        .on_navigation(move |_webview, url| {
            let allowed = navigation::is_allowed(url, active_port.load(Ordering::SeqCst));
            if !allowed {
                // Só a origem: caminho e parâmetros podem carregar dado sensível.
                shell_log(&format!(
                    "Navegação bloqueada na janela do ATRIUM: {}://{}",
                    url.scheme(),
                    url.host_str().unwrap_or("")
                ));
            }
            allowed
        })
        .build()
}

pub fn run() {
    let active_port = Arc::new(AtomicU16::new(0));
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(navigation_guard(active_port.clone()))
        .manage(Shell::new(active_port))
        .invoke_handler(tauri::generate_handler![startup_status, retry_startup])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
            }
            start_boot(app.handle());
            spawn_update_check(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("falha ao montar o aplicativo ATRIUM")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                shutdown_server(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_secrets_are_valid_and_unique() {
        let first = generate_secret().unwrap();
        let second = generate_secret().unwrap();
        assert_ne!(first, second);
        assert!(is_valid_encryption_key(&first));
        assert!(is_valid_session_secret(&first));
    }

    #[test]
    fn encryption_key_validation_and_env_quote_stripping() {
        let valid = generate_secret().unwrap();
        assert!(is_valid_encryption_key(&valid));
        assert_eq!(strip_env_quotes(&format!("\"{valid}\"")), valid);
        assert_eq!(strip_env_quotes(&format!("'{valid}'")), valid);
        assert_eq!(strip_env_quotes(&format!("  \"{valid}\"  ")), valid);
        // 43 espaços + '=' ou caracteres fora do alfabeto Base64 são rejeitados.
        assert!(!is_valid_encryption_key(&format!("{}=", " ".repeat(43))));
        assert!(!is_valid_encryption_key(&format!("{}=", "!".repeat(43))));
        // Caractere final com bits de padding diferentes de zero é rejeitado.
        assert!(!is_valid_encryption_key(&format!("{}B=", "A".repeat(42))));
    }

    #[test]
    fn short_session_secret_is_rejected() {
        assert!(!is_valid_session_secret(""));
        assert!(!is_valid_session_secret("curto"));
        // 32 caracteres são só 24 bytes: o servidor recusaria.
        assert!(!is_valid_session_secret(&"a".repeat(32)));
        assert!(!is_valid_session_secret(&"a".repeat(42)));
        assert!(is_valid_session_secret(&"a".repeat(43)));
    }

    #[cfg(unix)]
    #[test]
    fn private_paths_are_restricted_even_when_they_already_exist() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let dir = std::env::temp_dir().join(format!("senda-shell-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        ensure_private_dir(&dir).unwrap();
        assert_eq!(mode(&dir), 0o700);

        let file = dir.join(".env");
        fs::write(&file, "antigo").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        write_private_file(&file, "novo").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "novo");
        assert_eq!(mode(&file), 0o600);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "sem temporário esquecido");
        fs::remove_dir_all(&dir).unwrap();
    }
}
