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
5. **Envio:** suba o `loja\saida\CallBr_1.0.0.0.msix` e preencha os campos abaixo.
   A Microsoft assina o pacote.
6. Envie para análise. A Microsoft pode aprovar, pedir mudanças ou recusar.

Em cada atualização, aumente `versao` em `identidade.json` (por exemplo `1.0.1.0`).
Os nomes dos menus do Partner Center podem mudar.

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
- Compartilhamento de tela em até 1080p a 60 fps, com opção de enviar o som do PC
- Chat de texto
- Escolha de microfone e fone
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

1. First window: choose "Criar sala" (create room), type any name and password, check the
   box to accept the rules, press the blue button.
2. Copy the invite code shown under "Convite" in the left panel.
3. Second window: choose "Entrar" (join), type a name, paste the code, type the same
   password, check the box, press the blue button.
4. Allow the microphone. Use "Compartilhar tela" to share the screen.

Signaling and chat go through public MQTT brokers (broker.hivemq.com, broker.emqx.io),
encrypted with a key derived from the invite code. Voice and screen are peer-to-peer
(WebRTC), using public STUN servers. The developer runs no server and receives no data.
Rules and reporting are linked inside the app ("Regras e denúncia").

## Justificativa da capacidade runFullTrust (em inglês)

CallBr is a classic Win32 desktop application (Rust and Tauri) packaged as MSIX. It needs
runFullTrust to run as a desktop process, host the room's local WebSocket server (TCP port
7777) and use the system WebView2 runtime.
