// Sem janela de terminal na versão final.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod history;
mod notice;
mod secret;
mod server;

use serde::Serialize;
use std::path::PathBuf;

use tauri::{
    async_runtime::{self, JoinHandle},
    AppHandle, Manager, State,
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
    app: AppHandle,
    host: State<'_, Host>,
    port: u16,
    password: String,
    admin_token: String,
    name: String,
    fixed: bool,
    rooms: Vec<String>,
    lan: bool,
    history_key: Option<String>,
    image: Option<String>,
) -> Result<Vec<Address>, String> {
    if password.is_empty() || admin_token.len() < 16 {
        return Err("Senha ou código de administrador ausente.".into());
    }
    let history_file = match history_key {
        Some(key) if fixed => Some(history_path(&app, &key)?),
        _ => None,
    };
    let mut task = host.0.lock().await;
    stop(&mut task).await;

    let bind = if lan { "0.0.0.0" } else { "127.0.0.1" };
    let listener = TcpListener::bind((bind, port))
        .await
        .map_err(|error| format!("Não consegui abrir a porta {port}: {error}"))?;
    let config = server::Config { admin_token, name, fixed, rooms, history_base: history_file, image: image.unwrap_or_default() };
    *task = Some(async_runtime::spawn(server::run(listener, password, config)));

    Ok(if lan { addresses() } else { Vec::new() })
}

/// Arquivo do chat de um servidor de salas fixas, na pasta de dados do app. A chave é um
/// identificador sorteado pelo app; qualquer outra coisa é recusada (nada de caminhos).
fn history_path(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    if key.len() != 36 || !key.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return Err("Identificador de histórico inválido.".into());
    }
    let folder = app.path().app_data_dir().map_err(|error| error.to_string())?.join("chat");
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    // Sem extensão: o módulo do histórico acrescenta as dele (.recent, .old).
    Ok(folder.join(key))
}

/// Apaga o chat guardado de um servidor (quando ele é removido da lista).
#[tauri::command]
fn forget_history(app: AppHandle, key: String) -> Result<(), String> {
    history::Archive::forget(&history_path(&app, &key)?);
    Ok(())
}

/// Cifra um texto com o Windows (só este usuário, neste PC, consegue abrir).
#[tauri::command]
fn protect_secret(text: String) -> Result<Vec<u8>, String> {
    // Pelo app só passam senhas: pequenas.
    if text.len() > 4096 {
        return Err("Segredo grande demais.".into());
    }
    secret::protect(text.as_bytes())
}

#[tauri::command]
fn unprotect_secret(data: Vec<u8>) -> Result<String, String> {
    if data.len() > 16 * 1024 {
        return Err("Segredo inválido.".into());
    }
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
            unprotect_secret,
            forget_history
        ])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o aplicativo");
}
