# Bot de rankings para Discord

Bot em TypeScript que registra, a partir da instalação, quatro rankings semanais e mensais:

- Tempo observado em cada jogo que aparece na atividade do Discord.
- Quantidade de jogos diferentes observados.
- Tempo conectado a canais de voz.
- Palavras válidas escritas em canais de texto.

O painel tem seletores de métrica, período e jogo, botões de paginação e atualização automática a cada minuto. O embed usa roxo e dourado, destaca os cinco primeiros com medalhas e mostra os avatares dos perfis. Os períodos seguem a semana de segunda a domingo e o mês do calendário, no fuso `America/Sao_Paulo`.

## Requisitos

- Node.js 22.13 ou mais recente.
- Uma aplicação e um bot criados no [Discord Developer Portal](https://discord.com/developers/applications).
- Permissões do bot para ver canais, enviar e editar mensagens, incorporar links, gerenciar mensagens (fixar/apagar), gerenciar cargos e usar comandos de aplicação.

Ative **Presence Intent**, **Message Content Intent** e **Server Members Intent** em *Bot > Privileged Gateway Intents* no Developer Portal. O bot também precisa dos intents de voz e mensagens de servidor, que não são privilegiados. O intent de membros é usado para aplicar exclusões de cargos a todos os participantes e permitir a inscrição no cargo de notificações.

## Configuração

1. Instale dependências com `npm install`.
2. Copie `.env.example` para `.env` e preencha `DISCORD_TOKEN` e `CLIENT_ID`.
3. Convide o bot para o servidor com os escopos `bot` e `applications.commands`, e com as permissões listadas acima.
4. Publique os comandos globais com `npm run deploy:commands`. Eles ficam disponíveis nos servidores em que o bot está instalado, mas o Discord pode levar algum tempo para propagá-los.
5. Execute `npm start`.

Durante a publicação, o script conecta o bot, atualiza os comandos globais e remove versões locais antigas em todos os servidores onde ele está instalado. Se houver comandos locais em servidores dos quais o bot já foi removido, informe os IDs em `LEGACY_GUILD_IDS`, separados por vírgula; o valor antigo de `GUILD_ID`, se ainda estiver no `.env`, também é incluído nessa limpeza.

Use `/ranking` em um canal de texto para criar ou mover o painel para esse canal. Apenas membros com **Gerenciar servidor** podem fazer isso. Opcionalmente, defina `RANK_CHANNEL_ID` para criar/atualizar o painel automaticamente ao iniciar. O bot precisa conseguir ler o histórico e editar sua mensagem nesse canal.

Se `RANK_CHANNEL_ID` estiver incorreto ou o bot não tiver acesso ao canal, o painel automático não será atualizado, mas o bot continuará ativo. Erros e encerramentos inesperados são registrados no terminal e em `data/bot.log`.

Para excluir cargos de todos os rankings, use `/rankingcargo adicionar` e selecione o cargo. Para gerenciar vários, repita o comando. Use `/rankingcargo listar` para conferir a lista e `/rankingcargo remover` para voltar a incluir um cargo. A configuração vale somente para o servidor atual, é salva no SQLite e oculta membros com esses cargos sem apagar suas métricas.

## Anúncios de ganhadores

Use `/rankinganuncio canal` para selecionar um canal para cada categoria. O canal configurado serve tanto para o anúncio semanal como para o mensal. Repita para as categorias que quiser anunciar: tempo em jogos, jogos diferentes, tempo em call e palavras escritas. `/rankinganuncio limparcanal` desativa uma categoria; `/rankinganuncio listar` mostra a configuração.

Use `/rankinganuncio cargo` para definir o cargo que será mencionado nos anúncios. O bot cria e fixa um painel de inscrição nos canais configurados; os membros podem usar o botão para receber ou deixar de receber esse cargo. O cargo precisa estar abaixo do cargo mais alto do bot. `/rankinganuncio limparcargo` remove a configuração e os painéis.

Na virada da semana (segunda-feira) e do mês (dia 1), o bot anuncia o ganhador do período encerrado para cada categoria configurada. O anúncio tem botões 👍/👎: cada pessoa tem um voto por anúncio, pode trocar o voto ou clicar novamente para removê-lo. O bot apaga o anúncio após 24 horas; se ficar offline na hora de apagar, tenta novamente quando voltar. Se voltar mais de 24 horas depois da virada, não publica aquele anúncio atrasado. Categorias sem dados não geram anúncio.

Para esses recursos, conceda ao bot **Gerenciar cargos** e **Gerenciar mensagens**, além das permissões de envio e incorporação de links. O cargo de notificações deve estar abaixo do cargo do bot na hierarquia.

`DATABASE_PATH` pode apontar para outro arquivo SQLite; o padrão é `data/leaderboard.sqlite`. Faça backup desse arquivo para preservar as métricas.

## Regras e limitações

- O tempo em jogos só é registrado enquanto o bot está online e o Discord compartilha a atividade “Jogando”. Jogos ocultos, status invisível, atividades que não sejam do tipo jogo e histórico anterior à instalação não são contabilizados. O bot precisa do Presence Intent habilitado.
- O tempo em voz mede conexão a um canal, não se a pessoa está falando. Inclui canais AFK. O bot não recupera períodos em que esteve desligado.
- A primeira mensagem de cada pessoa pode pontuar. Depois, ela precisa estar separada da mensagem anterior dessa pessoa por pelo menos 3 segundos; mensagens mais próximas não pontuam e também reiniciam a contagem do intervalo. São contadas palavras com no mínimo 3 letras; palavras formadas por uma letra repetida, como `aaaa`, não contam. O conteúdo das mensagens não é guardado, apenas a contagem de palavras.
- A contagem de mensagens vale para todos os canais de texto do servidor e cada métrica é separada por servidor.
- O SQLite guarda IDs do Discord, períodos de atividade e contagens; os dados permanecem no servidor onde o bot é executado.

Compile e rode os testes com `npm test`.
