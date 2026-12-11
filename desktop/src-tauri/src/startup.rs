//! Regras de abertura do servidor local, sem dependência do Tauri.
//!
//! O shell sobe o Node, espera `/api/health` por no máximo [`STARTUP_TIMEOUT`] e,
//! quando algo falha, decide entre tentar outra porta, encerrar um servidor órfão
//! verificado do próprio ATRIUM ou mostrar a tela de erro. As decisões ficam aqui
//! para serem testadas sem janela nem processo real.

use std::time::Duration;

use serde::Serialize;

/// Prazo máximo para o servidor local responder antes de a janela mostrar o erro.
pub const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);

/// Depois do prazo, o shell continua observando o servidor (se ele seguir vivo)
/// por este tempo adicional: se ele ficar pronto, a janela abre sozinha.
pub const LATE_READY_WINDOW: Duration = Duration::from_secs(120);

/// Código de saída do `server.mjs` quando a porta já está em uso.
pub const PORT_IN_USE_EXIT_CODE: i32 = 98;

/// Novas portas sorteadas, no máximo, quando a porta é tomada na corrida.
pub const MAX_PORT_RETRIES: u32 = 2;

const LOCK_MARKER: &str = "[ATRIUM_INSTANCE_LOCKED] pid=";
const PORT_MARKER: &str = "[ATRIUM_PORT_IN_USE]";

/// PID de quem segura a trava de instância, lido da saída do servidor recusado.
pub fn parse_lock_holder_pid(line: &str) -> Option<u32> {
    if let Some(index) = line.find(LOCK_MARKER) {
        let digits: String = line[index + LOCK_MARKER.len()..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        return digits.parse().ok().filter(|pid| *pid > 0);
    }
    // Compatibilidade com a mensagem humana (servidor sem o marcador).
    let index = line.find("neste diretório de dados (PID ")?;
    let rest = &line[index + "neste diretório de dados (PID ".len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok().filter(|pid| *pid > 0)
}

pub fn is_port_in_use_line(line: &str) -> bool {
    line.contains(PORT_MARKER) || line.contains("EADDRINUSE")
}

/// Data e hora UTC em ISO 8601 (`2026-12-11T13:45:00Z`) sem dependências extras.
pub fn format_utc_timestamp(unix_seconds: u64) -> String {
    let days = (unix_seconds / 86_400) as i64;
    let rem = unix_seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe as i64 + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

pub fn now_utc_timestamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_utc_timestamp(secs)
}

/// Registro do servidor em execução (`server.pid`), usado para achar órfãos na
/// abertura seguinte. Formato de texto simples: `pid=<n>` e `port=<n>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerRecord {
    pub pid: u32,
    pub port: u16,
}

impl ServerRecord {
    pub fn to_text(self) -> String {
        format!("pid={}\nport={}\n", self.pid, self.port)
    }

    pub fn parse(text: &str) -> Option<Self> {
        let mut pid = None;
        let mut port = None;
        for line in text.lines() {
            match line.trim().split_once('=') {
                Some(("pid", value)) => pid = value.trim().parse::<u32>().ok().filter(|p| *p > 0),
                Some(("port", value)) => port = value.trim().parse::<u16>().ok(),
                _ => {}
            }
        }
        Some(Self { pid: pid?, port: port? })
    }
}

/// Motivo resumido de uma abertura que não deu certo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    NoPort,
    Spawn(String),
    Timeout,
    Exited { code: Option<i32>, detail: Option<String> },
    LockHeld { pid: u32 },
    PortBusy,
}

