# Postmaster Edition - auditoria da v106-indev.2

## Escopo e baseline

Em 12 de dezembro de 2026, a árvore estava limpa em `2beed4c`, um commit à frente de origin/main. A indev.1 já estava versionada. Antes das edições, os 62 testes passaram no bundle existente, sem pulos, em 179,5 s. Foram consultados os registros da v104 e da v105-indev.2 e os guias de administração, Postmaster e licenciamento.

## PM-01 - Alta - Inicialização e diagnóstico

**Reproduzido.** Numa cópia temporária sem `.dev.vars`, o Vite em modo test devolveu 500 para a raiz e a sessão em localhost e 127.0.0.1. O middleware de `workers/app.ts` exige Access quando a identidade local não foi habilitada. Retorna antes do registro de usuários e do SQLite de correspondência. A migration 14 não integra esse caminho. A recusa é intencional. O defeito operacional era a falta de orientação no exemplo de configuração e no terminal.

O Worker valida o emissor HTTPS antes de procurar uma asserção. Ausência de variáveis e configuração inválida têm diagnóstico local distinto de uma sessão ausente ou expirada. A resposta pública permanece sanitizada. `workers/lib/diagnostics.ts` usa uma condição de compilação para mensagens controladas e caminhos de frames do projeto. Mensagens arbitrárias de exceções, parâmetros e stack integral foram excluídos pelo risco de conteúdo privado. A exceção de autenticação exige desenvolvimento, configuração explícita e loopback. A concessão administrativa depende do bootstrap separado.

**Outro problema reproduzido, médio.** Com variáveis locais presentes, Wrangler declarou LOCAL_AUTH e BOOTSTRAP_ADMIN_SUB como obrigatórias. O typecheck falhou com TS2430 em `workers/types.ts`. O contrato agora separa os campos opcionais da declaração gerada.

**Evidência.** `tests/dev-startup.mjs` iniciou servidores isolados com configuração ausente, emissor HTTP inválido e autenticação local com administrador, incluindo reinicialização. Os dois primeiros casos retornaram 500 e os dois últimos, 200, nos dois hosts. Edge passou por recarga e aplicação e reversão de CSS via HMR. Firefox em perfil descartável renderizou a página Mailboxes, capturada ainda com o indicador de carregamento. Não houve validação completa de interação no Firefox. O modo convencional com binding remoto de envio ficou fora dos testes.

## PM-02 - Alta - Campos desconhecidos

**Reproduzido na indev.1.** A prévia de uma importação sem envelope correspondeu tanto a SMTP recipient diferente da caixa quanto a SMTP sender ausente. `facts` convertia informação desconhecida em lista vazia e negava o resultado da busca. Uma regra negativa podia mover mensagens legadas por engano.

A avaliação agora distingue desconhecido, ausente, presente vazio e valor conhecido. Somente ausência comprovada satisfaz a ausência. Uma comparação sem valores não satisfaz desigualdade. Uma condição falsa decide Match all e uma verdadeira decide Match any. Sem decisão, a presença de uma condição desconhecida torna a regra inconclusiva. A regra não age, seu stop continua conservador e os efeitos externos pendentes são suprimidos. Há cobertura de importação, metadados legados, cabeçalhos vazios e combinações.

## PM-03 - Alta - Avaliação parcial do corpo

**Reproduzido na indev.1.** Uma mensagem HTML de 1,1 milhão de caracteres continha o termo excluído no fim. A regra negativa marcou a mensagem como lida. A ingestão entregava o snippet ao mecanismo, o SQL manual limitava o texto e a extração truncava a entrada.

O Worker fornece o corpo completo ao Durable Object quando externalizado e dentro de 2 MiB. No processamento manual, apenas regras com condição de corpo exigem a leitura correspondente no R2. A consulta deriva a chave da mensagem selecionada na caixa. Lotes têm até dez itens e os objetos são lidos sequencialmente com range limitado. Falha, excesso ou dado ausente deixam o resultado inconclusivo. A extração de texto permanece aproximada, sem renderizar HTML nem buscar conteúdo externo. A projeção textual pode incluir texto não visível. O limite de comparações distintas é de 16.777.216 unidades de texto por mensagem. Não há garantia de consumo máximo real de CPU na Cloudflare.

Os testes verificam o termo após o snippet, a concordância entre recepção, prévia e aplicação, um corpo acima do teto, falha de leitura e ausência de encaminhamento. O fallback de ingestão após uma configuração corrompida continua preservando o MIME.

## PM-04 - Alta - Orçamento e recibos

**Confirmado no código anterior.** A reserva manual consultava apenas send_attempts. A automática consultava apenas rule_effects. O caminho automático descartava o retorno de sendEmail. Não há evidência de excesso ou perda de recibos em produção.

A mesma função agora soma as duas tabelas antes das reservas na transação da caixa. Permanecem 20 por hora, 100 por dia e o sublimite automático de 50 por dia. A recusa manual confirmada libera sua reserva. As automáticas contam conservadoramente. A instalação continua sujeita ao consumo agregado de outras caixas e aplicações. Não existe um limite global configurado no projeto. Criá-lo exigiria coordenar reservas e liberações entre objetos sem transação comum. O operador deve monitorar o plano real.

A migration incremental `15_rule_receipts` acrescenta provider_id anulável à reserva e ao evento e um índice para localizar o evento por diagnóstico. O registro de aceitação só usa o messageId retornado. Registros antigos permanecem sem recibo. Não há confirmação de entrega final ou reenvio automático. Os testes incluem limites horários e diários, recibo nos dois registros e deduplicação após exclusão e reinício.

