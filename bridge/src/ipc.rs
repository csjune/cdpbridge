use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
#[cfg(unix)]
use tokio::net::{UnixListener, UnixStream};
#[cfg(unix)]
use uuid::Uuid;

#[cfg(windows)]
use serde_json::{Value, json};
#[cfg(windows)]
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
#[cfg(windows)]
use uuid::Uuid;

use crate::protocol::ensure_private_dir;

pub struct IpcStream {
    #[cfg(unix)]
    inner: UnixStream,
    #[cfg(windows)]
    inner: WindowsPipeStream,
}

#[cfg(windows)]
enum WindowsPipeStream {
    Server(NamedPipeServer),
    Client(NamedPipeClient),
}

impl IpcStream {
    pub async fn connect(endpoint_path: &Path) -> io::Result<Self> {
        #[cfg(unix)]
        {
            UnixStream::connect(endpoint_path)
                .await
                .map(|inner| Self { inner })
        }
        #[cfg(windows)]
        {
            windows_impl::connect(endpoint_path)
                .await
                .map(|inner| Self { inner })
        }
    }

    pub fn verify_peer(&self) -> io::Result<()> {
        #[cfg(unix)]
        {
            crate::protocol::verify_peer_uid(&self.inner)
        }
        #[cfg(windows)]
        {
            // Named pipes are bound with an owner-only DACL (D:(A;;GA;;;OW)),
            // reject_remote_clients(true), and a 160-bit random pipe name stored inside the
            // user's private %LOCALAPPDATA% directory.
            let _ = &self.inner;
            Ok(())
        }
    }

    pub fn into_split(self) -> (tokio::io::ReadHalf<Self>, tokio::io::WriteHalf<Self>) {
        tokio::io::split(self)
    }
}

impl AsyncRead for IpcStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        #[cfg(unix)]
        {
            Pin::new(&mut self.inner).poll_read(cx, buf)
        }
        #[cfg(windows)]
        {
            match &mut self.inner {
                WindowsPipeStream::Server(s) => Pin::new(s).poll_read(cx, buf),
                WindowsPipeStream::Client(c) => Pin::new(c).poll_read(cx, buf),
            }
        }
    }
}

impl AsyncWrite for IpcStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        #[cfg(unix)]
        {
            Pin::new(&mut self.inner).poll_write(cx, buf)
        }
        #[cfg(windows)]
        {
            match &mut self.inner {
                WindowsPipeStream::Server(s) => Pin::new(s).poll_write(cx, buf),
                WindowsPipeStream::Client(c) => Pin::new(c).poll_write(cx, buf),
            }
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        #[cfg(unix)]
        {
            Pin::new(&mut self.inner).poll_flush(cx)
        }
        #[cfg(windows)]
        {
            match &mut self.inner {
                WindowsPipeStream::Server(s) => Pin::new(s).poll_flush(cx),
                WindowsPipeStream::Client(c) => Pin::new(c).poll_flush(cx),
            }
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        #[cfg(unix)]
        {
            Pin::new(&mut self.inner).poll_shutdown(cx)
        }
        #[cfg(windows)]
        {
            match &mut self.inner {
                WindowsPipeStream::Server(s) => Pin::new(s).poll_shutdown(cx),
                WindowsPipeStream::Client(c) => Pin::new(c).poll_shutdown(cx),
            }
        }
    }
}

pub struct EndpointCleanupGuard {
    pub(crate) path: PathBuf,
    #[cfg(unix)]
    pub(crate) dev: u64,
    #[cfg(unix)]
    pub(crate) ino: u64,
    #[cfg(windows)]
    pub(crate) expected_token: String,
}

