# Publicar o CallBr na Microsoft Store

## Passo a passo

1. **Cadastro (você):** abra <https://storedeveloper.microsoft.com>, clique em
   *Get started for free*, escolha *Individual developer*, entre com uma conta Microsoft
   pessoal e faça a verificação com documento e selfie (pelo celular).
2. **Nome (você):** no Partner Center, crie um app novo do tipo MSIX e reserve o nome
   **CallBr**. Se estiver ocupado, escolha outro e troque `titulo` em `identidade.json`.
3. **Identidade:** em *Product management > Product identity*, copie
   *Package/Identity/Name*, *Package/Identity/Publisher* e
   *Package/Properties/PublisherDisplayName* para `identidade.json`.
4. **Pacote:** compile com `compilar.cmd` e depois rode, na pasta do projeto:
   `powershell -ExecutionPolicy RemoteSigned -File loja\empacotar.ps1`
5. **Envio:** suba o `loja\saida\CallBr_1.2.0.0.msix` e preencha os campos abaixo.
   A Microsoft assina o pacote.
6. Envie para análise. A Microsoft pode aprovar, pedir mudanças ou recusar.

**Atualização para a 1.2 (app já publicado):** no Partner Center, abra o CallBr, clique em
*Iniciar atualização*, suba o `CallBr_1.2.0.0.msix` em *Pacotes* (remova o anterior),
atualize a descrição e as novidades com o texto abaixo, e envie. O texto novo explica as
mudanças desta versão: salas fixas, perfil guardado no computador (com imagem opcional),
chat guardado nas salas fixas, sons, corte de eco e microfone que reconecta. Em *Notes for certification* use o texto abaixo. Os links de
privacidade e regras continuam os mesmos (as páginas foram atualizadas no GitHub).

Em cada atualização, aumente `versao` em `identidade.json` (por exemplo `1.1.1.0`).
Os nomes dos menus do Partner Center podem mudar.

### O que mudou na 1.2 (texto para "O que há de novo")

- Imagem opcional no perfil e no servidor ou sala (só JPEG ou PNG).
- O chat das salas fixas fica guardado no computador de quem criou o servidor (cifrado pelo
  Windows e, nas mensagens antigas, compactado) e volta quando ele é aberto de novo, com o
  botão "Carregar mensagens mais antigas".
- O aviso do Windows "está compartilhando a tela" volta a ser escondido de verdade.

- Salas fixas: servidor com convite que não muda e várias salas, aprovadas pelo
  administrador.
- Convite novo e sorteado a cada sala, com nome opcional.
- Perfil (nome, cor e ícone) e amigos guardados só no seu computador.
- Sons ao entrar na sala e ao receber mensagens.
- Compartilhar a tela com o som do PC sem eco, e aviso do Windows escondido.
- O microfone reconecta sozinho quando você o desconecta e pluga de novo.
- Mais segurança: a sala só aceita o convite (conexão por IP é opcional), a senha lembrada
  fica cifrada pelo Windows, tentativas de senha errada ficam mais lentas e os dados que
  chegam de outros PCs são limpos.
- Visual novo.

## Campos do envio

| Campo | Valor |
|---|---|
| Preço | Grátis |
| Visibilidade | Disponível, mas não detectável (só por link direto) |
| Categoria | Social |
| Idioma | Português (Brasil) |
| Política de privacidade | `https://github.com/Davi-Pettersen/callbr-site/blob/main/PRIVACIDADE.md` |
| Site | `https://github.com/Davi-Pettersen/callbr-site` |
| Suporte | `https://github.com/Davi-Pettersen/callbr-site/issues` |
| Classificação etária | responda o questionário informando que há voz, texto e tela entre usuários |
| Logo 1:1 | `loja\ficha\logo-300.png` |
| Capturas de tela | os três arquivos de `loja\ficha\capturas` |

As três páginas acima precisam estar publicadas antes do envio. O texto delas está em
`loja\site`.

## Descrição curta

Sala particular para poucos amigos, com voz, chat e compartilhamento de tela.

## Descrição

Requer o Microsoft Edge WebView2 Runtime, que já vem no Windows atualizado.

O CallBr é uma sala particular para você e poucos amigos. Uma pessoa cria a sala, manda
o código do convite e a senha, e os outros entram. Não precisa criar conta nem mexer no
roteador.

- Call de voz com cancelamento de eco e redução de ruído
- Compartilhamento de tela em até 1080p a 60 fps, com opção de enviar o som do PC sem
  vazar a voz dos amigos de volta (sem eco)
- Chat de texto
- Perfil com nome, cor, ícone ou imagem (JPEG ou PNG), guardado só no seu computador
- Chat das salas fixas guardado, cifrado e compactado, no computador de quem criou o servidor
- Salas fixas: um servidor com convite que não muda e várias salas, aprovadas pelo
  administrador
- Sons ao entrar na sala e ao receber mensagens
- Escolha de microfone e fone; o microfone reconecta sozinho quando você o pluga de novo
- Até 8 pessoas por sala

A sala funciona no computador de quem a criou e fecha junto com o app. Os computadores se
encontram por servidores públicos gratuitos, sem garantia de disponibilidade. Em algumas
redes, a ligação direta de voz e tela pode não funcionar.

## Palavras-chave

sala de voz, chat, compartilhar tela, call com amigos

## Notas para a certificação (em inglês)

CallBr is a private voice, text chat and screen sharing room for a few friends. No
account is needed. The interface is in Brazilian Portuguese.

How to test (two PCs, or open the app twice on one PC and mute one of them):

1. On first launch the app asks for a local profile (name, color, icon). Type any name and
   press "Salvar". It is stored only on the PC.
2. First window: choose "Criar sala" (create room), type any room name and password,
   check the box to accept the rules, press the yellow button.
3. Click the invite chip (a code like 7KQ2-M9TX-4WDP-HB6N) in the left panel to copy it.
4. Second window: create another profile, choose "Entrar" (join), paste the code, type
   the same password, check the box, press the yellow button.
5. Allow the microphone. Use "Compartilhar tela" to share the screen.

The "Salas fixas" (fixed rooms) tab creates a persistent server: a stable invite code with
several rooms; the creator is the administrator and approves room requests from others.

Signaling and chat go through public MQTT brokers (broker.hivemq.com, broker.emqx.io),
encrypted with a key derived from the invite code. Voice and screen are peer-to-peer
(WebRTC), using public STUN servers. The developer runs no server and receives no data.
Rules and reporting are linked inside the app ("Regras e denúncia").

## Justificativa da capacidade runFullTrust (em inglês)

CallBr is a classic Win32 desktop application (Rust and Tauri) packaged as MSIX. It needs
runFullTrust to run as a desktop process, host the room's local WebSocket server (TCP port
7777, bound to the loopback address only unless the user explicitly enables "accept people
who type my IP" for LAN or VPN use), protect remembered passwords with the Windows data
protection API (DPAPI) and use the system WebView2 runtime.
