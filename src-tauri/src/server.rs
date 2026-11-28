//! Servidor da sala. Só apresenta os participantes uns aos outros e repassa o
//! chat; voz e tela vão direto de um PC para o outro (WebRTC).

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

const MAX_PEERS: usize = 8;
const MAX_CONNECTIONS: usize = 32;
const HISTORY: usize = 100;
const MAX_NAME: usize = 24;
const MAX_TEXT: usize = 2000;
const MAX_MESSAGE: usize = 128 * 1024;
const PING_EVERY: Duration = Duration::from_secs(10);
const IDLE_LIMIT: Duration = Duration::from_secs(35);

/// Mensagens que o aplicativo envia ao servidor.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Incoming {
    Join { name: String, password: String },
    Chat { text: String },
    Signal { to: u64, data: Value },
    State { muted: bool, sharing: bool },
}

struct Peer {
    name: String,
    muted: bool,
    sharing: bool,
    tx: mpsc::UnboundedSender<Message>,
}

#[derive(Default)]
struct Room {
    next_id: u64,
    peers: HashMap<u64, Peer>,
    history: VecDeque<Value>,
}

impl Room {
    fn broadcast(&self, except: Option<u64>, value: &Value) {
        let message = Message::text(value.to_string());
        for (id, peer) in &self.peers {
            if Some(*id) != except {
                let _ = peer.tx.send(message.clone());
            }
        }
    }

    fn join(&mut self, name: String, tx: mpsc::UnboundedSender<Message>) -> Option<u64> {
        if self.peers.len() >= MAX_PEERS {
            return None;
        }
        self.next_id += 1;
        let id = self.next_id;

        let others: Vec<Value> = self
            .peers
            .iter()
            .map(|(id, peer)| {
                json!({ "id": id, "name": peer.name, "muted": peer.muted, "sharing": peer.sharing })
            })
            .collect();
        let welcome = json!({ "type": "welcome", "id": id, "peers": others, "history": self.history });
        let _ = tx.send(Message::text(welcome.to_string()));

        self.broadcast(None, &json!({ "type": "peer-joined", "id": id, "name": name }));
        self.peers.insert(
            id,
            Peer {
                name,
                muted: false,
                sharing: false,
                tx,
            },
        );
        Some(id)
    }

    fn leave(&mut self, id: u64) {
        if self.peers.remove(&id).is_some() {
            self.broadcast(None, &json!({ "type": "peer-left", "id": id }));
        }
    }

    fn handle(&mut self, from: u64, message: Incoming) {
        match message {
            Incoming::Join { .. } => {}
            Incoming::Chat { text } => {
                let text: String = text.trim().chars().take(MAX_TEXT).collect();
                let Some(peer) = self.peers.get(&from) else {
                    return;
                };
                if text.is_empty() {
                    return;
                }
                let entry = json!({
                    "type": "chat", "from": from, "name": peer.name, "text": text, "at": now_ms()
                });
                self.history.push_back(entry.clone());
                if self.history.len() > HISTORY {
                    self.history.pop_front();
                }
                self.broadcast(None, &entry);
            }
            Incoming::Signal { to, data } => {
                if let Some(peer) = self.peers.get(&to) {
                    let signal = json!({ "type": "signal", "from": from, "data": data });
                    let _ = peer.tx.send(Message::text(signal.to_string()));
                }
            }
            Incoming::State { muted, sharing } => {
                if let Some(peer) = self.peers.get_mut(&from) {
                    peer.muted = muted;
                    peer.sharing = sharing;
                }
                let state =
                    json!({ "type": "state", "id": from, "muted": muted, "sharing": sharing });
                self.broadcast(Some(from), &state);
            }
        }
    }
}

/// Aceita conexões até a tarefa ser cancelada. Cancelar derruba todo mundo.
pub async fn run(listener: TcpListener, password: String) {
    let password: Arc<str> = password.into();
    let room = Arc::new(Mutex::new(Room::default()));
    let mut connections = JoinSet::new();

    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) if connections.len() < MAX_CONNECTIONS => {
                    connections.spawn(connection(stream, password.clone(), room.clone()));
                }
                Ok(_) => {}
                Err(_) => time::sleep(Duration::from_millis(200)).await,
            },
            Some(_) = connections.join_next() => {}
        }
    }
}

