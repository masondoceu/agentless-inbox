# Auditoria da Identity Edition · v105-indev.2

## Ponto de partida

Em 12 de dezembro de 2026, o checkout estava em `5a3fddd` (v103), com a v104 e a v105-indev.1 ainda no diretório de trabalho. A exclusão prévia de `agentless-inbox.zip` foi mantida. O registro da indev.1 veio do relatório de entrega, do [changelog](../../CHANGELOG.md), do [guia de administração](../administration.md) e da [auditoria da v104](v104.md). A suíte anterior passou antes das edições, com 42 testes, incluindo Edge e sem pulos.

Permaneciam pendentes a configuração dos serviços reais, a reconciliação externa de envios incertos e a avaliação de carga do registro central. Os diários de navegador sem usuário das versões anteriores continuam fora da recuperação automática. Não há como inferir seu dono com segurança. Esses limites já existiam antes desta auditoria.

## Achados e correções

### ID-01 · Alta · Concorrência em rascunhos compartilhados

Em `workers/durableObject/index.ts`, omitir a revisão retirava a condição de atualização. Um membro com uma cópia antiga podia sobrescrever uma edição posterior. A indev.1 aceitou a atualização sem revisão e devolveu 201 no teste. O envio e o descarte direto também aceitavam omissão. O Worker agora exige a revisão do rascunho existente nessas operações, inclusive quando seu valor é zero. A criação e a repetição do mesmo identificador de escrita continuam possíveis.

O botão Send de `EmailPanel` relia o rascunho e substituía a versão que a pessoa tinha visto. Outra pessoa podia trocar o destinatário entre leitura e clique. O painel agora envia a versão exibida e o servidor responde 409 quando uma edição mais nova existe. As listas e o painel passam a revisão no descarte individual. A primeira correção ainda permitia que a consulta da conversa atualizasse o cache antes do clique. Uma execução completa passou e outra devolveu 202 em vez de 409. Com a resposta da conversa retida até a segunda gravação, a fixture registrou uma chamada ao provedor simulado. O painel agora guarda a primeira revisão de cada rascunho da seleção e bloqueia envio e descarte se o cache mudar. O teste no Edge libera a resposta atrasada, espera o corpo novo aparecer e verifica que o clique não envia e a versão mais nova permanece intacta. A exclusão em massa mantém a semântica própria de atuar sobre a seleção atual.

### ID-02 · Alta · Reativação de remetente por realocação de alias

Na indev.1, `IdentityDO` combinava a flag salva da identidade com os aliases ativos em cada consulta. Remover e recriar o alias na mesma caixa fazia o remetente voltar a ficar ativo sem decisão do Owner. O teste reproduziu a reativação no bundle anterior. Desativação, troca de endereço e remoção agora desligam o remetente associado e retiram sua preferência na mesma transação, com registro de auditoria. O endereço de uma identidade existente fica fixo. O Owner pode criar outra identidade. O envio de um rascunho com identidade registrada também confere o endereço salvo.

A concessão original de um alias continua exclusiva da administração. O envio exige identidade ativa, papel com escrita, domínio configurado e nova conferência antes da chamada ao provedor. Endereços realocados antes da atualização exigem revisão do operador.

### ID-03 · Média · Recibo atribuído a outra tentativa

Em uma caixa compartilhada, repetir uma chave de envio aceita com outro usuário devolvia 202 e o ID anterior. O teste reproduziu o falso sucesso, sem segunda chamada ao provedor. A reserva em `MailboxDO` agora compara ator e identidade antes de devolver o recibo. Um conflito devolve 409. Tentativas sem recibo permanecem incertas, inclusive as antigas que não registram autor. Não há reenvio automático. O cliente precisa continuar gerando chaves únicas por operação.

### ID-04 · Alta · Revogação durante uma leitura

A verificação inicial autorizava a operação inteira. Uma revogação enquanto o R2 preparava a resposta podia deixar passar o resultado anterior. O risco foi identificado no fluxo de `workers/app.ts` e confirmado como cenário de concorrência em fixture com uma barreira entre a leitura e a resposta. A revisão atual bloqueou o resultado com 409. O Worker confere a revisão do usuário ao concluir leituras sensíveis, inclusive exportações. Essa verificação acrescenta uma consulta ao registro central.

