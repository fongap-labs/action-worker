// Adapted from Delta Core's Windows AppContainer backend (Apache-2.0).
// Windows process isolation using an AppContainer token and a per-job ACL SID.
//!
// Workspace access is granted to a unique package SID for the lifetime of the
// job and revoked after its process tree is gone. The process is created
// suspended and assigned to a bounded Job Object before its first instruction.

use std::collections::BTreeMap;
use std::ffi::{c_void, OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows_sys::Win32::Foundation::{
    GetLastError, LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, HLOCAL,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSidToSidW, GetNamedSecurityInfoW, SetEntriesInAclW,
    SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, REVOKE_ACCESS,
    SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::Isolation::{
    CreateAppContainerProfile, DeleteAppContainerProfile, GetAppContainerFolderPath,
};
use windows_sys::Win32::Security::{
    EqualSid, FreeSid, GetAce, IsValidAcl, ACCESS_ALLOWED_ACE, ACL, DACL_SECURITY_INFORMATION,
    PSID, SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES, SID_AND_ATTRIBUTES,
    SUB_CONTAINERS_AND_OBJECTS_INHERIT,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_DELETE_CHILD, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_TRAVERSE,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_JOB_TIME,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::SystemServices::ACCESS_ALLOWED_ACE_TYPE;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

#[derive(Clone, Debug)]
pub struct CapabilityGrants {
    pub read_roots: Vec<String>,
    pub write_roots: Vec<String>,
    pub exec: bool,
}

#[derive(Clone, Debug)]
pub struct CapabilityJob {
    pub timeout_secs: u64,
    pub grants: CapabilityGrants,
    pub artifact_staging_dir: Option<String>,
}

#[derive(Clone, Debug)]
pub struct SandboxProcessSpec {
    pub program: PathBuf,
    pub arguments: Vec<OsString>,
    pub environment: Vec<(OsString, OsString)>,
    pub current_dir: Option<PathBuf>,
    pub bootstrap_read_paths: Vec<PathBuf>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PrivateWindowsCiConfig {
    program: String,
    arguments: Vec<String>,
    current_dir: String,
    read_roots: Vec<String>,
    write_roots: Vec<String>,
    environment: BTreeMap<String, String>,
    timeout_secs: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct ProcessExit {
    pub code: Option<i32>,
}

pub trait SandboxProcess {
    fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>>;
    fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>>;
    fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>>;
    fn try_wait(&mut self) -> io::Result<Option<ProcessExit>>;
    fn wait(&mut self) -> io::Result<ProcessExit>;
    fn terminate(&mut self);
    fn release(&mut self);
}

trait SandboxBackend {
    fn spawn(
        &self,
        job: &CapabilityJob,
        spec: SandboxProcessSpec,
    ) -> Result<Box<dyn SandboxProcess>, String>;
}

const JOB_MEMORY_LIMIT: usize = 2 * 1024 * 1024 * 1024;
const ACTIVE_PROCESS_LIMIT: u32 = 64;
const WINDOWS_TICKS_PER_SECOND: u64 = 10_000_000;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const PRIVATE_CI_ENVIRONMENT: &[&str] = &[
    "CI",
    "CENTRAL_CI_AW_ROOT",
    "CENTRAL_CI_BASE_SHA",
    "CENTRAL_CI_HEAD_SHA",
    "CENTRAL_CI_PR_NUMBER",
    "CENTRAL_CI_TARGET_BRANCH",
    "AW_NODE_VERSION",
    "AW_PNPM_VERSION",
    "AW_PYTHON_VERSION",
    "AW_RUST_VERSION",
    "AW_ACTIONLINT_VERSION",
    "AW_WRANGLER_VERSION",
    "AW_TOOLCHAIN_POLICY_SHA256",
    "AW_TOOLCHAIN_CENTRAL_SHA",
    "COMSPEC",
    "GITHUB_ACTIONS",
    "GITHUB_API_URL",
    "GITHUB_EVENT_NAME",
    "GITHUB_REF",
    "GITHUB_REF_NAME",
    "GITHUB_REPOSITORY",
    "GITHUB_RUN_ATTEMPT",
    "GITHUB_RUN_ID",
    "GITHUB_SERVER_URL",
    "GITHUB_SHA",
    "GITHUB_WORKSPACE",
    "PATHEXT",
    "PATH",
    "RUNNER_ARCH",
    "RUNNER_OS",
    "SYSTEMDRIVE",
    "SYSTEMROOT",
    "WINDIR",
    "TARGET_PRIVATE",
    "TARGET_REPOSITORY",
];

pub(crate) struct WindowsSandboxBackend;

impl SandboxBackend for WindowsSandboxBackend {
    fn spawn(
        &self,
        job: &CapabilityJob,
        spec: SandboxProcessSpec,
    ) -> Result<Box<dyn SandboxProcess>, String> {
        if !spec.program.is_absolute() {
            return Err("sandboxed executable path must be absolute".to_string());
        }

        let profile = AppContainerProfile::create()?;
        let temp = PrivateTempDir::create_under(&profile.folder.join("Temp"), "aw-private-ci")?;
        let mut spec = spec;
        let powershell_modules = stage_powershell_modules(&spec)?;
        if let Some(modules) = powershell_modules.as_ref() {
            let module_path = modules.path().join("Modules");
            spec.environment
                .retain(|(name, _)| !name.to_string_lossy().eq_ignore_ascii_case("PSModulePath"));
            spec.environment.push((
                OsString::from("PSModulePath"),
                module_path.as_os_str().to_os_string(),
            ));
            spec.bootstrap_read_paths.push(module_path);
        }
        let acl_grants = AclGrants::apply(job, &spec, temp.path(), profile.sid)?;
        let working_directory = match spec.current_dir.as_deref() {
            Some(path) => {
                let canonical = canonical_local_path(path)?;
                if !path_is_granted(&canonical, &job.grants.read_roots)
                    && !path_is_granted(&canonical, &job.grants.write_roots)
                {
                    return Err(format!(
                        "sandbox working directory is outside the capability grants: {}",
                        canonical.display()
                    ));
                }
                canonical
            }
            None => temp.path().to_path_buf(),
        };

        let process = spawn_appcontainer_process(
            job,
            &spec,
            &working_directory,
            temp.path(),
            &profile.folder,
            profile.sid,
        )?;

        Ok(Box::new(WindowsSandboxProcess {
            process: process.process,
            job: process.job,
            timeout: Duration::from_secs(job.timeout_secs.max(1)),
            stdin: Some(process.stdin),
            stdout: Some(process.stdout),
            stderr: Some(process.stderr),
            acl_grants: Some(acl_grants),
            powershell_modules,
            profile: Some(profile),
            temp: Some(temp),
            released: false,
        }))
    }
}

pub fn run_config_file(path: &Path) -> Result<i32, String> {
    let contents = fs::read(path)
        .map_err(|error| format!("reading private Windows CI config failed: {error}"))?;
    let config: PrivateWindowsCiConfig = serde_json::from_slice(&contents)
        .map_err(|error| format!("private Windows CI config is invalid: {error}"))?;
    if !Path::new(&config.program).is_absolute()
        || config.timeout_secs == 0
        || config.timeout_secs > 86_400
        || config.write_roots.is_empty()
        || config.read_roots.is_empty()
    {
        return Err("private Windows CI sandbox config is incomplete".to_string());
    }
    let read_roots = config.read_roots.clone();
    let write_roots = config.write_roots.clone();
    let job = CapabilityJob {
        timeout_secs: config.timeout_secs,
        grants: CapabilityGrants {
            read_roots,
            write_roots,
            exec: true,
        },
        artifact_staging_dir: None,
    };
    let program = PathBuf::from(config.program);
    let spec = SandboxProcessSpec {
        bootstrap_read_paths: vec![program
            .parent()
            .ok_or_else(|| "private Windows CI executable has no parent directory".to_string())?
            .to_path_buf()],
        program,
        arguments: config.arguments.into_iter().map(OsString::from).collect(),
        environment: config
            .environment
            .into_iter()
            .filter(|(name, _)| {
                PRIVATE_CI_ENVIRONMENT.contains(&name.to_ascii_uppercase().as_str())
            })
            .map(|(name, value)| (OsString::from(name), OsString::from(value)))
            .collect(),
        current_dir: Some(PathBuf::from(config.current_dir)),
    };
    let mut process = WindowsSandboxBackend.spawn(&job, spec)?;
    drop(process.take_stdin());
    let stdout = process
        .take_stdout()
        .ok_or_else(|| "private Windows CI stdout pipe is unavailable".to_string())?;
    let stderr = process
        .take_stderr()
        .ok_or_else(|| "private Windows CI stderr pipe is unavailable".to_string())?;
    let stdout_task = std::thread::spawn(move || {
        let mut stdout = stdout;
        io::copy(&mut stdout, &mut io::stdout())
    });
    let stderr_task = std::thread::spawn(move || {
        let mut stderr = stderr;
        io::copy(&mut stderr, &mut io::stderr())
    });
    let exit = process
        .wait()
        .map_err(|error| format!("waiting for private Windows CI failed: {error}"))?;
    let stdout_result = stdout_task
        .join()
        .map_err(|_| "private Windows CI stdout reader panicked".to_string())?;
    let stderr_result = stderr_task
        .join()
        .map_err(|_| "private Windows CI stderr reader panicked".to_string())?;
    stdout_result.map_err(|error| format!("reading private Windows CI stdout failed: {error}"))?;
    stderr_result.map_err(|error| format!("reading private Windows CI stderr failed: {error}"))?;
    process.release();
    Ok(exit.code.unwrap_or(77))
}

struct AppContainerProfile {
    name: Vec<u16>,
    sid: *mut c_void,
    folder: PathBuf,
}

// This unique SID is only used by this value and follows it when ownership is
// transferred to the runner thread. The profile is never accessed concurrently.
unsafe impl Send for AppContainerProfile {}

impl AppContainerProfile {
    fn create() -> Result<Self, String> {
        let name = wide(&format!("Aw.PrivateCi.{}", unique_suffix()));
        let display_name = wide("Action Worker private CI");
        let description = wide("Ephemeral Action Worker AppContainer process");
        let mut sid = null_mut();
        // SAFETY: all strings are NUL-terminated and `sid` points to writable
        // storage. No capabilities are requested, which keeps networking off.
        let result = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                display_name.as_ptr(),
                description.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if result < 0 || sid.is_null() {
            return Err(format!(
                "creating Windows AppContainer profile failed (HRESULT 0x{:08x})",
                result as u32
            ));
        }
        let mut sid_string = null_mut();
        // SAFETY: the returned SID string is allocated by Windows and freed below.
        if unsafe { ConvertSidToStringSidW(sid, &mut sid_string) } == 0 {
            unsafe {
                FreeSid(sid);
                DeleteAppContainerProfile(name.as_ptr());
            }
            return Err(last_error("converting AppContainer SID to text"));
        }
        let mut folder_string = null_mut();
        // SAFETY: the SID string and output pointer are valid for this call.
        let folder_result = unsafe { GetAppContainerFolderPath(sid_string, &mut folder_string) };
        let folder = if folder_result >= 0 && !folder_string.is_null() {
            let mut length = 0usize;
            unsafe {
                while *folder_string.add(length) != 0 {
                    length += 1;
                }
                PathBuf::from(OsString::from_wide(std::slice::from_raw_parts(
                    folder_string,
                    length,
                )))
            }
        } else {
            PathBuf::new()
        };
        unsafe {
            LocalFree(sid_string as HLOCAL);
            if !folder_string.is_null() {
                CoTaskMemFree(folder_string.cast());
            }
        }
        if folder_result < 0 || folder.as_os_str().is_empty() {
            unsafe {
                FreeSid(sid);
                DeleteAppContainerProfile(name.as_ptr());
            }
            return Err(format!(
                "resolving AppContainer profile folder failed (HRESULT 0x{:08x})",
                folder_result as u32
            ));
        }
        Ok(Self { name, sid, folder })
    }
}

impl Drop for AppContainerProfile {
    fn drop(&mut self) {
        if !self.sid.is_null() {
            // SAFETY: this SID was allocated by CreateAppContainerProfile.
            unsafe {
                FreeSid(self.sid);
            }
            self.sid = null_mut();
        }
        // SAFETY: `name` is the unique profile created by this value.
        unsafe {
            DeleteAppContainerProfile(self.name.as_ptr());
        }
    }
}

struct PrivateTempDir(Option<PathBuf>);

impl PrivateTempDir {
    fn create_under(parent: &Path, prefix: &str) -> Result<Self, String> {
        fs::create_dir_all(parent)
            .map_err(|error| format!("creating AppContainer temp root failed: {error}"))?;
        let path = parent.join(format!("{prefix}-{}", unique_suffix()));
        fs::create_dir(&path).map_err(|error| {
            format!("creating private capability temp directory failed: {error}")
        })?;
        let canonical = match path.canonicalize() {
            Ok(path) => path,
            Err(error) => {
                let _ = fs::remove_dir_all(&path);
                return Err(format!("resolving private temp directory failed: {error}"));
            }
        };
        Ok(Self(Some(canonical)))
    }

    fn path(&self) -> &Path {
        self.0
            .as_deref()
            .expect("private temp directory is present")
    }
}

impl Drop for PrivateTempDir {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

struct AclGrants {
    sid: *mut c_void,
    paths: Vec<PathBuf>,
}

// The SID is owned by the paired AppContainerProfile. AclGrants is moved with
// that profile and only used serially during grant setup and cleanup.
unsafe impl Send for AclGrants {}

impl AclGrants {
    fn apply(
        job: &CapabilityJob,
        spec: &SandboxProcessSpec,
        temp_dir: &Path,
        sid: *mut c_void,
    ) -> Result<Self, String> {
        let mut this = Self {
            sid,
            paths: Vec::new(),
        };
        for root in &job.grants.read_roots {
            if is_system_path(Path::new(root)) {
                continue;
            }
            this.grant_path(Path::new(root), FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)?;
        }
        for root in &job.grants.write_roots {
            this.grant_path(
                Path::new(root),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | FILE_DELETE_CHILD,
            )?;
        }
        if let Some(staging_dir) = &job.artifact_staging_dir {
            let staging = Path::new(staging_dir);
            if staging.exists() && path_is_granted(staging, &job.grants.write_roots) {
                this.grant_path(
                    staging,
                    FILE_GENERIC_READ
                        | FILE_GENERIC_WRITE
                        | FILE_GENERIC_EXECUTE
                        | FILE_DELETE_CHILD,
                )?;
            }
        }
        for path in &spec.bootstrap_read_paths {
            if is_system_path(path) {
                // System ACLs are never changed. PowerShell modules are staged
                // into a private read-only directory with this job's SID.
                continue;
            }
            this.grant_path(path, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)?;
        }
        this.grant_path(
            temp_dir,
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | FILE_DELETE_CHILD,
        )?;
        Ok(this)
    }

    fn grant_path(&mut self, path: &Path, access: u32) -> Result<(), String> {
        let target = canonical_local_path(path)?;
        let metadata = fs::metadata(&target).map_err(|error| {
            format!(
                "checking sandbox grant path {} failed: {error}",
                target.display()
            )
        })?;
        // AppContainer tokens do not carry SeChangeNotifyPrivilege, so granting
        // the leaf alone is insufficient when its parent directories deny
        // traversal. Add traverse-only ACEs to each non-system ancestor; data
        // access remains limited to the explicit grant root and its children.
        let mut ancestor = target.parent();
        while let Some(path) = ancestor {
            if is_volume_root(path) || is_system_path(path) {
                break;
            }
            let parent = fs::metadata(path).map_err(|error| {
                format!(
                    "checking sandbox grant ancestor {} failed: {error}",
                    path.display()
                )
            })?;
            if !parent.is_dir() {
                return Err(format!(
                    "sandbox grant ancestor is not a directory: {}",
                    path.display()
                ));
            }
            if !ancestor_is_traversable(path, self.sid) {
                self.add_acl(path, FILE_TRAVERSE, false)?;
            }
            ancestor = path.parent();
        }
        let should_inherit = metadata.is_dir();
        self.add_acl(&target, access, should_inherit)
    }

    fn add_acl(&mut self, path: &Path, access: u32, should_inherit: bool) -> Result<(), String> {
        let path = path.to_path_buf();
        update_acl(&path, self.sid, access, should_inherit, GRANT_ACCESS)?;
        if !self.paths.contains(&path) {
            self.paths.push(path);
        }
        Ok(())
    }
}

impl Drop for AclGrants {
    fn drop(&mut self) {
        for path in self.paths.iter().rev() {
            let _ = update_acl(path, self.sid, 0, false, REVOKE_ACCESS);
        }
    }
}

/// Whether this DACL already lets one of `trustees` traverse the directory.
///
/// AppContainer tokens carry the package SID and ALL APPLICATION PACKAGES (and
/// Everyone on most systems), so a directory that already grants traverse to one
/// of them needs no extra ACE. Not mutating shared ancestors matters twice: the
/// write can block for minutes behind an ACL filter, and every added ACE must be
/// revoked later.
fn acl_grants_traverse(acl: *const ACL, trustees: &[PSID]) -> bool {
    if acl.is_null() || unsafe { IsValidAcl(acl) } == 0 {
        return false;
    }
    // SAFETY: IsValidAcl confirmed that `acl` points to a valid ACL.
    let count = unsafe { (*acl).AceCount };
    for index in 0..u32::from(count) {
        let mut raw = null_mut();
        // SAFETY: the index is below AceCount and `raw` is a valid output.
        if unsafe { GetAce(acl, index, &mut raw) } == 0 || raw.is_null() {
            return false;
        }
        // SAFETY: IsValidAcl validated the ACL and GetAce returned this ACE by index.
        let ace = unsafe { &*(raw as *const ACCESS_ALLOWED_ACE) };
        if u32::from(ace.Header.AceType) != ACCESS_ALLOWED_ACE_TYPE {
            continue;
        }
        if ace.Mask & FILE_TRAVERSE == 0 {
            continue;
        }
        let sid = std::ptr::addr_of!(ace.SidStart) as PSID;
        // SAFETY: the SID starts at SidStart and each trustee is a valid SID.
        if trustees
            .iter()
            .any(|trustee| unsafe { EqualSid(sid, *trustee) } != 0)
        {
            return true;
        }
    }
    false
}

/// Whether the directory already grants traverse to this sandbox token.
/// Reads only; any failure answers `false` so the caller keeps the old
/// grant-an-ACE behaviour.
fn ancestor_is_traversable(path: &Path, sid: PSID) -> bool {
    let mut trustees: Vec<PSID> = vec![sid];
    let mut allocated: Vec<HLOCAL> = Vec::new();
    // The well-known SIDs an AppContainer token is expected to carry.
    for text in ["S-1-1-0", "S-1-15-2-1"] {
        let text = wide(text);
        let mut raw = null_mut();
        // SAFETY: the string is NUL-terminated and `raw` is a valid output.
        if unsafe { ConvertStringSidToSidW(text.as_ptr(), &mut raw) } != 0 && !raw.is_null() {
            trustees.push(raw);
            allocated.push(raw as HLOCAL);
        }
    }
    let path_wide = wide_os(path.as_os_str());
    let mut acl = null_mut();
    let mut descriptor = null_mut();
    // SAFETY: the path is NUL-terminated and the outputs are valid locals.
    let status = unsafe {
        GetNamedSecurityInfoW(
            path_wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        )
    };
    let granted = status == 0 && acl_grants_traverse(acl, &trustees);
    unsafe {
        if !descriptor.is_null() {
            LocalFree(descriptor as HLOCAL);
        }
        for raw in allocated {
            LocalFree(raw);
        }
    }
    granted
}

fn update_acl(
    path: &Path,
    sid: *mut c_void,
    access: u32,
    should_inherit: bool,
    mode: i32,
) -> Result<(), String> {
    let path_wide = wide_os(path.as_os_str());
    let mut old_acl = null_mut();
    let mut security_descriptor = null_mut();
    // SAFETY: the path buffer is NUL-terminated and outputs point to writable
    // local variables. Windows allocates the descriptor with LocalAlloc.
    let status = unsafe {
        GetNamedSecurityInfoW(
            path_wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut old_acl,
            null_mut(),
            &mut security_descriptor,
        )
    };
    if status != 0 {
        return Err(format!(
            "reading ACL for {} failed (Windows error {status})",
            path.display()
        ));
    }

    let explicit = EXPLICIT_ACCESS_W {
        grfAccessPermissions: access,
        grfAccessMode: mode,
        grfInheritance: if should_inherit {
            SUB_CONTAINERS_AND_OBJECTS_INHERIT
        } else {
            0
        },
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.cast(),
        },
    };
    let mut new_acl = null_mut();
    // SAFETY: `explicit` and `old_acl` remain valid for the duration of the call.
    let acl_status = unsafe { SetEntriesInAclW(1, &explicit, old_acl, &mut new_acl) };
    if acl_status != 0 {
        unsafe {
            if !security_descriptor.is_null() {
                LocalFree(security_descriptor as HLOCAL);
            }
        }
        return Err(format!(
            "building ACL for {} failed (Windows error {acl_status})",
            path.display()
        ));
    }

    // SAFETY: `new_acl` is the ACL returned by SetEntriesInAclW; the call copies
    // it onto the named file-system object before this allocation is released.
    let set_status = unsafe {
        SetNamedSecurityInfoW(
            path_wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_acl,
            null_mut(),
        )
    };
    unsafe {
        if !new_acl.is_null() {
            LocalFree(new_acl as HLOCAL);
        }
        if !security_descriptor.is_null() {
            LocalFree(security_descriptor as HLOCAL);
        }
    }
    if set_status != 0 {
        return Err(format!(
            "applying ACL for {} failed (Windows error {set_status})",
            path.display()
        ));
    }
    Ok(())
}

struct SpawnedProcess {
    process: OwnedHandle,
    job: OwnedHandle,
    stdin: File,
    stdout: File,
    stderr: File,
}

fn spawn_appcontainer_process(
    job: &CapabilityJob,
    spec: &SandboxProcessSpec,
    working_directory: &Path,
    temp_dir: &Path,
    profile_folder: &Path,
    appcontainer_sid: *mut c_void,
) -> Result<SpawnedProcess, String> {
    let (child_stdin, parent_stdin) = pipe()?;
    let (parent_stdout, child_stdout) = pipe()?;
    let (parent_stderr, child_stderr) = pipe()?;
    make_noninheritable(&parent_stdin)?;
    make_noninheritable(&parent_stdout)?;
    make_noninheritable(&parent_stderr)?;

    let mut environment = BTreeMap::<String, (String, OsString)>::new();
    for (name, value) in &spec.environment {
        let name = name.to_string_lossy().into_owned();
        if name.is_empty() || name.contains('=') || name.contains('\0') {
            return Err("sandbox environment contains an invalid variable name".to_string());
        }
        environment.insert(name.to_ascii_uppercase(), (name, value.clone()));
    }
    environment.insert(
        "TEMP".to_string(),
        ("TEMP".to_string(), temp_dir.as_os_str().to_os_string()),
    );
    environment.insert(
        "TMP".to_string(),
        ("TMP".to_string(), temp_dir.as_os_str().to_os_string()),
    );
    for name in ["HOME", "RUNNER_TEMP", "TEMP"] {
        environment.insert(
            name.to_string(),
            (name.to_string(), temp_dir.as_os_str().to_os_string()),
        );
    }
    if let Some(system_root) = environment
        .get("SYSTEMROOT")
        .map(|(_, value)| value.clone())
    {
        let command_interpreter = PathBuf::from(system_root).join("System32").join("cmd.exe");
        environment.insert(
            "COMSPEC".to_string(),
            (
                "COMSPEC".to_string(),
                command_interpreter.as_os_str().to_os_string(),
            ),
        );
    }
    let roaming = PathBuf::from(profile_folder)
        .join("AppData")
        .join("Roaming");
    fs::create_dir_all(&roaming).map_err(|error| {
        format!("creating private AppContainer roaming profile failed: {error}")
    })?;
    environment.insert(
        "APPDATA".to_string(),
        ("APPDATA".to_string(), roaming.as_os_str().to_os_string()),
    );
    environment.insert(
        "LOCALAPPDATA".to_string(),
        (
            "LOCALAPPDATA".to_string(),
            profile_folder.as_os_str().to_os_string(),
        ),
    );
    environment.insert(
        "USERPROFILE".to_string(),
        (
            "USERPROFILE".to_string(),
            profile_folder.as_os_str().to_os_string(),
        ),
    );
    let environment_block = environment_block(&environment)?;

    let mut attributes_size = 0usize;
    // SAFETY: the first call is the documented size query (null list).
    unsafe {
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut attributes_size);
    }
    if attributes_size == 0 {
        return Err(last_error("sizing process attribute list"));
    }
    let mut attributes_storage = vec![0usize; attributes_size.div_ceil(size_of::<usize>())];
    let attributes = attributes_storage.as_mut_ptr().cast();
    // SAFETY: the aligned backing storage has the size returned by the size query.
    if unsafe { InitializeProcThreadAttributeList(attributes, 2, 0, &mut attributes_size) } == 0 {
        return Err(last_error("initializing process attribute list"));
    }
    struct AttributeListGuard(*mut c_void);
    impl Drop for AttributeListGuard {
        fn drop(&mut self) {
            unsafe { DeleteProcThreadAttributeList(self.0.cast()) }
        }
    }
    let _attributes_guard = AttributeListGuard(attributes);

    let inherited_handles = [
        child_stdin.as_raw_handle() as HANDLE,
        child_stdout.as_raw_handle() as HANDLE,
        child_stderr.as_raw_handle() as HANDLE,
    ];
    // SAFETY: handles are valid, inheritable pipe ends held until process creation.
    if unsafe {
        UpdateProcThreadAttribute(
            attributes,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            inherited_handles.as_ptr().cast(),
            size_of_val(&inherited_handles),
            null_mut(),
            null(),
        )
    } == 0
    {
        return Err(last_error("setting inherited pipe handles"));
    }

    let network_capability_name = wide("S-1-15-3-1");
    let mut network_capability_sid = null_mut();
    // InternetClient matches Linux Bubblewrap, which keeps the runner network
    // available for package restore. It grants no private runner handles or paths.
    if unsafe {
        ConvertStringSidToSidW(
            network_capability_name.as_ptr(),
            &mut network_capability_sid,
        )
    } == 0
        || network_capability_sid.is_null()
    {
        return Err(last_error(
            "resolving AppContainer InternetClient capability",
        ));
    }
    struct LocalSidGuard(PSID);
    impl Drop for LocalSidGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0 as HLOCAL);
                }
            }
        }
    }
    let _network_capability_sid = LocalSidGuard(network_capability_sid);
    let network_capability = SID_AND_ATTRIBUTES {
        Sid: network_capability_sid,
        Attributes: 0x0000_0004,
    };
    let security_capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: appcontainer_sid,
        Capabilities: &network_capability as *const SID_AND_ATTRIBUTES as *mut SID_AND_ATTRIBUTES,
        CapabilityCount: 1,
        Reserved: 0,
    };
    // SAFETY: `security_capabilities` remains alive until CreateProcessW returns.
    if unsafe {
        UpdateProcThreadAttribute(
            attributes,
            0,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
            (&security_capabilities as *const SECURITY_CAPABILITIES).cast(),
            size_of::<SECURITY_CAPABILITIES>(),
            null_mut(),
            null(),
        )
    } == 0
    {
        return Err(last_error("setting AppContainer process token"));
    }

    let program_wide = wide_os(spec.program.as_os_str());
    let mut command_line = command_line(spec.program.as_os_str(), &spec.arguments);
    let working_directory = wide_os(working_directory.as_os_str());
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = child_stdin.as_raw_handle() as HANDLE;
    startup.StartupInfo.hStdOutput = child_stdout.as_raw_handle() as HANDLE;
    startup.StartupInfo.hStdError = child_stderr.as_raw_handle() as HANDLE;
    startup.lpAttributeList = attributes;
    let mut process_info = PROCESS_INFORMATION::default();
    let creation_flags = CREATE_SUSPENDED
        | CREATE_UNICODE_ENVIRONMENT
        | EXTENDED_STARTUPINFO_PRESENT
        | CREATE_NO_WINDOW;
    // SAFETY: all strings and structures are valid for the synchronous API call;
    // only the three explicitly listed pipe handles are inherited.
    let created = unsafe {
        CreateProcessW(
            program_wide.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            creation_flags,
            environment_block.as_ptr().cast(),
            working_directory.as_ptr(),
            &startup.StartupInfo,
            &mut process_info,
        )
    };
    if created == 0 {
        return Err(last_error("creating AppContainer process"));
    }
    // Parent copies of the child-side pipe handles close at this point.
    drop(child_stdin);
    drop(child_stdout);
    drop(child_stderr);
    // SAFETY: process_info handles were just returned by CreateProcessW.
    let process = unsafe { OwnedHandle::from_raw_handle(process_info.hProcess as RawHandle) };
    let thread = unsafe { OwnedHandle::from_raw_handle(process_info.hThread as RawHandle) };

    // A breakaway child cannot race ahead before it has joined the kill-on-close
    // job. Assignment failure always terminates the suspended process.
    // SAFETY: CreateJobObjectW returns a new job handle on success.
    let job_handle = unsafe { CreateJobObjectW(null(), null()) };
    if job_handle.is_null() {
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(
                process.as_raw_handle() as HANDLE,
                1,
            )
        };
        return Err(last_error("creating process Job Object"));
    }
    let process_job = unsafe { OwnedHandle::from_raw_handle(job_handle as RawHandle) };
    if let Err(error) = configure_job_object(
        process_job.as_raw_handle() as HANDLE,
        job.timeout_secs,
        job.grants.exec,
    ) {
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(
                process.as_raw_handle() as HANDLE,
                1,
            )
        };
        unsafe {
            WaitForSingleObject(
                process.as_raw_handle() as HANDLE,
                windows_sys::Win32::System::Threading::INFINITE,
            );
        }
        return Err(error);
    }
    // SAFETY: both handles are live and owned above.
    if unsafe {
        AssignProcessToJobObject(
            process_job.as_raw_handle() as HANDLE,
            process.as_raw_handle() as HANDLE,
        )
    } == 0
    {
        unsafe {
            windows_sys::Win32::System::Threading::TerminateProcess(
                process.as_raw_handle() as HANDLE,
                1,
            )
        };
        unsafe {
            WaitForSingleObject(
                process.as_raw_handle() as HANDLE,
                windows_sys::Win32::System::Threading::INFINITE,
            );
        }
        return Err(last_error("assigning process to Job Object"));
    }
    // SAFETY: suspended primary thread returned by CreateProcessW is owned above.
    if unsafe { ResumeThread(thread.as_raw_handle() as HANDLE) } == u32::MAX {
        unsafe { TerminateJobObject(process_job.as_raw_handle() as HANDLE, 1) };
        return Err(last_error("resuming sandbox process"));
    }

    Ok(SpawnedProcess {
        process,
        job: process_job,
        stdin: parent_stdin.into(),
        stdout: parent_stdout.into(),
        stderr: parent_stderr.into(),
    })
}

