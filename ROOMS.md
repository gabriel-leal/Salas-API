# API de salas: demonstração da entrevista

## Rodar no Windows

Use Node.js 24 LTS e o terminal do PowerShell:

```powershell
Set-Location 'E:\vsCode\aulas\NestJS\PHILLCODE-NESTJS-BACKEND'
npm ci
npm run start:dev
```

Abra http://localhost:3000/rooms/demo em duas abas. Não é necessário criar um `.env` para a demonstração. O script carrega o arquivo se existir. A integração Observe só é ativada quando as duas credenciais estão configuradas.

Na primeira aba, crie a sala e entre como Gabriel. Na segunda, clique em **Atualizar lista**, escolha a mesma sala e entre com outro nome. Marque os dois jogadores como prontos. A primeira pessoa que entrou é o anfitrião e pode iniciar a partida. Fechar uma aba remove o jogador, libera sua vaga e transfere o papel de anfitrião se necessário. Com menos de dois jogadores, a partida volta para o lobby.

Para rodar o código compilado:

```powershell
npm run build
npm run start:prod
```

## Contrato HTTP

| Método | Rota          | Resultado                                                    |
| ------ | ------------- | ------------------------------------------------------------ |
| POST   | `/rooms`      | Cria uma sala; body: `{ "name": "Sala 1", "maxPlayers": 2 }` |
| GET    | `/rooms`      | Lista salas e jogadores conectados                           |
| GET    | `/rooms/:id`  | Consulta uma sala pelo UUID                                  |
| GET    | `/rooms/demo` | Abre a interface de demonstração                             |

Nome da sala: 1–60 caracteres após remover espaços nas pontas. Capacidade: inteiro entre 2 e 8. Nome do jogador: 1–30 caracteres. HTTP responde 400 para dados inválidos e 404 para sala inexistente.

## Contrato Socket.IO

Conecte um **cliente Socket.IO**, namespace `/rooms`, na mesma porta da API. Um cliente WebSocket puro não implementa esse protocolo. A página de demonstração usa transporte WebSocket.

| Evento enviado | Payload                   | Acknowledgment de sucesso             |
| -------------- | ------------------------- | ------------------------------------- |
| `room:create`  | `{ name, maxPlayers }`    | Sala criada, sem entrada automática   |
| `room:list`    | `{}`                      | Lista de salas                        |
| `room:join`    | `{ roomId, playerName }`  | Estado da sala                        |
| `room:leave`   | `{ roomId }`              | `{ left: true }` ou `{ left: false }` |
| `player:ready` | `{ roomId, ready: true }` | Estado da sala                        |
| `game:start`   | `{ roomId }`              | Estado com `status: "playing"`        |

| Evento recebido | Quando ocorre                                                                       |
| --------------- | ----------------------------------------------------------------------------------- |
| `room:updated`  | Entrada, saída, desconexão, prontidão ou início; enviado apenas aos membros da sala |
| `game:started`  | O anfitrião inicia com pelo menos dois jogadores, todos prontos                     |
| `exception`     | Erro com `{ status: "error", message: string ou string[] }`                         |

Handlers retornam acknowledgment apenas no sucesso. Em erro, escute `exception` e use timeout no acknowledgment. A demo já trata os dois casos. A identidade do jogador vem de `socket.id`; o cliente não escolhe o ID de outro jogador. Cada conexão ocupa no máximo uma sala. Repetir a entrada na mesma sala não duplica o jogador. Ao reconectar, entre novamente.

## Organização

`dto/` valida entradas; `entities/room.entity.ts` define a tabela; `rooms.controller.ts` recebe HTTP; `rooms.gateway.ts` recebe eventos e transmite atualizações; `rooms.service.ts` centraliza as regras; `rooms.module.ts` registra os componentes. A conexão do banco continua em `src/app.module.ts`.

Os metadados das salas ficam no SQLite. Jogadores, anfitrião, prontidão e estado da partida ficam na memória do processo. A verificação de vagas e a inclusão não têm `await` entre si, evitando ultrapassar a capacidade na mesma instância. Desconectar remove o jogador; a sala persistida continua disponível. A partida aqui representa a transição de estado do lobby; não há lógica de um jogo específico.

Esta implementação é uma demonstração local com uma instância e o adapter padrão do Socket.IO. Para produção, faltam autenticação, expiração/remoção de salas, limites de criação e eventos, migrations em vez de `synchronize: true` e estado compartilhado com controle de concorrência para múltiplas instâncias. Salas são públicas e não têm senha.

## Validar

```powershell
npm test
npm run test:rooms
```

O segundo comando compila e testa a aplicação real com banco em memória e clientes Socket.IO: validação, sala inexistente, transmissão para os membros, lotação, entrada repetida, prontidão, permissão do anfitrião, início, saída, desconexão e disputa concorrente de vagas. Não usa o `db.sqlite` do projeto.

## Explicar em um minuto

“O controller atende criação e consulta por HTTP. O gateway mantém os clientes conectados por Socket.IO. Ambos chamam o service, que concentra as regras: limite de jogadores, anfitrião e início somente quando todos estão prontos. Depois de uma alteração, o gateway envia o estado para os participantes daquela sala. Testei com clientes reais, incluindo entradas simultâneas na última vaga. Os dados da sala persistem no SQLite, enquanto a sessão fica em memória para esta demonstração.”