Em `workers/routes/inboxes.ts`, o cursor agora inclui usuário e revisão no escopo, e cada grupo de escrita verifica o papel ao ser despachado. O cursor serve para paginação. As permissões continuam vindo do registro. O teste recusa o cursor de outra sessão. Não foi demonstrado vazamento prévio pelo cursor isolado.

### ID-05 · Média · Conta e auditoria

Em `workers/index.ts`, uma gravação sem ETag podia usar a versão mais nova sem que o editor a tivesse visto. A gravação da assinatura primária também ficava fora da auditoria das identidades. O Owner agora informa a versão observada. `IdentityDO` serializa a operação com as mudanças de permissões e de ciclo de vida, valida o papel e registra início e resultado. O teste verifica revisão ausente, assinatura malformada, conflito, correlação com o Worker e ausência do conteúdo no histórico. A importação de aliases legados também passou a gerar eventos.

### ID-06 · Média · Configurações e composição

Em `settings-center.tsx`, um link para uma caixa removida ou sem permissão selecionava outra caixa. O seletor agora pede uma escolha. O teste usa um link indisponível, cancela a saída pelo teclado, aceita trocar de caixa e verifica o nome apresentado. A edição pendente recebe proteção de navegação. O papel Reader vê a conta sem controles de edição inertes. As duas vistas de permissões atualizam os respectivos caches. Os campos de criação usam a largura disponível a 390 px.

Em `app/lib/utils.ts`, comparar apenas texto podia descartar formatação adicionada pelo usuário dentro da assinatura. A troca preserva o bloco alterado e substitui o bloco original intacto. Edge verificou texto, negrito, anexo e identidade escolhida pelo envelope. A saída da rota da caixa limpa a seleção e o compositor compartilhados em memória. Identificadores de caixa são codificados nos caminhos da API e de navegação.

## Fronteiras verificadas

- Revisão estática de `workers/app.ts`, middleware de caixa, rotas Hono, registro de identidade, agregação, atividade, contatos, MIME, anexos, rascunhos e submissão. O JWT de aplicação exige assinatura, emissor, audiência, validade, sujeito e e-mail. A conta é identificada pelo par de emissor e sujeito. A exceção de desenvolvimento ficou fora do JavaScript de produção.
- A administração requer autorização própria. O catálogo administrativo é distinto da correspondência. O teste de autoconcessão verifica ator, usuário, caixa e papel no histórico. Os testes incluem disputas entre administradores e entre revisões de uma concessão, contas pendentes, Owner, Member, Reader e revogação.
- Testes negativos de conteúdo direto, conversa, anexos, CID, original MIME, contatos, sugestões, atividade, busca, caixa unificada e operação agregada. As operações de troca de caixa continuam usando as APIs autorizadas de origem e de destino. Não existe um endpoint privilegiado para copiar mensagens entre caixas.
- A separação de usuários no navegador foi exercitada com mudança de JWT durante composição. A separação lógica por perfil da aplicação não protege arquivos locais de outra pessoa com acesso ao mesmo perfil do sistema operacional.
- Fixtures de v100 a v104 exercitam os scripts históricos sobre SQLite local e objetos R2 de teste. Na v104 houve nova abertura com outro sujeito configurado para bootstrap. O primeiro administrador, o proprietário, a conversa, a assinatura e o estado incerto permaneceram. Também foram exercitadas falhas de importação de aliases e de remoção no R2. Nenhuma migration nova. Permanecem Wrangler v1/v2, registro administrativo 1 e SQLite de caixa 13.

## Dependências e distribuição

A inspeção inicial de 502 entradas no lockfile identificou uma entrada marcada como extra e uma exigência de peer opcional não atendida. O Wrangler 4.171.0 do plugin do Vite exigia `@cloudflare/workers-types ^5.20261201.1`. A raiz oferecia 4.20260702.1. A versão de desenvolvimento agora é a 5.20261208.1 já usada pelo Wrangler 4.173.1 da raiz. A resolução foi conferida primeiro em diretório temporário. O novo lockfile tem 500 entradas de dependências. Só mudaram registros do pacote de tipos, além dos metadados da aplicação.

