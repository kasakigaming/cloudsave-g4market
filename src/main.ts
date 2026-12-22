import canyonUrl from "./assets/canyon.webp";
import dolomitesUrl from "./assets/dolomites.webp";
import galaxyUrl from "./assets/galaxy.webp";
import peakUrl from "./assets/peak.webp";
import yosemiteUrl from "./assets/yosemite.webp";
import { openUrl } from "@tauri-apps/plugin-opener";
import { convertFileSrc } from "@tauri-apps/api/core";
import { liquidSlider } from "./liquid-slider";
import {
  api,
  authErrorText,
  errorText,
  formatBytes,
  formatDate,
  timeAgo,
  TRIGGER_LABEL,
  type CloudGame,
  type GameArt,
  type GameCandidate,
  type GameChecked,
  type GameScan,
  type LocalSnapshot,
  type PushProgress,
  type RemoteSnapshot,
  type RestoreReport,
  type RunningGame,
  type ScanProgress,
  type Session,
  type SteamAccount,
  type SteamCloudStatus,
  type SteamUser,
  type UiUpdate,
  type UpdateInfo,
  type UpdateProgress,
} from "./api";
import * as flat from "./flat";
import "@fontsource-variable/space-grotesk";
import "@fontsource-variable/jetbrains-mono";
// Hai bộ CSS cùng nằm trong bundle; mỗi bộ chỉ áp dụng dưới đúng
// `<html data-theme>` của nó (xem vite.config.ts).
import "./themes/flat.css";
import "./themes/glass.css";

// ── State ────────────────────────────────────────────────────────────────

let users: SteamUser[] = [];
let accountId: number | null = null;
let games: GameCandidate[] = [];
/// Game có bản lưu trên cloud của người dùng đang đăng nhập cloud.
let cloudGames: CloudGame[] = [];
/// Ảnh game theo appid (đã đổi sang URL). Game đã hỏi rồi thì không hỏi lại —
/// phần tải nền tự báo về qua sự kiện `game-art`.
const art = new Map<number, flat.ArtUrls>();
const artAsked = new Set<number>();
/// Bản mới tìm thấy lần kiểm tra gần nhất.
let pendingUpdate: UpdateInfo | null = null;
/// Số hiệu gói giao diện đang chạy (0 = bản nhúng trong exe).
let uiVersion = 0;
let hotRunning = false;
/// Trạng thái giữ qua lần nạp lại trang sau khi cập nhật nóng.
const HOT_KEY = "cloudsave.hot";
const HOT_EVERY_MS = 5 * 60_000;
let filter = "";
/// "flat" = giao diện mặc định; "glass" = giao diện 2 (kính). Đặt sẵn trong
/// <head> bởi public/theme-boot.js để không chớp sai theme lúc mở.
type Theme = "flat" | "glass";
let theme: Theme = document.documentElement.dataset.theme === "glass" ? "glass" : "flat";
/// Nhật ký giữ dạng dữ liệu (không chỉ là DOM) để đổi giao diện hay đổi bộ
/// lọc thì vẽ lại được. Mới nhất trước.
let logEntries: flat.LogEntry[] = [];
let logFilter: flat.LogFilter = "all";
/// Giao diện mặc định: bảng file trên đĩa đang mở hay đóng.
let showFiles = false;
let selectedAppId: number | null = null;
let diskScan: GameScan | null = null;
let locals: LocalSnapshot[] = [];
let remotes: RemoteSnapshot[] = [];
let session: Session | null = null;
let cloudConfigured = false;
let running: RunningGame[] = [];
let scanning = false;
let busy = false;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel)!;

const selected = () => allGames().find((g) => g.app_id === selectedAppId) ?? null;

/// Số bản trên cloud theo appid.
const cloudCount = (appId: number) => cloudGames.find((c) => c.app_id === appId)?.count ?? 0;

/// Game trên máy + game chỉ có trên cloud (chưa cài, chưa có save trên máy này).
/// Không có phần sau thì máy mới đăng nhập cloud không thấy game đã đẩy từ máy
/// khác cho tới khi cài game.
function allGames(): GameCandidate[] {
  const known = new Set(games.map((g) => g.app_id));
  const cloudOnly: GameCandidate[] = cloudGames
    .filter((c) => !known.has(c.app_id))
    .map((c) => ({
      app_id: c.app_id,
      title: c.title,
      slug: c.slug,
      installed: false,
      has_ufs: false,
      has_userdata: false,
      in_manifest: false,
      running: false,
      local_count: 0,
      last_local_at: null,
      latest_pushed: false,
    }));
  return [...games, ...cloudOnly];
}

/// Thông báo ngắn dạng viên thuốc ở đáy màn hình, tự ẩn. Lỗi hiện lâu hơn
/// vì người dùng cần thời gian đọc; tiến độ ("Đang…") thì ở lại tới khi có
/// thông báo kế tiếp.
let toastTimer: number | undefined;
function setStatus(msg: string, tone: "info" | "error" | "ok" = "info") {
  const el = $("#status");
  el.textContent = msg;
  el.className = `toast toast--${tone} is-visible`;
  window.clearTimeout(toastTimer);
  const sticky = tone === "info" && /…$/.test(msg);
  if (!sticky) {
    toastTimer = window.setTimeout(() => el.classList.remove("is-visible"), tone === "error" ? 8000 : 4000);
  }
}

// ── Điều hướng ───────────────────────────────────────────────────────────

let currentView = "games";

/// Đặt vệt kính sáng lên một nút trong thanh điều hướng.
function moveGlow(target: HTMLElement) {
  const glow = $("#nav-glow");
  glow.style.width = `${target.offsetWidth}px`;
  glow.style.transform = `translateX(${target.offsetLeft}px)`;
  glow.style.opacity = "1";
}

function showView(view: string) {
  currentView = view;
  document.querySelectorAll<HTMLElement>(".view").forEach((v) =>
    v.classList.toggle("is-active", v.dataset.view === view),
  );
  document.querySelectorAll<HTMLElement>(".pillnav__item").forEach((b) =>
    b.classList.toggle("is-active", b.dataset.view === view),
  );
  if (view === "activity") {
    unread = 0;
    renderBadge();
  }
  const active = document.querySelector<HTMLElement>(".pillnav__item.is-active");
  if (active) moveGlow(active);
}

function initNav() {
  const nav = $("#nav");
  const items = nav.querySelectorAll<HTMLElement>(".pillnav__item");
  items.forEach((b) => {
    b.addEventListener("click", () => showView(b.dataset.view!));
    // Vệt sáng đi theo chuột, như mẫu anchor-positioning của Kevin Powell.
    b.addEventListener("mouseenter", () => moveGlow(b));
  });
  nav.addEventListener("mouseleave", () => {
    const active = nav.querySelector<HTMLElement>(".pillnav__item.is-active");
    if (active) moveGlow(active);
  });
  // Đặt vị trí ban đầu sau khi font đã xếp chữ xong, nếu không độ rộng sai.
  requestAnimationFrame(() => showView(currentView));
  window.addEventListener("resize", () => showView(currentView));
}

// ── Chấm báo tab Hoạt động ───────────────────────────────────────────────

let unread = 0;
function renderBadge() {
  const b = $("#activity-badge");
  b.hidden = unread === 0;
  b.textContent = unread > 9 ? "9+" : String(unread);
}

function setBusy(v: boolean) {
  busy = v;
  document.querySelectorAll<HTMLButtonElement>("button[data-guard]").forEach((b) => {
    b.disabled = v;
  });
}

/// Nhật ký hoạt động ở cột phải — nơi người dùng thấy watcher đã làm gì
/// trong lúc họ đang chơi.
///
/// `opts` chỉ giao diện mặc định dùng: loại (để lọc), icon, câu có tên game in
/// đậm, giá trị bên phải. Giao diện kính hiện nguyên `msg` như trước.
function log(
  msg: string,
  tone: flat.LogTone = "info",
  opts: Partial<Omit<flat.LogEntry, "at" | "tone" | "text">> = {},
) {
  logEntries.unshift({ at: new Date(), tone, kind: opts.kind ?? "system", text: msg, ...opts });
  if (logEntries.length > 200) logEntries.length = 200;
  renderLog();
  if (currentView !== "activity" && tone !== "info") {
    unread += 1;
    renderBadge();
  }
}

function renderLog() {
  const list = $("#log");
  if (theme === "flat") {
    list.className = "flog";
    list.innerHTML = flat.logList(logEntries, logFilter);
    return;
  }
  list.className = "log";
  list.innerHTML = logEntries
    .map((e) => {
      const time = e.at.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
      return `<li class="log__item log__item--${e.tone}"><time>${time}</time><span>${escapeHtml(e.text)}</span></li>`;
    })
    .join("");
}

function initLogFilter() {
  document.querySelectorAll<HTMLButtonElement>(".logf__btn").forEach((b) =>
    b.addEventListener("click", () => {
      logFilter = b.dataset.filter as flat.LogFilter;
      document.querySelectorAll<HTMLButtonElement>(".logf__btn").forEach((x) => {
        const on = x === b;
        x.classList.toggle("is-on", on);
        x.setAttribute("aria-pressed", String(on));
      });
      renderLog();
    }),
  );
}

// ── Ảnh game ─────────────────────────────────────────────────────────────

function toUrls(a: GameArt): flat.ArtUrls {
  const u = (p: string | null) => (p ? convertFileSrc(p) : undefined);
  return { icon: u(a.icon), iconLarge: u(a.icon_large), cover: u(a.cover), header: u(a.header) };
}

/// Hỏi ảnh cho các game chưa hỏi. Ảnh có sẵn trên máy về ngay; ảnh còn thiếu
/// backend tải nền rồi báo `game-art`.
async function loadArt(ids: number[]) {
  const fresh = ids.filter((id) => !artAsked.has(id));
  if (!fresh.length) return;
  fresh.forEach((id) => artAsked.add(id));
  try {
    const got = await api.gameArt(fresh);
    for (const [id, a] of Object.entries(got)) {
      art.set(Number(id), toUrls(a));
      applyName(Number(id), a.name);
    }
    scheduleArtRender();
  } catch (e) {
    fresh.forEach((id) => artAsked.delete(id));
    console.warn("không lấy được ảnh game:", e);
  }
}

