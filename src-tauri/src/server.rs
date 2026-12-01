//! Servidor da sala. Cuida de entrada, salas, chat e da apresentação entre os
//! participantes; voz e tela vão direto de um PC para o outro (WebRTC).

use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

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
    accept_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message},
};

const MAX_PEERS: usize = 8; // por sala
const MAX_CONNECTIONS: usize = 32;
const MAX_ROOMS: usize = 20;
const MAX_REQUESTS: usize = 10;
const HISTORY: usize = 100;
const MAX_NAME: usize = 24;
const MAX_ROOM_NAME: usize = 32;
const MAX_TEXT: usize = 2000;
const MAX_PROFILE: usize = 2048;
const MAX_MESSAGE: usize = 128 * 1024;
const PING_EVERY: Duration = Duration::from_secs(10);
const IDLE_LIMIT: Duration = Duration::from_secs(35);

/// Como o servidor nasce: quem é o administrador e quais salas existem.
pub struct Config {
    /// Senha de uso interno do app de quem criou a sala; só ele a conhece.
    pub admin_token: String,
    pub name: String,
    /// Em um servidor de salas fixas o administrador cria e remove salas, e os
    /// outros pedem a criação.
    pub fixed: bool,
    pub rooms: Vec<String>,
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
    history: VecDeque<Value>,
}

struct Request {
    id: u64,
    from: u64,
    name: String,
}

struct Hub {
    name: String,
    fixed: bool,
    next_peer: u64,
    next_room: u64,
    next_request: u64,
    peers: HashMap<u64, Peer>,
    rooms: Vec<Room>,
    requests: Vec<Request>,
}

fn clean(text: &str, max: usize) -> String {
    text.trim().chars().filter(|c| !c.is_control()).take(max).collect()
}

impl Hub {
    fn new(config: &Config) -> Hub {
        let mut hub = Hub {
            name: clean(&config.name, MAX_ROOM_NAME),
            fixed: config.fixed,
            next_peer: 0,
            next_room: 0,
            next_request: 0,
            peers: HashMap::new(),
            rooms: Vec::new(),
            requests: Vec::new(),
        };
        for name in config.rooms.iter().take(MAX_ROOMS) {
            hub.add_room(name);
        }
        if hub.rooms.is_empty() {
            let name = if hub.name.is_empty() { "Sala".to_string() } else { hub.name.clone() };
            hub.add_room(&name);
        }
        hub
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
                    .map(|(id, peer)| Self::member(*id, peer))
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
                    "hub": { "name": self.name, "fixed": self.fixed },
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
        let name = self.rooms.iter().find(|r| r.id == room).map(|r| r.name.clone()).unwrap_or_default();
        self.send(
            id,
            &json!({ "type": "entered", "room": room, "name": name, "peers": others, "history": history }),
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
                let entry = json!({
                    "type": "chat", "from": from, "name": peer.name, "profile": peer.profile,
                    "text": text, "at": now_ms()
                });
                if let Some(room_state) = self.rooms.iter_mut().find(|r| r.id == room) {
                    room_state.history.push_back(entry.clone());
                    if room_state.history.len() > HISTORY {
                        room_state.history.pop_front();
                    }
                }
                self.send_room(room, None, &entry);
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
    let mut connections = JoinSet::new();

    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) if connections.len() < MAX_CONNECTIONS => {
                    connections.spawn(connection(stream, password.clone(), config.clone(), hub.clone()));
                }
                Ok(_) => {}
                Err(_) => time::sleep(Duration::from_millis(200)).await,
            },
            Some(_) = connections.join_next() => {}
        }
    }
}

async fn connection(stream: TcpStream, password: Arc<str>, config: Arc<Config>, hub: Arc<Mutex<Hub>>) {
    let socket_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let handshake = accept_async_with_config(stream, Some(socket_config));
    let Ok(Ok(socket)) = time::timeout(IDLE_LIMIT, handshake).await else {
        return;
    };
    let (mut sink, mut source) = socket.split();

    // A primeira mensagem tem que ser a entrada, com a senha.
    let Ok(Some(Ok(first))) = time::timeout(IDLE_LIMIT, source.next()).await else {
        return;
    };
    let Some(Incoming::Join { name, password: given, profile, v, admin }) = parse(&first) else {
        return;
    };

    if given != *password {
        // Atraso para atrapalhar quem tenta adivinhar a senha.
        time::sleep(Duration::from_secs(1)).await;
        let _ = sink.send(Message::text(error("Senha incorreta.").to_string())).await;
        let _ = sink.close().await;
        return;
    }

    let name = clean(&name, MAX_NAME);
    let name = if name.is_empty() { "Sem nome".to_string() } else { name };
    let profile = if profile.to_string().len() <= MAX_PROFILE { profile } else { Value::Null };
    let is_admin = admin.as_deref().map_or(false, |token| !token.is_empty() && token == config.admin_token);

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
        // Quem sumir sem se despedir cai quando passar o tempo limite.
        while let Ok(Some(Ok(message))) = time::timeout(IDLE_LIMIT, source.next()).await {
            if message.is_close() {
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
    text.trim().chars().take(MAX_TEXT).collect()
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

        // Um falso administrador não ganha poderes.
        let mut intruso = join_with(&url, "Intruso", "segredo", Some("palpite"), 2).await;
        assert_eq!(expect(&mut intruso, "welcome").await["admin"], false);
        send(&mut intruso, json!({ "type": "delete-room", "room": geral })).await;
        assert!(expect(&mut intruso, "error").await["message"].as_str().unwrap().contains("administrador"));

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
}
