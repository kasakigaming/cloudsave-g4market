//! Cầu HTTP headless: cho G4Play launcher điều khiển engine SaveKeeper mà không
//! cần cửa sổ Tauri. `cloudsave_lib::serve(port)` dựng AppState + HTTP server nhỏ
//! (tự viết trên tokio) expose các lệnh dưới dạng `POST /invoke/<cmd>` (body JSON).
//!
//! Frontend đổi `invoke(cmd,args)` → `fetch(/invoke/cmd, args)`; shim đó phơi ra
//! đúng các lệnh ở đây. Nhóm core (Steam/scan/local/cloud/auth) chạy thật; nhóm
//! phụ (Steam Cloud OCR, backgrounds, updater) trả mặc định an toàn để UI load.

use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::commands;
use crate::error::{Error, Result};
use crate::state::AppState;

pub async fn run(port: u16) {
    let state = Arc::new(AppState::new());
    let listener = match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) => {
            log::error!("headless server không bind được cổng {port}: {e}");
            return;
        }
    };
    log::info!("headless server chạy ở http://127.0.0.1:{port}");

    loop {
        let (sock, _) = match listener.accept().await {
            Ok(x) => x,
            Err(_) => continue,
        };
        let st = state.clone();
        tokio::spawn(async move { handle(sock, st).await });
    }
}

async fn handle(mut sock: TcpStream, st: Arc<AppState>) {
    let (method, path, body) = match read_request(&mut sock).await {
        Some(x) => x,
        None => return,
    };

    if method == "OPTIONS" {
        let _ = write_resp(&mut sock, "204 No Content", "text/plain", "").await;
        return;
    }

    let (status, out) = if method == "POST" && path.starts_with("/invoke/") {
        let cmd = &path["/invoke/".len()..];
        let args: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
        match dispatch(cmd, &args, &st).await {
            Ok(v) => ("200 OK", v.to_string()),
            Err(e) => ("400 Bad Request", json!({ "error": format!("{e}") }).to_string()),
        }
    } else if path == "/api/health" {
        ("200 OK", json!({ "ok": true, "engine": "savekeeper" }).to_string())
    } else {
        ("404 Not Found", json!({ "error": "not found" }).to_string())
    };

    let _ = write_resp(&mut sock, status, "application/json; charset=utf-8", &out).await;
}