/// Tên tạm "App 123" khi chưa biết tên game.
const PLACEHOLDER = /^App \d+$/;

/// Thay tên tạm bằng tên thật vừa lấy được (chỉ tên hiển thị; mã nội bộ của
/// bản lưu giữ nguyên).
function applyName(id: number, name: string | null) {
  if (!name) return;
  for (const g of games) if (g.app_id === id && PLACEHOLDER.test(g.title)) g.title = name;
  for (const c of cloudGames) if (c.app_id === id && PLACEHOLDER.test(c.title)) c.title = name;
}

let artFrame = 0;
/// Gộp nhiều lần ảnh về thành một lần vẽ lại.
function scheduleArtRender() {
  if (artFrame) return;
  artFrame = requestAnimationFrame(() => {
    artFrame = 0;
    renderGames();
    if (selected()) renderDetail();
  });
}

/// Ảnh lỗi (file bị xoá, hỏng) → quay về ô chữ viết tắt / bỏ ảnh. CSP không
/// cho thuộc tính onerror nội tuyến nên bắt ở document.
function initArtFallback() {
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || !("fb" in img.dataset)) return;
      if (img.dataset.fbClass) {
        const span = document.createElement("span");
        span.className = img.dataset.fbClass;
        span.setAttribute("aria-hidden", "true");
        span.textContent = img.dataset.fb ?? "";
        img.replaceWith(span);
      } else {
        img.remove();
      }
    },
    true,
  );
}

// ── Giao diện: mặc định / kính ───────────────────────────────────────────

function initTheme() {
  const sel = $<HTMLSelectElement>("#theme-select");
  sel.value = theme;
  sel.addEventListener("change", () => setTheme(sel.value === "glass" ? "glass" : "flat"));
}

/// Đổi giao diện ngay, không nạp lại trang: vẽ lại mọi phần vẽ theo theme.
function setTheme(t: Theme) {
  theme = t;
  document.documentElement.dataset.theme = t;
  writeLocal("cloudsave.theme", t);
  $<HTMLSelectElement>("#theme-select").value = t;
  applyBackground(bgMode);
  renderPlaying();
  renderCloud();
  renderGames();
  renderDetail();
  renderLog();
  // Vị trí vệt sáng của thanh tab (kính) phụ thuộc bố cục vừa đổi.
  requestAnimationFrame(() => showView(currentView));
}

// ── Tự cập nhật ──────────────────────────────────────────────────────────

/// Hỏi GitHub có bản mới không. Tự kiểm tra lúc mở app thì im lặng khi lỗi
/// (mất mạng, release chưa có `latest.json`); bấm tay thì báo rõ.
async function checkUpdate(manual: boolean) {
  const hint = $("#update-hint");
  if (manual) hint.textContent = "Đang kiểm tra…";
  // Bản đầy đủ và gói giao diện là hai nguồn độc lập: hỏng một bên (vd release
  // chưa có latest.json → 404) không được chặn bên kia.
  let fullError: unknown = null;
  try {
    pendingUpdate = await api.checkUpdate();
    renderUpdate();
    if (pendingUpdate) {
      log(`⬆ Có bản mới ${pendingUpdate.version} (đang dùng ${pendingUpdate.current})`, "info");
    }
  } catch (e) {
    fullError = e;
    if (!manual) console.warn("không kiểm tra được cập nhật:", e);
  }
  if (!manual) return;

  // Bấm tay: kiểm luôn gói giao diện và cập nhật nóng ngay nếu có.
  if (await checkHotUpdate(true)) return;
  if (fullError) {
    hint.textContent = `Không kiểm tra được bản đầy đủ: ${errorText(fullError)}`;
    setStatus(`Không kiểm tra được cập nhật: ${errorText(fullError)}`, "error");
  } else if (!pendingUpdate) {
    setStatus("Đang dùng bản mới nhất.", "ok");
  }
}

function renderUpdate() {
  const chip = $<HTMLButtonElement>("#update-chip");
  const hint = $("#update-hint");
  chip.hidden = !pendingUpdate;
  if (!pendingUpdate) {
    hint.textContent = "Đang dùng bản mới nhất. App tự kiểm tra bản mới mỗi lần mở.";
    return;
  }
  chip.textContent = `⬆ Bản mới ${pendingUpdate.version}`;
  chip.title = "Tải, kiểm chữ ký, cài rồi tự mở lại";
  hint.textContent = `Có bản ${pendingUpdate.version} — bấm nút "Bản mới" trên thanh trên cùng để cập nhật.`;
}

async function doInstallUpdate() {
  if (!pendingUpdate) return;
  const ok = window.confirm(
    `Cập nhật lên bản ${pendingUpdate.version}?\n\n` +
      "App sẽ tải bộ cài, kiểm chữ ký, đóng lại để cài rồi tự mở lại (vài giây).",
  );
  if (!ok) return;
  const chip = $<HTMLButtonElement>("#update-chip");
  setBusy(true);
  chip.textContent = "Đang tải…";
  log(`⬆ Đang cập nhật lên ${pendingUpdate.version}…`, "info");
  try {
    await api.installUpdate();
  } catch (e) {
    setStatus(`Cập nhật thất bại: ${errorText(e)}`, "error");
    log(`Cập nhật thất bại: ${errorText(e)}`, "error");
    renderUpdate();
    setBusy(false);
  }
}

function onUpdateProgress(p: UpdateProgress) {
  const chip = $("#update-chip");
  if (p.kind === "installing") {
    chip.textContent = "Đang cài…";
    log("✓ Chữ ký hợp lệ — đang mở bộ cài, app sẽ tự mở lại", "ok");
    return;
  }
  chip.textContent = p.total
    ? `Đang tải ${Math.floor((p.downloaded / p.total) * 100)}%`
    : `Đang tải ${formatBytes(p.downloaded)}`;
}

// ── Cập nhật nóng giao diện ──────────────────────────────────────────────
//
// Thay HTML/CSS/JS mà không tắt app: backend tải gói giao diện đã ký, bật nó
// làm nguồn asset, rồi trang tự nạp lại. Tiến trình (watcher, game đang theo
// dõi, phiên đăng nhập) không tắt. Xem `src-tauri/src/ota.rs`.

/// Tự kiểm tra định kỳ. Chỉ chạy khi app rảnh: đang khôi phục / đẩy / quét
/// hay đang mở hộp thoại thì để lần sau, không cắt ngang việc người dùng làm.
let hotRetry: number | undefined;

async function autoHotUpdate() {
  if (hotRunning) return;
  if (busy || scanning || document.querySelector("dialog[open]")) {
    // Đang bận (vd lượt quét lúc mở app): thử lại sớm, đừng đợi tới chu kỳ sau.
    window.clearTimeout(hotRetry);
    hotRetry = window.setTimeout(() => void autoHotUpdate(), 15_000);
    return;
  }
  await checkHotUpdate(false);
}

/// Trả về `true` nếu đã bắt đầu cập nhật nóng.
async function checkHotUpdate(manual: boolean): Promise<boolean> {
  let u: UiUpdate | null;
  try {
    u = await api.checkUiUpdate();
  } catch (e) {
    if (manual) log(`Không kiểm tra được gói giao diện: ${errorText(e)}`, "warn");
    else console.warn("không kiểm tra được gói giao diện:", e);
    return false;
  }
  if (!u) return false;
  void runHotUpdate(u);
  return true;
}

/// Thanh tải "giả": tự chạy lên ~90% theo đường cong chậm dần, tiến độ tải
/// thật đẩy nó nhanh hơn nếu có; xong mới chạy nốt tới 100%. Có thời gian tối
/// thiểu để thanh không loé lên rồi biến mất khi gói nhỏ tải tức thì.
const HOT_MIN_MS = 1600;
let hotReal = 0;
let hotFrame = 0;

function setHotBar(pct: number) {
  const v = Math.max(0, Math.min(100, pct));
  $<HTMLElement>("#hotup-fill").style.width = `${v}%`;
  $("#hotup-pct").textContent = `${Math.floor(v)}%`;
  $("#hotup-bar").setAttribute("aria-valuenow", String(Math.floor(v)));
}

function showHot(title: string, sub: string) {
  const el = $<HTMLElement>("#hotup");
  $("#hotup-title").textContent = title;
  $("#hotup-sub").textContent = sub;
  el.classList.remove("hotup--error", "hotup--leave");
  el.hidden = false;
  // Khung hình sau mới thêm lớp hiện, để hiệu ứng mờ dần chạy.
  requestAnimationFrame(() => el.classList.add("hotup--in"));
}

function hideHot(delay: number) {
  window.setTimeout(() => {
    const el = $<HTMLElement>("#hotup");
    el.classList.add("hotup--leave");
    el.classList.remove("hotup--in");
    window.setTimeout(() => (el.hidden = true), 450);
  }, delay);
}

