//! Package-scoped key-value storage behind `$storage`. Ported from
//! `Windows/src/ScriptWidget.Core/Api/StorageModule.cs`.
//!
//! Each package has its own file, named by a hash of the package identity; a
//! package can never name or reach another package's keys. Values are bounded
//! and writes are atomic. Compare-and-set runs under the same lock as plain
//! writes, so app and widget updates do not lose records. Files are readable
//! by the user only.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::os::fd::AsRawFd;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sw_quickjs::HostResult;

use crate::api::policy;
use crate::executor::{ExecutionRequest, NativeModule};
use crate::json::{Object, ObjectExt, parse_object, stringify, stringify_object};

pub const MAXIMUM_VALUE_BYTES: usize = 256 * 1024;
pub const MAXIMUM_KEYS: usize = 1024;
pub const MAXIMUM_TOTAL_BYTES: usize = 8 * 1024 * 1024;
const MAXIMUM_KEY_BYTES: usize = 256;

pub struct StorageModule {
    directory: PathBuf,
}

/// A stable sidecar inode coordinates the Studio and widget service as well as
/// threads. Never lock the JSON inode itself: atomic rename replaces that inode.
/// Closing the descriptor releases the lock even after a process crash.
fn lock_for(file: &Path) -> std::io::Result<std::fs::File> {
    let lock_path = file.with_extension("json.lock");
    let lock = std::fs::OpenOptions::new().read(true).write(true).create(true)
        .mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(lock_path)?;
    if !lock.metadata()?.is_file() {
        return Err(std::io::Error::other("Invalid storage lock"));
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        // SAFETY: the live file descriptor belongs to this scope, and flock
        // does not take a pointer to user memory.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(lock);
        }
        let error = std::io::Error::last_os_error();
        if !matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted) {
            return Err(error);
        }
        if Instant::now() >= deadline { return Err(std::io::Error::other("[storage:busy]")); }
        std::thread::sleep(Duration::from_millis(10));
    }
}

impl StorageModule {
    pub fn new(directory: impl Into<PathBuf>) -> Self {
        Self { directory: directory.into() }
    }

    /// Reads a string value for native features such as toggle state; empty when missing.
    pub fn get_string(&self, package_id: &str, key: &str) -> String {
        self.locked(package_id, |file| match read(file).opt_object(key) {
            Some(entry) if entry.opt_string("t") == "s" => entry.opt_string("v"),
            _ => String::new(),
        }).unwrap_or_default()
    }

    /// Writes a string value on behalf of a native feature. Returns false when a limit rejects it.
    pub fn set_string(&self, package_id: &str, key: &str, value: &str) -> bool {
        if !valid_key(key) || !valid_value("s", value) {
            return false;
        }
        self.locked(package_id, |file| {
            let mut store = read(file);
            if !store.has(key) && store.len() >= MAXIMUM_KEYS {
                return false;
            }
            store.insert(key.to_owned(), json!({ "t": "s", "v": value }));
            self.write(file, &store)
        }).unwrap_or(false)
    }

    /// All stored entries of a package, for the records screen and tests.
    pub fn snapshot(&self, package_id: &str) -> Object {
        self.locked(package_id, read).unwrap_or_default()
    }

    pub fn clear(&self, package_id: &str) {
        let _ = self.locked(package_id, |file| {
            let _ = std::fs::remove_file(file);
        });
    }

    fn file_for(&self, package_id: &str) -> PathBuf {
        let name: String = Sha256::digest(package_id.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
        self.directory.join(format!("{name}.json"))
    }

    fn locked<T>(&self, package_id: &str, work: impl FnOnce(&Path) -> T) -> std::io::Result<T> {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.directory)?;
        let file = self.file_for(package_id);
        let _guard = lock_for(&file)?;
        Ok(work(&file))
    }

    fn write(&self, file: &Path, store: &Object) -> bool {
        self.write_guarded(file, store, || true).unwrap_or(false)
    }

