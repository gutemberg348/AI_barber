# Painel Luna Studio

O painel acompanha o backend Node.js em **`/painel`**. Endereço padrão no computador que executa o projeto: **http://localhost:3000/painel**, usando a porta definida em `PORT`. Não precisa instalar ou compilar outro frontend.

## Entrar e usar

1. Reinicie o Node com `npm start`. No Docker, reconstrua a imagem para incluir `public/`.
2. Abra `/painel` e entre com e-mail e senha do `.env`: `ADMIN_EMAIL` e `ADMIN_PASSWORD`. Padrão solicitado: `admin@admin` / `admin`. Para mudar o acesso, altere esses campos e recrie o container com `docker compose -p luna-ia -f compose.yaml up -d --build luna`. `ADMIN_API_TOKEN` continua separado para a API.
3. Em **WhatsApp**, clique em **Gerar QR Code**. No celular da barbearia, abra WhatsApp → Aparelhos conectados → Conectar um aparelho. Escaneie o QR em outra tela. A conexão e o QR são atualizados automaticamente; códigos expirados são ocultados.
4. Em **Visão geral** ou **Configurações**, pause ou ative a Luna. Pausar interrompe novos envios automáticos; respostas já preparadas podem ser enviadas na retomada. Uma operação já enviada ao site pode terminar. Reservas existentes são preservadas.
5. Em **Ensinamentos**, adicione título, categoria e orientação. É possível editar, excluir, pesquisar e ativar/desativar cada item. Somente ensinamentos ativos entram nas próximas chamadas da IA, sem reinício. Uma resposta já em processamento pode usar orientações anteriores.

Se a conexão cair, aguarde a reconexão. Se o painel continuar sem QR, abra **WhatsApp → Redefinir vínculo e gerar QR** e confirme. Essa ação limpa somente as credenciais locais do WhatsApp e inicia outra tentativa de pareamento. Se o aparelho antigo ainda aparecer no celular, você pode removê-lo em **Aparelhos conectados**. O evento `whatsapp_closed` nos logs do serviço traz o código de desconexão para diagnóstico.

Se aparecer o código 405 ou 500, aguarde a reconexão. O bot reaproveita as credenciais do volume e consulta a versão do WhatsApp Web na recuperação. A última versão com conexão confirmada também fica salva entre reinícios. Se houver várias falhas seguidas com um vínculo salvo, o bot passa a tentar uma vez por minuto. Se o WhatsApp revogar o vínculo (401), escaneie um novo QR. Para acompanhar na VPS, execute na pasta do projeto:

```sh
docker compose -p luna-ia -f compose.yaml logs --since=30m --timestamps -f luna
```

Em `whatsapp_connecting`, confira `webVersion` e `savedLogin`. O evento `whatsapp_qr_received` indica que o WhatsApp emitiu o código. Ao abrir a aba WhatsApp no painel, `whatsapp_qr_rendered` indica que a API preparou a imagem. Uma sessão válida pode ir diretamente para `whatsapp_connected`. Se aparecer `whatsapp_version_lookup_failed`, confira se o container consegue acessar `https://web.whatsapp.com/sw.js`. Ctrl+C encerra a visualização dos logs.

Na primeira tela, **Seu atendimento**, o interruptor liga/desliga a Luna. Em **Pausa programada**, escolha uma hora e se deve repetir só na próxima ocorrência ou todos os dias. O cálculo usa o fuso da barbearia mostrado na tela. Se a hora já passou, vale a próxima ocorrência. A programação fica no banco e funciona com o painel fechado; ao reiniciar o servidor, uma pausa vencida é aplicada. A pausa não religa a Luna sozinha: use o interruptor. Cancelar a programação não altera o estado atual. Operações já enviadas ao site podem terminar. O painel usa Inter hospedada no próprio servidor, sem buscar fontes externas no navegador.

Os ensinamentos ficam no SQLite criptografado do projeto. Limites: 30 itens, 1.500 caracteres por orientação e 18.000 no total. Duas abas não podem sobrescrever silenciosamente alterações: um conflito exige conferir a lista atualizada antes de salvar novamente. Os ensinamentos complementam o atendimento; catálogo, preços, vagas e reservas continuam vindo do site. As regras de confirmação do backend continuam obrigatórias.

