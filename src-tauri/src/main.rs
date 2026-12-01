// Sem janela de terminal na versão final.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod notice;
mod server;

use serde::Serialize;
use tauri::{
    async_runtime::{self, JoinHandle},
    State,
};
use tokio::{net::TcpListener, sync::Mutex};

/// Servidor da sala, quando este PC é quem criou.
#[derive(Default)]
struct Host(Mutex<Option<JoinHandle<()>>>);

#[derive(Serialize)]
struct Address {
    name: String,
    ip: String,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn start_server(
    host: State<'_, Host>,
    port: u16,
    password: String,
    admin_token: String,
    name: String,
    fixed: bool,
    rooms: Vec<String>,
) -> Result<Vec<Address>, String> {
    let mut task = host.0.lock().await;
    stop(&mut task).await;

    let listener = TcpListener::bind(("0.0.0.0", port))
        .await
        .map_err(|error| format!("Não consegui abrir a porta {port}: {error}"))?;
    let config = server::Config { admin_token, name, fixed, rooms };
    *task = Some(async_runtime::spawn(server::run(listener, password, config)));

    Ok(addresses())
}

#[tauri::command]
async fn stop_server(host: State<'_, Host>) -> Result<(), String> {
    stop(&mut *host.0.lock().await).await;
    Ok(())
}

/// Abre no navegador as páginas que a Microsoft Store exige. Só endereços fixos.
#[tauri::command]
fn open_page(page: String) -> Result<(), String> {
    let file = match page.as_str() {
        "regras" => "REGRAS.md",
        "privacidade" => "PRIVACIDADE.md",
        _ => return Err("Página desconhecida.".into()),
    };
    let url = format!("https://github.com/Davi-Pettersen/callbr-site/blob/main/{file}");
    // Caminho completo, para não rodar um "explorer.exe" que esteja na pasta do app.
    let windows = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    std::process::Command::new(format!("{windows}\\explorer.exe"))
        .arg(url)
        .spawn()
        .map(drop)
        .map_err(|error| error.to_string())
}

/// Esconde a barra "está compartilhando sua tela" do navegador embutido.
#[tauri::command]
fn hide_share_notice() -> usize {
    notice::hide()
}

async fn stop(task: &mut Option<JoinHandle<()>>) {
    if let Some(task) = task.take() {
        task.abort();
        // Espera encerrar para a porta ficar livre de novo.
        let _ = task.await;
    }
}

/// Endereços IPv4 deste PC (rede local, Radmin, Tailscale etc.).
fn addresses() -> Vec<Address> {
    local_ip_address::list_afinet_netifas()
        .unwrap_or_default()
        .into_iter()
        .filter(|(_, ip)| ip.is_ipv4() && !ip.is_loopback())
        .map(|(name, ip)| Address {
            name,
            ip: ip.to_string(),
        })
        .filter(|address| !address.ip.starts_with("169.254."))
        .collect()
}

fn main() {
    tauri::Builder::default()
        .manage(Host::default())
        .invoke_handler(tauri::generate_handler![
            start_server,
            stop_server,
            open_page,
            hide_share_notice
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o aplicativo");
}