O projeto combinado passa a AGPL-3.0-only. Os arquivos oficiais foram obtidos da GNU e da Apache Software Foundation. O SHA-256 de `LICENSE` é `0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0` e o de `LICENSES/Apache-2.0.txt` é `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`. O aviso final do antigo LICENSE foi preservado no NOTICE. O commit de origem não contém NOTICE separado. A comparação direta identificou 52 arquivos modificados remanescentes além do texto de licença substituído. Todos receberam aviso. Os 51 arquivos remanescentes com o copyright da Cloudflare o preservam.

O histórico local posterior ao upstream registra dois nomes de autoria e três commits, sob a licença anterior. Nenhum outro termo conflitante apareceu nessa árvore. A análise não comprova a titularidade de contribuições externas ao histórico ou a origem de toda edição local. Antes da distribuição, o responsável deve confirmar que tem os direitos sobre as alterações ainda não consolidadas.

O inventário cobre declarações do lockfile, arquivos instalados e módulos identificados na geração dos artefatos. O build inclui os textos do projeto e os avisos coletados em `legal.txt` para cliente e servidor. O material original continua sob Apache 2.0. Para DOMPurify e unenv-preset foi usada a alternativa Apache. Pacotes de ferramentas como sharp/libvips e bases de dados de compatibilidade exigem análise própria se o operador redistribuir o ambiente de desenvolvimento. Nenhuma incompatibilidade concreta foi identificada para os artefatos examinados. Essa verificação técnica não é uma certificação jurídica nem uma auditoria independente de cada arquivo vendorizado pelos fornecedores.

## Validação local

- A suíte final passou com 51 de 51 testes em 152,9 s, sem falhas, cancelamentos ou pulos. Foram acrescentados nove testes além das ampliações em cenários existentes. A corrida do painel passou também na suíte completa, totalizando quatro verificações com a ordem forçada no bundle final. `git diff --check` passou.
- Typecheck e build de produção passaram. O Rollup descartou anotações de otimização do Zod. A listagem completa das dependências passou após o ajuste dos tipos. O `npm audit` não indicou avisos na árvore final de 500 dependências.
- O inventário gerado contém 52 entradas no cliente e 58 no servidor, com 59 combinações distintas de nome, versão e licença. As duas saídas contêm os textos oficiais e o NOTICE. Uma busca textual nos 50 arquivos JavaScript e CSS de produção e no lockfile não encontrou os identificadores operacionais verificados de agentes, MCP, Workers AI ou autenticação local. A busca por identificadores não prova ausência de qualquer comportamento indesejado.
- Edge 158 em 1280 × 820 e 390 × 844, temas claro e escuro. A revisão visual usou as telas do próprio Agentless Inbox. Nenhum perfil pessoal de Thunderbird ou Outlook foi aberto. A troca de caixa com edição pendente, a navegação por teclado e os controles do Reader têm cobertura dedicada.
- A primeira versão do teste de teclado aguardou o fim da tecla antes de dispensar o diálogo bloqueante e excedeu o tempo limite. O teste agora trata a confirmação enquanto a ação está em andamento. A corrida de envio com resposta de conversa retida falhou antes da proteção da revisão no painel e passou em três execuções isoladas consecutivas após a correção.
- JWTs assinados localmente, Workerd/Miniflare, SQLite e R2 descartáveis, entrega de entrada simulada e respostas controladas do provedor. Nenhuma autenticação, regra de roteamento, aceitação de envio ou entrega externa real foi validada. Nenhum deploy foi feito.

## Antes de um experimento remoto

- Preparar o [código correspondente completo](../licensing.md), configurar `SOURCE_URL` e testar o download com conta comum. Este checkout ainda não está consolidado. Um arquivo gerado apenas a partir de HEAD omitiria inclusive a implementação de identidade. O teste usa um endereço fictício e não publica arquivos.
- Usar uma instalação isolada. Conferir Access, audiência, emissor, bootstrap explícito, papéis, concessões, revogação e remoção recuperável. Confirmar domínios, regras do Email Routing e autorização real do Email Service com destinatários controlados.
- Validar interrupções prolongadas, carga do registro, políticas externas e restauração de backups. Uma revogação não desfaz leituras concluídas ou envios aceitos. Alterações simultâneas das mesmas configurações de alias e identidade ainda dependem da ordem de gravação. O histórico de auditoria não representa uma transação distribuída com o R2.