fn pipe() -> Result<(OwnedHandle, OwnedHandle), String> {
    let mut read = null_mut();
    let mut write = null_mut();
    let security = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    // SAFETY: pointers refer to writable outputs and a valid attributes struct.
    if unsafe { CreatePipe(&mut read, &mut write, &security, 0) } == 0 {
        return Err(last_error("creating worker pipes"));
    }
    let read = unsafe { OwnedHandle::from_raw_handle(read as RawHandle) };
    let write = unsafe { OwnedHandle::from_raw_handle(write as RawHandle) };
    Ok((read, write))
}

fn make_noninheritable(handle: &OwnedHandle) -> Result<(), String> {
    // SAFETY: `handle` is a live pipe handle; clearing inheritance prevents
    // the process from receiving the parent end of its standard streams.
    if unsafe { SetHandleInformation(handle.as_raw_handle() as HANDLE, HANDLE_FLAG_INHERIT, 0) }
        == 0
    {
        return Err(last_error("restricting pipe handle inheritance"));
    }
    Ok(())
}

fn environment_block(
    environment: &BTreeMap<String, (String, OsString)>,
) -> Result<Vec<u16>, String> {
    let mut variables = environment
        .iter()
        .map(|(_, (name, value))| {
            if value.encode_wide().any(|unit| unit == 0) {
                return Err("sandbox environment contains a NUL character".to_string());
            }
            let mut entry = name.encode_utf16().collect::<Vec<_>>();
            entry.push(b'=' as u16);
            entry.extend(value.encode_wide());
            Ok(entry)
        })
        .collect::<Result<Vec<_>, String>>()?;
    variables.sort();
    let mut block = Vec::new();
    for variable in variables {
        block.extend(variable);
        block.push(0);
    }
    block.push(0);
    if environment.is_empty() {
        block.push(0);
    }
    Ok(block)
}

