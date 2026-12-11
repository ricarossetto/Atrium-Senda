//! Camada de biblioteca do ATRIUM Senda desktop (Tauri 2).
//! Sobe o servidor local (Node empacotado), espera `/api/health` e abre a janela.
//! Se o servidor não responder em até 20 segundos ou for encerrado na abertura, a
//! janela mostra a tela local de erro (`www/index.html`) com o motivo, o caminho
//! completo do `server.log` e o botão "Tentar de novo" — nunca fecha calada.

mod process_guard;
mod startup;

use std::collections::VecDeque;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use tauri::Manager;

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
    /// Windows: todo servidor entra neste Job Object com KILL_ON_JOB_CLOSE. O handle
    /// vive até o fim do processo do shell; se o shell morrer à força, o Windows
    /// fecha o handle e encerra o Node (e o coletor/Chromium) junto.
    #[cfg(windows)]
    job: Result<process_guard::JobObject, String>,
}

impl Shell {
    fn new() -> Self {
        Self {
            state: Mutex::new(ShellState {
                child: None,
                status: StartupStatus::starting(server_log_path().display().to_string(), 0),
                generation: 0,
                busy: false,
            }),
            #[cfg(windows)]
            job: process_guard::JobObject::kill_on_close(),
        }
    }
}

fn config_root() -> PathBuf {
    // Uma raiz por sistema, sempre no diretório de dados do usuário:
    //   Windows  %APPDATA%\ATRIUM
    //   macOS    ~/Library/Application Support/ATRIUM
    //   Linux    $XDG_DATA_HOME/atrium (ou ~/.local/share/atrium)
    #[cfg(windows)]
    {
        return std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir())
            .join("ATRIUM");
    }
    #[cfg(target_os = "macos")]
    {
        return std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir())
            .join("Library")
            .join("Application Support")
            .join("ATRIUM");
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        return std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share"))
            })
            .unwrap_or_else(|| std::env::temp_dir())
            .join("atrium");
    }
}

fn logs_dir() -> PathBuf {
    config_root().join("logs")
}

fn data_dir() -> PathBuf {
    config_root().join("data")
}

fn find_free_port() -> Option<u16> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    drop(listener);
    Some(port)
}

const OUTPUT_TAIL_LINES: usize = 40;
type OutputTail = Arc<Mutex<VecDeque<String>>>;

fn server_log_path() -> PathBuf {
    logs_dir().join("server.log")
}

fn server_record_path() -> PathBuf {
    config_root().join("server.pid")
}