/// Thực thi một lệnh. Nhóm core chạy thật; nhóm phụ trả mặc định an toàn.
async fn dispatch(cmd: &str, a: &Value, st: &AppState) -> Result<Value> {
    let u32a = |k: &str| a.get(k).and_then(Value::as_u64).map(|v| v as u32);
    let stra = |k: &str| a.get(k).and_then(Value::as_str).map(str::to_owned);
    let boola = |k: &str| a.get(k).and_then(Value::as_bool).unwrap_or(false);
    let get_sb = || st.supabase.as_ref().ok_or(Error::NotConfigured);

    macro_rules! v {
        ($e:expr) => {
            serde_json::to_value($e).map_err(|e| Error::Other(e.to_string()))
        };
    }

    match cmd {
        // ── Steam ──
        "detect_steam" => {
            let steam = st.steam()?;
            let appinfo = st.appinfo().await?;
            v!(commands::SteamStatus {
                root: steam.root.to_string_lossy().into_owned(),
                library_count: steam.libraries.len(),
                users: steam.users.clone(),
                appinfo_apps: appinfo.app_ids().count(),
                active_account: st.watch_account(),
            })
        }
        "steam_account" => v!(commands::steam_account_info(st)),
        "set_account" => {
            if let Some(id) = u32a("accountId") {
                st.set_watch_account(id);
            }
            Ok(Value::Null)
        }
        "list_games" => {
            let id = u32a("accountId").ok_or_else(|| Error::Other("thiếu accountId".into()))?;
            v!(commands::candidates(st, id).await?)
        }
        "scan_game" => {
            let id = u32a("accountId").ok_or_else(|| Error::Other("thiếu accountId".into()))?;
            let app_id = u32a("appId").ok_or_else(|| Error::Other("thiếu appId".into()))?;
            let scanner = crate::scan::Scanner {
                steam: st.steam()?,
                appinfo: st.appinfo().await?,
                manifest: st.manifest().await,
                account_id: id,
            };
            let scan = tokio::task::spawn_blocking(move || scanner.scan_app(app_id))
                .await
                .map_err(|e| Error::Other(e.to_string()))?;
            v!(scan)
        }
        "running_games" => v!(st.running_games().await),

        // ── Local ──
        "list_local" => match u32a("appId") {
            Some(id) => v!(st.store.list_app(id)?),
            None => v!(st.store.list(stra("gameSlug").as_deref())?),
        },
        "scan_all" => {
            let id = u32a("accountId").ok_or_else(|| Error::Other("thiếu accountId".into()))?;
            st.set_watch_account(id);
            let games = commands::candidates(st, id).await?;
            let total = games.len();
            let mut report = commands::ScanAllReport { total, ..Default::default() };
            for g in &games {
                if st.is_running(g.app_id) {
                    report.skipped_running += 1;
                    continue;
                }
                match st
                    .capture_game(id, g.app_id, crate::local_store::Trigger::ScanAll)
                    .await
                {
                    Ok(crate::local_store::CaptureOutcome::Created { .. }) => report.created += 1,
                    Ok(crate::local_store::CaptureOutcome::Unchanged { .. }) => report.unchanged += 1,
                    Ok(crate::local_store::CaptureOutcome::Empty) => report.empty += 1,
                    Err(e) => {
                        report.failed += 1;
                        report.errors.push(format!("{}: {e}", g.title));
                    }
                }
            }
            v!(report)
        }
        "restore_local" => {
            let snap = st.store.get(&stra("snapshotId").unwrap_or_default())?;
            let app_id = snap
                .steam_appid
                .ok_or_else(|| Error::Other("bản lưu không gắn appid".into()))?;
            commands::refuse_if_running(st, app_id)?;
            let plan = commands::restore_plan(st, Some(snap.account_id))?;
            let ctx = commands::context_for(st, plan.target_account, app_id)?;
            let store = st.store.clone();
            let r = tokio::task::spawn_blocking(move || {
                crate::restore::run_local(&store, &snap, &ctx, plan, &crate::restore::default_safety_root(), |_| {})
            })
            .await
            .map_err(|e| Error::Other(e.to_string()))??;
            v!(r)
        }

        // ── Cloud / auth ──
        "supabase_configured" => v!(st.supabase.is_some()),
        "current_session" => {
            let s = match &st.supabase {
                Some(sb) => sb.session().await,
                None => None,
            };
            v!(s)
        }
        "sign_in" => {
            let sb = get_sb()?;
            v!(sb
                .sign_in(&stra("email").unwrap_or_default(), &stra("password").unwrap_or_default())
                .await?)
        }
        "sign_up" => {
            let sb = get_sb()?;
            v!(sb
                .sign_up(&stra("email").unwrap_or_default(), &stra("password").unwrap_or_default())
                .await?)
        }
        "sign_out" => {
            if let Some(sb) = &st.supabase {
                sb.sign_out().await;
            }
            Ok(Value::Null)
        }
        "list_snapshots" => {
            let sb = get_sb()?;
            match u32a("appId") {
                Some(id) => sb.list_snapshots_for_app(id).await,
                None => sb.list_snapshots(stra("gameSlug").as_deref()).await,
            }
        }
        "cloud_games" => {
            let sb = get_sb()?;
            if sb.session().await.is_none() {
                return Err(Error::NotAuthenticated);
            }
            let rows = sb.cloud_game_rows().await?;
            let mut games = commands::summarize_cloud_games(&rows);
            for g in games.iter_mut().filter(|g| crate::art::is_placeholder(&g.title)) {
                g.title = st.title_of(g.app_id).await;
            }
            v!(games)
        }
        "push_local" => {
            let sb = get_sb()?;
            if sb.session().await.is_none() {
                return Err(Error::NotAuthenticated);
            }
            let snap = st.store.get(&stra("snapshotId").unwrap_or_default())?;
            v!(crate::backup::push(sb, &st.store, &snap, &st.device, boola("force"), |_| {}).await?)
        }
        "restore_snapshot" => {
            let sid = stra("snapshotId").unwrap_or_default();
            let app_id = u32a("appId").ok_or_else(|| Error::Other("thiếu appId".into()))?;
            commands::refuse_if_running(st, app_id)?;
            let sb = get_sb()?;
            let source = sb.snapshot_account(&sid).await;
            let plan = commands::restore_plan(st, source)?;
            let ctx = commands::context_for(st, plan.target_account, app_id)?;
            v!(crate::restore::run_remote(sb, &sid, &ctx, plan, &crate::restore::default_safety_root(), |_| {}).await?)
        }
        "delete_snapshot" => {
            let sb = get_sb()?;
            let sid = stra("snapshotId").unwrap_or_default();
            sb.delete_snapshot(&sid).await?;
            st.store.forget_remote(&sid)?;
            v!(sb.gc().await?)
        }
        "reconcile_cloud" => {
            let Some(sb) = &st.supabase else { return v!(0usize) };
            if sb.session().await.is_none() {
                return v!(0usize);
            }
            match sb.remote_ids().await? {
                Some(alive) => v!(st.store.forget_missing_remote(&alive)?),
                None => v!(0usize),
            }
        }

        // ── Khác ──
        "refresh_manifest" => v!(st.reload_manifest().await?),
        "device_info" => Ok(json!({
            "id": st.device.id,
            "name": st.device.name,
            "store": st.store.root().to_string_lossy(),
        })),
        "app_version" => v!(env!("CARGO_PKG_VERSION")),

        // ── Defer: mặc định an toàn để UI load (hỗ trợ đầy đủ ở bước sau) ──
        "steam_cloud_status" => Ok(json!({
            "account_id": Value::Null, "state": "unknown", "steam_running": false,
            "logged_in": false, "auto_disable": false, "busy": false, "error": Value::Null
        })),
        "set_steam_cloud" | "set_auto_disable_steam_cloud" => Ok(json!({
            "account_id": Value::Null, "state": "unknown", "steam_running": false,
            "logged_in": false, "auto_disable": boola("on"), "busy": false, "error": Value::Null
        })),
        "list_backgrounds" | "web_backgrounds" => Ok(json!([])),
        "pick_backgrounds" => Ok(json!({ "added": [], "skipped": [], "errors": [] })),
        "remove_background" | "ui_ready" => Ok(Value::Null),
        "check_update" | "check_ui_update" => Ok(Value::Null),
        "ui_info" => Ok(json!({})),
        "install_update" | "apply_ui_update" => {
            Err(Error::Other("cập nhật chạy ở app SaveKeeper gốc".into()))
        }
        "capture_game" => Err(Error::Other("chụp 1 game sẽ hỗ trợ sau — dùng Quét tất cả".into())),

        // ── Ảnh game ──
        "game_art" => {
            let ids: Vec<u32> = a
                .get("appIds")
                .or_else(|| a.get("app_ids"))
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(|v| v.as_u64().map(|n| n as u32)).collect())
                .unwrap_or_default();
            v!(game_art_serve(st, ids).await?)
        }

        _ => Err(Error::Other(format!("lệnh chưa hỗ trợ: {cmd}"))),
    }
}