impl Failure {
    /// Texto em português para a tela de erro: o que aconteceu, sem jargão.
    pub fn reason(&self) -> String {
        match self {
            Failure::NoPort => "Não foi possível reservar uma porta local para o servidor do ATRIUM.".into(),
            Failure::Spawn(message) => format!("Não foi possível iniciar o servidor local. {message}"),
            Failure::Timeout => format!(
                "O servidor local não respondeu em {} segundos.",
                STARTUP_TIMEOUT.as_secs()
            ),
            Failure::Exited { code, detail } => {
                let mut text = match code {
                    Some(code) => format!("O servidor local foi encerrado durante a abertura (código {code})."),
                    None => "O servidor local foi encerrado durante a abertura.".to_string(),
                };
                if let Some(detail) = detail.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
                    text.push_str(" Última mensagem: ");
                    text.push_str(&truncate_chars(detail, 240));
                }
                text
            }
            Failure::LockHeld { pid } => format!(
                "Outra cópia do servidor do ATRIUM (processo {pid}) está usando os mesmos dados e não pôde ser encerrada com segurança. Feche essa cópia e tente de novo."
            ),
            Failure::PortBusy => "As portas locais sorteadas para o servidor estavam ocupadas.".into(),
        }
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// Resultado de uma tentativa de subir o servidor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Attempt {
    Ready,
    TimedOut,
    Exited { code: Option<i32>, output_tail: Vec<String> },
}

/// Próximo passo depois de uma tentativa.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Ready,
    RetryWithNewPort,
    /// Encerrar o órfão verificado com este PID e tentar de novo.
    TerminateOrphanAndRetry(u32),
    Fail(Failure),
}

/// Orçamento de novas tentativas dentro de uma abertura.
#[derive(Debug, Default, Clone)]
pub struct RetryBudget {
    pub port_retries: u32,
    pub orphan_takeover_done: bool,
}

/// Decide o próximo passo. `is_our_orphan(pid)` deve confirmar que o processo é o
/// Node empacotado do próprio ATRIUM antes de qualquer encerramento.
pub fn decide(attempt: &Attempt, budget: &mut RetryBudget, is_our_orphan: impl Fn(u32) -> bool) -> Decision {
    match attempt {
        Attempt::Ready => Decision::Ready,
        Attempt::TimedOut => Decision::Fail(Failure::Timeout),
        Attempt::Exited { code, output_tail } => {
            let port_busy = *code == Some(PORT_IN_USE_EXIT_CODE)
                || output_tail.iter().any(|line| is_port_in_use_line(line));
            if port_busy {
                if budget.port_retries < MAX_PORT_RETRIES {
                    budget.port_retries += 1;
                    return Decision::RetryWithNewPort;
                }
                return Decision::Fail(Failure::PortBusy);
            }
            if let Some(pid) = output_tail.iter().rev().find_map(|line| parse_lock_holder_pid(line)) {
                if !budget.orphan_takeover_done && is_our_orphan(pid) {
                    budget.orphan_takeover_done = true;
                    return Decision::TerminateOrphanAndRetry(pid);
                }
                return Decision::Fail(Failure::LockHeld { pid });
            }
            let detail = output_tail
                .iter()
                .rev()
                .find(|line| !line.trim().is_empty())
                .map(|line| strip_log_label(line).to_string());
            Decision::Fail(Failure::Exited { code: *code, detail })
        }
    }
}

fn strip_log_label(line: &str) -> &str {
    line.strip_prefix("[err] ")
        .or_else(|| line.strip_prefix("[out] "))
        .unwrap_or(line)
}

/// Estado da abertura lido pela tela local (`www/startup.js`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartupStatus {
    /// `starting`, `ready` ou `failed`.
    pub phase: &'static str,
    pub reason: Option<String>,
    pub log_path: String,
    pub attempt: u32,
}