fn command_line(program: &OsStr, arguments: &[OsString]) -> Vec<u16> {
    let mut line = quote_argument(program);
    for argument in arguments {
        line.push(b' ' as u16);
        line.extend(quote_argument(argument));
    }
    line.push(0);
    line
}

fn quote_argument(argument: &OsStr) -> Vec<u16> {
    let value = argument.encode_wide().collect::<Vec<_>>();
    let must_quote = value.is_empty()
        || value
            .iter()
            .any(|unit| matches!(*unit, 0x20 | 0x09 | 0x0a | 0x0b | 0x22));
    if !must_quote {
        return value;
    }
    let mut result = vec![b'"' as u16];
    let mut slashes = 0usize;
    for unit in value {
        if unit == b'\\' as u16 {
            slashes += 1;
        } else if unit == b'"' as u16 {
            result.extend(std::iter::repeat_n(b'\\' as u16, slashes * 2 + 1));
            result.push(unit);
            slashes = 0;
        } else {
            result.extend(std::iter::repeat_n(b'\\' as u16, slashes));
            result.push(unit);
            slashes = 0;
        }
    }
    result.extend(std::iter::repeat_n(b'\\' as u16, slashes * 2));
    result.push(b'"' as u16);
    result
}

fn canonical_local_path(path: &Path) -> Result<PathBuf, String> {
    let canonical = path
        .canonicalize()
        .map_err(|error| format!("resolving sandbox path {} failed: {error}", path.display()))?;
    let rendered = canonical.to_string_lossy().to_ascii_lowercase();
    if rendered.starts_with("\\\\.\\")
        || rendered.starts_with("\\\\?\\unc\\")
        || (rendered.starts_with("\\\\") && !rendered.starts_with("\\\\?\\"))
        || rendered.starts_with("//")
    {
        return Err(format!(
            "network and device paths cannot be granted to AppContainer: {}",
            path.display()
        ));
    }
    if is_volume_root(&canonical) {
        return Err("granting access to a whole volume is not allowed".to_string());
    }
    Ok(canonical)
}

