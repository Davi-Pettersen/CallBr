# Política de privacidade do CallBr

Atualizada em 28 de novembro de 2026.

O CallBr é um aplicativo para Windows feito por um desenvolvedor individual. Não tem
conta, anúncios nem ferramentas de análise, e o desenvolvedor não tem servidor próprio e
**não recebe nenhum dado seu**.

## Que dados o app usa

| Dado | Para quê |
|---|---|
| Nome que você digita | identificar você na sala |
| Senha da sala e código do convite | controlar quem entra |
| Mensagens do chat | mostrar aos participantes |
| Áudio do microfone | a call de voz |
| Imagem e som da tela | somente quando você escolhe compartilhar |
| Endereço IP | ligar os computadores entre si |

## Por onde os dados passam

- **Sala:** funciona no computador de quem a criou. O chat fica na memória (até 100
  mensagens) e é apagado quando a sala fecha.
- **Voz e tela:** vão direto de um participante para o outro, criptografadas. Por causa
  dessa ligação direta, os participantes podem ver o endereço IP uns dos outros.
- **Convite pela internet:** a entrada na sala, a senha, o chat e os dados de conexão
  passam por servidores públicos de mensagens da HiveMQ (`broker.hivemq.com`) e da EMQX
  (`broker.emqx.io`), cifrados (AES-GCM) com uma chave tirada do código do convite. Quem
  opera esses servidores pode ver endereços IP, horários e volume de tráfego, mas não o
  conteúdo.
- **Descoberta de endereço:** servidores STUN do Google (`stun.l.google.com`) e da
  Cloudflare (`stun.cloudflare.com`) recebem seu endereço IP para informar como os outros
  podem alcançar você.
- **Conexão por endereço IP** (mesma rede ou VPN): não usa os servidores de mensagens. A
  senha e o chat **não são cifrados pelo app** nesse modo; use apenas em uma rede de
  confiança ou em uma VPN.

Esses serviços de terceiros têm as próprias políticas de privacidade.

## O que fica guardado no seu computador

Seu nome, o modo escolhido, o convite ou endereço usado por último, os aparelhos de áudio
escolhidos e o aceite das regras. Esses dados ficam na pasta de dados do app, no seu
computador, e podem ser apagados desinstalando o app ou removendo essa pasta. A senha não
é guardada.

## Com quem os dados são compartilhados

Só com os participantes da sala e com os serviços acima, no que é necessário para a
conexão. Nada é vendido.

## Seu controle

Você pode silenciar o microfone, parar de compartilhar a tela, sair da sala, trocar o
código do convite e desinstalar o app. Como o desenvolvedor não guarda dados seus, não há
cadastro para consultar ou apagar.

## Crianças

O CallBr não é destinado a menores de 13 anos.

## Leis e contato

O tratamento descrito segue a Lei Geral de Proteção de Dados (Lei 13.709/2018). Mudanças
nesta política aparecem nesta página. Dúvidas:
[abra um chamado](https://github.com/Davi-Pettersen/callbr-site/issues/new). O chamado
é público, então não escreva dados pessoais nele.
