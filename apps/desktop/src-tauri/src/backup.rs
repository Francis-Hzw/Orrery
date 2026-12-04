//! Versioned offline archives. Only fixed application files are accepted.
use std::{collections::BTreeMap, fs, path::Path, process::{Command, Stdio}, time::{SystemTime, UNIX_EPOCH, Instant, Duration}};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use crate::{settings, process_tree::ProcessTree};

const DATABASES: &[&str] = &["checkpoints.sqlite", "context.sqlite", "changes.sqlite", "tasks.sqlite"];
const SAFE_ENV: &[&str] = &["ORRERY_PROVIDER", "ORRERY_MODEL", "ORRERY_MODEL_TOOL_CALLING", "ORRERY_CUSTOM_PROTOCOL", "ORRERY_SEARCH_ENABLED", "ORRERY_SEARCH_PROVIDER", "ORRERY_TASK_MAX_CALLS", "ORRERY_TASK_MAX_TOKENS", "ORRERY_TASK_MAX_OUTPUT", "ORRERY_DISTILL", "ORRERY_AGENT_OFFLOAD", "ORRERY_OFFLOAD_THRESHOLD", "ORRERY_OFFLOAD_LIVE_WINDOW", "ORRERY_OFFLOAD_PROTECT", "ORRERY_CONTEXT_WINDOW", "ORRERY_CONTEXT_RESPONSE_RESERVE", "ORRERY_CONTEXT_PROFILES", "ORRERY_DISTILL_MAX_ENTRIES", "ORRERY_DISTILL_MAX_TOKENS", "ORRERY_DISTILL_MAX_CONCURRENT", "ORRERY_DISTILL_TIMEOUT_MS", "ORRERY_DISTILL_MAX_QUEUED"];
const MAX_BYTES: u64 = 64 * 1024 * 1024;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry { data: String, sha256: String }
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive { format: String, version: u32, created: u64, files: BTreeMap<String, Entry>, settings: BTreeMap<String, String> }
fn stamp() -> u128 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos() }
fn allowed(name: &str) -> bool { name == "team.json" || DATABASES.iter().any(|db| name == *db || name == format!("{db}-wal")) }
fn regular(file: &Path) -> Result<(), String> {
    let m = fs::symlink_metadata(file).map_err(|_| "无法读取备份文件信息")?;
    if !m.is_file() || m.file_type().is_symlink() { return Err("备份不接受符号链接或目录".into()); }
    #[cfg(windows)] { use std::os::windows::fs::MetadataExt; if m.file_attributes() & 0x400 != 0 { return Err("备份不接受重解析点".into()); } }
    Ok(())
}
fn hash(data: &[u8]) -> String { format!("{:x}", Sha256::digest(data)) }
fn collect(app_data: &Path) -> Result<Archive, String> {
    let mut files = BTreeMap::new(); let mut total = 0;
    for name in DATABASES.iter().flat_map(|name| [name.to_string(), format!("{name}-wal")]).chain(["team.json".into()]) {
        let file = app_data.join("harness").join(&name);
        if !file.exists() { continue; }
        regular(&file)?;
        total += fs::metadata(&file).map_err(|_| "无法读取数据大小")?.len();
        if total > MAX_BYTES { return Err("数据超过 64 MiB，本版备份暂不支持该大小".into()); }
        let data = fs::read(file).map_err(|_| "无法读取应用数据")?;
        files.insert(name, Entry { sha256: hash(&data), data: STANDARD.encode(data) });
    }
    let settings = settings::Settings::load(app_data)?.extra_env.into_iter().filter(|(name, _)| SAFE_ENV.contains(&name.as_str())).collect();
    Ok(Archive { format: "orrery-backup".into(), version: 1, created: (stamp() / 1_000_000_000) as u64, files, settings })
}
fn decode(archive: &Archive) -> Result<BTreeMap<String, Vec<u8>>, String> {
    if archive.format != "orrery-backup" || archive.version != 1 { return Err("不支持的备份格式或版本".into()); }
    if archive.settings.iter().any(|(key, value)| !SAFE_ENV.contains(&key.as_str()) || value.len() > 65536) { return Err("备份包含不允许恢复的配置".into()); }
    let mut files = BTreeMap::new(); let mut total = 0;
    for (name, entry) in &archive.files {
        if !allowed(name) { return Err("备份包含未允许的文件名".into()); }
        let data = STANDARD.decode(&entry.data).map_err(|_| "备份编码损坏")?;
        total += data.len() as u64;
        if total > MAX_BYTES || hash(&data) != entry.sha256 { return Err("备份大小或校验和不符，未恢复任何数据".into()); }
        if name.ends_with(".sqlite") && !data.starts_with(b"SQLite format 3\0") { return Err("备份数据库格式无效".into()); }
        if let Some(db) = name.strip_suffix("-wal") { if !archive.files.contains_key(db) { return Err("备份 WAL 缺少对应数据库".into()); } }
        if name == "team.json" { serde_json::from_slice::<serde_json::Value>(&data).map_err(|_| "团队配置格式无效")?; }
        files.insert(name.clone(), data);
    }
    Ok(files)
}
pub fn create(app_data: &Path, destination: &Path) -> Result<(), String> {
    let parent = destination.parent().ok_or("未选择备份目录")?.canonicalize().map_err(|_| "备份目录不存在")?;
    let root = app_data.canonicalize().map_err(|_| "应用目录不存在")?;
    if parent.starts_with(&root) { return Err("请选择应用数据目录以外的位置保存备份".into()); }
    let archive = collect(app_data)?;
    let temp = parent.join(format!(".orrery-backup-{}.tmp", stamp()));
    let result = (|| {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().create_new(true).write(true).open(&temp).map_err(|_| "无法创建备份文件")?;
        file.write_all(&serde_json::to_vec(&archive).map_err(|_| "无法编码备份")?).and_then(|_| file.sync_all()).map_err(|_| "无法写入备份")?;
        fs::rename(&temp, destination).map_err(|_| "无法保存备份文件")
    })();
    if result.is_err() { let _ = fs::remove_file(temp); }
    result.map_err(String::from)
}
fn verify_databases(resources: &Path, directory: &Path) -> Result<(), String> {
    // Fixed code and fixed DB names; backup contents can never become shell/code arguments.
    let script = r#"
const{DatabaseSync}=require('node:sqlite');const fs=require('node:fs'),p=require('node:path');
const schema={
'checkpoints.sqlite':{checkpoints:['thread_id','checkpoint_ns','checkpoint_id','parent_checkpoint_id','type','checkpoint','metadata_type','metadata'],writes:['thread_id','checkpoint_ns','checkpoint_id','task_id','idx','channel','type','value']},
'context.sqlite':{conclusions:['id','thread_id','kind','title','summary','body','tokens_body','created_at'],context_events:['seq','thread_id','run_id','kind','detail','created_at']},
'changes.sqlite':{changes:['id','thread','task','path','before','after','state','created']},
'tasks.sqlite':{tasks:['id','thread','calls','models','searches','tokens','status','created','reason','maxCalls','maxTokens']}};
for(const[n,tables]of Object.entries(schema)){const f=p.join(process.argv[1],n);if(!fs.existsSync(f))continue;const d=new DatabaseSync(f,{readOnly:true});try{const r=d.prepare('PRAGMA quick_check').all();if(r.length!==1||Object.values(r[0])[0]!=='ok')process.exit(2);if(Number(Object.values(d.prepare('PRAGMA user_version').get())[0])>1)process.exit(3);for(const[t,cols]of Object.entries(tables)){const found=new Set(d.prepare('PRAGMA table_info('+t+')').all().map(r=>r.name));if(cols.some(c=>!found.has(c)))process.exit(4);}}finally{d.close();}}
"#;
    let mut command = Command::new(resources.join("orrery-harness.exe"));
    command.arg("-e").arg(script).arg(directory).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
    let mut child = ProcessTree::spawn(&mut command).map_err(|_| "无法启动数据库校验进程")?;
    let started = Instant::now();
    loop {
        match child.try_wait().map_err(|_| "数据库校验进程异常")? {
            Some(status) => return if status.success() { Ok(()) } else { Err("备份数据库完整性检查失败或版本不受支持".into()) },
            None if started.elapsed() < Duration::from_secs(20) => std::thread::sleep(Duration::from_millis(50)),
            None => return Err("数据库校验超时，未恢复数据".into()),
        }
    }
}
pub fn restore(app_data: &Path, source: &Path, resources: &Path) -> Result<(), String> {
    regular(source)?;
    if fs::metadata(source).map_err(|_| "无法读取备份")?.len() > MAX_BYTES * 2 { return Err("备份文件过大".into()); }
    let archive: Archive = serde_json::from_slice(&fs::read(source).map_err(|_| "无法读取备份")?).map_err(|_| "备份格式无效")?;
    let files = decode(&archive)?;
    let stage = app_data.join(format!("restore-stage-{}", stamp()));
    fs::create_dir(&stage).map_err(|_| "无法建立恢复暂存目录")?;
    let result = (|| {
        for (name, data) in &files { fs::write(stage.join(name), data).map_err(|_| "无法暂存备份数据")?; }
        verify_databases(resources, &stage)?;
        let recovery_name = format!("before-restore-{}", stamp());
        let recovery = app_data.join("recovery").join(&recovery_name);
        fs::create_dir_all(&recovery).map_err(|_| "无法创建恢复前的数据副本")?;
        let settings_file = app_data.join("settings.json");
        if settings_file.exists() { fs::copy(&settings_file, recovery.join("settings.json")).map_err(|_| "无法备份原设置")?; }
        else { fs::write(recovery.join("settings-absent"), []).map_err(|_| "无法记录原设置状态")?; }
        // This marker is cleared only after both directory swap and settings merge succeed.
        fs::write(app_data.join("restore-pending.json"), serde_json::to_vec(&recovery_name).unwrap()).map_err(|_| "无法记录恢复事务")?;
        let applied = (|| {
            let data = app_data.join("harness");
            if data.exists() { fs::rename(&data, recovery.join("harness")).map_err(|_| "无法备份当前数据库，可能仍被占用")?; }
            fs::rename(&stage, &data).map_err(|_| "无法替换应用数据")?;
            settings::write(app_data, None, &archive.settings, &[])?;
            fs::remove_file(app_data.join("restore-pending.json")).map_err(|_| "无法提交恢复事务")?;
            Ok(())
        })();
        if applied.is_err() { recover_pending(app_data)?; }
        applied
    })();
    if stage.exists() { let _ = fs::remove_dir_all(stage); }
    result
}
/// A crash during restore reverts before the next sidecar opens a database.
pub fn recover_pending(app_data: &Path) -> Result<(), String> {
    let marker = app_data.join("restore-pending.json");
    if !marker.exists() { return Ok(()); }
    let name: String = serde_json::from_slice(&fs::read(&marker).map_err(|_| "无法读取恢复事务")?).map_err(|_| "恢复事务格式无效")?;
    if !name.starts_with("before-restore-") || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') { return Err("恢复事务路径无效".into()); }
    let recovery = app_data.join("recovery").join(&name);
    let previous = recovery.join("harness");
    let current = app_data.join("harness");
    if previous.exists() {
        if current.exists() { fs::rename(&current, recovery.join(format!("failed-{}", stamp()))).map_err(|_| "无法移开未完成恢复的数据")?; }
        fs::rename(previous, current).map_err(|_| "无法回滚原数据库")?;
    }
    if recovery.join("settings.json").exists() { fs::copy(recovery.join("settings.json"), app_data.join("settings.json")).map_err(|_| "无法回滚原设置")?; }
    else if recovery.join("settings-absent").exists() && app_data.join("settings.json").exists() { fs::remove_file(app_data.join("settings.json")).map_err(|_| "无法回滚原设置状态")?; }
    fs::remove_file(marker).map_err(|_| "无法完成恢复回滚")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn archive() -> Archive { Archive { format: "orrery-backup".into(), version: 1, created: 0, files: BTreeMap::new(), settings: BTreeMap::new() } }
    #[test]
    fn rejects_paths_credentials_and_tampering() {
        let mut a = archive(); a.files.insert("../settings.json".into(), Entry { data: "".into(), sha256: hash(&[]) }); assert!(decode(&a).is_err());
        let mut a = archive(); a.settings.insert("ANY_API_KEY".into(), "secret".into()); assert!(decode(&a).is_err());
        let mut a = archive(); a.files.insert("context.sqlite".into(), Entry { data: STANDARD.encode(b"SQLite format 3\0"), sha256: "wrong".into() }); assert!(decode(&a).is_err());
        let mut a = archive(); a.version = 2; assert!(decode(&a).is_err());
        let mut a = archive(); a.files.insert("context.sqlite-wal".into(), Entry { data: "".into(), sha256: hash(&[]) }); assert!(decode(&a).is_err());
    }
    #[test]
    fn offline_roundtrip_keeps_current_credentials_and_restores_wal() {
        let root = std::env::temp_dir().join(format!("orrery-backup-roundtrip-{}", stamp()));
        let app = root.join("app"); fs::create_dir_all(app.join("harness")).unwrap();
        let resources = Path::new(env!("CARGO_MANIFEST_DIR")).join("harness");
        assert!(resources.join("orrery-harness.exe").is_file(), "bundled test runtime is required");
        settings::write(&app, None, &BTreeMap::from([("FIXTURE_API_KEY".into(), "first-secret".into()), ("ORRERY_TASK_MAX_CALLS".into(), "9".into())]), &[]).unwrap();
        let script = r#"const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec("PRAGMA journal_mode=WAL;CREATE TABLE tasks(id TEXT,thread TEXT,calls INTEGER,models INTEGER,searches INTEGER,tokens INTEGER,status TEXT,created TEXT,reason TEXT,maxCalls INTEGER,maxTokens INTEGER);INSERT INTO tasks VALUES('original','thread',1,1,0,20,'stopped','2026',NULL,9,1000)");process.exit(0);"#;
        let mut command = Command::new(resources.join("orrery-harness.exe"));
        command.arg("-e").arg(script).arg(app.join("harness/tasks.sqlite")).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)] { use std::os::windows::process::CommandExt; command.creation_flags(0x08000000); }
        assert!(command.status().unwrap().success());
        fs::write(app.join("harness/team.json"), r#"{"enabled":false,"experts":[]}"#).unwrap();
        let target = root.join("fixture.orrery"); create(&app, &target).unwrap();
        let text = fs::read_to_string(&target).unwrap(); assert!(!text.contains("first-secret")); assert!(!text.contains("FIXTURE_API_KEY"));
        settings::write(&app, None, &BTreeMap::from([("FIXTURE_API_KEY".into(), "current-secret".into()), ("ORRERY_TASK_MAX_CALLS".into(), "99".into())]), &[]).unwrap();
        fs::write(app.join("harness/team.json"), "{}").unwrap();
        restore(&app, &target, &resources).unwrap();
        assert!(fs::read_to_string(app.join("harness/team.json")).unwrap().contains("experts"));
        let values = settings::Settings::load(&app).unwrap().extra_env;
        assert!(values.contains(&("FIXTURE_API_KEY".into(), "current-secret".into())));
        assert!(values.contains(&("ORRERY_TASK_MAX_CALLS".into(), "9".into())));
        assert_eq!(fs::read_dir(app.join("recovery")).unwrap().count(), 1);
        assert!(!app.join("restore-pending.json").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn recovery_reverts_directory_and_settings() {
        let root = std::env::temp_dir().join(format!("orrery-restore-test-{}", stamp()));
        let old = root.join("recovery/before-restore-123"); fs::create_dir_all(old.join("harness")).unwrap(); fs::create_dir_all(root.join("harness")).unwrap();
        fs::write(old.join("harness/fixture"), "original").unwrap(); fs::write(root.join("harness/fixture"), "replacement").unwrap();
        fs::write(old.join("settings.json"), "original-settings").unwrap(); fs::write(root.join("settings.json"), "replacement-settings").unwrap();
        fs::write(root.join("restore-pending.json"), "\"before-restore-123\"").unwrap();
        recover_pending(&root).unwrap(); assert_eq!(fs::read_to_string(root.join("harness/fixture")).unwrap(), "original");
        assert_eq!(fs::read_to_string(root.join("settings.json")).unwrap(), "original-settings"); assert!(!root.join("restore-pending.json").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