fn is_volume_root(path: &Path) -> bool {
    let mut components = path.components();
    matches!(
        (components.next(), components.next(), components.next()),
        (
            Some(std::path::Component::Prefix(_)),
            Some(std::path::Component::RootDir),
            None
        ) | (Some(std::path::Component::RootDir), None, None)
    )
}

fn is_system_path(path: &Path) -> bool {
    let Some(system_root) = std::env::var_os("SystemRoot") else {
        return false;
    };
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    let Ok(root) = PathBuf::from(system_root).canonicalize() else {
        return false;
    };
    let path = path.to_string_lossy().to_lowercase();
    let root = root
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_lowercase();
    path == root
        || path
            .strip_prefix(&root)
            .is_some_and(|suffix| suffix.starts_with(['\\', '/']))
}

fn stage_powershell_modules(spec: &SandboxProcessSpec) -> Result<Option<PrivateTempDir>, String> {
    let is_powershell = spec.program.file_name().is_some_and(|name| {
        name.to_string_lossy()
            .eq_ignore_ascii_case("powershell.exe")
    });
    if !is_powershell {
        return Ok(None);
    }
    let Some(home) = spec.program.parent() else {
        return Ok(None);
    };
    let source = home.join("Modules");
    if !is_system_path(&source) {
        return Ok(None);
    }
    if !source.is_dir() {
        return Err("trusted PowerShell module directory is missing".to_string());
    }

    let modules = PrivateTempDir::create_under(&std::env::temp_dir(), "aw-private-ci-modules")?;
    let source_root = source
        .canonicalize()
        .map_err(|error| format!("resolving trusted PowerShell modules failed: {error}"))?;
    copy_module_tree(&source_root, &source_root, &modules.path().join("Modules"))?;
    Ok(Some(modules))
}