/// `game_art` cho chế độ --serve: cùng logic lấy ảnh như lệnh Tauri
/// (`commands::game_art`), nhưng vì không có kênh sự kiện `game-art` để báo sau,
/// ảnh còn thiếu được tải NGAY trong lúc xử lý rồi mới trả về. Ảnh có sẵn trên
/// máy (cache Steam / cache engine) về tức thì; lần sau đã nằm trong cache nên
/// không chạm mạng. Đường dẫn trả về là file cục bộ, UI đổi sang URL `/art` của
/// engine bằng `convertFileSrc`.
async fn game_art_serve(
    st: &AppState,
    app_ids: Vec<u32>,
) -> Result<std::collections::BTreeMap<u32, crate::art::GameArt>> {
    use std::collections::BTreeMap;
    let root = st.steam().ok().map(|s| s.root);
    let appinfo = st.appinfo().await.ok();
    let manifest = st.manifest().await;
    let installed = st.steam().map(|s| s.installed_apps()).unwrap_or_default();
    let mut out = BTreeMap::new();
    for id in app_ids.into_iter().take(2_000) {
        let mut art = crate::art::local(root.as_deref(), id);
        // Tên: chỉ hỏi API store khi không nguồn nào trên máy biết.
        let known = appinfo.as_ref().and_then(|a| a.app_name(id)).is_some()
            || installed.contains_key(&id)
            || manifest.as_ref().is_some_and(|m| m.by_steam_app(id).is_some());
        if known {
            art.name = None;
        }
        let need_name = !known;
        if crate::art::needs_fetch(id, &art, need_name) && crate::art::claim(id) {
            let hints = crate::art::Hints {
                icon: appinfo.as_ref().and_then(|a| a.icon_hash(id)),
                clienticon: appinfo.as_ref().and_then(|a| a.common_localized(id, &["clienticon"])),
                cover: appinfo.as_ref().and_then(|a| {
                    a.common_localized(id, &["library_assets_full", "library_capsule", "image"])
                }),
                header: appinfo.as_ref().and_then(|a| a.common_localized(id, &["header_image"])),
                need_name,
            };
            match crate::art::fetch_limited(id, root.clone(), hints, art.clone()).await {
                Ok(got) => art = got,
                Err(e) => log::warn!("không tải được ảnh game {id}: {e}"),
            }
            crate::art::release(id);
        }
        out.insert(id, art);
    }
    Ok(out)
}

