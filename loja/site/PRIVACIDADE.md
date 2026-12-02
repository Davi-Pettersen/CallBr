# Política de privacidade do CallBr

Atualizada em 1 de dezembro de 2026.

O CallBr é um aplicativo para Windows feito por um desenvolvedor individual. Não tem
conta, anúncios nem ferramentas de análise, e o desenvolvedor não tem servidor próprio e
**não recebe nenhum dado seu**.

## Que dados o app usa

| Dado | Para quê |
|---|---|
| Perfil: nome, cor, ícone e, se você quiser, uma imagem (JPEG ou PNG) | identificar você na sala; é enviado aos participantes |
| Imagem do servidor ou da sala, se quem criou escolher uma | mostrar aos participantes |
| Senha da sala e código do convite | controlar quem entra |
| Mensagens do chat | mostrar aos participantes |
| Áudio do microfone | a call de voz |
| Imagem e som da tela | somente quando você escolhe compartilhar |
| Endereço IP | ligar os computadores entre si |

## Por onde os dados passam

- **Sala:** funciona no computador de quem a criou. Numa sala rápida, o chat fica só na
  memória (até 300 mensagens) e é apagado quando a sala fecha. Num servidor de **salas
  fixas**, o chat fica gravado na pasta de dados do app **no computador de quem criou o
  servidor**, para voltar quando ele for aberto de novo; os participantes que entram
  recebem esse histórico. A gravação é **cifrada pelo Windows** (só o usuário do Windows
  dessa pessoa, naquele computador, consegue ler) e as mensagens mais antigas ficam também
  compactadas (até 3.000 por sala, carregadas só a pedido). Remover o servidor da lista
  apaga o histórico.
- **Voz e tela:** vão direto de um participante para o outro, criptografadas. Por causa
  dessa ligação direta, os participantes podem ver o endereço IP uns dos outros. O corte
  do eco (tirar da tela compartilhada as vozes da call) acontece só no seu computador.
- **Convite pela internet:** a entrada na sala, a senha, o chat, o perfil e os dados de
  conexão passam por servidores públicos de mensagens da HiveMQ (`broker.hivemq.com`) e da
  EMQX (`broker.emqx.io`), cifrados (AES-GCM) com uma chave tirada do código do convite.
  Quem opera esses servidores pode ver endereços IP, horários e volume de tráfego, mas
  não o conteúdo.
- **Descoberta de endereço:** servidores STUN do Google (`stun.l.google.com`) e da
  Cloudflare (`stun.cloudflare.com`) recebem seu endereço IP para informar como os outros
  podem alcançar você.
- **Conexão por endereço IP** (mesma rede ou VPN): vem **desligada**; quem cria a sala
  precisa marcar a opção na tela inicial. Desligada, o servidor da sala só atende o próprio
  computador e ninguém na rede consegue conectar. Ligada, não usa os servidores de
  mensagens, e a senha e o chat **não são cifrados pelo app** nesse modo; use apenas em uma
  rede de confiança ou em uma VPN.

Esses serviços de terceiros têm as próprias políticas de privacidade.

## O que fica guardado no seu computador

Tudo isto fica só na pasta de dados do app, no seu computador, sem nuvem e sem conta:

- seu perfil (nome, cor, ícone e a imagem, se escolher uma; a imagem é reduzida a um
  quadrado pequeno, sem metadados, antes de ser guardada);
- os amigos que você já encontrou nas salas (nome, cor, ícone e imagem que eles escolheram),
  para mostrar na tela inicial e nas listas;
- os servidores de salas fixas que você criou ou abriu: nome, código e lista de salas;
- o chat dos servidores de salas fixas que **você criou**, cifrado pelo Windows, com as
  mensagens mais antigas compactadas;
- a **senha** de um servidor de salas fixas, **somente** se você marcar "Lembrar a senha
  neste computador". Ela fica **cifrada pelo próprio Windows** (DPAPI): só o seu usuário do
  Windows, neste computador, consegue abri-la; copiar a pasta do app para outro lugar não
  revela a senha. Mesmo assim, não marque em um computador que outras pessoas usam com a
  sua conta do Windows;
- a última escolha de convite ou endereço, os aparelhos de áudio, o volume dos sons, a
  qualidade da tela e as outras opções, e o aceite das regras.

Você pode apagar tudo desinstalando o app ou removendo essa pasta. Dentro do app dá para
editar o perfil e remover servidores salvos.

## Com quem os dados são compartilhados

Só com os participantes da sala e com os serviços acima, no que é necessário para a
conexão. Nada é vendido.

## Seu controle

Você pode silenciar o microfone, parar de compartilhar a tela, sair da sala, trocar o
código do convite, trocar ou apagar o perfil e desinstalar o app. Como o desenvolvedor não
guarda dados seus, não há cadastro para consultar ou apagar.

## Crianças

O CallBr não é destinado a menores de 13 anos.

## Leis e contato

O tratamento descrito segue a Lei Geral de Proteção de Dados (Lei 13.709/2018). Mudanças
nesta política aparecem nesta página. Dúvidas:
[abra um chamado](https://github.com/Davi-Pettersen/callbr-site/issues/new). O chamado
é público, então não escreva dados pessoais nele.
