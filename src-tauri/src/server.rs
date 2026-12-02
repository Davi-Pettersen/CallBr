//! Servidor da sala. Cuida de entrada, salas, chat e da apresentação entre os
//! participantes; voz e tela vão direto de um PC para o outro (WebRTC).

use std::{
    collections::{HashMap, VecDeque},
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex, MutexGuard},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::history::Archive;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::{mpsc, Mutex},
    task::JoinSet,
    time,
};
use tokio_tungstenite::{
    accept_hdr_async_with_config,
    tungstenite::{
        handshake::server::{ErrorResponse, Request as HandshakeRequest, Response},
        http::StatusCode,
        protocol::WebSocketConfig,
        Message,
    },
};

const MAX_PEERS: usize = 8; // por sala
const MAX_CONNECTIONS: usize = 32;
const MAX_ROOMS: usize = 20;
const MAX_REQUESTS: usize = 10;
// Chat: as últimas HISTORY mensagens de cada sala ficam à mão; quando passam de
// HISTORY + ROTATE, as ROTATE mais velhas vão para o arquivo compactado (até OLD_MAX
// mensagens ou OLD_BYTES de texto por sala) e só voltam a pedido, OLDER_PAGE por vez.
const HISTORY: usize = 300;
const ROTATE: usize = 100;
const OLD_MAX: usize = 3000;
const OLD_BYTES: usize = 2 * 1024 * 1024;
const OLDER_PAGE: usize = 50;
const MAX_IMAGE: usize = 30_000; // caracteres de uma imagem de perfil ou de servidor
const MAX_NAME: usize = 24;
const MAX_ROOM_NAME: usize = 32;
const MAX_TEXT: usize = 2000;
const MAX_MESSAGE: usize = 128 * 1024;
const PING_EVERY: Duration = Duration::from_secs(10);
const IDLE_LIMIT: Duration = Duration::from_secs(35);

// Quem ainda não provou que conhece a senha tem pouco tempo e poucas vagas.
const ENTRY_LIMIT: Duration = Duration::from_secs(10);
const MAX_ENTERING: usize = 16;
const MAX_ENTERING_PER_ADDRESS: usize = 3;
// Senhas erradas seguidas deixam a resposta cada vez mais lenta (1 s por tentativa, até 10 s).
const FAIL_WINDOW: Duration = Duration::from_secs(60);
const MAX_DELAY: usize = 10;
// Quem manda mensagens demais é desconectado.
const FLOOD_WINDOW: Duration = Duration::from_secs(10);
const FLOOD_MESSAGES: usize = 600;
const FLOOD_BYTES: usize = 4 * 1024 * 1024;

/// O app conversa com o servidor a partir da própria janela. Uma página aberta no
/// navegador comum também consegue abrir uma conexão para este PC, mas o navegador
/// avisa de qual site ela vem (cabeçalho Origin); essas a gente recusa.
const ALLOWED_ORIGINS: [&str; 3] = ["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"];

/// Como o servidor nasce: quem é o administrador e quais salas existem.
pub struct Config {
    /// Senha de uso interno do app de quem criou a sala; só ele a conhece.
    pub admin_token: String,
    pub name: String,
    /// Em um servidor de salas fixas o administrador cria e remove salas, e os
    /// outros pedem a criação.
    pub fixed: bool,
    pub rooms: Vec<String>,
    /// Onde guardar o chat das salas (só servidores de salas fixas), para voltar quando o
    /// servidor for aberto de novo. Fica no computador de quem criou o servidor.
    pub history_base: Option<PathBuf>,
    /// Imagem do servidor ou da sala (opcional), mostrada a quem entra.
    pub image: String,
}

/// Mensagens que o aplicativo envia ao servidor.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Incoming {
    Join {
        name: String,
        password: String,
        #[serde(default)]
        profile: Value,
        #[serde(default)]
        v: u32,
        #[serde(default)]
        admin: Option<String>,
    },
    Enter { room: u64 },
    Leave,
    Chat { text: String },
    Signal { to: u64, data: Value },
    State { muted: bool, sharing: bool },
    CreateRoom { name: String },
    Approve { request: u64 },
    Reject { request: u64 },
    DeleteRoom { room: u64 },
    /// Pede as mensagens guardadas antes da de número `before`.
    Older { room: u64, before: u64 },
}

struct Peer {
    name: String,
    profile: Value,
    admin: bool,
    room: Option<u64>,
    muted: bool,
    sharing: bool,
    tx: mpsc::UnboundedSender<Message>,
}

struct Room {
    id: u64,
    name: String,
    /// As mensagens mais novas (as que chegam a quem entra na sala).
    history: VecDeque<Value>,
    /// As mais antigas, da mais velha para a mais nova; só saem a pedido.
    old: Vec<Value>,
    /// Número da última mensagem da sala (cada mensagem leva o seu, sem repetir).
    last_seq: u64,
}

struct Request {
    id: u64,
    from: u64,
    name: String,
}

struct Hub {
    name: String,
    image: String,
    fixed: bool,
    next_peer: u64,
    next_room: u64,
    next_request: u64,
    peers: HashMap<u64, Peer>,
    rooms: Vec<Room>,
    requests: Vec<Request>,
    archive: Option<Archive>,
    /// As mensagens antigas mudaram desde a última gravação delas.
    old_dirty: bool,
}

/// Uma mensagem lida do disco: só passa o que tem o formato de uma mensagem, já limpo.
fn clean_entry(item: &Value, fallback_seq: u64) -> Option<Value> {
    let (text, at) = (item["text"].as_str()?, item["at"].as_u64()?);
    let text = clean_text(text);
    if text.is_empty() {
        return None;
    }
    let author = clean(item["name"].as_str().unwrap_or(""), MAX_NAME);
    // O número de conexão de quem escreveu mudou desde então; o perfil identifica a pessoa.
    Some(json!({
        "type": "chat", "seq": item["seq"].as_u64().unwrap_or(fallback_seq), "from": 0,
        "name": if author.is_empty() { "Sem nome" } else { author.as_str() },
        "profile": light(&clean_profile(&item["profile"])), "text": text, "at": at
    }))
}

/// O chat de uma sala como estava guardado.
#[derive(Default)]
struct RoomLog {
    last_seq: u64,
    recent: VecDeque<Value>,
    old: Vec<Value>,
}

fn entries(list: &Value, keep: usize) -> Vec<Value> {
    let items: &[Value] = list.as_array().map_or(&[], |array| array.as_slice());
    let mut out: Vec<Value> = items
        .iter()
        .skip(items.len().saturating_sub(keep))
        .enumerate()
        .filter_map(|(at, item)| clean_entry(item, at as u64 + 1))
        .collect();
    out.sort_by_key(|entry| entry["seq"].as_u64().unwrap_or(0));
    out
}