async function runHotUpdate(u: UiUpdate) {
  if (hotRunning) return;
  hotRunning = true;
  setBusy(true);
  hotReal = 0;
  setHotBar(0);
  showHot("Đang cập nhật giao diện", u.notes || `Giao diện #${u.ui_version} · không cần tắt app`);
  log(`✨ Đang cập nhật nóng giao diện #${u.ui_version}…`, "info");

  const start = performance.now();
  const tick = () => {
    const t = performance.now() - start;
    const fake = 90 * (1 - Math.exp(-t / 700));
    setHotBar(Math.max(fake, hotReal * 90));
    hotFrame = requestAnimationFrame(tick);
  };
  hotFrame = requestAnimationFrame(tick);

  try {
    await api.applyUiUpdate();
    const left = HOT_MIN_MS - (performance.now() - start);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    cancelAnimationFrame(hotFrame);
    setHotBar(100);
    $("#hotup-sub").textContent = "Đang nạp giao diện mới…";
    // Giữ chỗ đang xem để trang mới mở lại đúng chỗ đó.
    try {
      sessionStorage.setItem(HOT_KEY, JSON.stringify({ to: u.ui_version, view: currentView, app: selectedAppId }));
    } catch {
      /* không lưu được thì thôi, chỉ mất chỗ đang xem */
    }
    window.setTimeout(() => location.reload(), 420);
  } catch (e) {
    cancelAnimationFrame(hotFrame);
    $<HTMLElement>("#hotup").classList.add("hotup--error");
    $("#hotup-title").textContent = "Không cập nhật được giao diện";
    $("#hotup-sub").textContent = errorText(e);
    log(`Cập nhật nóng thất bại: ${errorText(e)}`, "error");
    hideHot(2600);
    hotRunning = false;
    setBusy(false);
  }
}

function onUiProgress(p: { downloaded: number; total: number | null }) {
  if (p.total) hotReal = p.downloaded / p.total;
}

interface HotState {
  to: number;
  view?: string;
  app?: number | null;
}

/// Trang vừa nạp lại sau cập nhật nóng: lấy chỗ đang xem và cho thanh tải
/// chạy nốt rồi mờ đi, để người dùng thấy việc cập nhật đã xong.
function takeHotState(): HotState | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(HOT_KEY);
    sessionStorage.removeItem(HOT_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  const hot = JSON.parse(raw) as HotState;
  setHotBar(100);
  showHot("Đã cập nhật giao diện", `Giao diện #${hot.to} · app không tắt`);
  $<HTMLElement>("#hotup").classList.add("hotup--done");
  hideHot(900);
  log(`✨ Đã cập nhật nóng lên giao diện #${hot.to} — app không tắt`, "ok");
  if (hot.view) showView(hot.view);
  return hot;
}

function restoreHotState(hot: HotState) {
  if (hot.app != null && allGames().some((g) => g.app_id === hot.app)) {
    selectedAppId = hot.app;
    renderGames();
    void loadDetail();
  }
}

// ── Khởi động ────────────────────────────────────────────────────────────

async function boot() {
  wireEvents();
  await subscribe();
  // Tới được đây là giao diện (kể cả gói vừa cập nhật nóng) chạy được: tắt bộ
  // canh giờ quay về bản cũ.
  void api.uiReady();
  const hot = takeHotState();

  const device = await api.deviceInfo();
  $("#device-name").textContent = device.name;

  uiVersion = (await api.uiInfo()).ui_version;
  $("#app-version").textContent = (await api.appVersion()) + (uiVersion ? ` · giao diện #${uiVersion}` : "");
  window.setTimeout(() => void checkUpdate(false), 4000);
  window.setTimeout(() => void autoHotUpdate(), 6000);
  window.setInterval(() => void autoHotUpdate(), HOT_EVERY_MS);

  cloudConfigured = await api.supabaseConfigured();
  session = cloudConfigured ? await api.currentSession() : null;
  renderCloud();

  try {
    const steam = await api.detectSteam();
    users = steam.users;
    $("#steam-meta").textContent =
      `${steam.library_count} thư viện · ${steam.appinfo_apps.toLocaleString("vi-VN")} app`;
    accountId = steam.active_account ?? users[0]?.account_id ?? null;
    renderUsers();
  } catch (e) {
    setStatus(`Không đọc được Steam: ${errorText(e)}`, "error");
    log(`Không đọc được Steam: ${errorText(e)}`, "error");
    return;
  }

  running = await api.runningGames();
  renderPlaying();
  renderSteamAccount(await api.steamAccount());
  renderSteamCloud(await api.steamCloudStatus());

  if (accountId !== null) {
    await refreshCloudGames();
    await refreshGames();
    if (hot) restoreHotState(hot);
    // Bước đầu tiên: kiểm tra hết save đang có và lưu vào máy.
    await runScanAll();
  }
}

// ── Hình nền ─────────────────────────────────────────────────────────────

interface Photo {
  url: string;
  /// Điểm neo khi cắt ảnh cho vừa cửa sổ.
  pos: string;
  /// Chỉ ảnh người dùng tự thêm mới có (để xoá).
  id?: string;
  /// Chỉ ảnh lấy từ web mới có: ghi công tác giả + trang gốc.
  credit?: string;
  page?: string;
}

/// Ảnh có sẵn (Unsplash, giấy phép Unsplash — tác giả ghi trong README). `pos`
/// chọn để đỉnh núi / vòm đá không bị cắt mất.
const BUILTIN: Photo[] = [
  { url: canyonUrl, pos: "center 38%" },
  { url: dolomitesUrl, pos: "center 70%" },
  { url: peakUrl, pos: "center 60%" },
  { url: yosemiteUrl, pos: "center 55%" },
  { url: galaxyUrl, pos: "center 65%" },
];
/// canyon = một ảnh đứng yên; rotate = xoay vòng ảnh từ web (không giới hạn,
/// mất mạng thì dùng ảnh có sẵn + ảnh tự thêm); mine = chỉ ảnh tự thêm.
const BACKGROUNDS = ["canyon", "rotate", "mine"];
/// Mỗi ảnh hiện bao lâu khi xoay vòng.
const ROTATE_MS = 45_000;

let rotateTimer: number | undefined;
let bgMode = "canyon";
/// Ảnh người dùng tự thêm, nạp từ backend (asset protocol).
let myPhotos: Photo[] = [];
/// URL ảnh đang hiện — để xoay tiếp đúng chỗ khi danh sách thêm / bớt ảnh.
let currentUrl = "";
/// Hàng đợi ảnh từ web; sắp hết thì lấy loạt mới, nên xoay mãi không hết.
let webQueue: Photo[] = [];
const webSeen = new Set<string>();
let webFailedAt = 0;
let webLoading: Promise<void> | null = null;
/// Lần đổi ảnh đầu tiên sau khi mở app — sớm hơn để thấy ngay ảnh từ web.
const FIRST_ROTATE_MS = 8_000;

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* không lưu được thì thôi, lần sau dùng mặc định */
  }
}

/// Lấy thêm ảnh từ web khi hàng đợi sắp hết. Lỗi mạng thì 5 phút sau mới thử
/// lại; trong lúc đó xoay ảnh có sẵn.
function refillWeb(): Promise<void> {
  if (webQueue.length >= 3 || Date.now() - webFailedAt < 5 * 60_000) return Promise.resolve();
  webLoading ??= (async () => {
    try {
      const batch = await api.webBackgrounds();
      for (const w of batch) {
        if (webSeen.has(w.url)) continue;
        webSeen.add(w.url);
        webQueue.push({
          url: w.url,
          pos: "center",
          credit: [w.author, w.license].filter(Boolean).join(" · "),
          page: w.page,
        });
      }
    } catch (e) {
      webFailedAt = Date.now();
      log(`Không tải được ảnh nền từ web: ${errorText(e)} — dùng ảnh có sẵn`, "warn");
    } finally {
      webLoading = null;
    }
  })();
  return webLoading;
}

/// Ảnh kế tiếp khi xoay: ảnh từ web nếu có, không thì vòng qua ảnh có sẵn.
async function upcomingPhoto(): Promise<Photo> {
  if (bgMode === "rotate") {
    await refillWeb();
    const p = webQueue.shift();
    void refillWeb();
    if (p) return p;
  }
  return nextPhoto();
}

/// Bộ ảnh đang xoay. Chưa thêm ảnh nào mà chọn "ảnh của bạn" thì dùng ảnh có sẵn.
function pool(): Photo[] {
  if (bgMode === "mine" && myPhotos.length > 0) return myPhotos;
  if (bgMode === "canyon") return [BUILTIN[0]];
  return [...BUILTIN, ...myPhotos];
}