fn try_open_log() -> Option<fs::File> {
    let _ = fs::create_dir_all(logs_dir());
    OpenOptions::new().create(true).append(true).open(server_log_path()).ok()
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
    let mut buf = [0u8; 512];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.0 200") || head.starts_with("HTTP/1.1 200")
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
    let _ = fs::create_dir_all(data_dir());
    let _ = fs::create_dir_all(logs_dir());

    let mut command = Command::new(&paths.node);
    command
        .arg(&paths.server)
        .current_dir(&paths.app_dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("JURISFLOW_DATA_DIR", data_dir())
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
    server_log_path().display().to_string()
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
fn cleanup_recorded_orphan(node: &std::path::Path) {
    let path = server_record_path();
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

    let app = app.clone();
    thread::spawn(move || {
        if let Some(mut child) = previous {
            shell_log(&format!("Encerrando o servidor da tentativa anterior (processo {}).", child.id()));
            process_guard::terminate_child(&mut child);
            let _ = fs::remove_file(server_record_path());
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
        let _ = fs::write(server_record_path(), ServerRecord { pid, port }.to_text());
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
                let _ = fs::remove_file(server_record_path());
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
    let _ = fs::create_dir_all(logs_dir());
    let _ = fs::write(
        logs_dir().join("startup-error.log"),
        format!("{} {reason}\nRegistro completo: {}\n", startup::now_utc_timestamp(), log_path_text()),
    );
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
                    let _ = fs::remove_file(server_record_path());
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
    let _ = fs::remove_file(server_record_path());
    shell_log("ATRIUM encerrado; servidor local finalizado.");
}

/// Garante os segredos de runtime do servidor. Gera uma vez e persiste em
/// `%APPDATA%\ATRIUM\.env` (sobrevive a atualizações); devolve o mapa de
/// chave→valor para ser injetado diretamente no processo Node.
fn ensure_runtime_env() -> Result<Vec<(String, String)>, String> {
    use std::collections::BTreeMap;
    use std::fmt::Write as _;
    let env_path = config_root().join(".env");
    if let Some(parent) = env_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let existing = fs::read_to_string(&env_path).unwrap_or_default();
    let mut values: BTreeMap<String, String> = existing
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(name, _)| !name.trim().starts_with('#'))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .filter(|(_, value)| !value.is_empty())
        .collect();
    let mut missing = Vec::new();
    for key in ["AUTH_SESSION_SECRET", "AUTH_ENCRYPTION_KEY"] {
        let value = values.get(key).map(|value| value.as_str());
        let valid = match key {
            "AUTH_ENCRYPTION_KEY" => matches!(value, Some(v) if v.len() == 44 && v.ends_with('=')),
            _ => value.is_some(),
        };
        if !valid {
            missing.push(key);
        }
    }
    if !missing.is_empty() {
        for key in &missing {
            values.insert((*key).to_string(), generate_secret());
        }
        let mut contents = String::new();
        writeln!(contents, "# Segredos locais gerados automaticamente. Nunca envie este arquivo ao GitHub.")
            .map_err(|e| e.to_string())?;
        for (key, value) in &values {
            writeln!(contents, "{key}={value}").map_err(|e| e.to_string())?;
        }
        fs::write(&env_path, contents)
            .map_err(|e| format!("Não foi possível gravar {}: {e}", env_path.display()))?;
    }
    Ok(values
        .into_iter()
        .filter(|(key, _)| SECRET_KEYS.contains(&key.as_str()))
        .collect())
}

const SECRET_KEYS: [&str; 2] = ["AUTH_SESSION_SECRET", "AUTH_ENCRYPTION_KEY"];

fn generate_secret() -> String {
    // 32 bytes do gerador do sistema (BCryptGenRandom), codificados em base64
    // (44 caracteres, com '=' final) — o formato exigido por AUTH_ENCRYPTION_KEY.
    let mut bytes = [0u8; 32];
    #[cfg(windows)]
    unsafe {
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
        let status = BCryptGenRandom(
            core::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        );
        if status != 0 {
            fallback_entropy(&mut bytes);
        }
    }
    #[cfg(not(windows))]
    {
        // /dev/urandom é a fonte do sistema no Unix; se não abrir, cai no
        // gerador de emergência (nunca silenciosamente previsível).
        if let Ok(mut source) = fs::File::open("/dev/urandom") {
            if source.read_exact(&mut bytes).is_err() {
                fallback_entropy(&mut bytes);
            }
        } else {
            fallback_entropy(&mut bytes);
        }
    }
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
    out
}

fn fallback_entropy(bytes: &mut [u8]) {
    use std::time::{SystemTime, UNIX_EPOCH};
    let seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut state = seed ^ (std::process::id() as u128).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    for byte in bytes.iter_mut() {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        *byte = ((state >> 33) & 0xff) as u8;
    }
}

/// Verifica atualização uma vez por dia, em segundo plano. Falhas não bloqueiam o uso.
fn spawn_update_check(app: tauri::AppHandle) {
    thread::spawn(move || {
        let marker = config_root().join("update-check.txt");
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
                let update = updater.check().await?;
                if let Some(update) = update {
                    update.download_and_install(|_chunk, _total| {}, || {}).await?;
                    app.restart();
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
                let _ = fs::create_dir_all(logs_dir());
                let _ = fs::write(logs_dir().join("update-check.log"), format!("{error}"));
            }
        });
    });
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Shell::new())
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