/// Mantém só o que cabe nos limites, descartando as mais velhas.
fn trim_old(old: &mut Vec<Value>) {
    let mut bytes = 0usize;
    let mut keep = 0usize;
    for entry in old.iter().rev().take(OLD_MAX) {
        bytes += entry["text"].as_str().map_or(0, str::len);
        if bytes > OLD_BYTES {
            break;
        }
        keep += 1;
    }
    let extra = old.len() - keep;
    old.drain(..extra);
}

/// Lê o chat guardado deste servidor, por sala.
fn load_logs(archive: &Archive) -> (HashMap<String, RoomLog>, bool) {
    let mut logs: HashMap<String, RoomLog> = HashMap::new();
    let mut migrated = false;
    if let Some(saved) = archive.read_recent() {
        for (name, room) in saved["rooms"].as_object().into_iter().flatten() {
            let recent = entries(&room["messages"], HISTORY + ROTATE);
            let last = recent.iter().filter_map(|entry| entry["seq"].as_u64()).max().unwrap_or(0);
            let log = logs.entry(name.clone()).or_default();
            log.last_seq = room["last"].as_u64().unwrap_or(0).max(last);
            log.recent = recent.into();
        }
    } else if let Some(saved) = archive.read_legacy() {
        // Formato antigo: só as mensagens recentes, em texto puro.
        migrated = true;
        for (name, list) in saved["rooms"].as_object().into_iter().flatten() {
            let recent = entries(list, HISTORY);
            let log = logs.entry(name.clone()).or_default();
            log.last_seq = recent.iter().filter_map(|entry| entry["seq"].as_u64()).max().unwrap_or(0);
            log.recent = recent.into();
        }
    }
    if let Some(saved) = archive.read_old() {
        for (name, list) in saved["rooms"].as_object().into_iter().flatten() {
            let Some(log) = logs.get_mut(name) else { continue };
            // Uma gravação interrompida pode deixar mensagens nos dois lados: vale a recente.
            let first_recent = log.recent.front().and_then(|entry| entry["seq"].as_u64()).unwrap_or(u64::MAX);
            let mut old = entries(list, OLD_MAX);
            old.retain(|entry| entry["seq"].as_u64().unwrap_or(0) < first_recent);
            trim_old(&mut old);
            log.last_seq = log.last_seq.max(old.iter().filter_map(|entry| entry["seq"].as_u64()).max().unwrap_or(0));
            log.old = old;
        }
    }
    (logs, migrated)
}

/// Caracteres invisíveis ou que viram o sentido do texto (usados para se passar por outra pessoa).
fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{200B}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
}

fn clean(text: &str, max: usize) -> String {
    text.chars().filter(|c| !hidden(*c)).collect::<String>().trim().chars().take(max).collect()
}

/// Imagem de perfil ou de servidor: só JPEG ou PNG em "data:" pequeno, conferidos pelo
/// começo do conteúdo (a assinatura do formato), nunca só pelo que a mensagem declara.
fn clean_image(value: &str) -> String {
    let (data, signature) = if let Some(data) = value.strip_prefix("data:image/jpeg;base64,") {
        (data, "/9j/") // FF D8 FF
    } else if let Some(data) = value.strip_prefix("data:image/png;base64,") {
        (data, "iVBORw0KGgo") // 89 50 4E 47 0D 0A 1A 0A
    } else {
        return String::new();
    };
    let valid = data.len() <= MAX_IMAGE
        && data.starts_with(signature)
        && data.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='));
    if valid { value.to_string() } else { String::new() }
}

/// O mesmo perfil sem a imagem, para listas e histórico (a imagem só vai uma vez, ao entrar).
fn light(profile: &Value) -> Value {
    let mut profile = profile.clone();
    if let Some(map) = profile.as_object_mut() {
        map.remove("image");
    }
    profile
}

/// O perfil vem de outro PC: só passa o que o app usa, nos formatos esperados.
fn clean_profile(profile: &Value) -> Value {
    let Some(map) = profile.as_object() else {
        return Value::Null;
    };
    let id: String = map
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(64)
        .collect();
    let color = map.get("color").and_then(Value::as_u64).filter(|color| *color < 32);
    let emoji = clean(map.get("emoji").and_then(Value::as_str).unwrap_or(""), 8);
    let image = clean_image(map.get("image").and_then(Value::as_str).unwrap_or(""));
    json!({ "id": id, "color": color, "emoji": emoji, "image": image })
}

/// Compara sem parar no primeiro byte diferente, para o tempo não revelar nada.
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for at in 0..a.len().max(b.len()) {
        diff |= usize::from(a.get(at).copied().unwrap_or(0) ^ b.get(at).copied().unwrap_or(0));
    }
    diff == 0
}

fn locked<T>(mutex: &StdMutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Controle de quem tenta entrar: vagas para quem ainda não se identificou e
/// espera crescente para senhas erradas.
#[derive(Default)]
struct Gate {
    failures: StdMutex<VecDeque<Instant>>,
    entering: StdMutex<HashMap<Option<IpAddr>, usize>>,
}

/// Vaga de quem está entrando; devolvida ao sair do escopo.
struct Entering {
    gate: Arc<Gate>,
    key: Option<IpAddr>,
}

impl Drop for Entering {
    fn drop(&mut self) {
        let mut entering = locked(&self.gate.entering);
        if let Some(count) = entering.get_mut(&self.key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                entering.remove(&self.key);
            }
        }
    }
}

impl Gate {
    /// Quem vem deste PC mesmo (os amigos do convite chegam assim) divide uma vaga só no total;
    /// os outros endereços têm também um limite por endereço.
    fn enter(self: &Arc<Self>, ip: IpAddr) -> Option<Entering> {
        let key = if ip.is_loopback() { None } else { Some(ip) };
        let mut entering = locked(&self.entering);
        let total: usize = entering.values().sum();
        let mine = entering.get(&key).copied().unwrap_or(0);
        if total >= MAX_ENTERING || (key.is_some() && mine >= MAX_ENTERING_PER_ADDRESS) {
            return None;
        }
        entering.insert(key, mine + 1);
        Some(Entering { gate: self.clone(), key })
    }

    /// Anota uma tentativa errada e diz quanto esperar antes de responder.
    fn failed(&self) -> Duration {
        let now = Instant::now();
        let mut failures = locked(&self.failures);
        failures.push_back(now);
        while failures.front().map_or(false, |at| now.duration_since(*at) > FAIL_WINDOW) || failures.len() > 64 {
            failures.pop_front();
        }
        Duration::from_secs(failures.len().min(MAX_DELAY) as u64)
    }
}