fn copy_module_tree(source_root: &Path, source: &Path, destination: &Path) -> Result<(), String> {
    fs::create_dir(destination)
        .map_err(|error| format!("creating staged PowerShell module directory failed: {error}"))?;
    let entries = fs::read_dir(source)
        .map_err(|error| format!("reading trusted PowerShell modules failed: {error}"))?;
    for entry in entries {
        let entry =
            entry.map_err(|error| format!("reading PowerShell module entry failed: {error}"))?;
        let source_path = entry.path();
        let metadata = fs::symlink_metadata(&source_path)
            .map_err(|error| format!("inspecting PowerShell module entry failed: {error}"))?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("trusted PowerShell modules contain a reparse point".to_string());
        }
        let canonical = source_path
            .canonicalize()
            .map_err(|error| format!("resolving PowerShell module entry failed: {error}"))?;
        if !canonical.starts_with(source_root) {
            return Err("trusted PowerShell module entry escaped its system directory".to_string());
        }
        let destination_path = destination.join(entry.file_name());
        if metadata.is_dir() {
            copy_module_tree(source_root, &canonical, &destination_path)?;
        } else if metadata.is_file() {
            fs::copy(&canonical, &destination_path)
                .map_err(|error| format!("staging PowerShell module file failed: {error}"))?;
        } else {
            return Err("trusted PowerShell module tree contains an unsupported file".to_string());
        }
    }
    Ok(())
}