## PM-05 - Média - Lotes e concorrência

**Confirmado por inspeção.** Após Preview next, Apply batch usava o início da pasta. A revisão de regras sozinha não estabilizava a seleção. A interface passou a guardar início, próximo cursor e versão de atividade. A seleção explícita carrega a versão entre lotes. Após ler corpos e antes da transação de aplicação, o servidor consulta novamente o papel e confere ciclo de vida, versão e configuração. Uma mudança incompatível retorna conflito. A prévia não escreve histórico e os lotes antigos nunca submetem mensagens ao provedor.

Testes com barreira de leitura no R2 verificam mudanças durante a avaliação. Uma nova chegada entre prévia e aplicação invalida o lote. Alterações externas não relacionadas podem exigir nova prévia. Não há snapshot durável. Após perda de resposta, confira o histórico antes de retomar. Não existe rollback conjunto para lotes anteriores ou operações despachadas antes da revogação.

## PM-06 - Média - Histórico e edição

**Confirmado por inspeção.** Cada atribuição recebia completed mesmo quando uma regra posterior a substituía. O motor agora registra superseded para atribuições anteriores e conclusão para a última de cada estado. O log separa resultados inconclusivos, ignorados, recusados, incertos e aceitos. A prévia é identificada separadamente. O editor protege a troca de pasta com nome pendente, rejeita entradas de lista duplicadas ou inválidas e exibe o recibo em Details quando disponível. Os separadores visuais próprios passaram a hífen. Nenhuma transformação foi aplicada a correspondências, licenças ou dados armazenados.

## Fronteiras e decisões

- Reader consulta pastas e mensagens. Member também organiza. Owner administra pastas, listas, regras, respostas, encaminhamento, histórico e execução manual. O administrador sem papel explícito continua fora da caixa. As verificações de rotas permanecem no Worker. A configuração automática pertence à caixa e deve ser revista quando o proprietário mudar.
- As políticas continuam no operador. Se for necessário delegar, uma configuração administrativa deve apenas restringir o conjunto permitido pelo ambiente. Exigiria papel administrativo, revisão, auditoria, migração sem ampliação de acesso e revalidação antes do envio.
- Entradas permitidas neutralizam o bloqueio da lista. O bloqueio efetivo supera regras locais. A classificação manual posterior continua válida. Nenhuma lista libera imagens ou prova autenticidade. A [documentação de Email Routing](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/) exige topologia MX confiável, primeiro campo Authentication-Results e parser RFC 8601 com identificação do serviço. A instalação real não foi verificada e a aplicação não implementa esse parser. Não se inferem veredictos de campos arbitrários.
- A automação considera também o domínio do envelope remetente e marcadores adicionais de listas e encaminhamentos. Reservas expiram após 90 dias em verificações subsequentes. Intermediários podem modificar o MIME ou remover marcadores. As defesas não eliminam todo ciclo ou falsificação.
- Pastas permanecem planas. A hierarquia requer trocar a unicidade global por unicidade normalizada entre irmãos, definir a raiz, migrar a chave estrangeira com preservação de IDs, substituir pesquisas ambíguas por ID ou caminho, impedir ciclos, tratar exclusão de pais e atualizar seletores e consultas de conversas.
- A criação contextual de regras ficou adiada. O editor atual permite criar e revisar regras antes de salvar. O deslocamento horizontal das configurações permanece reservado à v107. Nada da fila geral, agendamento, Undo Send ou Snooze foi introduzido.

## Validação local e pendências

- `npm test -- --test-concurrency=2` passou com 71 de 71 testes em 363,9 s, sem falhas ou pulos. Foram preservados os 62 anteriores e adicionados nove casos.
- `npm run typecheck`, `npm run build`, `npm ls --all`, `npm audit` e `git diff --check` passaram. O build emitiu avisos sobre anotações do Zod. O npm não reportou vulnerabilidades conhecidas. Não houve troca de dependências.
- Versão e licença conferidas nos dois manifestos. A verificação cobriu 47 arquivos de cliente e 5 de servidor entre JS, CSS e JSON. Os dois legal.txt contêm a AGPL, a Apache 2.0 e o NOTICE, com 52 entradas do cliente e 58 do servidor, 59 distintas. A busca por marcadores de agentes, MCP e Workers AI não encontrou ocorrências. LOCAL_AUTH não apareceu no JavaScript do servidor de produção.
- No Edge, o fluxo incluiu criação de pasta e regra, lista de remetentes, prévia, aplicação e histórico. Inspeção visual do editor em 1280 px no tema claro e 390 px no escuro. O teste de inicialização com Vite é independente da suíte do bundle.
- Com 32 regras de 12 condições repetidas e oito ações, 256 entradas em cada lista e rotação de 2.000 registros, oito mensagens sintéticas pequenas levaram 512 ms na execução focada e 1.005 ms na suíte completa. São tempos locais de ponta a ponta com reaproveitamento de comparações. Não medem o pior caso de condições distintas, o teto de 256 pastas, CPU ou cobrança do provedor.
- Fixtures persistidas da v100 à v106-indev.1 foram atualizadas em armazenamento isolado. O schema administrativo permanece em 1 e as migrations do Wrangler em v1 e v2.
- Antes de consolidar a v105 e a v106, validar Access e revogação, roteamento por alias e BCC, MIME, R2, limites, recusas e recibos do Email Service em ambiente controlado. Conferir a oferta de código correspondente da instalação. Manter as políticas externas desligadas até essa validação. Os testes usaram Workerd, Miniflare e simulações, sem envio real ou deploy.