impl Hub {
    fn new(config: &Config) -> Hub {
        let mut hub = Hub {
            name: clean(&config.name, MAX_ROOM_NAME),
            image: clean_image(&config.image),
            fixed: config.fixed,
            next_peer: 0,
            next_room: 0,
            next_request: 0,
            peers: HashMap::new(),
            rooms: Vec::new(),
            requests: Vec::new(),
            archive: if config.fixed { config.history_base.as_deref().map(Archive::new) } else { None },
            old_dirty: false,
        };
        for name in config.rooms.iter().take(MAX_ROOMS) {
            hub.add_room(name);
        }
        if hub.rooms.is_empty() {
            let name = if hub.name.is_empty() { "Sala".to_string() } else { hub.name.clone() };
            hub.add_room(&name);
        }
        let mut migrated = false;
        if let Some(archive) = &hub.archive {
            let (mut logs, from_legacy) = load_logs(archive);
            migrated = from_legacy;
            for room in &mut hub.rooms {
                if let Some(log) = logs.remove(&room.name) {
                    room.last_seq = log.last_seq;
                    room.history = log.recent;
                    room.old = log.old;
                }
            }
        }
        if migrated {
            // Passa o chat do formato antigo (texto puro) para o novo (cifrado).
            hub.old_dirty = true;
            hub.save();
        }
        hub
    }

    /// Grava o chat das salas no disco (cifrado), sem travar o servidor. As mensagens
    /// antigas só são regravadas quando mudam.
    fn save(&mut self) {
        let Some(archive) = self.archive.as_mut() else { return };
        let recent: serde_json::Map<String, Value> = self
            .rooms
            .iter()
            .map(|room| {
                let messages = Value::Array(room.history.iter().cloned().collect());
                (room.name.clone(), json!({ "last": room.last_seq, "messages": messages }))
            })
            .collect();
        let old = self.old_dirty.then(|| {
            let rooms: serde_json::Map<String, Value> =
                self.rooms.iter().map(|room| (room.name.clone(), Value::Array(room.old.clone()))).collect();
            json!({ "rooms": rooms }).to_string()
        });
        self.old_dirty = false;
        archive.write(json!({ "rooms": recent }).to_string(), old);
    }

    fn add_room(&mut self, name: &str) -> Option<u64> {
        let name = clean(name, MAX_ROOM_NAME);
        if name.is_empty() || self.rooms.len() >= MAX_ROOMS {
            return None;
        }
        self.next_room += 1;
        self.rooms.push(Room {
            id: self.next_room,
            name,
            history: VecDeque::new(),
            old: Vec::new(),
            last_seq: 0,
        });
        Some(self.next_room)
    }

    fn send(&self, id: u64, value: &Value) {
        if let Some(peer) = self.peers.get(&id) {
            let _ = peer.tx.send(Message::text(value.to_string()));
        }
    }

    fn send_room(&self, room: u64, except: Option<u64>, value: &Value) {
        let message = Message::text(value.to_string());
        for (id, peer) in &self.peers {
            if peer.room == Some(room) && Some(*id) != except {
                let _ = peer.tx.send(message.clone());
            }
        }
    }

    fn count_in(&self, room: u64) -> usize {
        self.peers.values().filter(|peer| peer.room == Some(room)).count()
    }

    fn member(id: u64, peer: &Peer) -> Value {
        json!({
            "id": id, "name": peer.name, "profile": peer.profile,
            "muted": peer.muted, "sharing": peer.sharing
        })
    }

    /// Para a lista de salas: sem a imagem, que seria repetida a cada atualização.
    fn member_light(id: u64, peer: &Peer) -> Value {
        json!({
            "id": id, "name": peer.name, "profile": light(&peer.profile),
            "muted": peer.muted, "sharing": peer.sharing
        })
    }

    fn others(&self, room: u64, except: u64) -> Vec<Value> {
        self.peers
            .iter()
            .filter(|(id, peer)| peer.room == Some(room) && **id != except)
            .map(|(id, peer)| Self::member(*id, peer))
            .collect()
    }

    fn rooms_json(&self) -> Value {
        let rooms: Vec<Value> = self
            .rooms
            .iter()
            .map(|room| {
                let members: Vec<Value> = self
                    .peers
                    .iter()
                    .filter(|(_, peer)| peer.room == Some(room.id))
                    .map(|(id, peer)| Self::member_light(*id, peer))
                    .collect();
                json!({ "id": room.id, "name": room.name, "members": members })
            })
            .collect();
        Value::Array(rooms)
    }

    fn requests_json(&self) -> Value {
        let requests: Vec<Value> = self
            .requests
            .iter()
            .map(|request| {
                let from = self.peers.get(&request.from).map_or("", |peer| peer.name.as_str());
                json!({ "id": request.id, "name": request.name, "from": request.from, "fromName": from })
            })
            .collect();
        Value::Array(requests)
    }

    /// Todo mundo vê as salas e quem está em cada uma; o administrador vê também os pedidos.
    fn broadcast_rooms(&self) {
        let rooms = self.rooms_json();
        let common = json!({ "type": "rooms", "rooms": rooms });
        let admin = json!({ "type": "rooms", "rooms": rooms, "requests": self.requests_json() });
        for (id, peer) in &self.peers {
            self.send(*id, if peer.admin { &admin } else { &common });
        }
    }

    fn join(&mut self, name: String, profile: Value, admin: bool, v: u32, tx: mpsc::UnboundedSender<Message>) -> u64 {
        self.next_peer += 1;
        let id = self.next_peer;
        self.peers.insert(
            id,
            Peer { name, profile, admin, room: None, muted: false, sharing: false, tx },
        );
        if v < 2 {
            // Aplicativo antigo: entra direto na primeira sala, no formato de antes.
            let (others, history) = match self.rooms.first().map(|room| room.id) {
                Some(room) => self.place(id, room),
                None => (Vec::new(), Vec::new()),
            };
            self.send(id, &json!({ "type": "welcome", "id": id, "peers": others, "history": history }));
        } else {
            self.send(
                id,
                &json!({
                    "type": "welcome", "id": id, "v": 2, "admin": admin,
                    "hub": { "name": self.name, "fixed": self.fixed, "image": self.image },
                    "rooms": self.rooms_json(),
                    "requests": if admin { self.requests_json() } else { Value::Array(vec![]) }
                }),
            );
        }
        self.broadcast_rooms();
        id
    }

    /// Coloca a pessoa na sala e avisa os outros. Devolve quem já estava e o histórico.
    fn place(&mut self, id: u64, room: u64) -> (Vec<Value>, Vec<Value>) {
        let others = self.others(room, id);
        let history: Vec<Value> = self
            .rooms
            .iter()
            .find(|r| r.id == room)
            .map(|r| r.history.iter().cloned().collect())
            .unwrap_or_default();
        if let Some(peer) = self.peers.get_mut(&id) {
            peer.room = Some(room);
            peer.muted = false;
            peer.sharing = false;
        }
        if let Some(peer) = self.peers.get(&id) {
            let joined = json!({
                "type": "peer-joined", "id": id, "name": peer.name, "profile": peer.profile
            });
            self.send_room(room, Some(id), &joined);
        }
        (others, history)
    }