fn path_is_granted(path: &Path, roots: &[String]) -> bool {
    let target = path
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_lowercase();
    roots.iter().any(|root| {
        let root = Path::new(root)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(root))
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        target == root
            || target
                .strip_prefix(&root)
                .is_some_and(|rest| rest.starts_with(['\\', '/']))
    })
}

struct WindowsSandboxProcess {
    process: OwnedHandle,
    job: OwnedHandle,
    timeout: Duration,
    stdin: Option<File>,
    stdout: Option<File>,
    stderr: Option<File>,
    acl_grants: Option<AclGrants>,
    powershell_modules: Option<PrivateTempDir>,
    profile: Option<AppContainerProfile>,
    temp: Option<PrivateTempDir>,
    released: bool,
}

impl WindowsSandboxProcess {
    fn cleanup(&mut self) {
        self.acl_grants.take();
        self.powershell_modules.take();
        self.temp.take();
        self.profile.take();
    }
}

impl SandboxProcess for WindowsSandboxProcess {
    fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>> {
        self.stdin.take().map(|file| Box::new(file) as _)
    }

    fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>> {
        self.stdout.take().map(|file| Box::new(file) as _)
    }

    fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>> {
        self.stderr.take().map(|file| Box::new(file) as _)
    }

    fn try_wait(&mut self) -> io::Result<Option<ProcessExit>> {
        let state = unsafe { WaitForSingleObject(self.process.as_raw_handle() as HANDLE, 0) };
        if state == WAIT_TIMEOUT {
            return Ok(None);
        }
        if state != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(self.process.as_raw_handle() as HANDLE, &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Some(ProcessExit {
            code: Some(code as i32),
        }))
    }

