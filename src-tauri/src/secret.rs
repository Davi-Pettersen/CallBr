//! Guarda segredos (como a senha lembrada de um servidor) cifrados pelo Windows (DPAPI).
//! Só o mesmo usuário do Windows, neste PC, consegue abrir o que foi guardado: copiar a
//! pasta de dados do app para outro lugar não revela a senha.

use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB},
};

/// Amarra o segredo a este app: outro programa do mesmo usuário não abre por engano.
const ENTROPY: &[u8] = b"CallBr/senha-de-servidor/1";
/// Limite do que se aceita cifrar ou abrir de uma vez (o histórico do chat usa isto também).
const MAX_SIZE: usize = 64 * 1024 * 1024;

fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr() as *mut u8 }
}

/// Copia o resultado do Windows e libera a memória dele.
fn take(done: i32, output: CRYPT_INTEGER_BLOB, failure: &str) -> Result<Vec<u8>, String> {
    if done == 0 || output.pbData.is_null() {
        return Err(failure.into());
    }
    let bytes = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe { LocalFree(output.pbData as _) };
    Ok(bytes)
}

pub fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    if plain.is_empty() || plain.len() > MAX_SIZE {
        return Err("Segredo vazio ou grande demais.".into());
    }
    let (input, entropy) = (blob(plain), blob(ENTROPY));
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let done = unsafe {
        CryptProtectData(
            &input,
            std::ptr::null(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    take(done, output, "O Windows não conseguiu proteger o segredo.")
}

pub fn unprotect(sealed: &[u8]) -> Result<Vec<u8>, String> {
    if sealed.is_empty() || sealed.len() > MAX_SIZE {
        return Err("Segredo inválido.".into());
    }
    let (input, entropy) = (blob(sealed), blob(ENTROPY));
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let done = unsafe {
        CryptUnprotectData(
            &input,
            std::ptr::null_mut(),
            &entropy,
            std::ptr::null(),
            std::ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    take(done, output, "Não consegui abrir o segredo guardado (outro usuário ou outro PC?).")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ida_e_volta_sem_deixar_o_texto_a_mostra() {
        let sealed = protect("minha senha secreta".as_bytes()).unwrap();
        assert!(!sealed.windows(5).any(|part| part == b"senha"), "o texto não pode aparecer no que foi guardado");
        assert_eq!(unprotect(&sealed).unwrap(), "minha senha secreta".as_bytes());
    }

    #[test]
    fn dado_alterado_ou_invalido_nao_abre() {
        let mut sealed = protect(b"abc").unwrap();
        let last = sealed.len() - 1;
        sealed[last] ^= 0xFF;
        assert!(unprotect(&sealed).is_err());
        assert!(unprotect(b"isto nao foi guardado por aqui").is_err());
        assert!(unprotect(&[]).is_err());
        assert!(protect(&[]).is_err());
    }
}