    fn enter(&mut self, id: u64, room: u64) {
        if !self.rooms.iter().any(|r| r.id == room) {
            return self.send(id, &error("Essa sala não existe mais."));
        }
        if self.peers.get(&id).and_then(|peer| peer.room) == Some(room) {
            return;
        }
        if self.count_in(room) >= MAX_PEERS {
            return self.send(id, &error("A sala está cheia."));
        }
        self.leave_room(id);
        let (others, history) = self.place(id, room);
        let (name, older) = self
            .rooms
            .iter()
            .find(|r| r.id == room)
            .map(|r| (r.name.clone(), !r.old.is_empty()))
            .unwrap_or_default();
        self.send(
            id,
            &json!({
                "type": "entered", "room": room, "name": name, "peers": others, "history": history,
                "older": older
            }),
        );
        self.broadcast_rooms();
    }

    fn leave_room(&mut self, id: u64) {
        let Some(room) = self.peers.get_mut(&id).and_then(|peer| peer.room.take()) else {
            return;
        };
        self.send_room(room, Some(id), &json!({ "type": "peer-left", "id": id }));
        self.broadcast_rooms();
    }

    fn disconnect(&mut self, id: u64) {
        self.leave_room(id);
        self.peers.remove(&id);
        let before = self.requests.len();
        self.requests.retain(|request| request.from != id);
        if self.requests.len() != before {
            self.broadcast_rooms();
        }
    }

    fn is_admin(&self, id: u64) -> bool {
        self.peers.get(&id).map_or(false, |peer| peer.admin)
    }

    fn handle(&mut self, from: u64, message: Incoming) {
        match message {
            Incoming::Join { .. } => {}
            Incoming::Enter { room } => self.enter(from, room),
            Incoming::Leave => self.leave_room(from),
            Incoming::Chat { text } => {
                let text = clean_text(&text);
                let Some(peer) = self.peers.get(&from) else { return };
                let Some(room) = peer.room else { return };
                if text.is_empty() {
                    return;
                }
                let (name, profile) = (peer.name.clone(), light(&peer.profile));
                let Some(state) = self.rooms.iter_mut().find(|r| r.id == room) else { return };
                state.last_seq += 1;
                let entry = json!({
                    "type": "chat", "seq": state.last_seq, "from": from, "name": name, "profile": profile,
                    "text": text, "at": now_ms()
                });
                state.history.push_back(entry.clone());
                // Quando junta mensagem demais, as mais velhas vão para o arquivo compactado.
                if state.history.len() > HISTORY + ROTATE {
                    let moved: Vec<Value> = state.history.drain(..ROTATE).collect();
                    state.old.extend(moved);
                    trim_old(&mut state.old);
                    self.old_dirty = true;
                }
                self.send_room(room, None, &entry);
                self.save();
            }
            Incoming::Older { room, before } => {
                // Só quem está na sala lê as mensagens antigas dela.
                if self.peers.get(&from).and_then(|peer| peer.room) != Some(room) {
                    return;
                }
                let Some(state) = self.rooms.iter().find(|r| r.id == room) else { return };
                let end = state.old.partition_point(|entry| entry["seq"].as_u64().unwrap_or(0) < before);
                let start = end.saturating_sub(OLDER_PAGE);
                let page = state.old[start..end].to_vec();
                self.send(from, &json!({ "type": "older", "room": room, "messages": page, "more": start > 0 }));
            }
            Incoming::Signal { to, data } => {
                let same_room = match (self.peers.get(&from), self.peers.get(&to)) {
                    (Some(a), Some(b)) => a.room.is_some() && a.room == b.room,
                    _ => false,
                };
                if same_room {
                    self.send(to, &json!({ "type": "signal", "from": from, "data": data }));
                }
            }
            Incoming::State { muted, sharing } => {
                let Some(peer) = self.peers.get_mut(&from) else { return };
                peer.muted = muted;
                peer.sharing = sharing;
                if let Some(room) = peer.room {
                    let state = json!({ "type": "state", "id": from, "muted": muted, "sharing": sharing });
                    self.send_room(room, Some(from), &state);
                }
            }
            Incoming::CreateRoom { name } => self.create_room(from, &name),
            Incoming::Approve { request } => {
                if !self.is_admin(from) {
                    return self.send(from, &error("Só o administrador pode fazer isso."));
                }
                let Some(at) = self.requests.iter().position(|r| r.id == request) else { return };
                let asked = self.requests.remove(at);
                if self.add_room(&asked.name).is_some() {
                    self.send(asked.from, &notice(&format!("Sua sala \"{}\" foi criada.", asked.name)));
                } else {
                    self.send(from, &error("Não foi possível criar a sala (limite de salas)."));
                }
                self.broadcast_rooms();
            }
            Incoming::Reject { request } => {
                if !self.is_admin(from) {
                    return self.send(from, &error("Só o administrador pode fazer isso."));
                }
                let Some(at) = self.requests.iter().position(|r| r.id == request) else { return };
                let asked = self.requests.remove(at);
                self.send(asked.from, &notice(&format!("O administrador recusou a sala \"{}\".", asked.name)));
                self.broadcast_rooms();
            }
            Incoming::DeleteRoom { room } => {
                if !self.is_admin(from) {
                    return self.send(from, &error("Só o administrador pode fazer isso."));
                }
                if !self.fixed {
                    return self.send(from, &error("Esta sala não aceita remover salas."));
                }
                let Some(at) = self.rooms.iter().position(|r| r.id == room) else { return };
                self.rooms.remove(at);
                self.old_dirty = true;
                self.save();
                for peer in self.peers.values_mut() {
                    if peer.room == Some(room) {
                        peer.room = None;
                        peer.muted = false;
                        peer.sharing = false;
                        let _ = peer.tx.send(Message::text(
                            json!({ "type": "left", "reason": "A sala foi removida pelo administrador." }).to_string(),
                        ));
                    }
                }
                self.broadcast_rooms();
            }
        }
    }

    fn create_room(&mut self, from: u64, name: &str) {
        if !self.fixed {
            return self.send(from, &error("Esta sala não aceita novas salas."));
        }
        let name = clean(name, MAX_ROOM_NAME);
        if name.is_empty() {
            return self.send(from, &error("Escolha um nome para a sala."));
        }
        if self.is_admin(from) {
            if self.add_room(&name).is_none() {
                return self.send(from, &error("Limite de salas atingido."));
            }
            return self.broadcast_rooms();
        }
        if self.requests.iter().any(|r| r.from == from) {
            return self.send(from, &error("Você já tem um pedido esperando o administrador."));
        }
        if self.requests.len() >= MAX_REQUESTS {
            return self.send(from, &error("Há pedidos demais esperando. Tente mais tarde."));
        }
        self.next_request += 1;
        self.requests.push(Request { id: self.next_request, from, name });
        self.send(from, &notice("Pedido enviado. O administrador precisa aprovar."));
        self.broadcast_rooms();
    }
}

