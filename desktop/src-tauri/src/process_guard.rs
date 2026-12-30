//! Ciclo de vida do processo Node: Job Object no Windows (o servidor morre junto
//! com o shell, mesmo em encerramento forçado) e verificação de identidade antes
//! de encerrar um servidor órfão de uma abertura anterior.

use std::path::{Path, PathBuf};
use std::process::Child;

#[cfg(windows)]
pub use windows_impl::JobObject;

#[cfg(windows)]
mod windows_impl {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    type Handle = *mut c_void;

    #[repr(C)]
    #[derive(Default)]
    pub(super) struct JobObjectBasicLimitInformation {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    pub(super) struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    pub(super) struct JobObjectExtendedLimitInformation {
        pub basic_limit_information: JobObjectBasicLimitInformation,
        pub io_info: IoCounters,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    pub(super) const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    pub(super) const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub(super) const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *mut c_void, length: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        pub(super) fn CloseHandle(handle: Handle) -> i32;
        pub(super) fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        pub(super) fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
        pub(super) fn QueryFullProcessImageNameW(process: Handle, flags: u32, name: *mut u16, size: *mut u32) -> i32;
        fn GetLastError() -> u32;
    }

    /// Job Object com `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: quando o último handle
    /// fecha — inclusive porque o shell foi morto à força —, o Windows encerra todos
    /// os processos do job (Node, coletor e Chromium herdam o job).
    pub struct JobObject(Handle);

    // O handle de um objeto do kernel pode ser usado de qualquer thread.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn kill_on_close() -> Result<Self, String> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return Err(format!("CreateJobObjectW falhou (erro {})", GetLastError()));
                }
                let job = JobObject(handle);
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job.0,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &mut info as *mut _ as *mut c_void,
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    return Err(format!("SetInformationJobObject falhou (erro {})", GetLastError()));
                }
                Ok(job)
            }
        }

        pub fn assign(&self, child: &Child) -> Result<(), String> {
            let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as Handle) };
            if ok == 0 {
                return Err(format!("AssignProcessToJobObject falhou (erro {})", unsafe { GetLastError() }));
            }
            Ok(())
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn is_linux_zombie(pid: u32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    let Some(close_paren) = stat.rfind(')') else {
        return false;
    };
    stat[close_paren + 1..]
        .trim_start()
        .starts_with('Z')
}

/// Indica se o processo `pid` ainda está em execução.
pub fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_impl::*;
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        return ok != 0 && code == STILL_ACTIVE;
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if pid == 0 || pid > i32::MAX as u32 {
            return false;
        }
        if unsafe { kill(pid as i32, 0) } != 0 {
            return false;
        }
        #[cfg(target_os = "linux")]
        if is_linux_zombie(pid) {
            return false;
        }
        return true;
    }
}

/// Caminho do executável de um processo, quando o sistema permite descobrir.
pub fn process_image_path(pid: u32) -> Option<PathBuf> {
    #[cfg(windows)]
    unsafe {
        use std::os::windows::ffi::OsStringExt;
        use windows_impl::*;
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32_768];
        let mut size = buffer.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut size);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        return Some(PathBuf::from(std::ffi::OsString::from_wide(&buffer[..size as usize])));
    }
    #[cfg(target_os = "linux")]
    {
        return std::fs::read_link(format!("/proc/{pid}/exe")).ok();
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_int, c_void, OsStr};
        use std::os::unix::ffi::OsStrExt;
        const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;
        extern "C" {
            fn proc_pidpath(pid: c_int, buffer: *mut c_void, buffersize: u32) -> c_int;
        }
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
        let ret = unsafe {
            proc_pidpath(pid as c_int, buf.as_mut_ptr() as *mut c_void, buf.len() as u32)
        };
        if ret <= 0 || (ret as usize) > buf.len() {
            return None;
        }
        return Some(PathBuf::from(OsStr::from_bytes(&buf[..ret as usize])));
    }
    #[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
    {
        let _ = pid;
        return None;
    }
}

/// Compara caminhos de executável, tolerando prefixo `\\?\` e caixa no Windows.
pub fn same_executable(a: &Path, b: &Path) -> bool {
    let resolve = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let (a, b) = (resolve(a), resolve(b));
    if cfg!(windows) {
        let norm = |p: &Path| {
            let text = p.to_string_lossy().to_lowercase();
            text.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(text)
        };
        norm(&a) == norm(&b)
    } else {
        a == b
    }
}

