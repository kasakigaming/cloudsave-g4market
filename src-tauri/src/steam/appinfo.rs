//! Parser cho `<steam>/appcache/appinfo.vdf` (binary VDF).
//!
//! Đây là nguồn đường dẫn save chính xác nhất và đọc được hoàn toàn offline:
//! Steam tự khai báo chỗ để save của từng game trong nhánh `ufs.savefiles`.
//! Đây cũng chính là dữ liệu mà Steam Cloud (và CloudRedirect) dựa vào.
//!
//! Layout (đã đối chiếu với file thật, magic 0x07564429 = v29):
//!
//! ```text
//! magic              u32     0x07564427 | 0x07564428 | 0x07564429
//! universe           u32
//! stringTableOffset  i64     (chỉ v29+)
//! lặp cho tới khi appid == 0:
//!     appid          u32
//!     size           u32     số byte còn lại của app này, tính TỪ SAU trường size
//!     infoState      u32
//!     lastUpdated    u32
//!     picsToken      u64
//!     sha1Text       [u8;20]
//!     changeNumber   u32
//!     sha1Binary     [u8;20] (chỉ v28+)
//!     data           binary VDF, dài (size - 60)
//! ```
//!
//! Ở v29, khoá của mỗi node là **u32 index vào string table**, không phải
//! chuỗi NUL-terminated như các bản cũ. String table nằm ở `stringTableOffset`:
//! `u32 count` rồi `count` chuỗi NUL-terminated liên tiếp.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;

use crate::error::{Error, Result};

const MAGIC_V27: u32 = 0x0756_4427;
const MAGIC_V28: u32 = 0x0756_4428;
const MAGIC_V29: u32 = 0x0756_4429;
/// Steam beta ~11/2026: định dạng chia mảnh (256 file). Header 44 byte, có bảng
/// index per-app + bảng khoá per-shard, mỗi payload là SHA-1(20) + binary VDF.
const MAGIC_V42: u32 = 0x0756_442A;

/// Một node trong cây VDF. Ta chỉ giữ những kiểu thực sự gặp trong appinfo.
///
/// Serialize được để lưu bản rút gọn của từng app (xem `AppInfo::load`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum Vdf {
    Obj(BTreeMap<String, Vdf>),
    Str(String),
    Int(i64),
}

fn empty_map() -> &'static BTreeMap<String, Vdf> {
    static EMPTY: OnceLock<BTreeMap<String, Vdf>> = OnceLock::new();
    EMPTY.get_or_init(BTreeMap::new)
}