/// Aceita conexões até a tarefa ser cancelada. Cancelar derruba todo mundo.
pub async fn run(listener: TcpListener, password: String, config: Config) {
    let password: Arc<str> = password.into();
    let config = Arc::new(config);
    let hub = Arc::new(Mutex::new(Hub::new(&config)));
    let gate = Arc::new(Gate::default());
    let mut connections = JoinSet::new();

    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, from)) if connections.len() < MAX_CONNECTIONS => {
                    if let Some(entering) = gate.enter(from.ip()) {
                        connections.spawn(connection(stream, entering, password.clone(), config.clone(), hub.clone(), gate.clone()));
                    }
                }
                Ok(_) => {}
                Err(_) => time::sleep(Duration::from_millis(200)).await,
            },
            Some(_) = connections.join_next() => {}
        }
    }
}

/// Recusa o pedido de conexão que vem de uma página de internet (cabeçalho Origin de outro site).
fn check_origin(request: &HandshakeRequest, response: Response) -> Result<Response, ErrorResponse> {
    let allowed = match request.headers().get("origin") {
        None => true, // programas que não são navegador não mandam o cabeçalho
        Some(origin) => origin.to_str().map_or(false, |origin| ALLOWED_ORIGINS.contains(&origin)),
    };
    if allowed {
        return Ok(response);
    }
    let mut denied = ErrorResponse::new(Some("Origem não permitida.".into()));
    *denied.status_mut() = StatusCode::FORBIDDEN;
    Err(denied)
}

async fn connection(
    stream: TcpStream,
    entering: Entering,
    password: Arc<str>,
    config: Arc<Config>,
    hub: Arc<Mutex<Hub>>,
    gate: Arc<Gate>,
) {
    let socket_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let handshake = accept_hdr_async_with_config(stream, check_origin, Some(socket_config));
    let Ok(Ok(socket)) = time::timeout(ENTRY_LIMIT, handshake).await else {
        return;
    };
    let (mut sink, mut source) = socket.split();

    // A primeira mensagem tem que ser a entrada, com a senha.
    let Ok(Some(Ok(first))) = time::timeout(ENTRY_LIMIT, source.next()).await else {
        return;
    };
    let Some(Incoming::Join { name, password: given, profile, v, admin }) = parse(&first) else {
        return;
    };

    // A senha e o código de administrador são conferidos antes de qualquer outra coisa.
    let wrong_admin = admin.as_deref().map_or(false, |token| {
        !token.is_empty() && (config.admin_token.is_empty() || !same(token, &config.admin_token))
    });
    if !same(&given, &password) || wrong_admin {
        // Quanto mais tentativas erradas seguidas, mais demora a resposta.
        time::sleep(gate.failed()).await;
        let message = if wrong_admin { "Acesso negado." } else { "Senha incorreta." };
        let _ = sink.send(Message::text(error(message).to_string())).await;
        let _ = sink.close().await;
        return;
    }
    drop(entering);

    let name = clean(&name, MAX_NAME);
    let name = if name.is_empty() { "Sem nome".to_string() } else { name };
    let profile = clean_profile(&profile);
    let is_admin = admin.as_deref().map_or(false, |token| !token.is_empty());

    let (tx, mut rx) = mpsc::unbounded_channel();
    let id = hub.lock().await.join(name, profile, is_admin, v, tx);

    let writer = async {
        let mut ping = time::interval(PING_EVERY);
        loop {
            let message = tokio::select! {
                Some(message) = rx.recv() => message,
                _ = ping.tick() => Message::Ping(Default::default()),
            };
            if sink.send(message).await.is_err() {
                break;
            }
        }
    };
    let reader = async {
        let mut window = Instant::now();
        let (mut count, mut bytes) = (0usize, 0usize);
        // Quem sumir sem se despedir cai quando passar o tempo limite.
        while let Ok(Some(Ok(message))) = time::timeout(IDLE_LIMIT, source.next()).await {
            if message.is_close() {
                break;
            }
            // Quem despeja mensagens sem parar é desconectado, para não travar os outros.
            if window.elapsed() > FLOOD_WINDOW {
                (window, count, bytes) = (Instant::now(), 0, 0);
            }
            count += 1;
            bytes += message.len();
            if count > FLOOD_MESSAGES || bytes > FLOOD_BYTES {
                break;
            }
            if let Some(incoming) = parse(&message) {
                hub.lock().await.handle(id, incoming);
            }
        }
    };
    tokio::select! {
        _ = writer => {}
        _ = reader => {}
    }

    hub.lock().await.disconnect(id);
}

fn parse(message: &Message) -> Option<Incoming> {
    match message {
        Message::Text(text) => serde_json::from_str(text.as_str()).ok(),
        _ => None,
    }
}

fn clean_text(text: &str) -> String {
    clean(text, MAX_TEXT)
}

fn error(text: &str) -> Value {
    json!({ "type": "error", "message": text })
}