/// Só é "nosso órfão" o processo vivo cujo executável é exatamente o Node empacotado
/// desta instalação. Assim um PID reciclado por outro programa nunca é encerrado.
pub fn is_bundled_node(pid: u32, bundled_node: &Path) -> bool {
    if pid == 0 || pid == std::process::id() || !process_alive(pid) {
        return false;
    }
    match process_image_path(pid) {
        Some(image) => same_executable(&image, bundled_node),
        None => false,
    }
}

/// Encerra a árvore do processo (servidor + coletor + Chromium).
pub fn terminate_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(crate::CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if pid <= 1 || pid > i32::MAX as u32 {
            return;
        }
        let pid = pid as i32;
        unsafe {
            // O servidor roda em grupo próprio (process_group(0)).
            if kill(-pid, 15) != 0 {
                kill(pid, 15);
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(800));
        if process_alive(pid as u32) {
            unsafe {
                if kill(-pid, 9) != 0 {
                    kill(pid, 9);
                }
            }
        }
    }
}

/// Espera o processo sumir, por no máximo `timeout`.
pub fn wait_until_gone(pid: u32, timeout: std::time::Duration) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        if !process_alive(pid) {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    !process_alive(pid)
}

/// Mantido para o encerramento normal: mesma rotina para filho próprio e órfão.
pub fn terminate_child(child: &mut Child) {
    terminate_tree(child.id());
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    #[test]
    fn current_process_is_alive_and_has_image_path() {
        assert!(process_alive(std::process::id()));
        let image = process_image_path(std::process::id());
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        assert!(same_executable(&image.unwrap(), &std::env::current_exe().unwrap()));
        #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
        let _ = image;
    }

    #[test]
    fn own_process_is_never_treated_as_orphan() {
        let me = std::env::current_exe().unwrap();
        assert!(!is_bundled_node(std::process::id(), &me));
        assert!(!is_bundled_node(0, &me));
    }

    fn long_running_child() -> std::process::Child {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // ping.exe direto: um único processo, sem neto que sobreviva ao teste.
            Command::new("ping")
                .args(["-n", "60", "127.0.0.1"])
                .creation_flags(crate::CREATE_NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        }
        #[cfg(unix)]
        {
            Command::new("sleep").arg("60").stdout(Stdio::null()).spawn().unwrap()
        }
    }

    #[test]
    fn foreign_process_is_not_our_node() {
        let mut child = long_running_child();
        let fake_node = std::env::temp_dir().join("atrium-teste-node-inexistente.exe");
        assert!(process_alive(child.id()));
        assert!(!is_bundled_node(child.id(), &fake_node), "PID de outro programa nunca é encerrado.");
        let _ = child.kill();
        let _ = child.wait();
        assert!(wait_until_gone(child.id(), Duration::from_secs(5)));
    }

    #[test]
    fn terminate_tree_stops_a_matching_process() {
        let child = long_running_child();
        let pid = child.id();
        let image = process_image_path(pid);
        #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
        assert!(is_bundled_node(pid, &image.clone().unwrap()), "Executável igual ao esperado é reconhecido.");
        let _ = image;
        terminate_tree(pid);
        assert!(wait_until_gone(pid, Duration::from_secs(5)));
        drop(child);
    }

    #[cfg(windows)]
    #[test]
    fn job_object_layout_matches_win64_abi() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(std::mem::size_of::<windows_impl::JobObjectBasicLimitInformation>(), 64);
            assert_eq!(std::mem::size_of::<windows_impl::JobObjectExtendedLimitInformation>(), 144);
        }
        assert_eq!(windows_impl::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 0x2000);
    }

    #[cfg(windows)]
    #[test]
    fn closing_the_job_kills_the_child_tree() {
        let job = JobObject::kill_on_close().expect("Job Object criado");
        let mut child = long_running_child();
        job.assign(&child).expect("filho associado ao job");
        assert!(child.try_wait().unwrap().is_none(), "Filho vivo enquanto o job existe.");
        // Simula o shell morto à força: o handle do job fecha e o Windows encerra o filho.
        drop(job);
        let start = std::time::Instant::now();
        let mut exited = false;
        while start.elapsed() < Duration::from_secs(5) {
            if child.try_wait().unwrap().is_some() {
                exited = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if !exited {
            let _ = child.kill();
        }
        assert!(exited, "KILL_ON_JOB_CLOSE deve encerrar o filho quando o job fecha.");
    }
}