/// Hiện ảnh lên lớp đang ẩn rồi cho nó hiện dần lên trên lớp kia.
/// Đợi ảnh giải mã xong mới đổi, để không chớp nền trống.
async function showPhoto(photo: Photo, instant = false) {
  currentUrl = photo.url;
  const img = new Image();
  img.src = photo.url;
  // Chờ tối đa 3 giây: ảnh lỗi hay giải mã treo thì vẫn đổi, trình duyệt tự
  // vẽ khi tải xong — không để việc xoay vòng đứng hẳn.
  await Promise.race([img.decode().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  if (currentUrl !== photo.url) return; // đã có lệnh đổi ảnh khác trong lúc chờ
  const layers = document.querySelectorAll<HTMLElement>(".backdrop__img");
  const current = [...layers].find((l) => l.classList.contains("is-on")) ?? layers[0];
  const next = instant ? current : [...layers].find((l) => l !== current) ?? current;
  next.style.backgroundImage = `url("${photo.url}")`;
  next.style.backgroundPosition = photo.pos;
  if (next !== current) {
    // Khởi động lại hiệu ứng phóng chậm cho ảnh mới.
    next.style.animation = "none";
    void next.offsetWidth;
    next.style.animation = "";
    next.classList.add("is-on");
    current.classList.remove("is-on");
  }
  writeLocal("cloudsave.bg.url", photo.url);
  renderCredit(photo);
  renderMyPhotos();
}

function renderCredit(photo: Photo) {
  const el = $<HTMLAnchorElement>("#bg-credit");
  el.hidden = !photo.credit;
  el.textContent = photo.credit ? `Ảnh: ${photo.credit} · Wikimedia Commons` : "";
  el.dataset.page = photo.page ?? "";
  el.title = "Mở trang gốc của ảnh";
}

/// Ảnh kế tiếp sau ảnh đang hiện; vòng lại từ đầu, không bao giờ dừng.
function nextPhoto(): Photo {
  const list = pool();
  const i = list.findIndex((p) => p.url === currentUrl);
  return list[(i + 1) % list.length];
}

/// Lựa chọn hình nền là tiện ích của riêng máy này, nên để trong localStorage.
function applyBackground(bg: string) {
  bgMode = BACKGROUNDS.includes(bg) ? bg : "canyon";
  document.body.dataset.bg = bgMode === "canyon" ? "canyon" : "rotate";
  $<HTMLSelectElement>("#bg-select").value = bgMode;
  writeLocal("cloudsave.bg", bgMode);
  window.clearInterval(rotateTimer);
  window.clearTimeout(rotateTimer);
  rotateTimer = undefined;
  // Giao diện mặc định là nền phẳng: không tải, không xoay ảnh (đỡ mạng và
  // GPU). Chuyển sang kính thì `setTheme` gọi lại hàm này.
  if (theme === "flat") return;

  if (bgMode === "canyon") {
    void showPhoto(BUILTIN[0], true);
    return;
  }
  // Hiện ngay một ảnh có sẵn (tiếp sau ảnh lần trước) để không có nền trống,
  // rồi chuyển sang ảnh từ web khi tải xong.
  currentUrl = readLocal("cloudsave.bg.url") ?? "";
  void showPhoto(nextPhoto(), true);
  const advance = async () => {
    const mode = bgMode;
    const p = await upcomingPhoto();
    if (mode === bgMode) void showPhoto(p);
  };
  rotateTimer = window.setTimeout(() => {
    void advance();
    rotateTimer = window.setInterval(() => void advance(), ROTATE_MS);
  }, FIRST_ROTATE_MS);
}

// ── Ảnh nền tự thêm ──────────────────────────────────────────────────────

async function loadMyPhotos() {
  try {
    const list = await api.listBackgrounds();
    myPhotos = list.map((b) => ({ url: convertFileSrc(b.path), pos: "center", id: b.id }));
  } catch (e) {
    log(`Không đọc được ảnh nền của bạn: ${errorText(e)}`, "error");
    myPhotos = [];
  }
  renderMyPhotos();
}

function renderMyPhotos() {
  const box = $("#bg-thumbs");
  box.innerHTML = myPhotos
    .map(
      (p) => `<div class="bg-thumb${p.url === currentUrl ? " is-current" : ""}" data-url="${escapeHtml(p.url)}"
        style="background-image:url('${escapeHtml(p.url)}')" title="Bấm để hiện ngay">
        <button type="button" class="bg-thumb__x" data-id="${escapeHtml(p.id ?? "")}" aria-label="Xoá ảnh này">×</button>
      </div>`,
    )
    .join("");
  box.hidden = myPhotos.length === 0;
  $("#bg-mine-hint").textContent =
    myPhotos.length === 0
      ? "Thêm ảnh từ máy để xoay vòng cùng ảnh có sẵn — bao nhiêu ảnh cũng được."
      : `${myPhotos.length} ảnh — bấm vào ảnh để hiện ngay, × để xoá.`;
  const mine = $<HTMLSelectElement>("#bg-select").querySelector<HTMLOptionElement>('option[value="mine"]');
  if (mine) mine.disabled = myPhotos.length === 0;
}

async function addMyPhotos() {
  try {
    const r = await api.pickBackgrounds();
    if (r.added.length === 0 && r.skipped.length === 0) return; // bấm huỷ
    await loadMyPhotos();
    if (r.added.length > 0) {
      setStatus(`Đã thêm ${r.added.length} ảnh nền`, "ok");
      // Đang để một ảnh đứng yên thì chuyển sang xoay vòng để thấy ảnh mới.
      if (bgMode === "canyon") applyBackground("rotate");
      const first = myPhotos.find((p) => p.id === r.added[0].id);
      if (first) void showPhoto(first);
    }
    for (const s of r.skipped) log(`Bỏ qua ảnh ${s}`, "warn");
  } catch (e) {
    setStatus(`Không thêm được ảnh: ${errorText(e)}`, "error");
  }
}

async function removeMyPhoto(id: string) {
  try {
    await api.removeBackground(id);
    const removed = myPhotos.find((p) => p.id === id);
    await loadMyPhotos();
    if (bgMode === "mine" && myPhotos.length === 0) applyBackground("rotate");
    else if (removed && removed.url === currentUrl) void showPhoto(nextPhoto());
  } catch (e) {
    setStatus(`Không xoá được ảnh: ${errorText(e)}`, "error");
  }
}

function initMyPhotos() {
  $("#btn-add-bg").addEventListener("click", () => void addMyPhotos());
  $("#bg-credit").addEventListener("click", (e) => {
    e.preventDefault();
    const page = (e.currentTarget as HTMLElement).dataset.page;
    if (page?.startsWith("https://commons.wikimedia.org/")) void openUrl(page);
  });
  $("#bg-thumbs").addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const x = target.closest<HTMLElement>(".bg-thumb__x");
    if (x?.dataset.id) {
      e.stopPropagation();
      void removeMyPhoto(x.dataset.id);
      return;
    }
    const thumb = target.closest<HTMLElement>(".bg-thumb");
    const photo = myPhotos.find((p) => p.url === thumb?.dataset.url);
    if (!photo) return;
    if (bgMode === "canyon") applyBackground("mine");
    void showPhoto(photo);
  });
}

/// Độ trong suốt của kính, 0–100. 50 là giao diện mặc định (kính mờ 16px, phủ tối
/// 22%); 100 gần như trong suốt để ngắm nền, 0 đục hẳn để dễ đọc chữ.
function applyGlass(clarity: number) {
  const t = Math.min(100, Math.max(0, clarity)) / 100;
  const alpha = 0.4 - 0.36 * t;
  const blur = Math.round(30 - 30 * t);
  const body = document.body.style;
  body.setProperty("--glass", `rgb(20 10 30 / ${alpha.toFixed(3)})`);
  body.setProperty("--glass-blur", `blur(${blur}px) saturate(${blur > 0 ? 160 : 110}%)`);
  $("#glass-value").textContent = `${clarity}%`;
}

function initGlass() {
  const saved = Number(readLocal("cloudsave.glass") ?? 50);
  const start = Number.isFinite(saved) ? saved : 50;
  applyGlass(start);
  liquidSlider($("#glass-range"), {
    min: 0,
    max: 100,
    step: 1,
    value: start,
    onInput: (v) => {
      applyGlass(v);
      writeLocal("cloudsave.glass", String(v));
    },
  });
}

function initBackground() {
  initGlass();
  initMyPhotos();
  applyBackground(readLocal("cloudsave.bg") ?? "canyon");
  // Ảnh tự thêm nạp sau (cần gọi backend); nạp xong thì chế độ "ảnh của bạn"
  // mới có ảnh để xoay.
  void loadMyPhotos().then(() => {
    if (bgMode === "mine") applyBackground("mine");
  });
  $<HTMLSelectElement>("#bg-select").addEventListener("change", (e) =>
    applyBackground((e.target as HTMLSelectElement).value),
  );
}

function wireEvents() {
  initArtFallback();
  initTheme();
  initLogFilter();
  initBackground();
  initNav();
  initSteamCloud();
  $("#update-chip").addEventListener("click", () => void doInstallUpdate());
  $("#btn-check-update").addEventListener("click", () => void checkUpdate(true));
  $("#user-select").addEventListener("change", (e) => {
    void selectUser(Number((e.target as HTMLSelectElement).value));
  });
  $("#game-filter").addEventListener("input", (e) => {
    filter = (e.target as HTMLInputElement).value.toLowerCase();
    renderGames();
  });
  $("#btn-scan-all").addEventListener("click", () => void runScanAll());
  $("#btn-refresh-manifest").addEventListener("click", () => void doRefreshManifest());
  $("#btn-cloud-login").addEventListener("click", () => openLogin());
  $("#btn-cloud-logout").addEventListener("click", () => void doSignOut());

  $("#login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void doSignIn();
  });
  $("#btn-signup").addEventListener("click", () => openSignup());
  $("#btn-login-cancel").addEventListener("click", () => closeLogin());

  $("#signup-form").addEventListener("submit", (e) => {
    e.preventDefault();
    void doSignUp();
  });
  $("#btn-signup-back").addEventListener("click", () => backToLogin());
  for (const id of ["#signup-password", "#signup-password2"]) {
    $(id).addEventListener("input", () => {
      $("#signup-msg").textContent = signupPasswordHint();
    });
  }
}

async function subscribe() {
  await api.on<{ app_id: number; art: GameArt }>("game-art", (m) => {
    art.set(m.app_id, toUrls(m.art));
    applyName(m.app_id, m.art.name);
    scheduleArtRender();
  });
  await api.on<UpdateProgress>("update-progress", onUpdateProgress);
  await api.on<{ downloaded: number; total: number | null }>("ui-update-progress", onUiProgress);
  await api.on<RunningGame[]>("running-games", (list) => {
    running = list;
    renderPlaying();
    for (const g of games) g.running = list.some((r) => r.app_id === g.app_id);
    renderGames();
    if (selected()) renderDetail();
  });
  await api.on<RunningGame>("game-started", (g) =>
    log(`▶ Bắt đầu chơi ${g.title}`, "info", {
      kind: "session",
      icon: "play",
      html: `Bắt đầu chơi <strong>${escapeHtml(g.title)}</strong>`,
      meta: "Phiên mới",
    }),
  );
  await api.on<RunningGame>("game-exited", (g) =>
    log(`■ ${g.title} đã tắt — đang kiểm tra file save…`, "info", {
      kind: "session",
      icon: "stop",
      html: `<strong>${escapeHtml(g.title)}</strong> đã tắt — đang kiểm tra file save…`,
      meta: "Kết thúc phiên",
    }),
  );
  await api.on<GameChecked>("game-checked", (c) => void onGameChecked(c));
  await api.on<SteamAccount | null>("steam-account", (a) => void onSteamAccount(a));
  await api.on<SteamCloudStatus>("steam-cloud", onSteamCloud);
  await api.on<string>("steam-cloud-ui", (msg) => {
    setStatus(msg, "info");
    log(msg, "info");
    if (steamCloud) renderSteamCloud({ ...steamCloud, busy: true });
  });
  await api.on<string>("steam-cloud-ui-error", (msg) => {
    setStatus(`Không tắt được Steam Cloud: ${msg}`, "error");
    log(`Không tắt được Steam Cloud tự động: ${msg}`, "error");
  });
  await api.on<ScanProgress>("scan-progress", onScanProgress);
  await api.on<PushProgress>("push-progress", onPushProgress);
}

