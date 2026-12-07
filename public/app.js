const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const pages = { overview: 'Visão geral', connection: 'WhatsApp', contacts: 'Conversas', teachings: 'Ensinamentos', settings: 'Configurações' };
const categories = { atendimento: 'Atendimento', informacoes: 'Informações', regras: 'Regras' };
const stateNames = { connected: 'Conectado', qr: 'Aguardando leitura', connecting: 'Conectando', reconnecting: 'Reconectando', disconnected: 'Desconectado', logged_out: 'Sem vínculo', error: 'Atenção na conexão' };
let authenticated = false, overview = null, teachings = { revision: 0, lessons: [] }, editingId = null;
let pollTimer, toastTimer, qrExpiry = 0, fetching = false, mutating = false, fresh = false, sessionEpoch = 0;
let currentPage = 'overview';
let stagesLoaded = false, stagesRequest = null;
let scheduleDirty = false;
let contacts = [], contactsFresh = false, contactsLoading = false, contactSaving = false;
let contactsGeneration = 0;

function toast(message, error = false) {
  clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').classList.toggle('error', error); $('#toast').hidden = false;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 4800);
}
function resetQr() { qrExpiry = 0; $('#qr-image').hidden = true; $('#qr-image').removeAttribute('src'); $('#qr-placeholder').hidden = false; }
function showLogin() {
  stagesLoaded = false; stagesRequest = null; $('#stage-list').replaceChildren();
  scheduleDirty = false;
  authenticated = false; sessionEpoch++; fresh = false; overview = null; clearTimeout(pollTimer); resetQr();
  teachings = { revision: 0, lessons: [] }; $('#lesson-list').replaceChildren();
  contactsGeneration++; contacts = []; contactsFresh = false; $('#contact-list').replaceChildren(); $('#contact-form').reset(); $('#contact-search').value = ''; $('#contact-filter').value = 'all';
  $$('dialog[open]').forEach(dialog => dialog.close());
  $('#workspace').hidden = true; $('#login-screen').hidden = false; $('#login-password').value = '';
}
async function api(path, options = {}) {
  const { key, ...rest } = options;
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`/api/v1/${path}`, { ...rest, signal: controller.signal, credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Luna-Panel': '1', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    });
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 401 && authenticated) { showLogin(); toast('Sua sessão terminou. Entre novamente.'); }
      const messages = { 401: 'E-mail ou senha inválidos. Confira e tente novamente.', 409: 'Os ensinamentos mudaram em outra sessão. A lista foi atualizada; confira antes de salvar novamente.', 429: 'Muitas tentativas. Aguarde um minuto e tente novamente.', 400: 'Confira os campos. Use até 30 ensinamentos e 18.000 caracteres no total.' };
      const contactErrors = { numero_invalido: 'Informe um número brasileiro válido com DDD.', contato_invalido: 'Confira o nome e o estado do interruptor.' };
      const message = data.error === 'etapa_invalida' ? 'Use entre 1 e 700 caracteres na orientação.' : contactErrors[data.error] ?? messages[response.status];
      throw Object.assign(new Error(message ?? 'Não foi possível concluir. Tente novamente em instantes.'), { status: response.status, code: data.error, stage: data.stage });
    }
    return data;
  } catch (error) {
    if (!error.status) throw new Error('Não foi possível conectar ao painel. Confira sua conexão.');
    throw error;
  } finally { clearTimeout(timer); }
}
function badge(id, label, good, warn = false) {
  const element = $(id); element.textContent = label; element.className = `badge${good ? ' good' : warn ? ' warn' : ''}`;
}
function renderStatus() {
  if (!overview) return;
  const s = overview.status;
  $$('[data-shop]').forEach(element => { element.textContent = overview.barbershop; });
  $('#shop-avatar').textContent = overview.barbershop.split(' ').filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  $('#owner-avatar').textContent = overview.owner.slice(0, 1).toUpperCase();
  $('#today-label').textContent = new Intl.DateTimeFormat('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: overview.timezone }).format(new Date(overview.serverTime)).toUpperCase();
  $('#count-conversations').textContent = overview.counts.conversations;
  $('#count-waiting').textContent = overview.counts.waiting;
  $('#count-teachings').textContent = overview.counts.teachings;
  $('#conversation-window').textContent = `Conversas nas últimas ${overview.historyHours} horas`;
  $('#control-badge').textContent = !fresh ? 'Sem atualização' : s.botEnabled ? 'Ligado' : 'Desligado';
  $('#control-badge').classList.toggle('is-on', fresh && s.botEnabled);
  $('.bot-console').classList.toggle('is-off', !s.botEnabled);
  $('#control-title').textContent = s.botEnabled ? 'Desligar Agente IA BARBER' : 'Ligar Agente IA BARBER';
  $('#control-description').textContent = !fresh ? 'Aguardando atualização do servidor.' : !s.botEnabled ? 'As respostas automáticas estão pausadas. Ligue quando quiser.' : !s.connected ? 'Atendimento ativado. Conecte o WhatsApp para começar.' : !s.openaiConfigured || !s.barbershopConfigured ? 'Atendimento ativado. Confira as integrações para começar.' : 'Respondendo seus clientes automaticamente.';
  const connection = $('#control-connection'); connection.replaceChildren(node('span', `tiny-dot${s.connected ? ' connected' : ''}`), document.createTextNode(fresh ? `WhatsApp ${s.connected ? 'conectado' : 'desconectado'}` : 'Aguardando conexão'));
  $$('[data-toggle-bot]').forEach(button => { button.disabled = mutating || !fresh; button.setAttribute('aria-checked', String(s.botEnabled)); button.setAttribute('aria-label', s.botEnabled ? 'Desligar Agente IA BARBER' : 'Ligar Agente IA BARBER'); });
  renderSchedule();
  badge('#overview-wa', fresh ? stateNames[s.state] ?? 'Verificando' : 'Sem atualização', fresh && s.connected, fresh && !s.connected);
  badge('#overview-ai', s.openaiConfigured ? 'Configurada' : 'Configurar', s.openaiConfigured, !s.openaiConfigured);
  badge('#overview-site', s.barbershopConfigured ? 'Configurada' : 'Configurar', s.barbershopConfigured, !s.barbershopConfigured);
  badge('#connection-badge', fresh ? stateNames[s.state] ?? 'Verificando' : 'Sem atualização', fresh && s.connected, !s.connected);
  $('#nav-connection-dot').classList.toggle('connected', fresh && s.connected);
  $('#uncertain-banner').hidden = !overview.counts.uncertain;
  $('#uncertain-banner').textContent = `${overview.counts.uncertain} pedido(s) aguardando resultado do site. O Agente IA BARBER preserva esses pedidos e permite ao cliente conferir respondendo CONFIRMAR.`;
  $('#setting-owner').textContent = overview.owner; $('#setting-timezone').textContent = overview.timezone; $('#setting-model').textContent = overview.model;
  $('#site-link').href = overview.siteUrl;
  $('#connect-button').disabled = mutating || !fresh || s.connected || ['connecting', 'qr', 'reconnecting'].includes(s.state);
  $('#connect-button span').textContent = s.connected ? 'WhatsApp conectado' : s.state === 'qr' ? 'Aguardando leitura' : ['connecting', 'reconnecting'].includes(s.state) ? 'Conectando...' : 'Gerar QR Code';
  $('#disconnect-button').disabled = mutating || !fresh || ['disconnected', 'logged_out'].includes(s.state);
  $('#unlink-button').disabled = mutating || !fresh;
  $('#unlink-button').textContent = s.connected ? 'Trocar número' : 'Redefinir vínculo e gerar QR';
  $('#qr-title').textContent = !fresh ? 'Conexão com painel perdida' : s.connected ? 'Tudo conectado!' : ['connecting', 'reconnecting'].includes(s.state) ? 'Conectando ao WhatsApp...' : s.state === 'error' ? 'Vamos tentar novamente?' : s.state === 'qr' ? 'Preparando seu QR Code...' : 'Vamos conectar?';
  $('#qr-description').textContent = !fresh ? 'O QR foi ocultado. Aguarde a reconexão ao painel.' : s.connected ? 'O WhatsApp está vinculado. Você pode controlar a Luna pela visão geral.' : s.state === 'error' ? 'Verifique os aparelhos conectados no WhatsApp e tente conectar novamente.' : ['connecting', 'reconnecting', 'qr'].includes(s.state) ? 'O QR aparecerá assim que estiver disponível.' : 'Gere o QR Code para vincular o WhatsApp da barbearia.';
  if (fresh && s.state === 'error') {
    const reasons = {
      500: 'O WhatsApp indicou falha de sessão. Use “Redefinir vínculo e gerar QR” para parear de novo.',
      411: 'O vínculo é incompatível. Use “Redefinir vínculo e gerar QR” e escaneie pelo celular.',
      440: 'Outra conexão assumiu esta sessão. Encerre a outra instância antes de reconectar.',
      403: 'O WhatsApp recusou a conexão. Confira a situação da conta no celular.',
    };
    $('#qr-description').textContent = reasons[s.lastDisconnectCode] ?? 'Tente conectar novamente. Se o vínculo estiver travado, use “Redefinir vínculo e gerar QR”.';
  }
  if (!fresh || s.connected || !s.qrAvailable) resetQr();
  if (!qrExpiry) $('#qr-expiry').textContent = s.connected ? 'Conexão confirmada pelo WhatsApp.' : 'O QR Code aparece aqui e se atualiza automaticamente.';
}
function renderSchedule() {
  const schedule = overview.schedule ?? { enabled: false, time: '19:00', repeat: 'once' };
  if (!scheduleDirty) { $('#pause-time').value = schedule.time; $('#pause-repeat').value = schedule.repeat; }
  $('#save-pause').disabled = mutating || !fresh;
  $('#save-pause').textContent = schedule.enabled ? 'Salvar horário' : 'Programar pausa';
  $('#cancel-pause').hidden = !schedule.enabled; $('#cancel-pause').disabled = mutating || !fresh;
  badge('#schedule-badge', schedule.enabled ? 'Programada' : 'Opcional', schedule.enabled);
  const dateLabel = value => new Intl.DateTimeFormat('pt-BR', { timeZone: overview.timezone, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
  $('#schedule-summary').textContent = schedule.enabled && schedule.nextPauseAt
    ? `Próxima pausa: ${dateLabel(schedule.nextPauseAt)}.${schedule.repeat === 'daily' ? ' Repete todos os dias. Você religa pelo interruptor.' : ' Depois, você religa pelo interruptor.'}`
    : schedule.lastPausedAt ? `Última pausa automática: ${dateLabel(schedule.lastPausedAt)}. Você pode ligar novamente pelo interruptor.` : 'Nenhuma pausa programada. Você controla pelo interruptor.';
  $('#schedule-timezone').textContent = `Horário da barbearia · ${overview.timezone}`;
}
async function refresh() {
  if (!authenticated || fetching) return;
  clearTimeout(pollTimer); fetching = true; const epoch = sessionEpoch;
  try {
    const data = await api('panel/overview');
    if (!authenticated || epoch !== sessionEpoch) return;
    overview = data; fresh = true; $('#offline-banner').hidden = true;
    $('#live-indicator').textContent = 'Atualizado agora'; $('#live-indicator').className = 'live-indicator fresh'; renderStatus();
    if (currentPage === 'contacts' && !document.hidden) await loadContacts();
    if (currentPage === 'connection' && data.status.qrAvailable && !data.status.connected && !document.hidden) {
      try {
        const qr = await api('whatsapp/qrcode');
        const remaining = Date.parse(qr.expiresAt) - Date.parse(data.serverTime);
        if (authenticated && !document.hidden && epoch === sessionEpoch && currentPage === 'connection' && remaining > 0 && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qr.qrDataUrl)) {
          $('#qr-image').src = qr.qrDataUrl; $('#qr-image').hidden = false; $('#qr-placeholder').hidden = true; qrExpiry = Date.now() + remaining;
        }
      } catch { resetQr(); }
    }
  } catch (error) {
    if (authenticated) { fresh = false; resetQr(); $('#offline-banner').hidden = false; $('#live-indicator').textContent = 'Sem atualização'; $('#live-indicator').className = 'live-indicator stale'; renderStatus(); }
  } finally {
    fetching = false;
    if (authenticated && !document.hidden) pollTimer = setTimeout(refresh, 5000);
  }
}
function navigate() {
  currentPage = Object.hasOwn(pages, location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
  $$('[data-page]').forEach(section => { section.hidden = section.dataset.page !== currentPage; });
  $$('[data-nav]').forEach(link => { const active = link.dataset.nav === currentPage; link.classList.toggle('active', active); if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
  $('#page-label').textContent = pages[currentPage]; document.title = `${pages[currentPage]} · Luna Studio`;
  if (currentPage !== 'connection') resetQr();
  if (authenticated) { void refresh(); if (currentPage === 'teachings') void loadTeachings().catch(error => toast(error.message, true)); }
  if (authenticated && currentPage === 'settings') void loadStages();
  window.scrollTo({ top: 0 });
}
function node(tag, className, text) { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element; }
function stageEditor(stage) {
  const section = node('details', 'stage-editor');
  const heading = node('summary', '', stage.label);
  const form = node('form');
  const label = node('label', '', 'Orientação para o agente');
  const field = node('textarea');
  field.id = 'stage-' + stage.id; label.htmlFor = field.id;
  field.required = true; field.maxLength = 700; field.rows = 4; field.value = stage.content;
  const save = node('button', 'button primary', 'Salvar etapa');
  const feedback = node('p', 'stage-feedback'); feedback.setAttribute('role', 'status');
  form.append(label, field, feedback, save); section.append(heading, form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!field.value.trim()) { feedback.textContent = 'Escreva uma orientação antes de salvar.'; return; }
    save.disabled = true; field.readOnly = true;
    try {
      const saved = await api('panel/stages/' + stage.id, { method: 'PUT', body: JSON.stringify({ content: field.value.trim(), revision: stage.revision }) });
      stage.revision = saved.revision; field.value = saved.content; feedback.textContent = 'Salvo. Vale nas próximas conversas e nas que já estão em andamento.';
      save.textContent = 'Salvar etapa';
    } catch (error) {
      if (error.code === 'etapa_alterada' && error.stage) {
        stage.revision = error.stage.revision;
        feedback.textContent = 'Outra sessão salvou esta orientação: “' + error.stage.content + '”. Confira seu texto antes de substituir.';
        save.textContent = 'Salvar minha versão';
      } else feedback.textContent = error.message;
    } finally { save.disabled = false; field.readOnly = false; }
  });
  return section;
}
async function loadStages() {
  if (stagesLoaded || stagesRequest === sessionEpoch) return;
  const epoch = sessionEpoch; stagesRequest = epoch;
  $('#stage-retry').hidden = true; $('#stage-status').textContent = 'Carregando orientações…';
  try {
    const { stages } = await api('panel/stages');
    if (epoch !== sessionEpoch) return;
    $('#stage-list').replaceChildren(...stages.map(stageEditor)); stagesLoaded = true;
    $('#stage-status').textContent = '';
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    $('#stage-status').textContent = error.message; $('#stage-retry').hidden = false;
  } finally { if (epoch === sessionEpoch) stagesRequest = null; }
}
$('#stage-retry').addEventListener('click', loadStages);
function formatPhone(value) { return value.replace(/^(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3'); }
function renderContacts() {
  const query = $('#contact-search').value.trim().toLocaleLowerCase('pt-BR'); const digits = query.replace(/\D/g, ''); const filter = $('#contact-filter').value;
  const filtered = contacts.filter(item => (filter === 'all' || (filter === 'enabled') === item.enabled)
    && (!query || item.name.toLocaleLowerCase('pt-BR').includes(query) || (digits && (`55${item.phone}`).includes(digits))));
  $('#contacts-paused-count').textContent = `${contacts.filter(item => !item.enabled).length} com IA pausada`;
  $('#contact-count').textContent = `${filtered.length} de ${contacts.length} conversa(s)`;
  $('#contact-empty').hidden = !contactsFresh || filtered.length > 0;
  $('#save-contact').disabled = contactSaving || !authenticated;
  $('#reload-contacts').disabled = contactsLoading || contactSaving;
  const focused = document.activeElement?.dataset.contactPhone;
  const list = $('#contact-list'); list.replaceChildren();
  for (const item of filtered) {
    const card = node('article', `contact-row${item.enabled ? '' : ' manual'}`); const info = node('div', 'contact-info');
    info.append(node('strong', '', item.name || formatPhone(item.phone)));
    if (item.name) info.append(node('span', 'contact-number', formatPhone(item.phone)));
    info.append(node('small', '', item.enabled ? 'IA habilitada' : 'Atendimento manual · IA pausada'));
    const control = node('div', 'contact-control'); const toggle = node('button', 'switch'); toggle.type = 'button';
    toggle.dataset.contactPhone = item.phone; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(item.enabled));
    toggle.setAttribute('aria-label', `${item.enabled ? 'Pausar' : 'Retomar'} IA para ${item.name || formatPhone(item.phone)}`);
    toggle.disabled = contactSaving || !contactsFresh; toggle.append(node('span'));
    toggle.addEventListener('click', () => void updateContact(item.phone, { enabled: !item.enabled }));
    control.append(node('span', '', item.enabled ? 'Ligada' : 'Pausada'), toggle); card.append(info, control); list.append(card);
    if (focused === item.phone) toggle.focus({ preventScroll: true });
  }
}
async function loadContacts() {
  if (!authenticated || contactsLoading || contactSaving) return;
  contactsLoading = true; const epoch = sessionEpoch; const generation = contactsGeneration;
  try {
    const result = await api('panel/contacts');
    if (!authenticated || epoch !== sessionEpoch || generation !== contactsGeneration) return;
    contacts = result.contacts; contactsFresh = true; $('#contacts-error').hidden = true;
  } catch (error) {
    if (authenticated && epoch === sessionEpoch && generation === contactsGeneration) { contactsFresh = false; $('#contacts-error').textContent = error.message; $('#contacts-error').hidden = false; }
  } finally {
    contactsLoading = false;
    if (authenticated && epoch === sessionEpoch) { renderContacts(); if (generation !== contactsGeneration) void loadContacts(); }
  }
}
async function updateContact(phone, data, fromForm = false) {
  if (!authenticated || contactSaving) return;
  contactSaving = true; contactsGeneration++; const epoch = sessionEpoch; renderContacts(); $('#contact-error').hidden = true;
  try {
    const result = await api(`panel/contacts/${encodeURIComponent(phone)}`, { method: 'PUT', body: JSON.stringify(data) });
    if (!authenticated || epoch !== sessionEpoch) return;
    contacts = [result, ...contacts.filter(item => item.phone !== result.phone)];
    if (fromForm) $('#contact-form').reset();
    toast(result.enabled ? 'IA retomada para este número.' : 'IA pausada. Você pode atender pelo WhatsApp.');
  } catch (error) {
    if (authenticated && epoch === sessionEpoch) {
      if (fromForm) { $('#contact-error').textContent = error.message; $('#contact-error').hidden = false; }
      else toast(error.message, true);
    }
  } finally { contactSaving = false; if (authenticated && epoch === sessionEpoch) { await loadContacts(); renderContacts(); } }
}
function renderTeachings() {
  const query = $('#lesson-search').value.toLocaleLowerCase('pt-BR'); const category = $('#lesson-filter').value;
  const filtered = teachings.lessons.filter(item => (category === 'all' || item.category === category) && `${item.title} ${item.content}`.toLocaleLowerCase('pt-BR').includes(query));
  $('#lesson-count').textContent = `${teachings.lessons.length} ensinamento${teachings.lessons.length === 1 ? '' : 's'} · ${teachings.lessons.filter(item => item.enabled).length} ativo(s)`;
  $('#saved-label').textContent = teachings.updatedAt ? `Salvo ${new Date(teachings.updatedAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : '';
  $('#lesson-empty').hidden = teachings.lessons.length !== 0; $('#no-results').hidden = !teachings.lessons.length || filtered.length !== 0;
  const list = $('#lesson-list'); list.replaceChildren();
  for (const item of filtered) {
    const card = node('article', `lesson-card${item.enabled ? '' : ' disabled'}`); const top = node('div', 'lesson-top');
    top.append(node('span', 'category-pill', categories[item.category]));
    const toggle = node('button', 'switch'); toggle.type = 'button'; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(item.enabled)); toggle.setAttribute('aria-label', `Ativar ensinamento: ${item.title}`); toggle.append(node('span')); toggle.disabled = mutating;
    toggle.addEventListener('click', () => void changeLessons(teachings.lessons.map(lesson => lesson.id === item.id ? { ...lesson, enabled: !lesson.enabled } : lesson), item.enabled ? 'Ensinamento desativado.' : 'Ensinamento ativado.').catch(error => toast(error.message, true)));
    top.append(toggle); card.append(top, node('h3', '', item.title), node('p', '', item.content));
    const actions = node('div', 'lesson-actions'); const edit = node('button', '', 'Editar ensinamento ↗'); edit.type = 'button'; edit.addEventListener('click', () => openLesson(item));
    const remove = node('button', '', 'Excluir'); remove.type = 'button'; remove.disabled = mutating;
    remove.addEventListener('click', async () => { if (await confirmAction('Excluir ensinamento?', `“${item.title}” deixará de fazer parte das orientações da Luna.`, 'Excluir')) await changeLessons(teachings.lessons.filter(lesson => lesson.id !== item.id), 'Ensinamento excluído.').catch(error => toast(error.message, true)); });
    actions.append(edit, remove); card.append(actions); list.append(card);
  }
}
async function loadTeachings() { const epoch = sessionEpoch; const result = await api('panel/teachings'); if (authenticated && epoch === sessionEpoch) { teachings = result; renderTeachings(); } }
async function changeLessons(lessons, message) {
  if (mutating || !authenticated) throw new Error('Aguarde a operação atual terminar.');
  mutating = true; renderStatus(); renderTeachings();
  try { teachings = await api('panel/teachings', { method: 'PUT', body: JSON.stringify({ revision: teachings.revision, lessons }) }); renderTeachings(); toast(message); void refresh(); }
  catch (error) { if (error.status === 409) await loadTeachings(); throw error; }
  finally { mutating = false; renderStatus(); renderTeachings(); }
}
function openLesson(item = null) {
  if (mutating) return;
  editingId = item?.id ?? null; $('#lesson-dialog-title').textContent = editingId ? 'Editar ensinamento' : 'Novo ensinamento';
  $('#lesson-title').value = item?.title ?? ''; $('#lesson-category').value = item?.category ?? 'atendimento'; $('#lesson-content').value = item?.content ?? ''; $('#lesson-enabled').checked = item?.enabled ?? true;
  $('#lesson-content').placeholder = 'Escreva uma orientação clara, como se estivesse ensinando alguém da sua equipe.';
  $('#lesson-error').hidden = true; updateCounter(); $('#lesson-dialog').showModal();
}
function updateCounter() { $('#content-count').textContent = `${$('#lesson-content').value.length} / 1500`; }
function newLessonId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // getRandomValues também funciona na prévia por IP local sem HTTPS.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const value = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
function confirmAction(title, description, label) {
  $('#confirm-title').textContent = title; $('#confirm-description').textContent = description; $('#confirm-action').textContent = label;
  const dialog = $('#confirm-dialog'); dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}
async function mutate(action, success) {
  if (mutating || !fresh) return;
  mutating = true; renderStatus();
  try {
    const result = await action();
    if (overview && typeof result?.botEnabled === 'boolean') overview.status = result;
    if (overview && result?.schedule) { overview.schedule = result.schedule; overview.status = result.status; }
    toast(success); await refresh();
  }
  catch (error) { toast(error.message, true); }
  finally { mutating = false; renderStatus(); }
}
async function logout() {
  try { await api('panel/session', { method: 'DELETE' }); showLogin(); $('#login-email').focus(); }
  catch (error) { toast(error.message, true); }
}
async function enter() {
  authenticated = true; sessionEpoch++; $('#login-screen').hidden = true; $('#workspace').hidden = false;
  navigate(); await loadTeachings().catch(error => toast(error.message, true));
}
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#login-error').hidden = true; $('#login-button').disabled = true;
  const email = $('#login-email').value.trim(); const password = $('#login-password').value; $('#login-password').value = '';
  try { await api('panel/session', { method: 'POST', body: JSON.stringify({ email, password }) }); await enter(); }
  catch (error) { $('#login-error').textContent = error.message; $('#login-error').hidden = false; }
  finally { $('#login-button').disabled = false; }
});
$('#contact-search').addEventListener('input', renderContacts);
$('#contact-filter').addEventListener('change', renderContacts);
$('#reload-contacts').addEventListener('click', () => void loadContacts());
$('#contact-form').addEventListener('submit', event => {
  event.preventDefault(); const name = $('#contact-name').value.trim();
  void updateContact($('#contact-phone').value.trim(), { enabled: false, ...(name ? { name } : {}) }, true);
});
$$('[data-toggle-bot]').forEach(button => button.addEventListener('click', () => void mutate(() => api('bot', { method: 'PUT', body: JSON.stringify({ enabled: !overview.status.botEnabled }) }), overview.status.botEnabled ? 'Agente IA BARBER desligado.' : 'Agente IA BARBER ligado.')));
$('#pause-time').addEventListener('input', () => { scheduleDirty = true; });
$('#pause-repeat').addEventListener('change', () => { scheduleDirty = true; });
$('#pause-form').addEventListener('submit', async event => {
  event.preventDefault(); if (mutating || !fresh) return;
  $('#pause-error').hidden = true; mutating = true; renderStatus();
  try {
    const result = await api('bot/schedule', { method: 'PUT', body: JSON.stringify({ enabled: true, time: $('#pause-time').value, repeat: $('#pause-repeat').value }) });
    overview.schedule = result.schedule; overview.status = result.status; scheduleDirty = false;
    toast('Pausa programada. Funciona mesmo com o painel fechado.');
  } catch (error) { $('#pause-error').textContent = error.status === 400 ? 'Escolha um horário válido para a pausa.' : error.message; $('#pause-error').hidden = false; }
  finally { mutating = false; renderStatus(); }
});
$('#cancel-pause').addEventListener('click', () => void mutate(async () => {
  const result = await api('bot/schedule', { method: 'PUT', body: JSON.stringify({ enabled: false, time: overview.schedule.time, repeat: overview.schedule.repeat }) });
  scheduleDirty = false; return result;
}, 'Pausa programada cancelada.'));
$$('[data-wa]').forEach(button => button.addEventListener('click', async () => {
  const action = button.dataset.wa;
  if (action === 'disconnect' && !await confirmAction('Desconectar WhatsApp?', 'A Luna ficará sem conexão. Você pode reconectar depois, preservando o vínculo.', 'Desconectar')) return;
  resetQr(); await mutate(() => api(`whatsapp/${action}`, { method: 'POST', body: '{}' }), action === 'connect' ? 'Conexão iniciada. Aguarde o QR Code.' : 'WhatsApp desconectado.');
}));
$('#unlink-button').addEventListener('click', async () => {
  if (await confirmAction('Gerar QR para um novo vínculo?', 'A sessão salva do WhatsApp será removida. Escaneie o novo código com o celular da barbearia para voltar a atender.', 'Redefinir e gerar QR')) {
    resetQr(); await mutate(async () => {
      await api('whatsapp/logout', { method: 'POST', body: '{}' });
      return api('whatsapp/connect', { method: 'POST', body: '{}' });
    }, 'Pareamento iniciado. Aguarde o QR Code.');
  }
});
$('#check-integration').addEventListener('click', async () => {
  const button = $('#check-integration'); button.disabled = true; $('#integration-result').textContent = 'Consultando o catálogo da barbearia...';
  try { const result = await api('integrations/barbershop/check'); $('#integration-result').textContent = `Catálogo acessível. ${result.professionals} profissional(is) encontrado(s). A gravação de reservas é verificada durante uma marcação confirmada.`; }
  catch (error) { $('#integration-result').textContent = error.message; }
  finally { button.disabled = false; }
});
$('#add-lesson').addEventListener('click', () => openLesson()); $('[data-new-lesson]').addEventListener('click', () => openLesson());
$('#lesson-content').addEventListener('input', updateCounter); $('#lesson-search').addEventListener('input', renderTeachings); $('#lesson-filter').addEventListener('change', renderTeachings);
$$('[data-close-dialog]').forEach(button => button.addEventListener('click', () => $('#lesson-dialog').close()));
const templates = {
  tone: { title: 'Nosso jeito de conversar', category: 'atendimento', content: 'Use frases curtas e cordiais. Responda à pergunta com as palavras que fazem sentido naquele momento. Reserve a saudação para o início e deixe espaço para o cliente responder.' },
  place: { title: 'Como chegar à barbearia', category: 'informacoes', content: '' },
  care: { title: 'Quando o cliente estiver em dúvida', category: 'regras', content: 'Acolha a dúvida com simpatia. Explique as opções disponíveis no catálogo e faça uma pergunta por vez, sem pressionar o cliente a decidir.' },
};
$$('[data-template]').forEach(button => button.addEventListener('click', () => { openLesson(templates[button.dataset.template]); if (button.dataset.template === 'place') { $('#lesson-content').placeholder = 'Informe o endereço real, ponto de referência e orientações úteis para chegar.'; $('#lesson-content').focus(); } }));
$('#lesson-form').addEventListener('submit', async event => {
  event.preventDefault(); $('#lesson-error').hidden = true; $('#save-lesson').disabled = true;
  try {
    const lesson = { id: editingId ?? newLessonId(), title: $('#lesson-title').value.trim(), category: $('#lesson-category').value, content: $('#lesson-content').value.trim(), enabled: $('#lesson-enabled').checked };
    if (!lesson.title || !lesson.content) throw new Error('Preencha o título e a orientação.');
    if (editingId && !teachings.lessons.some(item => item.id === editingId)) throw new Error('Esse ensinamento foi excluído em outra sessão. Feche e adicione um novo.');
    const lessons = editingId ? teachings.lessons.map(item => item.id === editingId ? lesson : item) : [...teachings.lessons, lesson];
    await changeLessons(lessons, 'Ensinamento salvo. Vale nas próximas respostas.'); $('#lesson-dialog').close();
  } catch (error) { $('#lesson-error').textContent = error.message; $('#lesson-error').hidden = false; }
  finally { $('#save-lesson').disabled = false; }
});
$('#logout-button').addEventListener('click', logout); $('#settings-logout').addEventListener('click', logout);
window.addEventListener('hashchange', navigate);
document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(pollTimer); resetQr(); } else if (authenticated) void refresh(); });
setInterval(() => {
  if (!qrExpiry) return;
  const seconds = Math.max(0, Math.ceil((qrExpiry - Date.now()) / 1000));
  if (!seconds) { resetQr(); $('#qr-expiry').textContent = 'QR expirado. Aguardando a próxima atualização...'; void refresh(); }
  else $('#qr-expiry').textContent = `QR válido por ${seconds}s · atualização automática`;
}, 1000);
try { await api('panel/overview'); await enter(); } catch { showLogin(); }
