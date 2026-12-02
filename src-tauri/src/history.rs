//! Chat guardado no computador de quem criou um servidor de salas fixas.
//!
//! Dois arquivos por servidor, os dois **cifrados pelo Windows** (DPAPI: só este usuário do
//! Windows, neste PC, consegue abrir):
//!
//! - `.recent`: as mensagens mais novas de cada sala, que voltam logo ao abrir a sala.
//!   Reescrito a cada mensagem, por isso é pequeno.
//! - `.old`: as mais antigas, **compactadas** (gzip no nível máximo) e depois cifradas. Só são
//!   mostradas quando alguém pede "Carregar mensagens mais antigas".
//!
//! O que não for um arquivo nosso, ou estiver estragado, é ignorado: o chat só começa vazio.

use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde_json::Value;

use crate::secret;

const MAGIC_RECENT: &[u8] = b"CBR1";
const MAGIC_OLD: &[u8] = b"CBA1";
const MAX_RECENT_FILE: u64 = 16 * 1024 * 1024;
const MAX_OLD_FILE: u64 = 48 * 1024 * 1024;
/// Quanto um arquivo compactado pode virar ao abrir (proteção contra "bomba" de compactação).
const MAX_UNPACKED: u64 = 256 * 1024 * 1024;

pub struct Archive {
    recent: PathBuf,
    old: PathBuf,
    legacy: PathBuf,
    recent_seq: u64,
    old_seq: u64,
    recent_done: Arc<Mutex<u64>>,
    old_done: Arc<Mutex<u64>>,
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_limited(file: &Path, limit: u64) -> Option<Vec<u8>> {
    if std::fs::metadata(file).ok()?.len() > limit {
        return None;
    }
    std::fs::read(file).ok()
}

fn seal(magic: &[u8], plain: &[u8]) -> Option<Vec<u8>> {
    let mut out = magic.to_vec();
    out.extend(secret::protect(plain).ok()?);
    Some(out)
}

fn open(magic: &[u8], bytes: &[u8]) -> Option<Vec<u8>> {
    secret::unprotect(bytes.strip_prefix(magic)?).ok()
}

fn pack(text: &str) -> Option<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(text.as_bytes()).ok()?;
    encoder.finish().ok()
}

fn unpack(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut plain = Vec::new();
    GzDecoder::new(bytes).take(MAX_UNPACKED).read_to_end(&mut plain).ok()?;
    Some(plain)
}

/// Grava por um arquivo temporário, para um corte de energia não deixar o arquivo pela metade.
fn put(file: &Path, bytes: &[u8]) -> bool {
    let temp = file.with_extension("tmp");
    std::fs::write(&temp, bytes).is_ok() && std::fs::rename(&temp, file).is_ok()
}

impl Archive {
    /// `base` é o caminho sem extensão (a pasta do app mais o identificador do servidor).
    pub fn new(base: &Path) -> Archive {
        let named = |extension: &str| PathBuf::from(format!("{}.{extension}", base.display()));
        Archive {
            recent: named("recent"),
            old: named("old"),
            legacy: named("json"),
            recent_seq: 0,
            old_seq: 0,
            recent_done: Arc::new(Mutex::new(0)),
            old_done: Arc::new(Mutex::new(0)),
        }
    }

    pub fn read_recent(&self) -> Option<Value> {
        let bytes = read_limited(&self.recent, MAX_RECENT_FILE)?;
        serde_json::from_slice(&open(MAGIC_RECENT, &bytes)?).ok()
    }

    pub fn read_old(&self) -> Option<Value> {
        let bytes = read_limited(&self.old, MAX_OLD_FILE)?;
        serde_json::from_slice(&unpack(&open(MAGIC_OLD, &bytes)?)?).ok()
    }

    /// Formato das versões de teste anteriores (texto puro, sem cifra): só é lido uma vez e
    /// apagado depois que o formato novo foi gravado.
    pub fn read_legacy(&self) -> Option<Value> {
        let bytes = read_limited(&self.legacy, MAX_RECENT_FILE)?;
        serde_json::from_slice(&bytes).ok()
    }

    /// Grava sem travar o servidor. Pedidos antigos que chegarem atrasados não sobrescrevem
    /// os mais novos. `old` só vai quando mudou.
    pub fn write(&mut self, recent: String, old: Option<String>) {
        self.recent_seq += 1;
        let recent_seq = self.recent_seq;
        let old_seq = old.as_ref().map(|_| {
            self.old_seq += 1;
            self.old_seq
        });
        let (recent_path, old_path, legacy_path) = (self.recent.clone(), self.old.clone(), self.legacy.clone());
        let (recent_done, old_done) = (self.recent_done.clone(), self.old_done.clone());
        tokio::task::spawn_blocking(move || {
            // Primeiro as antigas: se algo falhar no meio, sobra mensagem repetida, nunca perdida.
            if let (Some(text), Some(seq)) = (old, old_seq) {
                let mut last = locked(&old_done);
                if seq > *last {
                    if let Some(bytes) = pack(&text).and_then(|packed| seal(MAGIC_OLD, &packed)) {
                        if put(&old_path, &bytes) {
                            *last = seq;
                        }
                    }
                }
            }
            let mut last = locked(&recent_done);
            if recent_seq > *last {
                if let Some(bytes) = seal(MAGIC_RECENT, recent.as_bytes()) {
                    if put(&recent_path, &bytes) {
                        *last = recent_seq;
                        let _ = std::fs::remove_file(&legacy_path);
                    }
                }
            }
        });
    }

    /// Apaga tudo o que foi guardado deste servidor.
    pub fn forget(base: &Path) {
        for extension in ["recent", "old", "json", "tmp"] {
            let _ = std::fs::remove_file(PathBuf::from(format!("{}.{extension}", base.display())));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compacta_e_cifra_sem_deixar_o_texto_a_mostra() {
        let text = "mensagem repetida de teste ".repeat(500);
        let packed = pack(&text).unwrap();
        assert!(packed.len() < text.len() / 10, "compactou de {} para {}", text.len(), packed.len());
        let sealed = seal(MAGIC_OLD, &packed).unwrap();
        assert!(!sealed.windows(8).any(|part| part == b"mensagem"));
        let back = unpack(&open(MAGIC_OLD, &sealed).unwrap()).unwrap();
        assert_eq!(String::from_utf8(back).unwrap(), text);
        // Cabeçalho trocado ou dado alterado não abre.
        assert!(open(MAGIC_RECENT, &sealed).is_none());
        assert!(open(MAGIC_OLD, b"CBA1lixo").is_none());
    }
}