fn notice(text: &str) -> Value {
    json!({ "type": "notice", "text": text })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

    type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

    async fn start(fixed: bool, rooms: &[&str]) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let config = Config {
            admin_token: "token-do-dono".into(),
            name: "Resenha".into(),
            fixed,
            rooms: rooms.iter().map(|room| room.to_string()).collect(),
            history_base: None,
            image: String::new(),
        };
        tokio::spawn(run(listener, "segredo".into(), config));
        url
    }

    async fn join_with(url: &str, name: &str, password: &str, admin: Option<&str>, v: u32) -> Client {
        let (mut client, _) = connect_async(url).await.unwrap();
        let join = json!({
            "type": "join", "name": name, "password": password, "v": v,
            "profile": { "id": name, "color": 3 }, "admin": admin
        });
        send(&mut client, join).await;
        client
    }

    async fn join(url: &str, name: &str) -> Client {
        join_with(url, name, "segredo", None, 2).await
    }

    async fn send(client: &mut Client, value: Value) {
        client.send(Message::text(value.to_string())).await.unwrap();
    }

    /// Próxima mensagem do tipo pedido, ou None se não vier a tempo.
    async fn next_of(client: &mut Client, kind: &str, wait: Duration) -> Option<Value> {
        let deadline = time::Instant::now() + wait;
        loop {
            let left = deadline.checked_duration_since(time::Instant::now())?;
            let message = time::timeout(left, client.next()).await.ok()??.ok()?;
            if let Message::Text(text) = message {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == kind {
                    return Some(value);
                }
            }
        }
    }

    async fn expect(client: &mut Client, kind: &str) -> Value {
        next_of(client, kind, Duration::from_secs(5))
            .await
            .unwrap_or_else(|| panic!("não chegou {kind}"))
    }

    async fn nothing(client: &mut Client, kind: &str) {
        assert!(next_of(client, kind, Duration::from_millis(600)).await.is_none(), "chegou {kind} sem dever");
    }

    #[tokio::test]
    async fn senha_errada_nao_entra() {
        let url = start(false, &[]).await;
        let mut client = join_with(&url, "Intruso", "errada", None, 2).await;
        assert_eq!(expect(&mut client, "error").await["message"], "Senha incorreta.");
    }

    #[tokio::test]
    async fn sala_rapida_chat_sinal_estado_e_saida() {
        let url = start(false, &[]).await;

        let mut ana = join(&url, "Ana").await;
        let ana_welcome = expect(&mut ana, "welcome").await;
        assert_eq!(ana_welcome["hub"]["fixed"], false);
        let room = ana_welcome["rooms"][0]["id"].clone();
        send(&mut ana, json!({ "type": "enter", "room": room })).await;
        assert_eq!(expect(&mut ana, "entered").await["peers"].as_array().unwrap().len(), 0);

        let mut bia = join(&url, "Bia").await;
        let bia_welcome = expect(&mut bia, "welcome").await;
        send(&mut bia, json!({ "type": "enter", "room": room })).await;
        let entered = expect(&mut bia, "entered").await;
        assert_eq!(entered["peers"][0]["name"], "Ana");
        assert_eq!(entered["peers"][0]["profile"]["color"], 3);
        assert_eq!(expect(&mut ana, "peer-joined").await["name"], "Bia");

        send(&mut ana, json!({ "type": "chat", "text": "  oi  " })).await;
        assert_eq!(expect(&mut ana, "chat").await["text"], "oi");
        assert_eq!(expect(&mut bia, "chat").await["text"], "oi");

        let signal = json!({ "type": "signal", "to": bia_welcome["id"], "data": { "x": 1 } });
        send(&mut ana, signal).await;
        let received = expect(&mut bia, "signal").await;
        assert_eq!(received["data"]["x"], 1);
        assert_eq!(received["from"], ana_welcome["id"]);

        send(&mut ana, json!({ "type": "state", "muted": true, "sharing": false })).await;
        assert_eq!(expect(&mut bia, "state").await["muted"], true);

        bia.close(None).await.unwrap();
        assert_eq!(expect(&mut ana, "peer-left").await["id"], bia_welcome["id"]);
    }

    #[tokio::test]
    async fn salas_fixas_pedido_aprovacao_e_isolamento() {
        let url = start(true, &["Geral", "Jogos"]).await;

        let mut dono = join_with(&url, "Dono", "segredo", Some("token-do-dono"), 2).await;
        let welcome = expect(&mut dono, "welcome").await;
        assert_eq!(welcome["admin"], true);
        assert_eq!(welcome["rooms"].as_array().unwrap().len(), 2);
        let geral = welcome["rooms"][0]["id"].clone();
        let jogos = welcome["rooms"][1]["id"].clone();

        let mut amigo = join(&url, "Amigo").await;
        assert_eq!(expect(&mut amigo, "welcome").await["admin"], false);

        // Um falso administrador é barrado, e quem não é administrador não remove salas.
        let mut intruso = join_with(&url, "Intruso", "segredo", Some("palpite"), 2).await;
        assert_eq!(expect(&mut intruso, "error").await["message"], "Acesso negado.");
        send(&mut amigo, json!({ "type": "delete-room", "room": geral })).await;
        assert!(expect(&mut amigo, "error").await["message"].as_str().unwrap().contains("administrador"));

        // Cada um numa sala: o chat e os sinais não atravessam.
        send(&mut dono, json!({ "type": "enter", "room": geral })).await;
        expect(&mut dono, "entered").await;
        send(&mut amigo, json!({ "type": "enter", "room": jogos })).await;
        expect(&mut amigo, "entered").await;
        send(&mut amigo, json!({ "type": "chat", "text": "ninguém ouve" })).await;
        expect(&mut amigo, "chat").await;
        nothing(&mut dono, "chat").await;

        // O amigo pede uma sala; o dono aprova.
        send(&mut amigo, json!({ "type": "create-room", "name": "Filmes" })).await;
        assert!(expect(&mut amigo, "notice").await["text"].as_str().unwrap().contains("Pedido"));
        let pending = loop {
            let update = expect(&mut dono, "rooms").await;
            if update["requests"].as_array().map_or(false, |list| !list.is_empty()) {
                break update;
            }
        };
        assert_eq!(pending["requests"][0]["name"], "Filmes");
        assert_eq!(pending["requests"][0]["fromName"], "Amigo");
        send(&mut dono, json!({ "type": "approve", "request": pending["requests"][0]["id"] })).await;
        assert!(expect(&mut amigo, "notice").await["text"].as_str().unwrap().contains("criada"));
        let updated = loop {
            let update = expect(&mut amigo, "rooms").await;
            if update["rooms"].as_array().unwrap().len() == 3 {
                break update;
            }
        };
        assert_eq!(updated["rooms"][2]["name"], "Filmes");
        assert!(updated.get("requests").is_none(), "quem não é administrador não vê os pedidos");

        // O dono recusa um segundo pedido e remove uma sala.
        send(&mut amigo, json!({ "type": "create-room", "name": "Outra" })).await;
        let second = loop {
            let update = expect(&mut dono, "rooms").await;
            if update["requests"].as_array().map_or(false, |list| !list.is_empty()) {
                break update;
            }
        };
        send(&mut dono, json!({ "type": "reject", "request": second["requests"][0]["id"] })).await;
        loop {
            let text = expect(&mut amigo, "notice").await["text"].as_str().unwrap().to_string();
            if text.contains("recusou") {
                break;
            }
            assert!(text.contains("Pedido"), "aviso inesperado: {text}");
        }

        send(&mut dono, json!({ "type": "delete-room", "room": jogos })).await;
        assert!(expect(&mut amigo, "left").await["reason"].as_str().unwrap().contains("removida"));
    }

    #[tokio::test]
    async fn sala_cheia_e_sala_inexistente() {
        let url = start(false, &[]).await;
        let mut first = join(&url, "Ana").await;
        let room = expect(&mut first, "welcome").await["rooms"][0]["id"].clone();
        let mut clients = vec![first];
        for n in 1..=MAX_PEERS {
            let mut client = join(&url, &format!("P{n}")).await;
            expect(&mut client, "welcome").await;
            send(&mut client, json!({ "type": "enter", "room": room })).await;
            expect(&mut client, "entered").await;
            clients.push(client);
        }
        // Oito já estão dentro (o primeiro cliente só entrou no servidor): o próximo não cabe.
        let mut late = join(&url, "Atrasado").await;
        expect(&mut late, "welcome").await;
        send(&mut late, json!({ "type": "enter", "room": room })).await;
        assert_eq!(expect(&mut late, "error").await["message"], "A sala está cheia.");
        send(&mut late, json!({ "type": "enter", "room": 999 })).await;
        assert_eq!(expect(&mut late, "error").await["message"], "Essa sala não existe mais.");
    }

    #[tokio::test]
    async fn aplicativo_antigo_continua_entrando() {
        let url = start(false, &[]).await;
        let mut novo = join(&url, "Novo").await;
        let room = expect(&mut novo, "welcome").await["rooms"][0]["id"].clone();
        send(&mut novo, json!({ "type": "enter", "room": room })).await;
        expect(&mut novo, "entered").await;
        send(&mut novo, json!({ "type": "chat", "text": "antes" })).await;
        expect(&mut novo, "chat").await;

        // Sem o campo "v", o servidor entrega o formato antigo.
        let (mut antigo, _) = connect_async(&url).await.unwrap();
        send(&mut antigo, json!({ "type": "join", "name": "Antigo", "password": "segredo" })).await;
        let welcome = expect(&mut antigo, "welcome").await;
        assert_eq!(welcome["peers"][0]["name"], "Novo");
        assert_eq!(welcome["history"][0]["text"], "antes");
        assert_eq!(expect(&mut novo, "peer-joined").await["name"], "Antigo");
    }

    async fn connect_from(url: &str, origin: Option<&str>) -> Result<Client, tokio_tungstenite::tungstenite::Error> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut request = url.into_client_request().unwrap();
        if let Some(origin) = origin {
            request.headers_mut().insert("Origin", origin.parse().unwrap());
        }
        connect_async(request).await.map(|(client, _)| client)
    }

    #[tokio::test]
    async fn paginas_de_outros_sites_nao_conectam() {
        let url = start(false, &[]).await;
        for origin in [
            "https://site-malicioso.example",
            "null",
            "http://localhost:3000",
            "http://tauri.localhost.malicioso.example",
        ] {
            assert!(connect_from(&url, Some(origin)).await.is_err(), "{origin} não devia conectar");
        }
        for origin in [None, Some("http://tauri.localhost"), Some("https://tauri.localhost"), Some("tauri://localhost")] {
            let mut client = connect_from(&url, origin).await.expect("origem permitida");
            send(&mut client, json!({ "type": "join", "name": "Ok", "password": "segredo", "v": 2 })).await;
            expect(&mut client, "welcome").await;
        }
    }

    #[tokio::test]
    async fn senhas_erradas_demoram_cada_vez_mais() {
        let url = start(false, &[]).await;
        let started = Instant::now();
        for n in 1..=3 {
            let mut client = join_with(&url, "Intruso", &format!("palpite{n}"), None, 2).await;
            assert_eq!(expect(&mut client, "error").await["message"], "Senha incorreta.");
        }
        // 1 s + 2 s + 3 s de espera antes das respostas
        assert!(started.elapsed() >= Duration::from_secs(6), "esperou só {:?}", started.elapsed());
    }

    #[tokio::test]
    async fn quem_despeja_mensagens_e_desconectado() {
        let url = start(false, &[]).await;
        let mut spammer = join(&url, "Spam").await;
        expect(&mut spammer, "welcome").await;
        let state = r#"{"type":"state","muted":false,"sharing":false}"#;
        for _ in 0..FLOOD_MESSAGES + 100 {
            if spammer.send(Message::text(state)).await.is_err() {
                break;
            }
        }
        let closed = time::timeout(Duration::from_secs(5), async { while let Some(Ok(_)) = spammer.next().await {} }).await;
        assert!(closed.is_ok(), "devia ter sido desconectado");

        let mut other = join(&url, "Normal").await;
        expect(&mut other, "welcome").await;
    }

    /// Abre um servidor de salas fixas que guarda o chat em `base`.
    async fn open_stored(base: &std::path::Path) -> (tokio::task::JoinHandle<()>, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let config = Config {
            admin_token: "t".repeat(16),
            name: "Hub".into(),
            fixed: true,
            rooms: vec!["Geral".into()],
            history_base: Some(base.to_path_buf()),
            image: String::new(),
        };
        (tokio::spawn(run(listener, "segredo".into(), config)), url)
    }

    async fn enter_first_room(url: &str) -> (Client, Value, Value) {
        let mut ana = join(url, "Ana").await;
        let room = expect(&mut ana, "welcome").await["rooms"][0]["id"].clone();
        send(&mut ana, json!({ "type": "enter", "room": room })).await;
        let entered = expect(&mut ana, "entered").await;
        (ana, room, entered)
    }

    fn stored(base: &std::path::Path, extension: &str) -> PathBuf {
        PathBuf::from(format!("{}.{extension}", base.display()))
    }

    fn clean_up(base: &std::path::Path) {
        Archive::forget(base);
    }

    #[tokio::test]
    async fn chat_guardado_cifrado_volta_quando_o_servidor_reabre() {
        let base = std::env::temp_dir().join(format!("callbr-teste-{}", now_ms()));
        let (task, url) = open_stored(&base).await;
        let (mut ana, _, entered) = enter_first_room(&url).await;
        assert_eq!(entered["history"].as_array().unwrap().len(), 0);
        assert_eq!(entered["older"], false);
        send(&mut ana, json!({ "type": "chat", "text": "mensagem secreta guardada" })).await;
        expect(&mut ana, "chat").await;
        time::sleep(Duration::from_millis(800)).await;
        task.abort();
        let _ = task.await;

        // No disco não há texto legível: está cifrado pelo Windows.
        let bytes = std::fs::read(stored(&base, "recent")).expect("arquivo do chat");
        assert!(bytes.starts_with(b"CBR1"));
        assert!(!bytes.windows(6).any(|part| part == b"secret"), "o texto não pode aparecer no arquivo");

        let (task, url) = open_stored(&base).await;
        let (_ana, _, entered) = enter_first_room(&url).await;
        assert_eq!(entered["history"][0]["text"], "mensagem secreta guardada");
        assert_eq!(entered["history"][0]["name"], "Ana");
        assert_eq!(entered["history"][0]["from"], 0);
        assert_eq!(entered["history"][0]["seq"], 1);
        task.abort();
        let _ = task.await;

        // Um arquivo estragado ou de outro formato não derruba o servidor: o chat só começa vazio.
        std::fs::write(stored(&base, "recent"), b"CBR1isto nao foi cifrado pelo windows").unwrap();
        let (task, url) = open_stored(&base).await;
        let (_ana, _, entered) = enter_first_room(&url).await;
        assert_eq!(entered["history"].as_array().unwrap().len(), 0);
        task.abort();
        clean_up(&base);
    }

    #[tokio::test]
    async fn chat_em_texto_puro_de_versao_anterior_e_cifrado_ao_abrir() {
        let base = std::env::temp_dir().join(format!("callbr-teste-legado-{}", now_ms()));
        let legacy = json!({ "rooms": { "Geral": [
            { "type": "chat", "from": 7, "name": "Bia", "text": "de antes", "at": 1000, "profile": { "id": "b" } }
        ] } });
        std::fs::write(stored(&base, "json"), legacy.to_string()).unwrap();

        let (task, url) = open_stored(&base).await;
        let (_ana, _, entered) = enter_first_room(&url).await;
        assert_eq!(entered["history"][0]["text"], "de antes");
        time::sleep(Duration::from_millis(800)).await;
        assert!(stored(&base, "recent").exists(), "o formato novo foi gravado");
        assert!(!stored(&base, "json").exists(), "o texto puro foi apagado");
        task.abort();
        clean_up(&base);
    }

    #[tokio::test]
    async fn mensagens_antigas_vao_para_o_arquivo_compactado_e_voltam_a_pedido() {
        let base = std::env::temp_dir().join(format!("callbr-teste-antigas-{}", now_ms()));
        let (task, url) = open_stored(&base).await;
        let (mut ana, room, _) = enter_first_room(&url).await;
        let total = HISTORY + ROTATE + 50; // passa do limite uma vez: 100 vão para as antigas
        for n in 1..=total {
            send(&mut ana, json!({ "type": "chat", "text": format!("linha numero {n} do chat") })).await;
            expect(&mut ana, "chat").await;
        }
        time::sleep(Duration::from_millis(1500)).await;
        task.abort();
        let _ = task.await;

        let old = std::fs::read(stored(&base, "old")).expect("arquivo das antigas");
        assert!(old.starts_with(b"CBA1"));
        assert!(!old.windows(5).any(|part| part == b"linha"), "antigas também cifradas");

        let (task, url) = open_stored(&base).await;
        let (mut ana, room2, entered) = enter_first_room(&url).await;
        let recent = entered["history"].as_array().unwrap();
        assert_eq!(recent.len(), total - ROTATE, "só as novas vêm de cara");
        assert_eq!(entered["older"], true);
        let first = recent[0]["seq"].as_u64().unwrap();
        assert_eq!(first, ROTATE as u64 + 1);
        assert_eq!(recent.last().unwrap()["text"], format!("linha numero {total} do chat"));

        // Pede a primeira página das antigas e depois a segunda (as 100 mais velhas, 50 por vez).
        send(&mut ana, json!({ "type": "older", "room": room2, "before": first })).await;
        let page = expect(&mut ana, "older").await;
        let messages = page["messages"].as_array().unwrap();
        assert_eq!(messages.len(), OLDER_PAGE);
        assert_eq!(page["more"], true);
        assert_eq!(messages.last().unwrap()["seq"], ROTATE as u64);
        assert_eq!(messages.last().unwrap()["text"], format!("linha numero {ROTATE} do chat"));
        let middle = messages[0]["seq"].as_u64().unwrap();
        send(&mut ana, json!({ "type": "older", "room": room2, "before": middle })).await;
        let page = expect(&mut ana, "older").await;
        assert_eq!(page["messages"][0]["text"], "linha numero 1 do chat");
        assert_eq!(page["more"], false);

        // Quem não está na sala não lê as antigas dela.
        let mut intruso = join(&url, "Intruso").await;
        expect(&mut intruso, "welcome").await;
        send(&mut intruso, json!({ "type": "older", "room": room, "before": first })).await;
        nothing(&mut intruso, "older").await;
        task.abort();
        clean_up(&base);
    }

    #[test]
    fn texto_sem_caracteres_enganosos() {
        assert_eq!(clean("  An\u{202E}a\u{200B}  ", 24), "Ana");
        assert_eq!(clean("a\u{0}b\nc", 24), "abc");
        assert_eq!(clean("👨\u{200D}👩 oi", 24), "👨\u{200D}👩 oi");
        assert_eq!(clean("abcdef", 3), "abc");
    }

    #[test]
    fn perfil_so_deixa_passar_o_esperado() {
        let good = clean_profile(&json!({ "id": "a1b2-C3", "color": 3, "emoji": "🎧", "admin": true, "extra": "x" }));
        assert_eq!(good, json!({ "id": "a1b2-C3", "color": 3, "emoji": "🎧", "image": "" }));
        let bad = clean_profile(&json!({ "id": "__proto__\"]", "color": "vermelho", "emoji": "<img src=x onerror=1>" }));
        assert_eq!(bad["id"], "proto");
        assert_eq!(bad["color"], Value::Null);
        assert!(bad["emoji"].as_str().unwrap().chars().count() <= 8);
        assert_eq!(clean_profile(&json!("texto")), Value::Null);
        assert_eq!(clean_profile(&json!({ "color": 99 }))["color"], Value::Null);
    }

    #[test]
    fn so_passa_imagem_jpeg_ou_png_de_verdade() {
        let jpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
        assert_eq!(clean_image(jpeg), jpeg);
        assert_eq!(clean_image(png), png);
        // Outros formatos, tipos que mentem e conteúdo que não é imagem
        assert_eq!(clean_image("data:image/gif;base64,R0lGODlhAQABAAAAACw="), "");
        assert_eq!(clean_image("data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+"), "");
        assert_eq!(clean_image("data:image/png;base64,/9j/4AAQSkZJRg=="), "", "diz PNG mas é JPEG");
        assert_eq!(clean_image("data:image/jpeg;base64,TVqQAAMAAAAEAAAA"), "", "executável com cara de JPEG");
        assert_eq!(clean_image("data:text/html;base64,PHNjcmlwdD4="), "");
        assert_eq!(clean_image("https://exemplo.com/foto.png"), "");
        assert_eq!(clean_image("data:image/png;base64,iVBORw0KGgo\"onload=\"x"), "", "aspas não passam");
        let huge = format!("data:image/jpeg;base64,/9j/{}", "A".repeat(MAX_IMAGE));
        assert_eq!(clean_image(&huge), "", "grande demais");
        // No perfil a imagem passa; nas listas e no chat ela é tirada.
        let profile = clean_profile(&json!({ "id": "x", "image": png }));
        assert_eq!(profile["image"], png);
        assert!(light(&profile).get("image").is_none());
    }

    #[test]
    fn comparacao_de_senha() {
        assert!(same("segredo", "segredo"));
        assert!(!same("segredo", "segredO"));
        assert!(!same("segredo", "segred"));
        assert!(!same("", "segredo"));
        assert!(same("", ""));
    }

    #[test]
    fn vagas_de_quem_esta_entrando() {
        let gate = Arc::new(Gate::default());
        let outsider: IpAddr = "192.168.0.50".parse().unwrap();
        let held: Vec<_> = (0..MAX_ENTERING_PER_ADDRESS).map(|_| gate.enter(outsider).expect("vaga")).collect();
        assert!(gate.enter(outsider).is_none(), "um endereço só não pode tomar todas as vagas");
        assert!(gate.enter("192.168.0.51".parse().unwrap()).is_some(), "outro endereço entra");
        drop(held);
        assert!(gate.enter(outsider).is_some(), "as vagas voltam");

        // Os amigos do convite chegam todos deste PC e dividem as vagas gerais.
        let local: IpAddr = "127.0.0.1".parse().unwrap();
        let all: Vec<_> = (0..MAX_ENTERING).map(|_| gate.enter(local).expect("vaga")).collect();
        assert!(gate.enter(local).is_none());
        assert!(gate.enter(outsider).is_none(), "com tudo ocupado, ninguém mais entra");
        drop(all);
        assert!(gate.enter(local).is_some());
    }

    #[test]
    fn espera_cresce_com_tentativas_erradas() {
        let gate = Gate::default();
        let waits: Vec<u64> = (0..12).map(|_| gate.failed().as_secs()).collect();
        assert_eq!(waits, vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 10]);
    }
}