impl Drop for EndpointCleanupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            if let Ok(meta) = std::fs::symlink_metadata(&self.path)
                && meta.dev() == self.dev
                && meta.ino() == self.ino
            {
                let _ = std::fs::remove_file(&self.path);
            }
        }
        #[cfg(windows)]
        {
            if let Ok(raw) = std::fs::read_to_string(&self.path)
                && let Ok(val) = serde_json::from_str::<Value>(&raw)
                && val.get("token").and_then(Value::as_str) == Some(self.expected_token.as_str())
            {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

pub struct IpcListener {
    #[cfg(unix)]
    inner: UnixListener,
    #[cfg(windows)]
    pipe_name: String,
    #[cfg(windows)]
    next_server: NamedPipeServer,
}

impl IpcListener {
    pub async fn bind_private(endpoint_path: &Path) -> io::Result<(Self, EndpointCleanupGuard)> {
        let parent_dir = endpoint_path.parent().filter(|p| !p.as_os_str().is_empty());
        if let Some(parent) = parent_dir {
            let is_private_dir = parent
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n == "cdpbridge" || n == "sockets" || n.starts_with("cdpbridge-"));
            if is_private_dir {
                ensure_private_dir(parent)?;
            } else {
                std::fs::create_dir_all(parent)?;
            }
        }

        prepare_endpoint_path(endpoint_path).await?;

        #[cfg(unix)]
        {
            unix_impl::bind_after_prepare(endpoint_path, parent_dir)
        }
        #[cfg(windows)]
        {
            windows_impl::bind_after_prepare(endpoint_path, parent_dir)
        }
    }

    #[cfg(test)]
    pub fn bind_for_test(endpoint_path: &Path) -> io::Result<(Self, EndpointCleanupGuard)> {
        let parent_dir = endpoint_path.parent().filter(|p| !p.as_os_str().is_empty());
        if let Some(parent) = parent_dir {
            std::fs::create_dir_all(parent)?;
        }
        let _ = std::fs::remove_file(endpoint_path);

        #[cfg(unix)]
        {
            unix_impl::bind_after_prepare(endpoint_path, parent_dir)
        }
        #[cfg(windows)]
        {
            windows_impl::bind_after_prepare(endpoint_path, parent_dir)
        }
    }

    pub async fn accept(&mut self) -> io::Result<IpcStream> {
        #[cfg(unix)]
        {
            let (stream, _addr) = self.inner.accept().await?;
            Ok(IpcStream { inner: stream })
        }
        #[cfg(windows)]
        {
            self.next_server.connect().await?;
            let replacement = windows_impl::create_pipe_server(&self.pipe_name, false)?;
            let connected = std::mem::replace(&mut self.next_server, replacement);
            Ok(IpcStream {
                inner: WindowsPipeStream::Server(connected),
            })
        }
    }
}

async fn prepare_endpoint_path(path: &Path) -> io::Result<()> {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return Ok(());
    };
    if meta.file_type().is_symlink() {
        let _ = std::fs::remove_file(path);
        return Ok(());
    }
    // If another instance is transiently shutting down during extension SW restart, wait briefly.
    for _ in 0..8 {
        if std::fs::symlink_metadata(path).is_err() {
            return Ok(());
        }
        match tokio::time::timeout(Duration::from_millis(120), IpcStream::connect(path)).await {
            Ok(Ok(_stream)) => {
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
            _ => {
                let _ = std::fs::remove_file(path);
                return Ok(());
            }
        }
    }
    let _ = std::fs::remove_file(path);
    Ok(())
}

pub fn is_stale_connect_error(err: &io::Error) -> bool {
    #[cfg(unix)]
    {
        err.kind() == ErrorKind::ConnectionRefused
    }
    #[cfg(windows)]
    {
        matches!(
            err.kind(),
            ErrorKind::NotFound | ErrorKind::ConnectionRefused | ErrorKind::InvalidData
        )
    }
}

#[cfg(test)]
pub fn create_dead_endpoint_for_test(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        let _dead = std::os::unix::net::UnixListener::bind(path)?;
        Ok(())
    }
    #[cfg(windows)]
    {
        let payload = json!({
            "pipe": format!(r"\\.\pipe\cdpbridge-dead-{}", Uuid::new_v4().simple()),
            "token": Uuid::new_v4().simple().to_string(),
            "pid": std::process::id(),
        });
        std::fs::write(path, payload.to_string())
    }
}