// ── Watcher ──────────────────────────────────────────────────────────────

function renderPlaying() {
  const el = $("#now-playing");
  const text = $("#now-playing-text");
  const names = running.map((r) => r.title).join(", ");
  if (running.length === 0) {
    el.className = "playing playing--idle";
    text.textContent = theme === "flat" ? "Không có" : "Không có game nào đang chạy";
  } else {
    el.className = "playing playing--live";
    // Giao diện mặc định đã có nhãn "Đang chơi" phía trên tên game.
    text.textContent = theme === "flat" ? names : `Đang chơi: ${names}`;
  }
  el.title = running.length ? `Đang chơi: ${names}` : "Không có game nào đang chạy";
}

async function onGameChecked(c: GameChecked) {
  const who = c.title;
  const b = `<strong>${escapeHtml(who)}</strong>`;
  if (c.error) {
    log(`✗ ${who}: ${c.error}`, "error", { kind: "save", html: `${b} — ${escapeHtml(c.error)}` });
  } else if (c.outcome?.kind === "created") {
    const s = c.outcome.snapshot;
    log(
      `✓ ${who}: đã lưu bản mới vào máy (${s.files.length} file, ${formatBytes(s.total_bytes)})`,
      "ok",
      {
        kind: "save",
        html: `${b} — đã lưu bản mới vào máy`,
        meta: `+${s.files.length} file · ${formatBytes(s.total_bytes)}`,
        metaTone: "lime",
      },
    );
  } else if (c.outcome?.kind === "unchanged") {
    log(`= ${who}: save không đổi, không cần lưu thêm`, "info", {
      kind: "save",
      icon: "check",
      dim: true,
      html: `${b} — save không đổi, không cần lưu thêm`,
      meta: "Không đổi",
    });
  } else {
    log(`○ ${who}: không tìm thấy file save`, "warn", {
      kind: "save",
      html: `${b} — không tìm thấy file save`,
      meta: "Không có save",
    });
  }
  await refreshGames();
  if (selectedAppId === c.app_id) await loadDetail();
}

// ── Tài khoản Steam đang đăng nhập ──────────────────────────────────────

function renderSteamAccount(a: SteamAccount | null) {
  const chip = $("#steam-chip");
  if (!a) {
    chip.hidden = true;
    return;
  }
  chip.hidden = false;
  const name = a.persona_name || a.account_name || `Tài khoản ${a.account_id}`;
  chip.className = `acct ${a.logged_in ? "acct--on" : "acct--off"}`;
  $("#steam-name").textContent = a.logged_in ? name : `Steam đã tắt · ${name}`;
  const avatar = $("#steam-avatar");
  avatar.innerHTML = a.avatar
    ? `<img src="${a.avatar}" alt="" />`
    : escapeHtml(name.trim().charAt(0).toUpperCase() || "?");
  // Ảnh đại diện ở thẻ "Tài khoản Steam" trong Cài đặt (giao diện mặc định).
  $("#set-avatar").innerHTML = avatar.innerHTML;
  chip.title = [
    a.logged_in ? "Steam đang đăng nhập" : "Steam không chạy — tài khoản dùng gần nhất",
    `${name}${a.account_name && a.account_name !== name ? ` (${a.account_name})` : ""}`,
    `ID ${a.account_id}`,
  ].join("\n");
}

// ── Steam Cloud ─────────────────────────────────────────────────────────

let steamCloud: SteamCloudStatus | null = null;

function renderSteamCloud(s: SteamCloudStatus) {
  steamCloud = s;
  const chip = $<HTMLButtonElement>("#steam-cloud");
  chip.hidden = s.account_id === null;
  const state = s.busy ? "busy" : s.state;
  chip.className = `scloud scloud--${state}`;
  chip.title = {
    busy: "Đang đổi Steam Cloud…",
    unknown: `Không đọc được Steam Cloud${s.error ? `: ${s.error}` : ""}`,
    on: "Steam Cloud đang BẬT",
    queued: "Steam Cloud còn bật — sẽ tắt ở lần đăng nhập tới",
    off: "Steam Cloud đã tắt",
  }[state];

  $("#scloud-title").textContent = {
    busy: "Đang đổi Steam Cloud…",
    unknown: "Không đọc được Steam Cloud",
    on: "Steam Cloud đang bật",
    queued: "Steam Cloud sẽ tắt ở lần đăng nhập tới",
    off: "Steam Cloud đã tắt",
  }[state];
  $("#scloud-title").className = `scloud-pop__title scloud-pop__title--${state}`;

  const why = "Steam có thể đồng bộ đè bản save cũ trên cloud của nó lên save SaveKeeper vừa khôi phục.";
  const now = s.logged_in
    ? " Bấm tắt: app mở Settings → Cloud của Steam và gạt công tắc giúp bạn (mượn chuột 1–2 giây, không khởi động lại Steam)."
    : " Tài khoản này đang không đăng nhập nên tắt xong là có hiệu lực ở lần đăng nhập tới.";
  $("#scloud-text").textContent = {
    busy: s.logged_in
      ? "Đang gạt công tắc trong cửa sổ Settings của Steam — đừng động vào chuột."
      : "Đang ghi cài đặt…",
    unknown: s.error ?? "Chưa xác định được tài khoản Steam.",
    on:
      why +
      (s.auto_disable && s.logged_in
        ? " App đang tự động: sẽ gạt công tắc trong Settings của Steam khi không có game nào chạy."
        : now),
    queued:
      "App đã ghi sẵn cài đặt tắt. Steam chỉ đọc lúc đăng nhập, nên lần đăng nhập tới tài khoản này sẽ tắt Steam Cloud.",
    off: "SaveKeeper là nơi giữ save duy nhất, không bị Steam ghi đè.",
  }[state];

  const btn = $<HTMLButtonElement>("#btn-scloud-toggle");
  const wantsOff = state === "on" || state === "queued" || state === "busy";
  btn.hidden = state === "unknown" || (state === "queued" && !s.logged_in);
  btn.disabled = s.busy || (state === "off" && s.auto_disable);
  btn.className = wantsOff ? "danger" : "ghost";
  btn.textContent = !wantsOff ? "Bật lại" : "Tắt Steam Cloud";
  // Đang đăng nhập thì app không bật lại hộ được (phải gạt trong Steam).
  if (!wantsOff && s.logged_in) btn.hidden = true;
  btn.title = state === "off" && s.auto_disable ? "Đang tự động tắt — bỏ chọn bên dưới trước" : "";

  $<HTMLInputElement>("#scloud-auto").checked = s.auto_disable;
  $<HTMLInputElement>("#setting-scloud-auto").checked = s.auto_disable;
}

function onSteamCloud(s: SteamCloudStatus) {
  const prev = steamCloud;
  renderSteamCloud(s);
  if (!prev || prev.account_id !== s.account_id || prev.state === s.state) return;
  if (s.state === "on") log("Steam Cloud đang BẬT — có thể đè save đã khôi phục", "warn");
  else if (s.state === "queued") log("Đã hẹn tắt Steam Cloud ở lần đăng nhập tới", "info");
  else if (s.state === "off") log("Steam Cloud đã tắt", "ok");
}

async function toggleSteamCloud() {
  if (!steamCloud || steamCloud.state === "unknown") return;
  const want = steamCloud.state === "off";
  renderSteamCloud({ ...steamCloud, busy: true });
  try {
    renderSteamCloud(await api.setSteamCloud(want));
    setStatus(want ? "Đã bật lại Steam Cloud" : "Đã tắt Steam Cloud", "ok");
  } catch (e) {
    setStatus(`Không đổi được Steam Cloud: ${errorText(e)}`, "error");
    log(`Không đổi được Steam Cloud: ${errorText(e)}`, "error");
    renderSteamCloud(await api.steamCloudStatus());
  }
}

async function setAutoDisable(on: boolean) {
  try {
    renderSteamCloud(await api.setAutoDisableSteamCloud(on));
  } catch (e) {
    setStatus(`Không lưu được tuỳ chọn: ${errorText(e)}`, "error");
  }
}

function initSteamCloud() {
  const chip = $("#steam-cloud");
  const pop = $("#scloud-pop");
  chip.addEventListener("click", (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
  });
  pop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => (pop.hidden = true));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") pop.hidden = true;
  });
  $("#btn-scloud-toggle").addEventListener("click", () => void toggleSteamCloud());
  for (const id of ["#scloud-auto", "#setting-scloud-auto"]) {
    $(id).addEventListener("change", (e) => void setAutoDisable((e.target as HTMLInputElement).checked));
  }
}

/// Steam vừa đổi tài khoản (hoặc bật / tắt). Nếu là tài khoản khác thì đổi
/// theo và quét lại — save của mỗi tài khoản nằm ở chỗ khác nhau.
async function onSteamAccount(a: SteamAccount | null) {
  renderSteamAccount(a);
  if (!a || !a.logged_in || a.account_id === accountId) return;
  const name = a.persona_name || a.account_name || String(a.account_id);
  log(`Steam đổi sang tài khoản ${name} — quét lại save`, "ok");
  accountId = a.account_id;
  selectedAppId = null;
  if (!users.some((u) => u.account_id === a.account_id)) {
    users.push({
      account_id: a.account_id,
      steam_id64: a.steam_id64,
      account_name: a.account_name,
      persona_name: a.persona_name,
      last_login: Date.now() / 1000,
    });
  }
  renderUsers();
  renderDetail();
  await refreshGames();
  await runScanAll();
}

// ── Tài khoản Steam ──────────────────────────────────────────────────────

