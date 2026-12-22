// Cầu nối khi SaveKeeper's frontend chạy TRONG G4Play launcher thay vì trong
// Tauri. Vite alias `@tauri-apps/api/core`, `@tauri-apps/api/event`,
// `@tauri-apps/plugin-opener` về file này, nên UI không cần sửa import.
//
//   invoke(cmd,args)   -> POST http://127.0.0.1:<engine>/invoke/<cmd>
//   listen(ev,cb)      -> tạm no-op (SSE event thêm sau)
//   convertFileSrc(p)  -> ảnh game tạm bỏ (serve qua engine thêm sau)
//   openUrl(url)       -> mở link ngoài

const ENGINE: string =
  (typeof window !== "undefined" && (window as any).__G4_ENGINE__) ||
  "http://127.0.0.1:60001";

export async function invoke<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${ENGINE}/invoke/${cmd}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args ?? {}),
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* body rỗng */
  }
  if (!res.ok) {
    // Khớp cách Tauri reject bằng chuỗi lỗi — api.ts dịch chuỗi này cho người dùng.
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  return data as T;
}

export function convertFileSrc(path: string | null, _protocol?: string): string {
  // Ảnh game = file cục bộ trên đĩa (cache Steam librarycache / cache tải về của
  // engine) — giống hệt bản Tauri 0.1.8, chỉ khác bản đó dùng asset:// còn ở đây
  // UI chạy trong webview load bằng file:// nên trả về file:// URL cho <img>.
  if (!path) return "";
  const s = String(path).replace(/\\/g, "/").replace(/^\/+/, "");
  return "file:///" + encodeURI(s);
}

export type UnlistenFn = () => void;

export async function listen<T = any>(
  _event: string,
  _handler: (e: { payload: T }) => void
): Promise<UnlistenFn> {
  // Event (scan/push/restore progress, running-games…) sẽ nối bằng SSE sau.
  return () => {};
}

export async function openUrl(url: string): Promise<void> {
  try {
    window.open(url, "_blank");
  } catch {
    /* ignore */
  }
}
