# CallBr

Sala particular para poucos amigos: chat, call de voz e compartilhamento de tela.
Sem conta, sem lista de amigos e sem instalar nada. App de Windows em Rust (Tauri).

## Como usar

1. Uma pessoa abre o `CallBr.exe`, escolhe **Criar sala** e define uma senha.
2. Ela clica no **convite** (algo como `7KQ2-M9TX-4WDP-HB6N`) para copiar e manda para os
   amigos junto com a senha.
3. Os amigos abrem o app, escolhem **Entrar**, colam o convite e digitam a senha.

A sala só existe enquanto o app de quem criou estiver aberto. O chat some quando ela fecha.
O código do convite fica salvo e vale para as próximas salas. Para trocar, abra
**Outras opções**.

Na primeira vez, permita o microfone, mesmo que vá ficar mudo: sem essa permissão a voz
pode não conectar. Se o Windows perguntar se o app pode usar a rede, permita.

### Microfone e fone

Na lateral da sala, abra **Microfone e fone** para escolher os aparelhos. Dá para trocar
no meio da call, e a escolha fica salva.

Se o microfone em uso for desconectado, o app passa para o padrão do Windows (quem estava
mudo continua mudo). Ao reconectar, escolha o microfone de novo ou entre outra vez na
sala. O fone ou a caixa de som escolhidos voltam sozinhos.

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

Quem criou a sala encontra o endereço em **Outras opções**. Quem entra digita esse
endereço no lugar do convite. Esse caminho não passa pelo servidor público.

Também dá para liberar a porta **7777 TCP** no roteador e passar o IP público (não funciona
com CGNAT). Nesse modo a senha e o chat viajam **sem** criptografia.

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
| Servidor da sala (entrada, chat, apresentação entre os PCs) | `src-tauri/src/server.rs` |
| Convite pela internet (cifragem e servidor de mensagens) | `ui/relay.js` |
| Interface, voz e tela | `ui/` |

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