function renderUsers() {
  const sel = $<HTMLSelectElement>("#user-select");
  // Tài khoản đăng nhập gần nhất lên đầu — máy có thể có hàng chục tài khoản.
  const sorted = [...users].sort((a, b) => (b.last_login ?? 0) - (a.last_login ?? 0));
  sel.innerHTML = sorted
    .map((u) => {
      const name = u.persona_name || u.account_name || `Tài khoản ${u.account_id}`;
      const mark = u.account_id === accountId ? " selected" : "";
      return `<option value="${u.account_id}"${mark}>${escapeHtml(name)} (${u.account_id})</option>`;
    })
    .join("");
  sel.disabled = users.length === 0;
}

async function selectUser(id: number) {
  accountId = id;
  selectedAppId = null;
  await api.setAccount(id);
  renderDetail();
  await refreshGames();
  await runScanAll();
}

// ── Danh sách game ───────────────────────────────────────────────────────

async function refreshGames() {
  if (accountId === null) return;
  try {
    games = await api.listGames(accountId);
    renderGames();
  } catch (e) {
    setStatus(`Không liệt kê được game: ${errorText(e)}`, "error");
  }
}

function renderGames() {
  const list = $("#game-list");
  const all = allGames();
  $("#lib-count").textContent = `${String(all.length).padStart(2, "0")} game`;
  void loadArt(all.map((g) => g.app_id));
  const visible = all.filter((g) => g.title.toLowerCase().includes(filter));
  if (visible.length === 0) {
    list.innerHTML = `<li class="empty">${all.length ? "Không có game nào khớp." : "Chưa có game nào có save."}</li>`;
    return;
  }

  // Game đang chạy lên đầu, rồi game có bản lưu trên máy, rồi game có trên cloud.
  visible.sort(
    (a, b) =>
      Number(b.running) - Number(a.running) ||
      Number(b.local_count > 0) - Number(a.local_count > 0) ||
      Number(cloudCount(b.app_id) > 0) - Number(cloudCount(a.app_id) > 0) ||
      a.title.localeCompare(b.title),
  );

  if (theme === "flat") {
    list.innerHTML = visible
      .map((g) => flat.gameItem(g, cloudCount(g.app_id), g.app_id === selectedAppId, art.get(g.app_id)))
      .join("");
    wireGameList(list);
    return;
  }

  list.innerHTML = visible
    .map((g) => {
      const onCloud = cloudCount(g.app_id);
      const tags = [
        g.running ? `<span class="tag tag--live">● đang chạy</span>` : "",
        g.local_count > 0
          ? `<span class="tag tag--local" title="Bản lưu trên máy">${g.local_count} bản</span>`
          : onCloud
            ? ""
            : `<span class="tag tag--muted">chưa lưu</span>`,
        onCloud
          ? `<span class="tag tag--cloud" title="${onCloud} bản trên cloud">☁ ${onCloud}</span>`
          : g.latest_pushed
            ? `<span class="tag tag--cloud" title="Bản mới nhất đã lên cloud">☁ cloud</span>`
            : "",
        !g.installed ? `<span class="tag tag--muted" title="Game chưa cài trên máy này">chưa cài</span>` : "",
      ].join("");
      const when = g.last_local_at ? `<span class="game__when">${timeAgo(g.last_local_at)}</span>` : "";
      const active = g.app_id === selectedAppId ? " is-active" : "";
      const ga = art.get(g.app_id);
      const icon = ga?.iconLarge ?? ga?.icon ?? ga?.cover ?? ga?.header;
      return `<li class="game${active}" data-app="${g.app_id}">
        <span class="game__title">${icon ? `<img class="game__icon" src="${escapeHtml(icon)}" alt="" loading="lazy" data-fb />` : ""}${escapeHtml(g.title)}</span>
        <span class="game__meta">${tags}${when}</span>
      </li>`;
    })
    .join("");

  wireGameList(list);
}

function wireGameList(list: HTMLElement) {
  list.querySelectorAll<HTMLLIElement>("[data-app]").forEach((li) => {
    const pick = () => {
      if (selectedAppId !== Number(li.dataset.app)) showFiles = false;
      selectedAppId = Number(li.dataset.app);
      renderGames();
      void loadDetail();
    };
    li.addEventListener("click", pick);
    // Giao diện mặc định: dòng game là nút bấm được bằng bàn phím.
    li.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        pick();
      }
    });
  });
}

// ── Quét tất cả ──────────────────────────────────────────────────────────

async function runScanAll() {
  if (accountId === null || scanning) return;
  scanning = true;
  setBusy(true);
  log("Bắt đầu quét toàn bộ save…", "info", { kind: "scan", icon: "scan", meta: "Quét" });
  try {
    const r = await api.scanAll(accountId);
    const parts = [
      `${r.created} bản mới`,
      `${r.unchanged} không đổi`,
      r.empty ? `${r.empty} không có save` : "",
      r.skipped_running ? `${r.skipped_running} đang chạy` : "",
      r.failed ? `${r.failed} lỗi` : "",
    ].filter(Boolean);
    const msg = `Quét xong ${r.total} game: ${parts.join(", ")}.`;
    setStatus(msg, r.failed ? "error" : "ok");
    const chips: { text: string; tone?: "lime" }[] = [{ text: `${r.created} mới`, tone: "lime" }];
    if (r.unchanged) chips.push({ text: `${r.unchanged} không đổi` });
    if (r.empty) chips.push({ text: `${r.empty} không có save` });
    if (r.skipped_running) chips.push({ text: `${r.skipped_running} đang chạy` });
    if (r.failed) chips.push({ text: `${r.failed} lỗi` });
    log(msg, r.failed ? "warn" : "ok", {
      kind: "scan",
      icon: "check",
      html: `Quét xong <strong>${r.total} game</strong>`,
      chips,
    });
    for (const e of r.errors) log(e, "error");
    await refreshGames();
    if (selectedAppId !== null) await loadDetail();
  } catch (e) {
    setStatus(`Quét thất bại: ${errorText(e)}`, "error");
    log(`Quét thất bại: ${errorText(e)}`, "error");
  } finally {
    $("#scan-progress").textContent = "";
    scanning = false;
    setBusy(false);
  }
}

function onScanProgress(p: ScanProgress) {
  const el = $("#scan-progress");
  if (p.kind === "started") el.textContent = `0/${p.total}`;
  else if (p.kind === "game") {
    el.textContent = `${p.done}/${p.total} · ${p.title}`;
    const t = `<strong>${escapeHtml(p.title)}</strong>`;
    if (p.result.startsWith("bản mới")) {
      const n = /(\d+) file/.exec(p.result)?.[1];
      log(`✓ ${p.title}: ${p.result}`, "ok", {
        kind: "save",
        html: `${t} — bản mới`,
        meta: n ? `+${n} file` : undefined,
        metaTone: "lime",
      });
    } else if (p.result.startsWith("lỗi")) {
      log(`✗ ${p.title}: ${p.result}`, "error", { kind: "save", html: `${t} — ${escapeHtml(p.result)}` });
    }
  } else el.textContent = "";
}

// ── Chi tiết game ────────────────────────────────────────────────────────

async function loadDetail() {
  const g = selected();
  if (!g || accountId === null) return;
  diskScan = null;
  renderDetail();
  try {
    const [scan, loc] = await Promise.all([
      api.scanGame(accountId, g.app_id),
      api.listLocal(g.slug, g.app_id),
    ]);
    diskScan = scan;
    locals = loc;
    remotes = session ? await api.listRemote(g.slug, g.app_id).catch(() => []) : [];
    renderDetail();
  } catch (e) {
    setStatus(`Không tải được chi tiết: ${errorText(e)}`, "error");
  }
}

const SOURCE_LABEL: Record<string, string> = {
  ufs: "appinfo.vdf",
  remote_cache: "remotecache.vdf",
  manifest: "ludusavi",
};

