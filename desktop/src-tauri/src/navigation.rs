//! Regra de navegação da janela principal, sem dependência do Tauri.
//!
//! A WebView só carrega a tela local do aplicativo (`www/`) e o servidor local na
//! porta ativa. Qualquer outro endereço é recusado antes de carregar.

/// `true` quando a janela pode navegar para o endereço.
///
/// `active_port` é a porta do servidor pronto desta sessão; `0` significa que ainda
/// não há servidor pronto e só a tela local é aceita.
pub fn is_allowed(url: &tauri::Url, active_port: u16) -> bool {
    match url.scheme() {
        // Arquivos que a própria interface gera para baixar (CSV, PDF, backup). No
        // Linux, o clique em um link `download` também passa por esta regra. O
        // endereço de um `blob:` carrega a origem que o criou.
        "blob" => match tauri::Url::parse(url.path()) {
            Ok(inner) => inner.scheme() != "blob" && is_allowed(&inner, active_port),
            Err(_) => false,
        },
        // Quadro de leitura em `srcdoc` e documento vazio: não carregam nada externo.
        "about" => matches!(url.path(), "blank" | "srcdoc"),
        scheme => is_app_origin(scheme, url.host_str(), url.port(), active_port),
    }
}

fn is_app_origin(scheme: &str, host: Option<&str>, port: Option<u16>, active_port: u16) -> bool {
    match (scheme, host) {
        // Tela local: `tauri://localhost` no Linux e no macOS; `tauri.localhost` no Windows.
        ("tauri", Some("localhost")) => port.is_none(),
        ("http" | "https", Some("tauri.localhost")) => port.is_none(),
        // Servidor local, somente na porta ativa. `Url::port` devolve `None` na porta
        // padrão do esquema, que nunca é sorteada para o servidor.
        ("http", Some("127.0.0.1" | "localhost")) => active_port != 0 && port == Some(active_port),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(url: &str, port: u16) -> bool {
        is_allowed(&tauri::Url::parse(url).unwrap(), port)
    }

    #[test]
    fn local_screen_is_always_allowed() {
        for url in [
            "tauri://localhost",
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            assert!(allowed(url, 0), "{url}");
            assert!(allowed(url, 51515), "{url}");
        }
    }

    #[test]
    fn local_server_only_on_the_active_port() {
        assert!(allowed("http://127.0.0.1:51515/", 51515));
        assert!(allowed(
            "http://localhost:51515/api/system/diagnostic/export",
            51515
        ));
        assert!(!allowed("http://127.0.0.1:51516/", 51515));
        assert!(!allowed("http://127.0.0.1/", 51515));
        assert!(!allowed("https://127.0.0.1:51515/", 51515));
        assert!(!allowed("http://127.0.0.1:51515/", 0));
        assert!(!allowed("http://127.0.0.1/", 0));
    }

    #[test]
    fn external_and_lookalike_addresses_are_blocked() {
        for url in [
            "https://example.test/",
            "http://example.test:51515/",
            "http://127.0.0.1.example.test:51515/",
            "http://localhost.example.test:51515/",
            "http://127.0.0.1:51515@example.test/",
            "http://tauri.localhost.example.test/",
            "http://tauri.localhost:8080/",
            "tauri://example.test/",
            "file:///etc/passwd",
            "data:text/html,teste",
            "javascript:alert(1)",
        ] {
            assert!(!allowed(url, 51515), "{url}");
        }
    }

    #[test]
    fn generated_files_follow_the_origin_that_created_them() {
        assert!(allowed("blob:http://127.0.0.1:51515/7f1c", 51515));
        assert!(!allowed("blob:http://127.0.0.1:51516/7f1c", 51515));
        assert!(!allowed("blob:https://example.test/7f1c", 51515));
        assert!(!allowed("blob:null/7f1c", 51515));
        assert!(!allowed("blob:blob:http://127.0.0.1:51515/7f1c", 51515));
    }

    #[test]
    fn empty_and_inline_documents_are_allowed() {
        assert!(allowed("about:blank", 51515));
        assert!(allowed("about:srcdoc", 51515));
        assert!(!allowed("about:config", 51515));
    }
}