async fn connection(stream: TcpStream, password: Arc<str>, room: Arc<Mutex<Room>>) {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let handshake = accept_async_with_config(stream, Some(config));
    let Ok(Ok(socket)) = time::timeout(IDLE_LIMIT, handshake).await else {
        return;
    };
    let (mut sink, mut source) = socket.split();

    // A primeira mensagem tem que ser a entrada, com a senha.
    let Ok(Some(Ok(first))) = time::timeout(IDLE_LIMIT, source.next()).await else {
        return;
    };
    let Some(Incoming::Join {
        name,
        password: given,
    }) = parse(&first)
    else {
        return;
    };

    if given != *password {
        // Atraso para atrapalhar quem tenta adivinhar a senha.
        time::sleep(Duration::from_secs(1)).await;
        let _ = sink.send(error("Senha incorreta.")).await;
        let _ = sink.close().await;
        return;
    }

    let name: String = name.trim().chars().take(MAX_NAME).collect();
    let name = if name.is_empty() {
        "Sem nome".to_string()
    } else {
        name
    };

    let (tx, mut rx) = mpsc::unbounded_channel();
    let joined = room.lock().await.join(name, tx);
    let Some(id) = joined else {
        let _ = sink.send(error("A sala está cheia.")).await;
        let _ = sink.close().await;
        return;
    };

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
                room.lock().await.handle(id, incoming);
            }
        }
    };
    tokio::select! {
        _ = writer => {}
        _ = reader => {}
    }

    room.lock().await.leave(id);
}

fn parse(message: &Message) -> Option<Incoming> {
    match message {
        Message::Text(text) => serde_json::from_str(text.as_str()).ok(),
        _ => None,
    }
}

fn error(text: &str) -> Message {
    Message::text(json!({ "type": "error", "message": text }).to_string())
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

    async fn start() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(run(listener, "segredo".into()));
        url
    }

    async fn join(url: &str, name: &str, password: &str) -> Client {
        let (mut client, _) = connect_async(url).await.unwrap();
        let join = json!({ "type": "join", "name": name, "password": password });
        send(&mut client, join).await;
        client
    }

    async fn send(client: &mut Client, value: Value) {
        client.send(Message::text(value.to_string())).await.unwrap();
    }

    async fn receive(client: &mut Client) -> Value {
        loop {
            let message = time::timeout(Duration::from_secs(5), client.next())
                .await
                .expect("o servidor não respondeu")
                .unwrap()
                .unwrap();
            if let Message::Text(text) = message {
                return serde_json::from_str(text.as_str()).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn senha_errada_nao_entra() {
        let url = start().await;
        let mut client = join(&url, "Intruso", "errada").await;
        assert_eq!(receive(&mut client).await["type"], "error");
    }

    #[tokio::test]
    async fn chat_sinal_estado_e_saida() {
        let url = start().await;

        let mut ana = join(&url, "Ana", "segredo").await;
        let ana_welcome = receive(&mut ana).await;
        assert_eq!(ana_welcome["type"], "welcome");

        let mut bia = join(&url, "Bia", "segredo").await;
        let bia_welcome = receive(&mut bia).await;
        assert_eq!(bia_welcome["peers"][0]["name"], "Ana");
        assert_eq!(receive(&mut ana).await["type"], "peer-joined");

        send(&mut ana, json!({ "type": "chat", "text": "  oi  " })).await;
        assert_eq!(receive(&mut ana).await["text"], "oi");
        assert_eq!(receive(&mut bia).await["text"], "oi");

        let signal = json!({ "type": "signal", "to": bia_welcome["id"], "data": { "x": 1 } });
        send(&mut ana, signal).await;
        let received = receive(&mut bia).await;
        assert_eq!(received["data"]["x"], 1);
        assert_eq!(received["from"], ana_welcome["id"]);

        send(&mut ana, json!({ "type": "state", "muted": true, "sharing": false })).await;
        assert_eq!(receive(&mut bia).await["muted"], true);

        bia.close(None).await.unwrap();
        assert_eq!(receive(&mut ana).await["type"], "peer-left");
    }
}
