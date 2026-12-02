//! Ao compartilhar a tela, o navegador embutido mostra uma barrinha "está
//! compartilhando sua tela" com os botões Parar e Ocultar. Aqui fazemos o que o
//! botão Ocultar faz, para ela não ficar por cima do jogo. O app mostra o seu
//! próprio indicador de que a tela está sendo enviada.

use std::collections::HashSet;

use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND, INVALID_HANDLE_VALUE, LPARAM, RECT},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
        },
        Threading::GetCurrentProcessId,
    },
    UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId,
        IsWindowVisible, ShowWindow, GWL_EXSTYLE, SW_HIDE, WS_EX_TOPMOST,
    },
};

/// Palavras que aparecem no texto da barra, nos idiomas mais comuns.
const WORDS: [&str; 8] = ["compartilh", "sharing", "compartiendo", "partage", "teilt", "condivid", "tela", "screen"];
/// Altura e largura máximas (em pixels do Windows) de uma janela que pode ser a barra.
const MAX_HEIGHT: i32 = 150;
const MAX_WIDTH: i32 = 900;

struct Search {
    family: HashSet<u32>,
    hidden: usize,
}

/// Este processo e todos os que ele abriu: o WebView2 é filho do app.
fn family() -> HashSet<u32> {
    let me = unsafe { GetCurrentProcessId() };
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return HashSet::from([me]);
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
    let mut family = HashSet::from([me]);
    loop {
        let before = family.len();
        for (pid, parent) in &pairs {
            if family.contains(parent) {
                family.insert(*pid);
            }
        }
        if family.len() == before {
            return family;
        }
    }
}

unsafe fn text_of(read: impl Fn(*mut u16, i32) -> i32) -> String {
    let mut buffer = [0u16; 256];
    let length = read(buffer.as_mut_ptr(), buffer.len() as i32).max(0) as usize;
    String::from_utf16_lossy(&buffer[..length.min(buffer.len())])
}

unsafe extern "system" fn visit(hwnd: HWND, lparam: LPARAM) -> i32 {
    let search = &mut *(lparam as *mut Search);
    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, &mut pid);
    if !search.family.contains(&pid) {
        return 1;
    }
    if text_of(|buffer, size| GetClassNameW(hwnd, buffer, size)) != "Chrome_WidgetWin_1" {
        return 1;
    }
    // A barra é uma janelinha flutuante, sempre por cima. (Medido no Windows de verdade: o
    // estilo dela é só "topmost", sem "janela de ferramenta".)
    let extended = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
    if extended & WS_EX_TOPMOST == 0 {
        return 1;
    }
    let mut rect: RECT = std::mem::zeroed();
    GetWindowRect(hwnd, &mut rect);
    let (width, height) = (rect.right - rect.left, rect.bottom - rect.top);
    if !(200..=MAX_WIDTH).contains(&width) || height > MAX_HEIGHT {
        return 1;
    }
    let title = text_of(|buffer, size| GetWindowTextW(hwnd, buffer, size)).to_lowercase();
    if WORDS.iter().any(|word| title.contains(word)) {
        ShowWindow(hwnd, SW_HIDE);
        search.hidden += 1;
    }
    1
}

/// Esconde a barra, se ela estiver na tela. Devolve quantas janelas escondeu.
pub fn hide() -> usize {
    let mut search = Search { family: family(), hidden: 0 };
    unsafe {
        EnumWindows(Some(visit), &mut search as *mut Search as LPARAM);
    }
    search.hidden
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::{
        System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassW, SW_SHOWNOACTIVATE, WNDCLASSW,
            WS_POPUP,
        },
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn window(extended: u32, title: &str, width: i32) -> HWND {
        let class = wide("Chrome_WidgetWin_1");
        let wc = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(DefWindowProcW),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: GetModuleHandleW(std::ptr::null()),
            hIcon: std::ptr::null_mut(),
            hCursor: std::ptr::null_mut(),
            hbrBackground: std::ptr::null_mut(),
            lpszMenuName: std::ptr::null(),
            lpszClassName: class.as_ptr(),
        };
        RegisterClassW(&wc); // repetir o registro só devolve erro, sem problema
        let hwnd = CreateWindowExW(
            extended,
            class.as_ptr(),
            wide(title).as_ptr(),
            WS_POPUP,
            100,
            100,
            width,
            60,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        );
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        hwnd
    }

    #[test]
    fn esconde_so_a_barra_de_compartilhamento() {
        unsafe {
            // Mesmo estilo da barra de verdade (medido: 0x200008 = topmost + sem bitmap de redirecionamento).
            let float = WS_EX_TOPMOST | 0x0020_0000;
            let bar = window(float, "CallBr está compartilhando sua tela.", 420);
            let tooltip = window(float, "Mutar microfone", 420);
            let ordinary = window(0, "CallBr está compartilhando sua tela.", 420);
            let wide_one = window(float, "compartilhando sua tela", 1400);
            for hwnd in [bar, tooltip, ordinary, wide_one] {
                assert_ne!(IsWindowVisible(hwnd), 0, "a janela de teste deveria estar visível");
            }

            assert_eq!(hide(), 1);

            assert_eq!(IsWindowVisible(bar), 0, "a barra devia sumir");
            assert_ne!(IsWindowVisible(tooltip), 0, "a dica comum fica");
            assert_ne!(IsWindowVisible(ordinary), 0, "uma janela comum fica");
            assert_ne!(IsWindowVisible(wide_one), 0, "uma janela grande fica");
            assert_eq!(hide(), 0, "sem barra visível, nada a esconder");

            for hwnd in [bar, tooltip, ordinary, wide_one] {
                DestroyWindow(hwnd);
            }
        }
    }
}
