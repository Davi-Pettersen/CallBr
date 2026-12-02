// Sem janela de terminal na versão final.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod notice;
mod secret;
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

/// Abre o servidor da sala. Por padrão ele só atende este PC (os amigos que entram por
/// convite chegam por aqui, levados pelo próprio app); com `lan`, atende também a rede
/// local e VPNs, para quem digitar o IP deste PC.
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
    lan: bool,
) -> Result<Vec<Address>, String> {
    if password.is_empty() || admin_token.len() < 16 {
        return Err("Senha ou código de administrador ausente.".into());
    }
    let mut task = host.0.lock().await;
    stop(&mut task).await;

    let bind = if lan { "0.0.0.0" } else { "127.0.0.1" };
    let listener = TcpListener::bind((bind, port))
        .await
        .map_err(|error| format!("Não consegui abrir a porta {port}: {error}"))?;
    let config = server::Config { admin_token, name, fixed, rooms };
    *task = Some(async_runtime::spawn(server::run(listener, password, config)));

    Ok(if lan { addresses() } else { Vec::new() })
}

/// Cifra um texto com o Windows (só este usuário, neste PC, consegue abrir).
#[tauri::command]
fn protect_secret(text: String) -> Result<Vec<u8>, String> {
    secret::protect(text.as_bytes())
}

#[tauri::command]
fn unprotect_secret(data: Vec<u8>) -> Result<String, String> {
    let plain = secret::unprotect(&data)?;
    String::from_utf8(plain).map_err(|_| "Segredo inválido.".to_string())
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
            hide_share_notice,
            protect_secret,
            unprotect_secret
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o aplicativo");
}