#[cfg(unix)]
mod unix_impl {
    use super::*;

    pub(super) fn bind_after_prepare(
        sock_path: &Path,
        parent_dir: Option<&Path>,
    ) -> io::Result<(IpcListener, EndpointCleanupGuard)> {
        let pid = std::process::id();
        let uuid = Uuid::new_v4();
        let long_name = format!(".cdpbridge.{pid}.{uuid}.sock");
        // Keep temp socket path well below macOS's 104-byte sockaddr_un.sun_path limit.
        let tmp_path = match parent_dir {
            Some(parent) => {
                let candidate = parent.join(&long_name);
                if candidate.as_os_str().len() < 94 {
                    candidate
                } else {
                    let short = &uuid.simple().to_string()[..6];
                    parent.join(format!(".t.{pid}.{short}.s"))
                }
            }
            None => PathBuf::from(long_name),
        };

        let listener = UnixListener::bind(&tmp_path)?;
        let setup_res = (|| -> io::Result<EndpointCleanupGuard> {
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
            let meta = std::fs::symlink_metadata(&tmp_path)?;
            std::fs::rename(&tmp_path, sock_path)?;
            Ok(EndpointCleanupGuard {
                path: sock_path.to_path_buf(),
                dev: meta.dev(),
                ino: meta.ino(),
            })
        })();

        match setup_res {
            Ok(guard) => Ok((IpcListener { inner: listener }, guard)),
            Err(err) => {
                let _ = std::fs::remove_file(&tmp_path);
                drop(listener);
                Err(err)
            }
        }
    }
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    use windows_sys::Win32::Foundation::{ERROR_PIPE_BUSY, HLOCAL, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};

    const PIPE_PREFIX: &str = r"\\.\pipe\cdpbridge-";

    struct LocalSdGuard(PSECURITY_DESCRIPTOR);