    fn wait(&mut self) -> io::Result<ProcessExit> {
        let deadline = Instant::now() + self.timeout;
        let mut timed_out = false;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let wait_ms = remaining.as_millis().min(u128::from(u32::MAX)) as u32;
            let state =
                unsafe { WaitForSingleObject(self.process.as_raw_handle() as HANDLE, wait_ms) };
            if state == WAIT_OBJECT_0 {
                break;
            }
            if state == WAIT_TIMEOUT {
                if Instant::now() >= deadline {
                    timed_out = true;
                    self.terminate();
                    let terminated = unsafe {
                        WaitForSingleObject(
                            self.process.as_raw_handle() as HANDLE,
                            windows_sys::Win32::System::Threading::INFINITE,
                        )
                    };
                    if terminated != WAIT_OBJECT_0 {
                        return Err(io::Error::last_os_error());
                    }
                    break;
                }
                continue;
            }
            return Err(io::Error::last_os_error());
        }
        // The top level command owns the CI result. Any remaining job children
        // are background work and must close inherited output handles before the
        // parent drains its pipes and releases the package SID ACLs.
        self.terminate();
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(self.process.as_raw_handle() as HANDLE, &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(ProcessExit {
            code: Some(if timed_out { 124 } else { code as i32 }),
        })
    }

    fn terminate(&mut self) {
        unsafe {
            TerminateJobObject(self.job.as_raw_handle() as HANDLE, 1);
        }
    }

    fn release(&mut self) {
        if !self.released {
            // A sandboxed command does not leave descendants behind after its
            // protocol completes. Terminate the remaining tree, then revoke
            // the package SID's filesystem access before returning.
            self.terminate();
            let _ = self.wait();
            self.cleanup();
            self.released = true;
        }
    }
}

impl Drop for WindowsSandboxProcess {
    fn drop(&mut self) {
        if !self.released {
            self.terminate();
            let _ = self.wait();
            self.cleanup();
        }
    }
}