impl Vdf {
    pub fn get(&self, key: &str) -> Option<&Vdf> {
        match self {
            // Khoá trong VDF không phân biệt hoa thường.
            Vdf::Obj(m) => m.get(key).or_else(|| {
                m.iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(key))
                    .map(|(_, v)| v)
            }),
            _ => None,
        }
    }

    /// Đi theo một chuỗi khoá lồng nhau: `v.path(&["ufs", "savefiles"])`.
    pub fn path(&self, keys: &[&str]) -> Option<&Vdf> {
        keys.iter().try_fold(self, |cur, k| cur.get(k))
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Vdf::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Vdf::Int(i) => Some(*i),
            // Nhiều trường trong appinfo là chuỗi chứa số, vd recursive = "1".
            Vdf::Str(s) => s.trim().parse().ok(),
            _ => None,
        }
    }

    pub fn entries(&self) -> std::collections::btree_map::Iter<'_, String, Vdf> {
        match self {
            Vdf::Obj(m) => m.iter(),
            _ => empty_map().iter(),
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Con trỏ đọc
// ─────────────────────────────────────────────────────────────────────────

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn need(&self, n: usize) -> Result<()> {
        if self.pos + n > self.buf.len() {
            return Err(Error::Parse(format!(
                "appinfo.vdf: đọc quá cuối vùng dữ liệu tại offset {} (cần {} byte)",
                self.pos, n
            )));
        }
        Ok(())
    }

    fn u8(&mut self) -> Result<u8> {
        self.need(1)?;
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    fn u32(&mut self) -> Result<u32> {
        self.need(4)?;
        let v = u32::from_le_bytes(self.buf[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        Ok(v)
    }

    fn i64v(&mut self) -> Result<i64> {
        self.need(8)?;
        let v = i64::from_le_bytes(self.buf[self.pos..self.pos + 8].try_into().unwrap());
        self.pos += 8;
        Ok(v)
    }

    fn skip(&mut self, n: usize) -> Result<()> {
        self.need(n)?;
        self.pos += n;
        Ok(())
    }

    /// Chuỗi NUL-terminated. Dữ liệu Steam thường là UTF-8 nhưng không phải
    /// lúc nào cũng hợp lệ, nên dùng lossy thay vì làm hỏng cả file.
    fn cstr(&mut self) -> Result<String> {
        let start = self.pos;
        while self.pos < self.buf.len() && self.buf[self.pos] != 0 {
            self.pos += 1;
        }
        if self.pos >= self.buf.len() {
            return Err(Error::Parse("appinfo.vdf: chuỗi không kết thúc".into()));
        }
        let s = String::from_utf8_lossy(&self.buf[start..self.pos]).into_owned();
        self.pos += 1; // nuốt NUL
        Ok(s)
    }

    /// Chuỗi UTF-16LE kết thúc bằng 0x0000.
    fn wstr(&mut self) -> Result<String> {
        let mut units = Vec::new();
        loop {
            self.need(2)?;
            let u = u16::from_le_bytes([self.buf[self.pos], self.buf[self.pos + 1]]);
            self.pos += 2;
            if u == 0 {
                break;
            }
            units.push(u);
        }
        Ok(String::from_utf16_lossy(&units))
    }
}

// ─────────────────────────────────────────────────────────────────────────
// Binary VDF
// ─────────────────────────────────────────────────────────────────────────

const T_OBJ: u8 = 0x00;
const T_STR: u8 = 0x01;
const T_I32: u8 = 0x02;
const T_F32: u8 = 0x03;
const T_PTR: u8 = 0x04;
const T_WSTR: u8 = 0x05;
const T_COLOR: u8 = 0x06;
const T_U64: u8 = 0x07;
const T_END: u8 = 0x08;
const T_I64: u8 = 0x0A;
const T_END_ALT: u8 = 0x0B;

/// Bảng chuỗi của v29, hoặc None với v27/v28 (khoá là cstring trực tiếp).
type StringTable<'a> = Option<&'a [String]>;

fn read_key(c: &mut Cursor, table: StringTable) -> Result<String> {
    match table {
        Some(t) => {
            let idx = c.u32()? as usize;
            t.get(idx).cloned().ok_or_else(|| {
                Error::Parse(format!(
                    "appinfo.vdf: string table index {idx} vượt phạm vi"
                ))
            })
        }
        None => c.cstr(),
    }
}

fn read_obj(c: &mut Cursor, table: StringTable, depth: u32) -> Result<Vdf> {
    if depth > 64 {
        return Err(Error::Parse("appinfo.vdf: lồng quá sâu".into()));
    }
    let mut map = BTreeMap::new();
    loop {
        let ty = c.u8()?;
        if ty == T_END || ty == T_END_ALT {
            break;
        }
        let key = read_key(c, table)?;
        let val = match ty {
            T_OBJ => read_obj(c, table, depth + 1)?,
            T_STR => Vdf::Str(c.cstr()?),
            T_WSTR => Vdf::Str(c.wstr()?),
            T_I32 | T_PTR | T_COLOR => Vdf::Int(c.u32()? as i32 as i64),
            T_F32 => {
                let bits = c.u32()?;
                Vdf::Str(f32::from_bits(bits).to_string())
            }
            T_U64 | T_I64 => Vdf::Int(c.i64v()?),
            other => {
                return Err(Error::Parse(format!(
                    "appinfo.vdf: kiểu node lạ 0x{other:02x} tại offset {}",
                    c.pos
                )))
            }
        };
        map.insert(key, val);
    }
    Ok(Vdf::Obj(map))
}

// ─────────────────────────────────────────────────────────────────────────
// File appinfo.vdf
// ─────────────────────────────────────────────────────────────────────────

/// Header cố định mỗi app, tính từ sau trường `size`:
/// infoState 4 + lastUpdated 4 + picsToken 8 + sha1Text 20 + changeNumber 4.
const APP_HEADER_V27: usize = 40;
/// v28+ có thêm sha1Binary 20 byte.
const APP_HEADER_V28: usize = APP_HEADER_V27 + 20;

pub struct AppInfo {
    apps: BTreeMap<u32, Vdf>,
}

impl AppInfo {
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let mut c = Cursor::new(bytes);
        let magic = c.u32()?;
        if !matches!(magic, MAGIC_V27 | MAGIC_V28 | MAGIC_V29) {
            return Err(Error::Parse(format!(
                "appinfo.vdf: magic không nhận ra 0x{magic:08x}"
            )));
        }
        let _universe = c.u32()?;

        // v29 đặt string table ở cuối file và trỏ tới bằng offset 64-bit.
        let table: Option<Vec<String>> = if magic >= MAGIC_V29 {
            let off = c.i64v()?;
            if off <= 0 || off as usize >= bytes.len() {
                return Err(Error::Parse(format!(
                    "appinfo.vdf: stringTableOffset {off} không hợp lệ"
                )));
            }
            let mut tc = Cursor::new(bytes);
            tc.pos = off as usize;
            let count = tc.u32()? as usize;
            let mut v = Vec::with_capacity(count.min(100_000));
            for _ in 0..count {
                v.push(tc.cstr()?);
            }
            Some(v)
        } else {
            None
        };
        let table_ref: StringTable = table.as_deref();

        let app_header = if magic >= MAGIC_V28 {
            APP_HEADER_V28
        } else {
            APP_HEADER_V27
        };

        let mut apps = BTreeMap::new();
        loop {
            let app_id = c.u32()?;
            if app_id == 0 {
                break; // sentinel kết thúc
            }
            let size = c.u32()? as usize;
            if size < app_header {
                return Err(Error::Parse(format!(
                    "appinfo.vdf: app {app_id} khai size {size} nhỏ hơn header {app_header}"
                )));
            }
            let body_start = c.pos;
            let data_end = body_start + size;
            if data_end > bytes.len() {
                return Err(Error::Parse(format!(
                    "appinfo.vdf: app {app_id} tràn ra ngoài file"
                )));
            }
            c.skip(app_header)?;

            // Parse trong một cursor riêng giới hạn đúng vùng của app này.
            // Nếu một app lỗi ta bỏ qua nó thay vì vứt cả file: appinfo chứa
            // hàng chục nghìn app, chỉ cần một app dị dạng là mất sạch.
            let mut ac = Cursor::new(&bytes[c.pos..data_end]);
            match read_obj(&mut ac, table_ref, 0) {
                Ok(v) => {
                    // Lớp ngoài cùng luôn là node tên "appinfo"; bóc ra cho gọn.
                    let inner = v.get("appinfo").cloned().unwrap_or(v);
                    apps.insert(app_id, inner);
                }
                Err(e) => log::warn!("appinfo.vdf: bỏ qua app {app_id}: {e}"),
            }

            c.pos = data_end;
        }

        Ok(Self { apps })
    }

    /// Nạp định dạng chia mảnh v42: đọc mọi `appinfo_*.vdf` trong thư mục rồi
    /// gộp lại. Một mảnh lỗi chỉ bị bỏ qua (ghi log), không làm hỏng cả bộ.
    pub fn parse_sharded(dir: &Path) -> Result<Self> {
        let mut apps: BTreeMap<u32, Vdf> = BTreeMap::new();
        let mut shards: Vec<std::path::PathBuf> = std::fs::read_dir(dir)?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("appinfo_") && n.ends_with(".vdf"))
            })
            .collect();
        shards.sort();
        let mut ok = 0usize;
        for f in &shards {
            match std::fs::read(f) {
                Ok(bytes) => match parse_v42_shard(&bytes, &mut apps) {
                    Ok(()) => ok += 1,
                    Err(e) => log::warn!("appinfo mảnh {}: {e}", f.display()),
                },
                Err(e) => log::warn!("appinfo mảnh {}: không đọc được: {e}", f.display()),
            }
        }
        if ok == 0 {
            return Err(Error::Parse(
                "appinfo: không đọc được mảnh appinfo_*.vdf nào".into(),
            ));
        }
        log::info!("appinfo (v42 chia mảnh): {} app từ {ok} mảnh", apps.len());
        Ok(Self { apps })
    }

    pub fn app(&self, app_id: u32) -> Option<&Vdf> {
        self.apps.get(&app_id)
    }

    /// Nạp thông tin app của Steam từ mọi nguồn có trên máy, rồi bù bằng bản
    /// rút gọn app đã lưu lần trước (`cache`, nếu có).
    ///
    /// Steam (từ khoảng 11/2026, magic v42) bỏ file `appcache/appinfo.vdf` và
    /// chia thông tin ra thư mục `appcache/appinfo/`. Bộ đệm mới đó chỉ giữ các
    /// app Steam vừa hỏi lại máy chủ: đo trên máy thật có 742 app, thiếu cả
    /// những game đã cài như Stardew Valley. Mất một app ở đây là mất quy tắc
    /// save Steam khai cho nó, và mất tên — mà mã nội bộ (slug) của game lấy
    /// từ tên, đổi slug là bản lưu cũ biến khỏi game.
    ///
    /// Vì vậy, theo thứ tự ưu tiên giảm dần:
    ///   1. thư mục chia mảnh (mới nhất),
    ///   2. file `appinfo.vdf` kiểu cũ nếu còn,
    ///   3. bản rút gọn đã lưu, cho app hai nguồn trên không có.
    ///
    /// Sau đó bản rút gọn được ghi lại, gồm cả app chỉ còn trong bản lưu cũ.
    /// Lỗi đọc hay ghi bản lưu chỉ được ghi log: nó là lớp bù, không phải nguồn
    /// chính.
    pub fn load(steam: &crate::steam::SteamInstall, cache: Option<&Path>) -> Result<Self> {
        let mut apps: BTreeMap<u32, Vdf> = BTreeMap::new();
        let mut sources = Vec::new();
        let mut errors = Vec::new();

        let legacy = steam.appcache_appinfo();
        if legacy.is_file() {
            match std::fs::read(&legacy).map_err(Error::from).and_then(|b| Self::parse(&b)) {
                Ok(a) => {
                    sources.push(format!("appinfo.vdf {}", a.apps.len()));
                    apps.extend(a.apps);
                }
                Err(e) => errors.push(format!("appinfo.vdf: {e}")),
            }
        }
        let dir = steam.appcache_appinfo_dir();
        if dir.is_dir() {
            match Self::parse_sharded(&dir) {
                Ok(a) => {
                    sources.push(format!("chia mảnh {}", a.apps.len()));
                    // Mới hơn file cũ, nên đè lên.
                    apps.extend(a.apps);
                }
                Err(e) => errors.push(format!("appinfo chia mảnh: {e}")),
            }
        }

        let mut saved = cache.map(read_slim_cache).unwrap_or_default();
        if apps.is_empty() && saved.is_empty() {
            return Err(Error::Parse(if errors.is_empty() {
                "không tìm thấy thông tin app của Steam (appinfo.vdf hay appcache/appinfo)".into()
            } else {
                errors.join("; ")
            }));
        }
        for e in &errors {
            log::warn!("{e}");
        }

        let mut filled = 0usize;
        for (id, v) in &saved {
            if !apps.contains_key(id) {
                apps.insert(*id, v.clone());
                filled += 1;
            }
        }
        log::info!(
            "appinfo: {} app ({}; bù {filled} app từ bản đã lưu)",
            apps.len(),
            if sources.is_empty() { "không có nguồn của Steam".to_string() } else { sources.join(", ") },
        );

        if let Some(path) = cache {
            for (id, v) in &apps {
                if let Some(s) = slim(v) {
                    saved.insert(*id, s);
                }
            }
            if let Err(e) = write_slim_cache(path, &saved) {
                log::warn!("không ghi được bản lưu appinfo {}: {e}", path.display());
            }
        }
        Ok(Self { apps })
    }

    pub fn app_name(&self, app_id: u32) -> Option<String> {
        self.app(app_id)?
            .path(&["common", "name"])?
            .as_str()
            .map(str::to_owned)
    }

    /// Mã icon của game (`common.icon`, 40 ký tự hex) — tên file icon 32×32
    /// trên CDN community của Steam.
    pub fn icon_hash(&self, app_id: u32) -> Option<String> {
        self.app(app_id)?
            .path(&["common", "icon"])?
            .as_str()
            .map(str::to_owned)
    }

    /// Một giá trị trong `common` có thể là chuỗi, hoặc bảng theo ngôn ngữ
    /// (`{ english: "…", vietnamese: "…" }`) — lấy bản tiếng Anh, không có thì
    /// bản đầu tiên.
    pub fn common_localized(&self, app_id: u32, keys: &[&str]) -> Option<String> {
        let mut path = vec!["common"];
        path.extend_from_slice(keys);
        let v = self.app(app_id)?.path(&path)?;
        if let Some(s) = v.as_str() {
            return Some(s.to_owned());
        }
        v.get("english")
            .and_then(Vdf::as_str)
            .or_else(|| v.entries().find_map(|(_, x)| x.as_str()))
            .map(str::to_owned)
    }

    /// Tên thư mục cài, để ghép thành `steamapps/common/<installdir>`.
    pub fn install_dir(&self, app_id: u32) -> Option<String> {
        self.app(app_id)?
            .path(&["config", "installdir"])?
            .as_str()
            .map(str::to_owned)
    }

    pub fn app_ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.apps.keys().copied()
    }

    /// Các quy tắc save trong `ufs.savefiles`.
    pub fn save_rules(&self, app_id: u32) -> Vec<UfsRule> {
        let Some(app) = self.app(app_id) else {
            return Vec::new();
        };
        let Some(savefiles) = app.path(&["ufs", "savefiles"]) else {
            return Vec::new();
        };
        savefiles
            .entries()
            .filter_map(|(_idx, rule)| UfsRule::from_vdf(rule))
            .collect()
    }
}