As contagens são reais: conversas no período de memória configurado, pedidos preparados esperando confirmação e ensinamentos ativos. Não são métricas de vendas. “Configurada” indica presença de credenciais; **Verificar integração** consulta o catálogo, sem criar reservas. A prontidão combina conexão e configuração, não testa a disponibilidade externa de todos os serviços.

## Acessar online e no celular

Na VPS com Nginx existente, o Docker publica a Luna em **127.0.0.1:3308**. O Nginx encaminha **https://ia.goodstyler.com/painel** para essa porta. Siga [DEPLOY_VPS.md](DEPLOY_VPS.md) para preparar o `.env`, subir o container e executar o configurador de domínio/SSL. O Caddy é opcional e não inicia por padrão.

O painel precisa chegar ao **mesmo servidor Node que mantém o WhatsApp conectado**. Enviar apenas HTML para a hospedagem PHP não conecta o painel ao bot.

Na VPS/hospedagem, mantenha o Node em execução e configure um domínio com **HTTPS** e proxy reverso para a porta interna do backend. Abra `https://SEU-DOMINIO/painel`. Use `NODE_ENV=production`; os cookies de produção exigem HTTPS. O proxy deve encaminhar caminhos e cookies ao Node. O domínio não precisa expor tokens ou a chave da OpenAI.

Exemplo de trecho Nginx dentro do servidor HTTPS existente, com Node no mesmo host:

```nginx
location / {
    proxy_pass http://127.0.0.1:3308;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Se o proxy estiver em outro container, ajuste o destino para o serviço Node da rede interna. Não há implantação automática ou domínio criado por esta atualização. O QR só existe quando o WhatsApp solicitar pareamento; uma sessão vinculada normalmente reconecta sem QR.

Para testar na rede local, configure `HOST` para a interface de rede apropriada e use o IP desse computador no celular. `localhost` no celular aponta para o próprio celular. Prefira HTTPS para acesso remoto. Para ler o QR com o mesmo celular do WhatsApp, abra o painel em outra tela.

## Acesso e endpoints

Login: `POST /api/v1/panel/session` com JSON `{"email":"admin@admin","password":"admin"}`, usando os valores configurados em `ADMIN_EMAIL` e `ADMIN_PASSWORD`. O login aceita até 8 tentativas por minuto e cria sessão de 8 horas em cookie HttpOnly e SameSite=Strict. A aplicação não grava senha em localStorage, URL ou arquivos públicos. Sair invalida a sessão; reiniciar o Node invalida todas as sessões do painel. A API continua aceitando Bearer para integrações existentes, inclusive o login legado com `ADMIN_API_TOKEN`.

| Método | Caminho | Uso |
| --- | --- | --- |
| DELETE | `/api/v1/panel/session` | Sair |
| GET | `/api/v1/panel/overview` | Estado e contagens sem dados de clientes |
| GET | `/api/v1/panel/teachings` | Lista, revisão e data de atualização |
| PUT | `/api/v1/panel/teachings` | Salvar `{revision, lessons}`; conflito retorna 409 |

Somente login e assets são públicos. Dados, QR e controles exigem sessão ou Bearer. Mutações com cookie exigem `X-Luna-Panel: 1`, enviado pelo frontend. Sem CORS aberto para sites externos. QR não é armazenado no navegador e é ocultado ao sair, expirar, perder conexão ou trocar de tela.

## Prévia isolada para desenvolvimento

`node scripts/preview-panel.js` abre **http://127.0.0.1:3467/painel** com banco em memória, sem clientes, IA ou WhatsApp reais. Login: `admin@admin` / `admin`. O QR dela é ilustrativo e não conecta ao WhatsApp. Não publique essa prévia. Use `npm start` para o painel real.

## Orientações por etapa

Em **Configurações → Atendimento por etapa**, abra Saudação, Serviços e profissionais, Dia e horário, Entendimento de áudio, Resumo e confirmação ou Dúvidas e retomada. Cada etapa já tem uma orientação inicial. Edite o texto e toque em **Salvar etapa** para aplicá-lo às próximas respostas, inclusive em conversas em andamento. Outra pessoa pode editar uma etapa diferente ao mesmo tempo.

A aba **Ensinamentos** continua disponível para informações próprias da barbearia, como referências para chegar. O site fornece os preços e vagas. O servidor monta a grade, o resumo da reserva e a solicitação de aceite.