    // Revalidate after the temporary file is durable, while the cross-process
    // transaction lock is still held, immediately before publishing it.
    fn write_guarded(&self, file: &Path, store: &Object, owner_is_current: impl FnOnce() -> bool) -> Result<bool, String> {
        let text = stringify_object(store);
        if text.len() > MAXIMUM_TOTAL_BYTES {
            return Ok(false);
        }
        let mut revoked = false;
        let temporary = file.with_extension("json.tmp");
        let written = (|| -> std::io::Result<()> {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.directory)?;
            // The temporary name is fixed and guarded by the file's lock; a stale one is replaced.
            let _ = std::fs::remove_file(&temporary);
            let mut output = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temporary)?;
            output.write_all(text.as_bytes())?;
            output.sync_all()?;
            if !owner_is_current() {
                revoked = true;
                return Err(std::io::Error::other("Storage owner revoked"));
            }
            std::fs::rename(&temporary, file)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        if revoked { return Err("[storage:cancelled]".into()); }
        Ok(written.is_ok())
    }
}

impl NativeModule for StorageModule {
    fn handles(&self, operation: &str) -> bool {
        operation.starts_with("storage.")
    }

    fn call(&self, request: &ExecutionRequest<'_>, operation: &str, payload: Option<&str>) -> HostResult {
        self.call_guarded(request, operation, payload, || true)
    }
}

impl StorageModule {
    pub fn call_guarded(&self, request: &ExecutionRequest<'_>, operation: &str, payload: Option<&str>, owner_is_current: impl Fn() -> bool) -> HostResult {
        let arguments = match payload {
            Some(payload) => parse_object(payload)?,
            None => Object::new(),
        };
        let key = arguments.opt_string("key");
        let writes = matches!(operation, "storage.set" | "storage.cas" | "storage.remove" | "storage.clear");
        if writes && policy::is_timeline_projection(request) {
            return Ok(Some("false".into()));
        }
        let flag = |value: bool| Ok(Some(if value { "true" } else { "false" }.to_owned()));
        self.locked(&request.package_id, |file| {
            let current = || !request.session.finished() && owner_is_current();
            if !current() { return Err("[storage:cancelled]".into()); }
            match operation {
            "storage.get" => Ok(Some(match read(file).opt_object(&key) {
                Some(entry) if valid_key(&key) => stringify_object(entry),
                _ => "null".into(),
            })),
            "storage.keys" => {
                let mut keys: Vec<String> = read(file).keys().cloned().collect();
                keys.sort_unstable();
                Ok(Some(stringify(&json!(keys))))
            }
            "storage.set" => {
                let value = arguments.opt_string("v");
                let kind = arguments.opt_string("t");
                if !valid_key(&key) || !valid_value(&kind, &value) {
                    return flag(false);
                }
                let mut store = read(file);
                if !store.has(&key) && store.len() >= MAXIMUM_KEYS {
                    return flag(false);
                }
                store.insert(key.clone(), json!({ "t": kind, "v": value }));
                flag(self.write_guarded(file, &store, current)?)
            }
            "storage.cas" => {
                let value = arguments.opt_string("v");
                let kind = arguments.opt_string("t");
                let expected = arguments.opt_string("expected");
                if !valid_key(&key) || !valid_value(&kind, &value) || expected.len() > MAXIMUM_VALUE_BYTES {
                    return flag(false);
                }
                let mut store = read(file);
                // A missing key matches an empty string or an empty object.
                let matches = match store.opt_object(&key) {
                    None => expected == if kind == "s" { "" } else { "{}" },
                    Some(current) => current.opt_string("t") == kind && current.opt_string("v") == expected,
                };
                if !matches || (!store.has(&key) && store.len() >= MAXIMUM_KEYS) {
                    return flag(false);
                }
                store.insert(key.clone(), json!({ "t": kind, "v": value }));
                flag(self.write_guarded(file, &store, current)?)
            }
            "storage.remove" => {
                if !valid_key(&key) {
                    return flag(false);
                }
                let mut store = read(file);
                store.shift_remove(&key);
                flag(self.write_guarded(file, &store, current)?)
            }
            "storage.clear" => {
                if !current() { return Err("[storage:cancelled]".into()); }
                flag(match std::fs::remove_file(file) {
                    Ok(()) => true,
                    Err(error) => error.kind() == std::io::ErrorKind::NotFound,
                })
            },
            _ => Err(format!("Unsupported operation {operation}")),
            }
        }).map_err(|_| "[storage:busy]".to_owned())?
    }
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= MAXIMUM_KEY_BYTES
}

