# CallBr

Sala particular para poucos amigos: chat, call de voz e compartilhamento de tela.
Sem conta na nuvem e sem instalar nada. App de Windows em Rust (Tauri).

## Como usar

Na primeira vez o app pede um **perfil**: nome, cor e ícone, ou uma **imagem** sua (só
JPEG ou PNG; o app confere o conteúdo do arquivo, reduz para um quadrado pequeno e descarta
metadados). Ele fica guardado só no seu computador (nada de conta nem nuvem). Quem estiver
na sala com você recebe esse perfil, e o app lembra dos amigos que você já encontrou. Ao
criar uma sala ou servidor também dá para escolher uma imagem para ele.

1. Uma pessoa abre o `CallBr.exe`, escolhe **Criar sala**, dá um nome (opcional) e define
   uma senha.
2. Ela clica no **convite** (algo como `7KQ2-M9TX-4WDP-HB6N`) para copiar e manda para os
   amigos junto com a senha. **Cada sala nova ganha um convite novo**, sorteado na hora,
   com 80 bits de sorte.
3. Os amigos abrem o app, escolhem **Entrar**, colam o convite e digitam a senha.

A sala só existe enquanto o app de quem criou estiver aberto. O chat some quando ela fecha.
Para gerar outro código no meio da sala, use o botão de opções ao lado do nome da sala.

Na primeira vez, permita o microfone, mesmo que vá ficar mudo: sem essa permissão a voz
pode não conectar. Se o Windows perguntar se o app pode usar a rede, permita.

### Salas fixas

Na aba **Salas fixas**, crie um **servidor**: ele tem um convite que nunca muda e guarda
várias salas (começa com a sala *Geral*). Quem cria é o **administrador**: aprova ou recusa
os pedidos de sala dos amigos e pode apagar salas. Quem entra vê a lista de salas e escolhe
em qual conversar; o chat de cada sala é separado.

O servidor guarda as salas e, se você quiser, a senha (**Lembrar a senha neste
computador**), para reabrir com um clique. A senha fica cifrada pelo próprio Windows: só o
seu usuário, neste PC, consegue abri-la. O servidor só fica no ar enquanto o app do
administrador estiver aberto.

Nas salas fixas, o **chat é guardado** na pasta de dados do app, no PC de quem criou o
servidor, e volta quando o servidor é aberto de novo. Sem nuvem e sem servidor extra. Quem
entra recebe o histórico; a sala rápida não guarda nada. Remover o servidor da lista apaga
o histórico.

- **Cifrado:** os arquivos do chat são cifrados pelo Windows (DPAPI): só o seu usuário do
  Windows, neste PC, consegue lê-los. Quem copiar a pasta do app só leva bytes ilegíveis.
- **Mais antigo, mais compacto:** as cerca de 300 mensagens mais novas de cada sala ficam
  prontas para abrir na hora; quando passam disso, as mais velhas vão para um arquivo
  **compactado** (gzip) que ocupa uma fração do espaço (até 3.000 mensagens por sala).
  Elas só são lidas quando alguém clica em **Carregar mensagens mais antigas**, 50 por vez.

### Sons

Toca um som quando alguém entra ou sai da sala, quando chega uma mensagem e ao mutar ou
desmutar. Dá para desligar ou mudar o volume em **Configurações**.

### Microfone e fone

Em **Configurações** escolha os aparelhos. Dá para trocar no meio da call, e a escolha fica
salva.

Se o microfone em uso for desconectado, o app avisa e passa para outro disponível (quem
estava mudo continua mudo). Sem nenhum microfone, ele espera, e volta sozinho quando o
aparelho reaparece. O fone ou a caixa de som escolhidos voltam sozinhos.

### Compartilhar a tela

Em **Configurações** dá para escolher a qualidade e enviar o som do PC. O app tira desse
som as vozes da própria call, para ninguém ouvir eco. O aviso do Windows "está
compartilhando a tela" (a barrinha com o botão *Ocultar*) é escondido pelo app, e dá para
desligar isso na mesma tela.

## Mandar para os amigos

Mande só o `CallBr.exe`. Eles precisam apenas de Windows 10 ou 11 de 64 bits com o
WebView2, que já vem no Windows atualizado. Como o programa não tem assinatura digital, o
Windows pode mostrar um aviso na primeira vez que abrirem.

## Como a conexão funciona (sem VPN)

- Os PCs se encontram num servidor público e gratuito de mensagens MQTT
  (`broker.emqx.io` ou `broker.hivemq.com`). Ninguém precisa abrir porta no roteador.
- Pelo servidor passam a entrada na sala, a senha e o chat, cifrados com uma chave tirada
  do código do convite. Quem cuida do servidor vê que há tráfego e os endereços de IP,
  mas não o conteúdo. Por isso, mande o código só para quem é da sala.