/// Phục vụ byte một file ảnh: `GET /art?p=<đường dẫn file đã mã hoá URL>`.
/// Chỉ cho file ảnh nằm trong cache ảnh của engine hoặc cache của Steam —
/// chặn đọc file tuỳ ý.
// ── HTTP tối giản ──

async fn read_request(sock: &mut TcpStream) -> Option<(String, String, String)> {
    let mut buf: Vec<u8> = Vec::with_capacity(4096);
    let mut tmp = [0u8; 8192];
    loop {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find(&buf, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..pos]).to_string();
            let body_start = pos + 4;
            let clen = content_length(&head);
            while buf.len() < body_start + clen {
                let n = sock.read(&mut tmp).await.ok()?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
            }
            let (method, path) = request_line(&head);
            let end = (body_start + clen).min(buf.len());
            let body = String::from_utf8_lossy(&buf[body_start..end]).to_string();
            return Some((method, path, body));
        }
    }
    if buf.is_empty() {
        return None;
    }
    let head = String::from_utf8_lossy(&buf).to_string();
    let (method, path) = request_line(&head);
    Some((method, path, String::new()))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn content_length(head: &str) -> usize {
    for line in head.lines() {
        if let Some(v) = line.strip_prefix("Content-Length:").or_else(|| line.strip_prefix("content-length:")) {
            return v.trim().parse().unwrap_or(0);
        }
    }
    0
}

fn request_line(head: &str) -> (String, String) {
    let first = head.lines().next().unwrap_or("");
    let mut it = first.split_whitespace();
    let method = it.next().unwrap_or("GET").to_string();
    let path = it.next().unwrap_or("/").to_string();
    (method, path)
}

async fn write_resp(sock: &mut TcpStream, status: &str, ctype: &str, body: &str) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {ctype}\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: Content-Type\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n{body}",
        body.as_bytes().len()
    );
    sock.write_all(resp.as_bytes()).await
}

// Giữ lại để tránh cảnh báo unused import khi chỉ dùng macro.
#[allow(dead_code)]
fn _assert_serialize<T: Serialize>() {}