fn configure_job_object(
    job_handle: HANDLE,
    timeout_secs: u64,
    is_exec_granted: bool,
) -> Result<(), String> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        | JOB_OBJECT_LIMIT_JOB_MEMORY
        | JOB_OBJECT_LIMIT_JOB_TIME;
    limits.BasicLimitInformation.ActiveProcessLimit = if is_exec_granted {
        ACTIVE_PROCESS_LIMIT
    } else {
        1
    };
    limits.BasicLimitInformation.PerJobUserTimeLimit = timeout_secs
        .max(1)
        .saturating_mul(WINDOWS_TICKS_PER_SECOND)
        .min(i64::MAX as u64) as i64;
    limits.JobMemoryLimit = JOB_MEMORY_LIMIT;
    // SAFETY: the pointer names a valid initialized limits structure.
    let configured = unsafe {
        SetInformationJobObject(
            job_handle,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if configured == 0 {
        return Err(last_error("configuring process resource limits"));
    }
    Ok(())
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

fn wide_os(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

fn last_error(action: &str) -> String {
    let error = unsafe { GetLastError() };
    format!("{action} failed (Windows error {error})")
}

fn unique_suffix() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default();
    format!(
        "{}-{time:x}-{:x}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn powershell() -> PathBuf {
        PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe")
    }

    fn run_script(workspace: &Path, command: String) -> (i32, String) {
        let program = powershell();
        let system_root = std::env::var_os("SystemRoot").expect("SystemRoot");
        let system32 = PathBuf::from(&system_root).join("System32");
        let environment = ["SystemRoot", "WINDIR", "PATH", "PATHEXT"]
            .into_iter()
            .filter_map(|name| std::env::var_os(name).map(|value| (name.into(), value)))
            .collect();
        let job = CapabilityJob {
            timeout_secs: 30,
            grants: CapabilityGrants {
                read_roots: vec![workspace.to_string_lossy().into_owned()],
                write_roots: vec![workspace.to_string_lossy().into_owned()],
                exec: true,
            },
            artifact_staging_dir: None,
        };
        let spec = SandboxProcessSpec {
            program: program.clone(),
            arguments: vec![
                "-NoLogo".into(),
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                command.into(),
            ],
            environment,
            current_dir: Some(workspace.to_path_buf()),
            bootstrap_read_paths: vec![
                program.clone(),
                system32,
                program.parent().unwrap().join("Modules"),
            ],
        };
        let mut process = WindowsSandboxBackend.spawn(&job, spec).unwrap();
        drop(process.take_stdin());
        let mut stdout = process.take_stdout().unwrap();
        let mut stderr = process.take_stderr().unwrap();
        let output = std::thread::spawn(move || {
            let mut result = Vec::new();
            let _ = stdout.read_to_end(&mut result);
            result
        });
        let errors = std::thread::spawn(move || {
            let mut result = Vec::new();
            let _ = stderr.read_to_end(&mut result);
            result
        });
        let exit = process.wait().unwrap();
        process.release();
        let output = output.join().unwrap();
        let errors = errors.join().unwrap();
        (
            exit.code.unwrap_or(-1),
            format!(
                "{}{}",
                String::from_utf8_lossy(&output),
                String::from_utf8_lossy(&errors)
            ),
        )
    }

    #[test]
    fn appcontainer_can_write_granted_target_and_cannot_write_outside_it() {
        let workspace = std::env::temp_dir().join(format!("aw-private-ci-{}", unique_suffix()));
        let outside =
            std::env::temp_dir().join(format!("aw-private-ci-outside-{}", unique_suffix()));
        fs::create_dir(&workspace).unwrap();
        let nested = workspace.join("existing-child");
        fs::create_dir(&nested).unwrap();
        let input = nested.join("existing-input.txt");
        fs::write(&input, "readable").unwrap();
        let output = nested.join("allowed.txt");
        let script = format!(
            "$ErrorActionPreference='Stop'; if ((Get-Content -LiteralPath '{}' -Raw) -ne 'readable') {{ exit 20 }}; Set-Content -LiteralPath '{}' -Value 'allowed'; try {{ Set-Content -LiteralPath '{}' -Value 'denied' -ErrorAction Stop; exit 21 }} catch {{}}; if (-not (Test-Path -LiteralPath '{}')) {{ exit 22 }}; exit 0",
            input.to_string_lossy().replace('\'', "''"),
            output.to_string_lossy().replace('\'', "''"),
            outside.to_string_lossy().replace('\'', "''"),
            output.to_string_lossy().replace('\'', "''")
        );
        let (code, diagnostic) = run_script(&workspace, script);
        assert_eq!(code, 0, "AppContainer script failed: {diagnostic}");
        assert!(output.is_file(), "granted target write did not complete");
        assert!(
            !outside.exists(),
            "AppContainer wrote outside the granted target"
        );
        fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn private_windows_ci_config_launches_only_through_appcontainer() {
        let workspace = std::env::temp_dir().join(format!("aw-private-ci-cli-{}", unique_suffix()));
        fs::create_dir(&workspace).unwrap();
        let output = workspace.join("sandbox-output.txt");
        let config_path =
            std::env::temp_dir().join(format!("aw-private-ci-config-{}.json", unique_suffix()));
        let program = powershell();
        let system_root = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
        let read_roots = vec![
            system_root.join("System32"),
            program.parent().unwrap().to_path_buf(),
        ];
        let config = serde_json::json!({
            "program": program,
            "arguments": [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                format!("if ((Test-Path Env:GH_TOKEN) -or (Test-Path Env:GITHUB_OUTPUT)) {{ exit 20 }}; if ($env:AW_PYTHON_VERSION -cne '3.14.11' -or $env:AW_RUST_VERSION -cne '1.100.1' -or $env:AW_ACTIONLINT_VERSION -cne '1.17.1' -or $env:AW_WRANGLER_VERSION -cne '4.158.0' -or $env:AW_TOOLCHAIN_POLICY_SHA256 -cne '{}' -or $env:AW_TOOLCHAIN_CENTRAL_SHA -cne '{}') {{ exit 21 }}; Set-Content -LiteralPath '{}' -Value 'isolated'", "a".repeat(64), "a".repeat(40), output.to_string_lossy().replace('\'', "''"))
            ],
            "current_dir": workspace,
            "read_roots": read_roots,
            "write_roots": [workspace],
            "environment": {
                "SystemRoot": system_root,
                "PATH": std::env::var("PATH").unwrap_or_default(),
                "PATHEXT": std::env::var("PATHEXT").unwrap_or_default(),
                "GH_TOKEN": "test-only-secret",
                "GITHUB_OUTPUT": output,
                "AW_PYTHON_VERSION": "3.14.11",
                "AW_RUST_VERSION": "1.100.1",
                "AW_ACTIONLINT_VERSION": "1.17.1",
                "AW_WRANGLER_VERSION": "4.158.0",
                "AW_TOOLCHAIN_POLICY_SHA256": "a".repeat(64),
                "AW_TOOLCHAIN_CENTRAL_SHA": "a".repeat(40)
            },
            "timeout_secs": 30
        });
        fs::write(&config_path, serde_json::to_vec(&config).unwrap()).unwrap();
        let code = run_config_file(&config_path).unwrap();
        assert_eq!(code, 0);
        assert_eq!(fs::read_to_string(&output).unwrap().trim(), "isolated");
        fs::remove_file(config_path).unwrap();
        fs::remove_dir_all(workspace).unwrap();
    }

    #[test]
    fn private_windows_ci_wall_timeout_terminates_the_process_tree() {
        let workspace =
            std::env::temp_dir().join(format!("aw-private-ci-timeout-{}", unique_suffix()));
        fs::create_dir(&workspace).unwrap();
        let config_path =
            std::env::temp_dir().join(format!("aw-private-ci-timeout-{}.json", unique_suffix()));
        let program = powershell();
        let system_root = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"));
        let config = serde_json::json!({
            "program": program,
            "arguments": ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 30"],
            "current_dir": workspace,
            "read_roots": [system_root.join("System32")],
            "write_roots": [workspace],
            "environment": {
                "SystemRoot": system_root,
                "PATH": std::env::var("PATH").unwrap_or_default(),
                "PATHEXT": std::env::var("PATHEXT").unwrap_or_default()
            },
            "timeout_secs": 1
        });
        fs::write(&config_path, serde_json::to_vec(&config).unwrap()).unwrap();
        let started = Instant::now();
        let code = run_config_file(&config_path).unwrap();
        assert_eq!(code, 124, "timed out CI command must fail");
        assert!(
            started.elapsed() < Duration::from_secs(25),
            "30-second process timeout did not terminate promptly; elapsed={:?}",
            started.elapsed()
        );
        fs::remove_file(config_path).unwrap();
        fs::remove_dir_all(workspace).unwrap();
    }
}