- Esses servidores são oferecidos para testes, sem garantia de ficarem no ar.
- Voz e tela vão direto de um PC para o outro, sempre criptografadas. Em algumas redes
  mais restritas essa ligação direta falha ("sem conexão" ao lado do nome). Aí o jeito é
  usar uma VPN, como Radmin VPN ou Tailscale.

### Na mesma rede ou por VPN

Por segurança, o servidor da sala **só atende o próprio PC**: ninguém na rede consegue
conectar nele, e os amigos entram pelo convite. Para aceitar também quem digitar o seu IP,
quem cria a sala marca, na tela inicial, **aceitar também quem digitar o meu IP** e cria a
sala. Aí o botão de opções do convite (ao lado do nome da sala) mostra os endereços, e quem
entra digita um deles no lugar do convite. Esse caminho não passa pelo servidor público.

Também dá para liberar a porta **7777 TCP** no roteador e passar o IP público (não funciona
com CGNAT). Nesse modo a senha e o chat viajam **sem** criptografia, então use só em rede
de confiança ou VPN.

## Segurança

- O servidor da sala só aceita conexões do próprio app (recusa páginas de outros sites
  abertas no navegador) e, por padrão, só deste PC.
- Senha errada fica mais lenta a cada tentativa (1 s, 2 s, ... até 10 s), e quem manda
  mensagens demais é desconectado. Quem ainda não entrou tem poucas vagas e pouco tempo.
- Nomes, perfis e mensagens que chegam de outros PCs são limpos (caracteres invisíveis ou
  que viram o texto do avesso são removidos) e nunca são interpretados como HTML.
- A senha lembrada de um servidor fica cifrada pelo Windows (DPAPI), nunca em texto puro.
- O app tem política de conteúdo restrita (só o que é do próprio app, e só os dois
  servidores de mensagens do convite) e só pede ao Windows a permissão de tela cheia.

## Compilar de novo

Depois de mudar o código, dê dois cliques em `compilar.cmd`. Ele gera um novo
`CallBr.exe` nesta pasta.

Instale o [Rust](https://rustup.rs) e as ferramentas de compilação C++ da Microsoft. O
`compilar.cmd` também encontra o Rust em `D:\DevTools\Rust`, se estiver lá.

## Microsoft Store

O pacote e os textos para publicar estão em [loja/ficha.md](loja/ficha.md). As
[regras de uso e a política de privacidade](https://github.com/Davi-Pettersen/callbr-site)
ficam em um repositório próprio; o texto delas também está em `loja/site`.

## Como funciona

| Parte | Onde está |
|---|---|
| Janela do app e criação da sala | `src-tauri/src/main.rs` |
| Servidor da sala (salas, administrador, pedidos, perfis, chat, apresentação entre os PCs) | `src-tauri/src/server.rs` |
| Esconder o aviso de compartilhamento do Windows | `src-tauri/src/notice.rs` |
| Cifrar a senha lembrada com o Windows (DPAPI) | `src-tauri/src/secret.rs` |
| Chat guardado (cifrado e compactado) | `src-tauri/src/history.rs`, `src-tauri/src/server.rs` |
| Convite pela internet (cifragem e servidor de mensagens) | `ui/relay.js` |
| Perfil, amigos e servidores guardados no computador | `ui/store.js` |
| Sons, e cancelador de eco do som compartilhado | `ui/audio.js`, `ui/aec.js`, `ui/aec-worker.js` |
| Microfone: escolha, reconexão e aparelhos | `ui/devices.js` |
| Interface, voz e tela | `ui/app.js`, `ui/index.html`, `ui/style.css` |

O visual segue o tema **Midnight Galaxy** (roxo profundo `#2b1e3e`, azul cósmico `#4a4e8f`,
lavanda `#a490c2` e prata `#e6e6fa`), definido como variáveis no começo de `ui/style.css`:
para trocar o tema, basta mudar esses valores.

A interface roda no WebView2 (motor do Edge, já instalado no Windows), que cuida da
captura, do cancelamento de eco e da compressão do vídeo. Para cada PC descobrir o próprio
endereço, o app consulta servidores STUN públicos do Google e da Cloudflare. Para os
endereços de rede local e VPN funcionarem, o app desliga no WebView2 dele a ocultação de
IP local.

## Limites

- Até 8 pessoas. Quem compartilha a tela envia uma cópia para cada uma, então o uso de
  upload cresce a cada espectador (cerca de 4 Mbps por pessoa em 1080p 30 fps).
- Não tem apertar para falar.
- Não tem servidor TURN, que repassaria voz e tela quando a ligação direta falha.
- Se quem criou a sala fechar o app, os outros percebem em até 35 segundos.
