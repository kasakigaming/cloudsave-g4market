// Không bao giờ hiện cửa sổ console đen, kể cả bản debug: log đã ghi ra
// `%LOCALAPPDATA%\cloudsave-g4market\app.log` (xem applog.rs).
#![windows_subsystem = "windows"]

fn main() {
    // Headless engine cho G4Play launcher: `SaveKeeper.exe --serve <port>`.
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--serve") {
        let port: u16 = args.get(i + 1).and_then(|s| s.parse().ok()).unwrap_or(60001);
        cloudsave_lib::serve(port);
        return;
    }
    cloudsave_lib::run()
}