function renderDetail() {
  const el = $("#detail");
  const g = selected();
  if (!g) {
    el.innerHTML = `<p class="empty">Chọn một game ở cột bên trái.</p>`;
    return;
  }

  if (theme === "flat") {
    el.innerHTML = flat.detail({
      g,
      scan: diskScan,
      locals,
      remotes,
      session: !!session,
      cloudConfigured,
      showFiles,
      art: art.get(g.app_id),
    });
    wireDetail();
    return;
  }

  const a = art.get(g.app_id);
  const cover = a?.cover ?? a?.header;
  const head = `
    <div class="detail__head">
      <div class="detail__id">
        ${cover ? `<img class="detail__cover${a?.cover ? "" : " detail__cover--wide"}" src="${escapeHtml(cover)}" alt="" data-fb />` : ""}
        <div>
          <h2>${escapeHtml(g.title)}</h2>
          <p class="sub">appid ${g.app_id} · ${g.running ? `<strong class="live">đang chạy</strong>` : g.installed ? "không chạy" : "chưa cài trên máy này"}</p>
        </div>
      </div>
      <button id="btn-capture" class="primary" data-guard ${g.running ? "disabled" : ""}
        title="${g.running ? "Game đang chạy — sẽ tự lưu khi tắt" : "Lưu trạng thái save hiện tại vào máy"}">
        Lưu ngay vào máy
      </button>
    </div>`;

  if (!diskScan) {
    el.innerHTML = `${head}<p class="empty">Đang quét…</p>`;
    wireDetail();
    return;
  }

  const files = diskScan.files
    .map(
      (f) => `<tr>
        <td><code>${escapeHtml(f.root)}</code></td>
        <td class="path" title="${escapeHtml(f.abs_path)}">${escapeHtml(f.rel_path)}</td>
        <td class="num">${formatBytes(f.size)}</td>
        <td><span class="src src--${f.source}">${SOURCE_LABEL[f.source] ?? f.source}</span></td>
      </tr>`,
    )
    .join("");

  const localRows = locals.length
    ? locals
        .map(
          (s, i) => `<div class="snap">
          <div class="snap__main">
            <strong>${formatDate(s.created_at)}</strong>
            ${i === 0 ? `<span class="tag tag--head">mới nhất</span>` : ""}
            <span class="tag tag--muted">${TRIGGER_LABEL[s.trigger]}</span>
            ${s.remote_id ? `<span class="tag tag--cloud">☁ đã lên cloud</span>` : ""}
            <div class="snap__meta">${s.files.length} file · ${formatBytes(s.total_bytes)}
              ${s.warnings.length ? ` · <span class="warn-text" title="${escapeHtml(s.warnings.join("\n"))}">${s.warnings.length} cảnh báo</span>` : ""}
            </div>
          </div>
          <div class="snap__actions">
            <button class="ghost ghost--accent" data-guard data-push="${s.id}" ${!cloudConfigured ? "disabled title='Bản này chưa bật cloud'" : ""}>
              ${s.remote_id ? "Đẩy lại" : "Đẩy lên cloud"}
            </button>
            <button class="ghost" data-guard data-restore-local="${s.id}" ${g.running ? "disabled" : ""}>Khôi phục</button>
          </div>
        </div>`,
        )
        .join("")
    : `<p class="empty">Chưa có bản lưu nào trên máy.</p>`;

  const remoteBlock = !session
    ? `<p class="empty">Đăng nhập cloud để xem các bản đã đẩy lên.</p>`
    : remotes.length
      ? remotes
          .map(
            (r) => `<div class="snap">
            <div class="snap__main">
              <strong>${formatDate(r.created_at)}</strong>
              <div class="snap__meta">${r.file_count} file · ${formatBytes(r.total_bytes)} · từ ${escapeHtml(r.device_name ?? r.device_id)}</div>
            </div>
            <div class="snap__actions">
              <button class="ghost" data-guard data-restore-remote="${r.id}" ${g.running ? "disabled" : ""}>Khôi phục</button>
              <button class="ghost danger" data-guard data-delete-remote="${r.id}">Xoá</button>
            </div>
          </div>`,
          )
          .join("")
      : `<p class="empty">Chưa có bản nào trên cloud.</p>`;

  el.innerHTML = `
    ${head}
    <h3 class="section">Bản lưu trên máy <span class="muted">(${locals.length})</span></h3>
    ${localRows}

    <h3 class="section">Bản trên cloud</h3>
    ${remoteBlock}

    <details class="disk">
      <summary>File save hiện tại trên đĩa — ${diskScan.files.length} file, ${formatBytes(diskScan.total_bytes)}</summary>
      ${
        diskScan.files.length
          ? `<table class="files">
              <thead><tr><th>Root</th><th>Đường dẫn</th><th class="num">Dung lượng</th><th>Nguồn</th></tr></thead>
              <tbody>${files}</tbody>
            </table>`
          : `<p class="empty">Không có file nào.</p>`
      }
      ${diskScan.warnings.map((w) => `<p class="warn-text">${escapeHtml(w)}</p>`).join("")}
    </details>
  `;
  wireDetail();
}

function wireDetail() {
  const el = $("#detail");
  // Vẽ lại giữa lúc đang bận (vd watcher báo game vừa tắt) không được bật lại
  // các nút đang bị khoá.
  if (busy) el.querySelectorAll<HTMLButtonElement>("button[data-guard]").forEach((b) => (b.disabled = true));
  el.querySelector<HTMLButtonElement>("#btn-capture")?.addEventListener("click", () => void doCapture());
  el.querySelectorAll<HTMLButtonElement>("[data-push]").forEach((b) =>
    b.addEventListener("click", () => void doPush(b.dataset.push!, false)),
  );
  el.querySelectorAll<HTMLButtonElement>("[data-restore-local]").forEach((b) =>
    b.addEventListener("click", () => void doRestoreLocal(b.dataset.restoreLocal!)),
  );
  el.querySelectorAll<HTMLButtonElement>("[data-restore-remote]").forEach((b) =>
    b.addEventListener("click", () => void doRestoreRemote(b.dataset.restoreRemote!)),
  );
  el.querySelectorAll<HTMLButtonElement>("[data-delete-remote]").forEach((b) =>
    b.addEventListener("click", () => void doDeleteRemote(b.dataset.deleteRemote!)),
  );
  el.querySelector<HTMLButtonElement>("[data-login]")?.addEventListener("click", () => openLogin());
  el.querySelector<HTMLButtonElement>("[data-toggle-files]")?.addEventListener("click", () => {
    showFiles = !showFiles;
    renderDetail();
  });
}

// ── Hành động local ──────────────────────────────────────────────────────

async function doCapture() {
  const g = selected();
  if (!g) return;
  setBusy(true);
  try {
    await api.captureGame(g.app_id); // kết quả về qua sự kiện game-checked
  } catch (e) {
    setStatus(errorText(e), "error");
  } finally {
    setBusy(false);
  }
}

/// Kể lại phần "khôi phục cho tài khoản nào" của báo cáo.
///
/// Đáng nói với người dùng vì đây là thứ quyết định save có trụ được không:
/// Steam dời sạch file của tài khoản khác sang `userdata/<tài khoản đó>/…/ac`
/// ngay lần quét kế tiếp.
function logRestoreAccount(r: RestoreReport) {
  // Câu "bản lưu thuộc tài khoản nào" đã có trong `warnings` từ backend; ở đây
  // chỉ báo kết quả.
  if (r.remapped) {
    log(`↔ Đã chuyển ${r.remapped} file sang thư mục của tài khoản ${r.target_account}`, "ok");
  }
  if (r.markers) log(`✓ Đã báo Steam chỗ save này thuộc tài khoản ${r.target_account}`, "ok");
  // Save FromSoftware ghi id tài khoản ngay trong file; không đổi thì game báo
  // "Failed to load save data" dù file nằm đúng thư mục.
  const rebound = r.rebound?.length ?? 0;
  if (rebound) {
    log(`✓ Đã đổi id tài khoản bên trong ${rebound} file save để game đọc được`, "ok");
  }
}

/// Tên game của một bản lưu local, in đậm — cho dòng nhật ký.
function restoredTitle(id: string): string {
  const s = locals.find((x) => x.id === id);
  return s ? `<strong>${escapeHtml(s.game_title)}</strong>` : "bản lưu";
}

async function doRestoreLocal(id: string) {
  const ok = window.confirm(
    "Khôi phục bản này sẽ ghi đè file save hiện tại.\n\n" +
      "File đang có được cất vào thư mục cứu hộ trước khi ghi đè.",
  );
  if (!ok) return;
  setBusy(true);
  try {
    const r = await api.restoreLocal(id);
    const where = r.safety_dir ? ` Bản cũ ở: ${r.safety_dir}` : "";
    setStatus(`Đã khôi phục ${r.restored} file từ máy.${where}`, "ok");
    log(`↺ Khôi phục từ máy: ${r.restored} file${r.skipped ? `, bỏ qua ${r.skipped}` : ""}`, "ok", {
      kind: "restore",
      html: `Khôi phục ${restoredTitle(id)} từ máy`,
      meta: `${r.restored} file${r.skipped ? ` · bỏ qua ${r.skipped}` : ""}`,
      metaTone: r.restored ? "cyan" : "muted",
      dim: r.restored === 0,
    });
    logRestoreAccount(r);
    for (const w of r.warnings) log(w, "warn");
    await loadDetail();
  } catch (e) {
    setStatus(`Khôi phục thất bại: ${errorText(e)}`, "error");
  } finally {
    setBusy(false);
  }
}

// ── Hành động cloud ──────────────────────────────────────────────────────

async function doPush(id: string, force: boolean) {
  if (!session) {
    openLogin(() => void doPush(id, force));
    return;
  }
  setBusy(true);
  try {
    const r = await api.pushLocal(id, force);
    const parts = [`${r.file_count} file`];
    if (r.uploaded_bytes > 0) {
      const ratio = ((100 * r.stored_bytes) / r.uploaded_bytes).toFixed(1);
      parts.push(`${formatBytes(r.uploaded_bytes)} nén còn ${formatBytes(r.stored_bytes)} (${ratio}%)`);
    }
    if (r.delta_files) parts.push(`${r.delta_files} file chỉ lưu phần thay đổi`);
    if (r.deduped_bytes) parts.push(`bỏ qua ${formatBytes(r.deduped_bytes)} đã có sẵn`);
    const msg = `Đã đẩy lên cloud: ${parts.join(", ")}.`;
    setStatus(msg, "ok");
    const pushed = selected();
    log(`☁ ${msg}`, "ok", {
      kind: "cloud",
      icon: "upload",
      html: pushed ? `Đẩy <strong>${escapeHtml(pushed.title)}</strong> lên cloud` : "Đẩy lên cloud",
      meta: `${r.file_count} file · ${formatBytes(r.stored_bytes)}`,
      metaTone: "cyan",
    });
    await reconcileCloud();
    await refreshGames();
    await loadDetail();
  } catch (e) {
    const msg = errorText(e);
    if (msg.includes("xung đột")) {
      setBusy(false);
      const ok = window.confirm(
        `${msg}\n\nVẫn đẩy bản của máy này lên? Bản của máy kia vẫn được giữ trong lịch sử cloud.`,
      );
      if (ok) return void doPush(id, true);
      setStatus("Đã huỷ đẩy lên cloud.");
    } else if (msg.includes("chưa đăng nhập")) {
      session = null;
      renderCloud();
      openLogin(() => void doPush(id, force));
    } else {
      setStatus(`Đẩy thất bại: ${msg}`, "error");
      log(`✗ Đẩy thất bại: ${msg}`, "error");
    }
  } finally {
    setBusy(false);
  }
}

function onPushProgress(p: PushProgress) {
  if (p.kind === "packing") setStatus(`Đang nén ${p.file}…`);
  else if (p.kind === "uploading")
    setStatus(`Tải lên ${p.file} — ${formatBytes(p.stored_bytes)}${p.delta ? " (chỉ phần thay đổi)" : ""}`);
  else if (p.kind === "finalizing") setStatus("Đang ghi metadata…");
}