/// Các trường app dùng tới, theo đường dẫn trong cây của một app. Bản rút gọn
/// chỉ giữ chúng, nên bộ đệm vài chục nghìn app của Steam vẫn chỉ thành vài MB.
const SLIM_FIELDS: &[&[&str]] = &[
    &["common", "name"],
    &["common", "icon"],
    &["common", "clienticon"],
    &["common", "library_assets_full"],
    &["common", "library_capsule"],
    &["common", "image"],
    &["common", "header_image"],
    &["config", "installdir"],
    &["ufs"],
];

/// Bản rút gọn của một app, hoặc None khi nó không có trường nào đáng giữ.
fn slim(app: &Vdf) -> Option<Vdf> {
    let mut root: BTreeMap<String, Vdf> = BTreeMap::new();
    for path in SLIM_FIELDS {
        if let Some(v) = app.path(path) {
            insert_path(&mut root, path, v.clone());
        }
    }
    (!root.is_empty()).then_some(Vdf::Obj(root))
}

fn insert_path(node: &mut BTreeMap<String, Vdf>, path: &[&str], v: Vdf) {
    match path {
        [] => {}
        [last] => {
            node.insert((*last).to_string(), v);
        }
        [first, rest @ ..] => {
            let child = node
                .entry((*first).to_string())
                .or_insert_with(|| Vdf::Obj(BTreeMap::new()));
            if let Vdf::Obj(m) = child {
                insert_path(m, rest, v);
            }
        }
    }
}