fn valid_value(kind: &str, value: &str) -> bool {
    if value.len() > MAXIMUM_VALUE_BYTES {
        return false;
    }
    match kind {
        "s" => true,
        "j" => matches!(serde_json::from_str::<Value>(value), Ok(Value::Object(_))),
        _ => false,
    }
}

/// The stored entries; a missing, oversized or damaged file reads as empty.
fn read(file: &Path) -> Object {
    match std::fs::metadata(file) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAXIMUM_TOTAL_BYTES as u64 => {}
        _ => return Object::new(),
    }
    std::fs::read_to_string(file).ok().and_then(|text| parse_object(&text).ok()).unwrap_or_default()
}

#[cfg(test)]
mod storage_lock_tests {
    use super::*;
    use crate::{MemoryPackageFiles, PreparedPackage};

    #[test]
    fn independent_process_cannot_enter_held_storage_transaction() {
        const CHILD: &str = "SW_TEST_STORAGE_LOCK_CHILD";
        if let Some(path) = std::env::var_os(CHILD) {
            let path = PathBuf::from(path);
            assert!(lock_for(&path).is_err(), "another process bypassed the storage lock");
            return;
        }
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).expect("random test directory");
        let directory = std::env::temp_dir().join(format!("sw-storage-lock-{}-{}", std::process::id(), u64::from_ne_bytes(random)));
        std::fs::create_dir(&directory).unwrap();
        let file = directory.join("record.json");
        let lock = lock_for(&file).expect("parent lock");
        let outcome = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "api::storage::storage_lock_tests::independent_process_cannot_enter_held_storage_transaction", "--nocapture"])
            .env(CHILD, &file).output().unwrap();
        assert!(outcome.status.success(), "{}", String::from_utf8_lossy(&outcome.stdout));
        assert!(String::from_utf8_lossy(&outcome.stdout).contains("1 passed"), "child test did not execute");
        drop(lock);
        assert!(lock_for(&file).is_ok());
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn revoked_owner_cannot_mutate_storage_and_lock_is_released() {
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).expect("random test directory");
        let directory = std::env::temp_dir().join(format!("sw-storage-owner-{}-{}", std::process::id(), u64::from_ne_bytes(random)));
        let storage = StorageModule::new(&directory);
        let prepared = PreparedPackage::default();
        let files = MemoryPackageFiles::default();
        let mut request = ExecutionRequest::new(&prepared, &files);
        request.package_id = "a".into();
        assert!(storage.set_string("a", "count", "1"));
        let data = r#"{"key":"count","t":"s","expected":"1","v":"2"}"#;
        assert!(storage.call_guarded(&request, "storage.cas", Some(data), || false).is_err());
        assert_eq!(storage.get_string("a", "count"), "1");
        // The first check passes, but authority is revoked before publication.
        let checks = std::cell::Cell::new(0);
        let revoked = storage.call_guarded(&request, "storage.cas", Some(data), || {
            checks.set(checks.get() + 1);
            checks.get() == 1
        });
        assert_eq!(revoked.unwrap_err(), "[storage:cancelled]");
        assert_eq!(storage.get_string("a", "count"), "1");
        assert!(!storage.file_for("a").with_extension("json.tmp").exists());
        assert_eq!(storage.call_guarded(&request, "storage.cas", Some(data), || true).unwrap().as_deref(), Some("true"));
        assert_eq!(storage.get_string("a", "count"), "2");
        assert_eq!(storage.get_string("b", "count"), "");
        std::fs::remove_dir_all(directory).unwrap();
    }
}