    impl Drop for LocalSdGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0 as HLOCAL);
                }
            }
        }
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub(super) fn create_pipe_server(
        pipe_name: &str,
        first_instance: bool,
    ) -> io::Result<NamedPipeServer> {
        // Owner-only DACL: grant Generic All exclusively to the Creator Owner (current user).
        let sddl = to_wide_nul("D:(A;;GA;;;OW)");
        let mut sd: PSECURITY_DESCRIPTOR = ptr::null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                ptr::null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(io::Error::last_os_error());
        }
        let _sd_guard = LocalSdGuard(sd);

        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };

        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(first_instance)
            .reject_remote_clients(true);
        unsafe {
            opts.create_with_security_attributes_raw(
                pipe_name,
                (&mut sa as *mut SECURITY_ATTRIBUTES).cast::<c_void>(),
            )
        }
    }

    pub(super) fn bind_after_prepare(
        endpoint_path: &Path,
        parent_dir: Option<&Path>,
    ) -> io::Result<(IpcListener, EndpointCleanupGuard)> {
        let pid = std::process::id();
        let rand1 = Uuid::new_v4().simple().to_string();
        let rand2 = Uuid::new_v4().simple().to_string();
        let pipe_name = format!("{PIPE_PREFIX}{pid}-{rand1}-{}", &rand2[..8]);
        let token = Uuid::new_v4().simple().to_string();

        let next_server = create_pipe_server(&pipe_name, true)?;

        let descriptor = json!({
            "pipe": pipe_name,
            "token": token,
            "pid": pid,
        });
        let bytes = serde_json::to_vec(&descriptor)
            .map_err(|e| io::Error::new(ErrorKind::InvalidInput, e.to_string()))?;

        let tmp_name = format!(".cdpbridge.{pid}.{}.tmp", Uuid::new_v4().simple());
        let tmp_path = match parent_dir {
            Some(parent) => parent.join(tmp_name),
            None => PathBuf::from(tmp_name),
        };

        let write_res = (|| -> io::Result<()> {
            std::fs::write(&tmp_path, &bytes)?;
            if endpoint_path.exists() {
                let _ = std::fs::remove_file(endpoint_path);
            }
            std::fs::rename(&tmp_path, endpoint_path)?;
            Ok(())
        })();

        if let Err(err) = write_res {
            let _ = std::fs::remove_file(&tmp_path);
            drop(next_server);
            return Err(err);
        }

        Ok((
            IpcListener {
                pipe_name,
                next_server,
            },
            EndpointCleanupGuard {
                path: endpoint_path.to_path_buf(),
                expected_token: token,
            },
        ))
    }

    fn read_descriptor_pipe_name(endpoint_path: &Path) -> io::Result<String> {
        let raw = std::fs::read_to_string(endpoint_path)?;
        let val: Value = serde_json::from_str(&raw).map_err(|e| {
            io::Error::new(
                ErrorKind::InvalidData,
                format!(
                    "Invalid CdpBridge endpoint descriptor {}: {e}",
                    endpoint_path.display()
                ),
            )
        })?;
        let pipe = val.get("pipe").and_then(Value::as_str).ok_or_else(|| {
            io::Error::new(ErrorKind::InvalidData, "Endpoint descriptor missing pipe")
        })?;
        if !pipe.starts_with(PIPE_PREFIX) {
            return Err(io::Error::new(
                ErrorKind::PermissionDenied,
                "Refusing to connect to non-CdpBridge named pipe",
            ));
        }
        Ok(pipe.to_string())
    }

    pub(super) async fn connect(endpoint_path: &Path) -> io::Result<WindowsPipeStream> {
        let pipe_name = read_descriptor_pipe_name(endpoint_path)?;
        let mut last_err = None;
        for _ in 0..25 {
            match ClientOptions::new().open(&pipe_name) {
                Ok(client) => return Ok(WindowsPipeStream::Client(client)),
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                    last_err = Some(err);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(err) => return Err(err),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            io::Error::new(ErrorKind::TimedOut, "Timed out waiting for busy named pipe")
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{read_framed, write_framed};
    use serde_json::json;

    #[tokio::test]
    async fn ipc_listener_accepts_multiple_clients_and_cleans_up() {
        let dir = crate::protocol::test_temp_dir("cdpbridge-ipc-test");
        std::fs::create_dir_all(&dir).unwrap();
        let ep = dir.join("bridge.sock");

        let (mut listener, guard) = IpcListener::bind_private(&ep).await.unwrap();
        assert!(ep.exists());

        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let mut s = listener.accept().await.unwrap();
                s.verify_peer().unwrap();
                let req = read_framed(&mut s).await.unwrap().unwrap();
                write_framed(&mut s, &json!({ "echo": req["n"] }))
                    .await
                    .unwrap();
            }
        });

        let ep1 = ep.clone();
        let ep2 = ep.clone();
        let c1 = tokio::spawn(async move {
            let mut s = IpcStream::connect(&ep1).await.unwrap();
            write_framed(&mut s, &json!({ "n": 1 })).await.unwrap();
            read_framed(&mut s).await.unwrap().unwrap()
        });
        let c2 = tokio::spawn(async move {
            let mut s = IpcStream::connect(&ep2).await.unwrap();
            write_framed(&mut s, &json!({ "n": 2 })).await.unwrap();
            read_framed(&mut s).await.unwrap().unwrap()
        });

        assert_eq!(c1.await.unwrap()["echo"], 1);
        assert_eq!(c2.await.unwrap()["echo"], 2);
        srv.await.unwrap();

        drop(guard);
        assert!(!ep.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