async function doRestoreRemote(id: string) {
  const g = selected();
  if (!g) return;
  const ok = window.confirm(
    "Khôi phục bản trên cloud sẽ ghi đè file save hiện tại.\n\n" +
      "File đang có được cất vào thư mục cứu hộ trước khi ghi đè.",
  );
  if (!ok) return;
  setBusy(true);
  try {
    const r = await api.restoreRemote(id, g.app_id);
    const where = r.safety_dir ? ` Bản cũ ở: ${r.safety_dir}` : "";
    setStatus(`Đã khôi phục ${r.restored} file từ cloud.${where}`, "ok");
    log(`↺ Khôi phục từ cloud: ${r.restored} file${r.skipped ? `, bỏ qua ${r.skipped}` : ""}`, "ok", {
      kind: "restore",
      html: `Khôi phục <strong>${escapeHtml(g.title)}</strong> từ cloud`,
      meta: `${r.restored} file${r.skipped ? ` · bỏ qua ${r.skipped}` : ""}`,
      metaTone: r.restored ? "cyan" : "muted",
      dim: r.restored === 0,
    });
    logRestoreAccount(r);
    for (const w of r.warnings) log(w, "warn");
    await loadDetail();
  } catch (e) {
    setStatus(`Khôi phục thất bại: ${errorText(e)}`, "error");
  } finally {
    setBusy(false);
  }
}

async function doDeleteRemote(id: string) {
  if (!window.confirm("Xoá vĩnh viễn bản này khỏi cloud? Bản trên máy không bị ảnh hưởng.")) return;
  setBusy(true);
  try {
    await api.deleteRemote(id);
    log("Đã xoá một bản trên cloud", "info");
    await reconcileCloud();
    await refreshGames();
    await loadDetail();
  } catch (e) {
    setStatus(`Xoá thất bại: ${errorText(e)}`, "error");
  } finally {
    setBusy(false);
  }
}

// ── Đăng nhập cloud ──────────────────────────────────────────────────────

let afterLogin: (() => void) | null = null;

function renderCloud() {
  const box = $("#cloud-status");
  const status = $("#cloud-status-text");
  const login = $<HTMLButtonElement>("#btn-cloud-login");
  const logout = $<HTMLButtonElement>("#btn-cloud-logout");
  const f = theme === "flat";
  box.classList.toggle("is-online", !!session);
  if (!cloudConfigured) {
    status.textContent = f ? "Không có cloud" : "Cloud: chưa cấu hình";
    box.title = "Bản này chưa bật cloud";
    login.hidden = true;
    logout.hidden = true;
  } else if (session) {
    const who = session.email ?? session.user_id;
    status.textContent = f ? "Online" : `☁ ${who}`;
    box.title = `Đã đăng nhập cloud: ${who}`;
    login.hidden = true;
    logout.hidden = false;
  } else {
    status.textContent = f ? "Offline" : "Cloud: chưa đăng nhập";
    box.title = "Chưa đăng nhập cloud — quét, lưu và khôi phục trên máy vẫn chạy";
    login.hidden = false;
    logout.hidden = true;
  }
}

function openLogin(then?: () => void) {
  if (!cloudConfigured) {
    setStatus("Bản này chưa bật cloud — quét, lưu và khôi phục trên máy vẫn dùng được.", "error");
    return;
  }
  afterLogin = then ?? null;
  $("#login-msg").textContent = "";
  $<HTMLDialogElement>("#login-dialog").showModal();
  $<HTMLInputElement>("#login-email").focus();
}

function closeLogin() {
  afterLogin = null;
  $<HTMLDialogElement>("#login-dialog").close();
}

async function doSignIn() {
  const email = $<HTMLInputElement>("#login-email").value.trim();
  const password = $<HTMLInputElement>("#login-password").value;
  if (!email || !password) return;
  const msg = $("#login-msg");
  msg.textContent = "Đang đăng nhập…";
  try {
    session = await api.signIn(email, password);
    renderCloud();
    const then = afterLogin;
    closeLogin();
    log(`Đã đăng nhập cloud: ${session.email ?? ""}`, "ok");
    await reconcileCloud();
    if (selected()) await loadDetail();
    then?.();
  } catch (e) {
    msg.textContent = authErrorText(e);
  }
}

/// Mở hộp đăng ký thay cho hộp đăng nhập. Việc đang chờ sau khi đăng nhập
/// (`afterLogin`) được giữ nguyên; email đã gõ được mang sang, mật khẩu thì không
/// — mật khẩu phải gõ lại hai lần ở đây.
function openSignup() {
  $<HTMLDialogElement>("#login-dialog").close();
  $<HTMLInputElement>("#signup-email").value = $<HTMLInputElement>("#login-email").value.trim();
  $<HTMLInputElement>("#signup-password").value = "";
  $<HTMLInputElement>("#signup-password2").value = "";
  $("#signup-msg").textContent = "";
  $<HTMLDialogElement>("#signup-dialog").showModal();
  const email = $<HTMLInputElement>("#signup-email");
  (email.value ? $<HTMLInputElement>("#signup-password") : email).focus();
}

/// Đóng hộp đăng ký, mở lại hộp đăng nhập với email vừa gõ và một lời nhắn (nếu có).
function backToLogin(note = "") {
  $<HTMLDialogElement>("#signup-dialog").close();
  $<HTMLInputElement>("#login-email").value = $<HTMLInputElement>("#signup-email").value.trim();
  $<HTMLInputElement>("#login-password").value = "";
  $("#login-msg").textContent = note;
  $<HTMLDialogElement>("#login-dialog").showModal();
  $<HTMLInputElement>("#login-password").focus();
}

/// Lời nhắc khi hai ô mật khẩu chưa dùng được; chuỗi rỗng là đã ổn.
/// Ô nhập lại còn trống thì chưa nhắc "không khớp" để khỏi báo khi người dùng đang gõ dở.
function signupPasswordHint(final = false): string {
  const p1 = $<HTMLInputElement>("#signup-password").value;
  const p2 = $<HTMLInputElement>("#signup-password2").value;
  if (p1.length > 0 && p1.length < 6) return "Mật khẩu cần ít nhất 6 ký tự.";
  if (final && p1.length === 0) return "Nhập mật khẩu (ít nhất 6 ký tự).";
  if (final && p2.length === 0) return "Nhập lại mật khẩu để xác nhận.";
  if (p2.length > 0 && p1 !== p2) return "Hai ô mật khẩu chưa khớp.";
  return "";
}

async function doSignUp() {
  const email = $<HTMLInputElement>("#signup-email").value.trim();
  const password = $<HTMLInputElement>("#signup-password").value;
  const msg = $("#signup-msg");
  if (!email) {
    msg.textContent = "Nhập email.";
    return;
  }
  const hint = signupPasswordHint(true);
  if (hint) {
    msg.textContent = hint;
    return;
  }
  const submit = $<HTMLButtonElement>("#btn-signup-submit");
  if (submit.disabled) return;
  submit.disabled = true;
  msg.textContent = "Đang đăng ký…";
  try {
    const r = await api.signUp(email, password);
    if (r.kind === "signed_in") {
      // Project tắt xác nhận email: có session luôn, không bắt đăng nhập lại.
      session = r.session;
      renderCloud();
      const then = afterLogin;
      afterLogin = null;
      $<HTMLDialogElement>("#signup-dialog").close();
      log(`Đã đăng ký và đăng nhập cloud: ${session.email ?? ""}`, "ok");
      await reconcileCloud();
      if (selected()) await loadDetail();
      then?.();
    } else if (r.kind === "needs_confirmation") {
      backToLogin(`Đã gửi thư xác nhận tới ${r.email}. Bấm link trong thư rồi đăng nhập.`);
    } else {
      backToLogin("Email này đã có tài khoản — hãy đăng nhập.");
    }
  } catch (e) {
    msg.textContent = authErrorText(e);
  } finally {
    submit.disabled = false;
  }
}

async function doSignOut() {
  await api.signOut();
  session = null;
  remotes = [];
  cloudGames = [];
  if (selected() === null) selectedAppId = null;
  renderCloud();
  renderGames();
  renderDetail();
  log("Đã đăng xuất cloud");
}

/// Gỡ dấu "đã lên cloud" của các bản local mà bản trên cloud đã bị xoá (trong
/// app, trong Dashboard hay từ máy khác), rồi vẽ lại danh sách.
async function reconcileCloud() {
  try {
    const n = await api.reconcileCloud();
    if (n > 0) log(`Đã gỡ dấu cloud của ${n} bản không còn trên cloud`, "info");
  } catch (e) {
    console.warn("không đối chiếu được cloud:", e);
  }
  await refreshCloudGames();
  await refreshGames();
}

/// Danh sách game có bản trên cloud. Lỗi mạng thì giữ danh sách cũ — mất mạng
/// giữa chừng không nên làm game biến khỏi danh sách.
async function refreshCloudGames() {
  if (!session) {
    cloudGames = [];
    return;
  }
  try {
    cloudGames = await api.cloudGames();
  } catch (e) {
    console.warn("không lấy được danh sách game trên cloud:", e);
  }
}

// ── Manifest ─────────────────────────────────────────────────────────────

async function doRefreshManifest() {
  setBusy(true);
  setStatus("Đang tải ludusavi-manifest…");
  try {
    const n = await api.refreshManifest();
    setStatus(`Đã cập nhật manifest: ${n.toLocaleString("vi-VN")} game.`, "ok");
    await refreshGames();
  } catch (e) {
    setStatus(`Không tải được manifest: ${errorText(e)}`, "error");
  } finally {
    setBusy(false);
  }
}

// ── Tiện ích ─────────────────────────────────────────────────────────────

/// Tên game và đường dẫn đến từ đĩa và từ manifest cộng đồng, nên không được
/// nhét thẳng vào innerHTML.
function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

void boot();