/// Bản lưu: JSON `{ "<appid>": <cây rút gọn> }`. Thiếu hay hỏng thì coi như rỗng.
fn read_slim_cache(path: &Path) -> BTreeMap<u32, Vdf> {
    let Ok(bytes) = std::fs::read(path) else {
        return BTreeMap::new();
    };
    match serde_json::from_slice::<BTreeMap<String, Vdf>>(&bytes) {
        Ok(m) => m
            .into_iter()
            .filter_map(|(k, v)| Some((k.parse().ok()?, v)))
            .collect(),
        Err(e) => {
            log::warn!("bản lưu appinfo {} hỏng, bỏ qua: {e}", path.display());
            BTreeMap::new()
        }
    }
}

/// Ghi qua file tạm rồi đổi tên, để một lần tắt máy giữa chừng không để lại
/// bản lưu cụt.
fn write_slim_cache(path: &Path, apps: &BTreeMap<u32, Vdf>) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let map: BTreeMap<String, &Vdf> = apps.iter().map(|(k, v)| (k.to_string(), v)).collect();
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(&map)?)?;
    #[cfg(windows)]
    if path.exists() {
        std::fs::remove_file(path)?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Parse một mảnh appinfo v42 (magic 0x0756442A) rồi gộp app vào `apps`.
///
/// Header 44 byte (u32 LE): magic, universe, shardIndex, shardTotal, appCount,
/// indexSize, keyCount, keySize, dataSize, rồi 8 byte chưa rõ. Sau đó:
///   - bảng index tại offset 44 (dài `indexSize`),
///   - bảng khoá tại `44+indexSize` (dài `keySize`, `keyCount` chuỗi NUL),
///   - vùng payload tại `44+indexSize+keySize`.
/// Mỗi payload = SHA-1(20 byte) + binary VDF, khoá là u32 index vào bảng khoá.
fn parse_v42_shard(bytes: &[u8], apps: &mut BTreeMap<u32, Vdf>) -> Result<()> {
    let mut c = Cursor::new(bytes);
    let magic = c.u32()?;
    if magic != MAGIC_V42 {
        return Err(Error::Parse(format!("appinfo mảnh: magic lạ 0x{magic:08x}")));
    }
    let _universe = c.u32()?; // 4
    let _shard_index = c.u32()?; // 8
    let _shard_total = c.u32()?; // 12
    let count = c.u32()? as usize; // 16: số app
    let index_size = c.u32()? as usize; // 20: byte của bảng index
    let key_count = c.u32()? as usize; // 24: số khoá
    let key_size = c.u32()? as usize; // 28: byte của bảng khoá
    let _data_size = c.u32()? as usize; // 32: byte vùng payload
    c.skip(8)?; // 36: 8 byte chưa rõ → tới offset 44

    let index_start = 44usize;
    let key_start = index_start
        .checked_add(index_size)
        .ok_or_else(|| Error::Parse("appinfo mảnh: indexSize tràn".into()))?;
    let data_start = key_start
        .checked_add(key_size)
        .ok_or_else(|| Error::Parse("appinfo mảnh: keySize tràn".into()))?;
    if data_start > bytes.len() {
        return Err(Error::Parse("appinfo mảnh: vùng dữ liệu ngoài file".into()));
    }

    // Bảng khoá dùng chung cho mọi app trong mảnh.
    let mut kc = Cursor::new(bytes);
    kc.pos = key_start;
    let mut keys = Vec::with_capacity(key_count.min(1_000_000));
    for _ in 0..key_count {
        keys.push(kc.cstr()?);
    }
    let table_ref: StringTable = Some(&keys);

    // Bảng index: mỗi mục dài khác nhau —
    // {appid u32, off u32, size u32, 50 byte, N u32, N*4+13 byte, tên cstr}.
    c.pos = index_start;
    for _ in 0..count {
        let app_id = c.u32()?;
        let off = c.u32()? as usize;
        let size = c.u32()? as usize;
        c.skip(50)?;
        let n = c.u32()? as usize;
        let tail = n
            .checked_mul(4)
            .and_then(|x| x.checked_add(13))
            .ok_or_else(|| Error::Parse("appinfo mảnh: index entry tràn".into()))?;
        c.skip(tail)?;
        let _name = c.cstr()?;

        if size < 20 {
            log::warn!("appinfo mảnh: app {app_id} payload {size} byte < 20");
            continue;
        }
        let Some(start) = data_start.checked_add(off) else {
            continue;
        };
        let end = match start.checked_add(size) {
            Some(e) if e <= bytes.len() => e,
            _ => {
                log::warn!("appinfo mảnh: app {app_id} payload tràn ra ngoài file");
                continue;
            }
        };
        // payload = SHA-1(20 byte) + binary VDF
        let mut ac = Cursor::new(&bytes[start + 20..end]);
        match read_obj(&mut ac, table_ref, 0) {
            Ok(v) => {
                let inner = v.get("appinfo").cloned().unwrap_or(v);
                apps.insert(app_id, inner);
            }
            Err(e) => log::warn!("appinfo mảnh: bỏ qua app {app_id}: {e}"),
        }
    }
    Ok(())
}

/// Một mục trong `ufs.savefiles`.
#[derive(Debug, Clone)]
pub struct UfsRule {
    pub root: String,
    /// Thư mục con so với root. Rỗng nghĩa là ngay tại root.
    pub path: String,
    /// Glob khớp tên file, vd `*.sav`. Rỗng coi như `*`.
    pub pattern: String,
    pub recursive: bool,
    /// Nền tảng áp dụng; rỗng nghĩa là mọi nền tảng.
    pub platforms: Vec<String>,
}

impl UfsRule {
    fn from_vdf(v: &Vdf) -> Option<Self> {
        let root = v.get("root")?.as_str()?.to_owned();
        let path = v
            .get("path")
            .and_then(Vdf::as_str)
            .unwrap_or_default()
            .replace('\\', "/")
            .trim_matches('/')
            .to_owned();
        let pattern = v
            .get("pattern")
            .and_then(Vdf::as_str)
            .unwrap_or("*")
            .to_owned();
        let recursive = v.get("recursive").and_then(Vdf::as_i64).unwrap_or(0) != 0;
        let platforms = v
            .get("platforms")
            .map(|p| {
                p.entries()
                    .filter_map(|(_, x)| x.as_str().map(|s| s.to_ascii_lowercase()))
                    .collect()
            })
            .unwrap_or_default();

        Some(Self {
            root,
            path,
            pattern: if pattern.is_empty() {
                "*".into()
            } else {
                pattern
            },
            recursive,
            platforms,
        })
    }

    /// Các giá trị `platforms` thực tế trong appinfo.vdf là `Windows`,
    /// `MacOS`, `Linux`, `all` — ta đã hạ về chữ thường lúc parse.
    pub fn applies_to_windows(&self) -> bool {
        self.platforms.is_empty() || self.platforms.iter().any(|p| p == "windows" || p == "all")
    }

    /// Thay placeholder trong `path` bằng giá trị của tài khoản hiện tại.
    ///
    /// Steam nhúng id người chơi thẳng vào đường dẫn save. Đếm trên
    /// `appinfo.vdf` thật: `{64BitSteamID}` xuất hiện 71 lần và
    /// `{Steam3AccountID}` 11 lần trên tổng 422 quy tắc — bỏ qua chúng là mất
    /// gần một phần năm số quy tắc, gồm cả những game lớn như Stellar Blade,
    /// Black Myth: Wukong và Elden Ring Nightreign.
    ///
    /// Trả `None` khi còn placeholder lạ: thà bỏ sót còn hơn đi mở một thư mục
    /// tên đúng bằng chuỗi `{SomethingElse}`.
    pub fn expanded_path(&self, account_id: u32) -> Option<String> {
        let steam_id64 = super::roots::steam_id64(account_id);
        let expanded = self
            .path
            .replace("{64BitSteamID}", &steam_id64.to_string())
            .replace("{Steam3AccountID}", &account_id.to_string());

        if expanded.contains('{') || expanded.contains('%') {
            log::debug!(
                "UFS: còn placeholder chưa giải trong '{}', bỏ qua",
                self.path
            );
            return None;
        }
        Some(expanded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(path: &str) -> UfsRule {
        UfsRule {
            root: "WindowsHome".into(),
            path: path.into(),
            pattern: "*.sav".into(),
            recursive: false,
            platforms: vec![],
        }
    }

    #[test]
    fn expands_steamid64() {
        // Stellar Blade: "Documents/StellarBlade/{64BitSteamID}"
        let r = rule("Documents/StellarBlade/{64BitSteamID}");
        assert_eq!(
            r.expanded_path(123_456_789).unwrap(),
            "Documents/StellarBlade/76561198083722517"
        );
    }

    #[test]
    fn expands_account_id() {
        let r = rule("Saves/{Steam3AccountID}");
        assert_eq!(r.expanded_path(987_654_321).unwrap(), "Saves/987654321");
    }

    #[test]
    fn leaves_plain_path_alone() {
        assert_eq!(
            rule("StardewValley/Saves").expanded_path(1).unwrap(),
            "StardewValley/Saves"
        );
    }

    #[test]
    fn rejects_unknown_placeholder() {
        assert!(rule("Saves/{SomethingElse}").expanded_path(1).is_none());
    }

    #[test]
    fn windows_platform_filter() {
        let mut r = rule("x");
        r.platforms = vec!["windows".into()];
        assert!(r.applies_to_windows());
        r.platforms = vec!["macos".into()];
        assert!(!r.applies_to_windows());
        r.platforms = vec!["all".into()];
        assert!(r.applies_to_windows());
        r.platforms = vec![];
        assert!(r.applies_to_windows());
    }

    // ── bản rút gọn và bản lưu (`AppInfo::load`) ───────────────────────────

    fn obj(items: Vec<(&str, Vdf)>) -> Vdf {
        Vdf::Obj(items.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
    }
    fn st(v: &str) -> Vdf {
        Vdf::Str(v.to_string())
    }

    /// Một app như Steam ghi: có cả những trường app không dùng.
    fn stardew() -> Vdf {
        obj(vec![
            ("common", obj(vec![
                ("name", st("Stardew Valley")),
                ("icon", st("35d1377200084a4034238c05b0c8930451e2eb40")),
                ("associations", obj(vec![("0", obj(vec![("name", st("ConcernedApe"))]))])),
            ])),
            ("config", obj(vec![
                ("installdir", st("Stardew Valley")),
                ("launch", obj(vec![("0", obj(vec![("executable", st("Stardew Valley.exe"))]))])),
            ])),
            ("ufs", obj(vec![("savefiles", obj(vec![("0", obj(vec![
                ("root", st("WinAppDataRoaming")),
                ("path", st("StardewValley/Saves")),
                ("pattern", st("*")),
                ("recursive", st("1")),
            ]))]))])),
        ])
    }

    struct TmpDir(std::path::PathBuf);
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmpdir() -> TmpDir {
        let p = std::env::temp_dir().join(format!("cs-appinfo-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&p).unwrap();
        TmpDir(p)
    }
    fn steam_at(root: &Path) -> crate::steam::SteamInstall {
        crate::steam::SteamInstall { root: root.to_path_buf(), libraries: vec![], users: vec![] }
    }

    #[test]
    fn slim_keeps_only_the_fields_the_app_reads() {
        let s = slim(&stardew()).expect("có trường cần giữ");
        assert!(s.path(&["common", "name"]).is_some());
        assert!(s.path(&["common", "icon"]).is_some());
        assert!(s.path(&["config", "installdir"]).is_some());
        assert!(s.path(&["ufs", "savefiles", "0", "root"]).is_some());
        assert!(s.path(&["common", "associations"]).is_none());
        assert!(s.path(&["config", "launch"]).is_none());
        assert!(slim(&obj(vec![("extended", obj(vec![]))])).is_none());
    }

    #[test]
    fn saved_copy_roundtrips_and_answers_like_steam() {
        let dir = tmpdir();
        let path = dir.0.join("appinfo-cache.json");
        let mut saved = BTreeMap::new();
        saved.insert(413_150u32, slim(&stardew()).unwrap());
        write_slim_cache(&path, &saved).unwrap();
        let back = AppInfo { apps: read_slim_cache(&path) };
        assert_eq!(back.app_name(413_150).as_deref(), Some("Stardew Valley"));
        assert_eq!(back.install_dir(413_150).as_deref(), Some("Stardew Valley"));
        let rules = back.save_rules(413_150);
        assert_eq!(rules.len(), 1);
        assert_eq!((rules[0].root.as_str(), rules[0].path.as_str(), rules[0].recursive), ("WinAppDataRoaming", "StardewValley/Saves", true));
    }

    #[test]
    fn load_fills_a_game_steam_dropped_from_its_cache() {
        // Steam on this PC has no app info for the game any more (no appinfo.vdf, no
        // shard holds it); the copy saved earlier still answers for it.
        let root = tmpdir();
        let cache = root.0.join("appinfo-cache.json");
        let mut saved = BTreeMap::new();
        saved.insert(413_150u32, slim(&stardew()).unwrap());
        write_slim_cache(&cache, &saved).unwrap();

        let a = AppInfo::load(&steam_at(&root.0), Some(&cache)).unwrap();
        assert_eq!(a.app_name(413_150).as_deref(), Some("Stardew Valley"));
        assert_eq!(a.save_rules(413_150).len(), 1);
        // Written back with the entry kept.
        assert!(read_slim_cache(&cache).contains_key(&413_150));
    }

    #[test]
    fn load_with_no_source_at_all_is_an_error() {
        let root = tmpdir();
        assert!(AppInfo::load(&steam_at(&root.0), None).is_err());
        let missing = root.0.join("none.json");
        assert!(AppInfo::load(&steam_at(&root.0), Some(&missing)).is_err());
    }

    #[test]
    fn a_damaged_saved_copy_is_ignored() {
        let root = tmpdir();
        let cache = root.0.join("appinfo-cache.json");
        std::fs::write(&cache, b"{not json").unwrap();
        assert!(read_slim_cache(&cache).is_empty());
    }
}
