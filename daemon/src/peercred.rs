use std::io;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;

use crate::logger::lookup_group_gid;

/// Kernel-verified identity of a local Unix domain socket peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerCredentials {
    pub uid: u32,
    pub gid: u32,
    pub pid: Option<i32>,
    pub groups: Vec<u32>,
}

/// Allowlist policy governing which local processes may talk to `control.sock`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerAuthPolicy {
    pub allowed_uids: Vec<u32>,
    pub allowed_gids: Vec<u32>,
}

impl PeerAuthPolicy {
    /// Default MGU head-unit policy:
    /// - root (`uid == 0`)
    /// - daemon's own effective UID (`hmi_5000` on MGU, current user on host)
    /// - `tm_oap_app` group (supplementary group of every BMW OAP app)
    /// - on non-Linux hosts, also the current process's effective GID for tests.
    pub fn default_mgu() -> Self {
        let self_uid = unsafe { libc::geteuid() };
        let mut allowed_uids = vec![0];
        if self_uid != 0 {
            allowed_uids.push(self_uid);
        }

        let mut allowed_gids = Vec::new();
        if let Some(oap_gid) = lookup_group_gid("tm_oap_app") {
            allowed_gids.push(oap_gid);
        }
        #[cfg(not(target_os = "linux"))]
        {
            let self_gid = unsafe { libc::getegid() };
            if !allowed_gids.contains(&self_gid) {
                allowed_gids.push(self_gid);
            }
        }

        Self {
            allowed_uids,
            allowed_gids,
        }
    }

    /// Strict policy allowing only the specified UIDs and GIDs (plus root `uid == 0`).
    pub fn with_allowlist(allowed_uids: Vec<u32>, allowed_gids: Vec<u32>) -> Self {
        Self {
            allowed_uids,
            allowed_gids,
        }
    }

    pub fn is_authorized(&self, peer: &PeerCredentials) -> bool {
        if peer.uid == 0 {
            return true;
        }
        if self.allowed_uids.contains(&peer.uid) {
            return true;
        }
        if self.allowed_gids.contains(&peer.gid) {
            return true;
        }
        peer.groups.iter().any(|g| self.allowed_gids.contains(g))
    }
}

/// Read kernel-verified peer credentials from a connected Unix stream socket.
pub fn peer_credentials(stream: &UnixStream) -> io::Result<PeerCredentials> {
    peer_credentials_fd(stream.as_raw_fd())
}

#[cfg(target_os = "linux")]
fn peer_credentials_fd(fd: libc::c_int) -> io::Result<PeerCredentials> {
    let mut ucred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut ucred as *mut libc::ucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }

    let mut groups = vec![ucred.gid];
    if let Some(extra) = linux_peer_groups_sockopt(fd) {
        for g in extra {
            if !groups.contains(&g) {
                groups.push(g);
            }
        }
    } else if ucred.pid > 0 {
        for g in linux_proc_groups(ucred.pid) {
            if !groups.contains(&g) {
                groups.push(g);
            }
        }
    }

    Ok(PeerCredentials {
        uid: ucred.uid,
        gid: ucred.gid,
        pid: if ucred.pid > 0 { Some(ucred.pid) } else { None },
        groups,
    })
}

#[cfg(target_os = "linux")]
fn linux_peer_groups_sockopt(fd: libc::c_int) -> Option<Vec<u32>> {
    // Linux SO_PEERGROUPS = 59 on x86_64 / generic architectures.
    const SO_PEERGROUPS: libc::c_int = 59;
    let mut buf = vec![0u32; 64];
    for attempt in 0..2 {
        let mut opt_len = (buf.len() * std::mem::size_of::<u32>()) as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                SO_PEERGROUPS,
                buf.as_mut_ptr().cast::<libc::c_void>(),
                &mut opt_len,
            )
        };
        if rc == 0 {
            let count = (opt_len as usize / std::mem::size_of::<u32>()).min(buf.len());
            buf.truncate(count);
            return Some(buf);
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ERANGE)
            && attempt == 0
            && opt_len > 0
            && opt_len <= 65_536
        {
            let words = (opt_len as usize).div_ceil(std::mem::size_of::<u32>());
            buf.resize(words, 0);
            continue;
        }
        return None;
    }
    None
}

#[cfg(target_os = "linux")]
fn linux_proc_groups(pid: i32) -> Vec<u32> {
    let mut out = Vec::new();
    let Ok(raw) = std::fs::read_to_string(format!("/proc/{pid}/status")) else {
        return out;
    };
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("Groups:") {
            for tok in rest.split_whitespace() {
                if let Ok(g) = tok.parse::<u32>() {
                    if !out.contains(&g) {
                        out.push(g);
                    }
                }
            }
            break;
        }
    }
    out
}

#[cfg(target_os = "macos")]
fn peer_credentials_fd(fd: libc::c_int) -> io::Result<PeerCredentials> {
    let mut cred: libc::xucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::xucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERCRED,
            (&mut cred as *mut libc::xucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }

    let ngroups = (cred.cr_ngroups.max(0) as usize).min(cred.cr_groups.len());
    let mut groups = Vec::with_capacity(ngroups);
    for &g in &cred.cr_groups[..ngroups] {
        if !groups.contains(&g) {
            groups.push(g);
        }
    }
    let primary_gid = groups
        .first()
        .copied()
        .unwrap_or_else(|| unsafe { libc::getegid() });

    let mut pid: libc::pid_t = 0;
    let mut pid_len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let pid_rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast::<libc::c_void>(),
            &mut pid_len,
        )
    };
    let pid_opt = if pid_rc == 0 && pid > 0 {
        Some(pid)
    } else {
        None
    };

    Ok(PeerCredentials {
        uid: cred.cr_uid,
        gid: primary_gid,
        pid: pid_opt,
        groups,
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn peer_credentials_fd(_fd: libc::c_int) -> io::Result<PeerCredentials> {
    let uid = unsafe { libc::geteuid() };
    let gid = unsafe { libc::getegid() };
    Ok(PeerCredentials {
        uid,
        gid,
        pid: Some(std::process::id() as i32),
        groups: vec![gid],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_allows_root_self_and_tm_oap_app_and_rejects_others() {
        let policy = PeerAuthPolicy::with_allowlist(vec![5000], vec![12_200]);

        // Root is always allowed.
        assert!(policy.is_authorized(&PeerCredentials {
            uid: 0,
            gid: 0,
            pid: Some(1),
            groups: vec![0],
        }));

        // Daemon's own UID (hmi_5000).
        assert!(policy.is_authorized(&PeerCredentials {
            uid: 5000,
            gid: 5000,
            pid: Some(100),
            groups: vec![5000],
        }));

        // OAP app with tm_oap_app as supplementary group.
        assert!(policy.is_authorized(&PeerCredentials {
            uid: 12_208,
            gid: 12_208,
            pid: Some(200),
            groups: vec![12_208, 12_200],
        }));

        // Unrelated unprivileged user must be rejected.
        assert!(!policy.is_authorized(&PeerCredentials {
            uid: 13_002,
            gid: 13_002,
            pid: Some(300),
            groups: vec![13_002, 999],
        }));
    }

    #[test]
    fn unix_stream_pair_reads_real_kernel_peer_credentials() {
        let (a, _b) = UnixStream::pair().unwrap();
        let cred = peer_credentials(&a).unwrap();
        let expected_uid = unsafe { libc::geteuid() };
        assert_eq!(cred.uid, expected_uid);
        assert!(PeerAuthPolicy::default_mgu().is_authorized(&cred));
    }
}