impl StartupStatus {
    pub fn starting(log_path: String, attempt: u32) -> Self {
        Self { phase: "starting", reason: None, log_path, attempt }
    }
    pub fn ready(log_path: String, attempt: u32) -> Self {
        Self { phase: "ready", reason: None, log_path, attempt }
    }
    pub fn failed(failure: &Failure, log_path: String, attempt: u32) -> Self {
        Self { phase: "failed", reason: Some(failure.reason()), log_path, attempt }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_timeout_is_at_most_twenty_seconds() {
        assert!(STARTUP_TIMEOUT <= Duration::from_secs(20));
        assert!(STARTUP_TIMEOUT >= Duration::from_secs(5));
    }

    #[test]
    fn parses_lock_holder_marker_and_legacy_message() {
        assert_eq!(parse_lock_holder_pid("[err] [ATRIUM_INSTANCE_LOCKED] pid=4321"), Some(4321));
        assert_eq!(
            parse_lock_holder_pid("[err] Error: ATRIUM já está em execução neste diretório de dados (PID 777). Encerrando para evitar perda de dados."),
            Some(777)
        );
        assert_eq!(parse_lock_holder_pid("[ATRIUM_INSTANCE_LOCKED] pid=0"), None);
        assert_eq!(parse_lock_holder_pid("[out] servidor pronto"), None);
    }

    #[test]
    fn detects_port_in_use() {
        assert!(is_port_in_use_line("[err] [ATRIUM_PORT_IN_USE] port=51000"));
        assert!(is_port_in_use_line("Error: listen EADDRINUSE: address already in use"));
        assert!(!is_port_in_use_line("[out] ATRIUM 3.5.1"));
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(format_utc_timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_timestamp(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_utc_timestamp(1_796_983_445), "2026-12-11T10:04:05Z");
    }

    #[test]
    fn server_record_round_trip() {
        let record = ServerRecord { pid: 1234, port: 51515 };
        assert_eq!(ServerRecord::parse(&record.to_text()), Some(record));
        assert_eq!(ServerRecord::parse("pid=abc\nport=1"), None);
        assert_eq!(ServerRecord::parse(""), None);
    }

    #[test]
    fn port_race_retries_with_new_port_then_fails() {
        let mut budget = RetryBudget::default();
        let busy = Attempt::Exited { code: Some(PORT_IN_USE_EXIT_CODE), output_tail: vec![] };
        assert_eq!(decide(&busy, &mut budget, |_| false), Decision::RetryWithNewPort);
        assert_eq!(decide(&busy, &mut budget, |_| false), Decision::RetryWithNewPort);
        assert_eq!(decide(&busy, &mut budget, |_| false), Decision::Fail(Failure::PortBusy));
    }

    #[test]
    fn verified_orphan_is_terminated_once_then_reported() {
        let mut budget = RetryBudget::default();
        let locked = Attempt::Exited {
            code: Some(1),
            output_tail: vec!["[err] [ATRIUM_INSTANCE_LOCKED] pid=900".into()],
        };
        assert_eq!(decide(&locked, &mut budget, |pid| pid == 900), Decision::TerminateOrphanAndRetry(900));
        // Se a trava continuar ocupada depois do encerramento, não entra em laço.
        assert_eq!(decide(&locked, &mut budget, |pid| pid == 900), Decision::Fail(Failure::LockHeld { pid: 900 }));
    }

    #[test]
    fn unverified_lock_holder_is_never_killed() {
        let mut budget = RetryBudget::default();
        let locked = Attempt::Exited {
            code: Some(1),
            output_tail: vec!["[err] [ATRIUM_INSTANCE_LOCKED] pid=901".into()],
        };
        assert_eq!(decide(&locked, &mut budget, |_| false), Decision::Fail(Failure::LockHeld { pid: 901 }));
    }

    #[test]
    fn timeout_and_crash_become_failures_with_reason() {
        let mut budget = RetryBudget::default();
        assert_eq!(decide(&Attempt::TimedOut, &mut budget, |_| false), Decision::Fail(Failure::Timeout));
        assert!(Failure::Timeout.reason().contains("20 segundos"));
        let crashed = Attempt::Exited { code: Some(1), output_tail: vec!["[err] Error: falha simulada".into(), "".into()] };
        let decision = decide(&crashed, &mut budget, |_| false);
        assert_eq!(
            decision,
            Decision::Fail(Failure::Exited { code: Some(1), detail: Some("Error: falha simulada".into()) })
        );
        if let Decision::Fail(failure) = decision {
            let reason = failure.reason();
            assert!(reason.contains("código 1"));
            assert!(reason.contains("Error: falha simulada"));
        }
        assert_eq!(decide(&Attempt::Ready, &mut budget, |_| false), Decision::Ready);
    }

    #[test]
    fn failed_status_carries_reason_and_log_path() {
        let status = StartupStatus::failed(&Failure::Timeout, "C:\\Users\\Teste\\AppData\\Roaming\\ATRIUM\\logs\\server.log".into(), 2);
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["phase"], "failed");
        assert_eq!(json["logPath"], "C:\\Users\\Teste\\AppData\\Roaming\\ATRIUM\\logs\\server.log");
        assert_eq!(json["attempt"], 2);
        assert!(json["reason"].as_str().unwrap().contains("não respondeu"));
    }
}
