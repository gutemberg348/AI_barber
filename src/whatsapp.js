import makeWASocket, { Browsers, DEFAULT_CONNECTION_CONFIG, DisconnectReason, downloadMediaMessage, fetchLatestWaWebVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { sqliteAuthState } from './auth-state.js';
import { incomingMessage } from './messages.js';

function validWebVersion(version) {
  return Array.isArray(version) && version.length === 3 &&
    version.every(part => Number.isSafeInteger(part) && part >= 0) && version[0] > 0;
}

export class WhatsAppManager {
  constructor({ store, config, processor, logger, socketFactory = makeWASocket, resolveVersion = fetchLatestWaWebVersion }) {
    Object.assign(this, { store, config, processor, logger, socketFactory, resolveVersion });
    const savedVersion = store.get('system', 'whatsapp-web-version');
    this.webVersion = validWebVersion(savedVersion) ? savedVersion : DEFAULT_CONNECTION_CONFIG.version;
    this.refreshVersion = false;
    this.socket = null;
    this.state = 'disconnected';
    this.changedAt = new Date().toISOString();
    this.qr = null;
    this.retryCount = 0;
    this.manualStop = true;
    this.generation = 0;
    this.lastDisconnectCode = null;
    this.connectedAt = null;
  }
  change(state) { this.state = state; this.changedAt = new Date().toISOString(); }
  status() {
    return {
      state: this.state, connected: this.state === 'connected', changedAt: this.changedAt,
      connectedAt: this.connectedAt, qrAvailable: Boolean(this.qr && this.qr.expiresAt > Date.now()),
      qrExpiresAt: this.qr ? new Date(this.qr.expiresAt).toISOString() : null,
      lastDisconnectCode: this.lastDisconnectCode,
      botEnabled: this.store.get('system', 'bot-enabled') !== false,
    };
  }
  async qrCode() {
    const current = this.qr;
    if (!current || current.expiresAt <= Date.now()) return null;
    const image = await QRCode.toDataURL(current.value, { width: 320, margin: 2, errorCorrectionLevel: 'M' });
    if (this.qr !== current || current.expiresAt <= Date.now()) return null;
    if (!current.rendered) {
      current.rendered = true;
      this.logger.info({ event: 'whatsapp_qr_rendered', generation: this.generation }, 'QR preparado para a API do painel');
    }
    return { qr: current.value, qrDataUrl: image, expiresAt: new Date(current.expiresAt).toISOString() };
  }
  async printTerminalQr(current) {
    const rendered = await QRCode.toString(current.value, { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
    if (this.qr !== current || current.expiresAt <= Date.now()) return;
    process.stdout.write('\nLuna — conecte o WhatsApp da barbearia\nAbra WhatsApp > Aparelhos conectados > Conectar um aparelho.\nLeia o QR Code abaixo (ele será atualizado quando necessário):\n\n' + rendered + '\n');
  }
  async connect() {
    if (this.logoutTask) await this.logoutTask;
    if (this.socket || ['connecting', 'qr', 'connected'].includes(this.state)) return this.status();
    clearTimeout(this.retryTimer);
    this.manualStop = false;
    const generation = ++this.generation;
    this.qr = null;
    this.change('connecting');
    try {
      if (this.refreshVersion) {
        let latest;
        try { latest = await this.resolveVersion({ signal: AbortSignal.timeout(8000) }); }
        catch { /* O socket pode tentar com a última versão conhecida. */ }
        if (generation !== this.generation) return this.status();
        if (latest?.isLatest && validWebVersion(latest.version)) {
          this.webVersion = latest.version;
          this.refreshVersion = false;
        } else {
          this.logger.warn({ event: 'whatsapp_version_lookup_failed', generation }, 'Consulta da versão do WhatsApp Web indisponível');
        }
      }
      const auth = sqliteAuthState(this.store, () => generation === this.generation);
      this.logger.info({ event: 'whatsapp_connecting', generation, webVersion: this.webVersion.join('.'),
        savedLogin: Boolean(auth.state.creds.me?.id) }, 'Iniciando conexão com WhatsApp');
      const socket = this.socketFactory({
        auth: auth.state, browser: Browsers.ubuntu('Chrome'), version: this.webVersion,
        // Baileys pode registrar material sensível em logs internos. Não os encaminhamos.
        logger: pino({ level: 'silent' }), markOnlineOnConnect: false,
        syncFullHistory: false, shouldSyncHistoryMessage: () => false,
        qrTimeout: 60000, connectTimeoutMs: 30000,
        getMessage: async () => undefined,
      });
      this.socket = socket;
      this.waitForPairing(socket, 45000);
      socket.ev.on('creds.update', () => {
        if (generation === this.generation) auth.saveCreds();
      });
      socket.ev.on('connection.update', update => {
        if (generation !== this.generation || this.socket !== socket) return;
        this.onUpdate(update, socket).catch(() => this.logger.error({ event: 'connection_update_failed' }, 'Falha ao atualizar conexão'));
      });
      socket.ev.on('messages.upsert', event => {
        if (event.type !== 'notify' || generation !== this.generation) return;
        // Preserva a ordem do lote; cada telefone tem fila própria.
        this.incomingChain = (this.incomingChain ?? Promise.resolve()).then(async () => {
          for (const message of event.messages) {
            if (generation !== this.generation) break;
            const incoming = await incomingMessage(message, socket, this.config);
            if (generation !== this.generation) break;
            this.processor.accept(incoming);
          }
        }).catch(() => this.logger.warn({ event: 'incoming_failed' }, 'Mensagem não pôde ser interpretada'));
      });
    } catch {
      ++this.generation;
      clearTimeout(this.pairingTimer);
      this.socket = null;
      this.change('error');
      this.logger.warn({ event: 'whatsapp_start_failed' }, 'Falha ao carregar a sessão ou abrir a conexão');
      throw new Error('Falha ao iniciar WhatsApp.');
    }
    return this.status();
  }
  waitForPairing(socket, ms) {
    clearTimeout(this.pairingTimer);
    this.pairingTimer = setTimeout(() => {
      if (socket !== this.socket) return;
      this.logger.warn({ event: 'whatsapp_pairing_timeout', generation: this.generation, state: this.state, timeoutMs: ms }, 'Tempo de pareamento excedido');
      // end() do Baileys publica connection.close. Também finalize localmente
      // se o transporte travado não publicar mais eventos.
      const error = Object.assign(new Error('Tempo de pareamento excedido'), { output: { statusCode: DisconnectReason.timedOut } });
      void this.onUpdate({ connection: 'close', lastDisconnect: { error } }, socket);
      this.endDetached(socket, error);
    }, ms);
    this.pairingTimer.unref?.();
  }
  async onUpdate(update, socket) {
    if (socket !== this.socket) return;
    if (update.qr) {
      this.qr = { value: update.qr, expiresAt: Date.now() + 60000 };
      this.change('qr');
      this.logger.info({ event: 'whatsapp_qr_received', generation: this.generation }, 'WhatsApp emitiu QR para pareamento');
      this.waitForPairing(socket, 70000);
      if (this.config.WHATSAPP_PRINT_QR) {
        this.printTerminalQr(this.qr).catch(() => this.logger.warn({ event: 'terminal_qr_failed' }, 'Não foi possível exibir o QR no terminal; use o endpoint de QR'));
      }
    }
    if (update.connection === 'open') {
      clearTimeout(this.pairingTimer);
      this.qr = null;
      this.retryCount = 0;
      this.connectedAt = new Date().toISOString();
      this.lastDisconnectCode = null;
      this.store.set('system', 'whatsapp-web-version', this.webVersion);
      this.change('connected');
      this.processor.setTransport(async (jid, text) => {
        if (this.socket !== socket || this.state !== 'connected') throw new Error('WhatsApp desconectado');
        await socket.sendMessage(jid, { text });
      }, async (audio, signal) => {
        if (this.socket !== socket || this.state !== 'connected') throw new Error('WhatsApp desconectado');
        return downloadMediaMessage(audio, 'stream', { options: { signal } }, {
          logger: pino({ level: 'silent' }), reuploadRequest: message => socket.updateMediaMessage(message),
        });
      });
      this.logger.info({ event: 'whatsapp_connected' }, 'WhatsApp conectado');
    }
    if (update.connection === 'close') {
      ++this.generation;
      clearTimeout(this.pairingTimer);
      const error = update.lastDisconnect?.error;
      const status = Number(error?.output?.statusCode ?? error?.statusCode);
      const code = Number.isInteger(status) ? status : 0;
      this.logger.warn({ event: 'whatsapp_closed', code, retry: this.retryCount, generation: this.generation - 1,
        state: this.state, webVersion: this.webVersion.join('.') }, 'Conexão do WhatsApp encerrada');
      if (code === 405 || (code === DisconnectReason.badSession && this.retryCount === 0)) this.refreshVersion = true;
      this.lastDisconnectCode = code;
      this.qr = null;
      this.socket = null;
      this.connectedAt = null;
      this.processor.setTransport(null);
      if (code === DisconnectReason.loggedOut) {
        this.store.clear('auth');
        this.change('logged_out');
        this.manualStop = true;
        this.retryCount = 0;
        this.logger.warn({ event: 'whatsapp_link_revoked', code }, 'WhatsApp encerrou o vínculo e exige novo pareamento');
        return;
      }
      if ([DisconnectReason.connectionReplaced, DisconnectReason.multideviceMismatch, DisconnectReason.forbidden].includes(code)) {
        this.change('error');
        this.manualStop = true;
        return;
      }
      if (this.manualStop) { this.change('disconnected'); return; }
      // O Baileys também usa 500 para erros genéricos. Reutilize o vínculo
      // salvo mesmo depois de várias quedas e diminua a frequência das tentativas.
      const slowRetry = this.retryCount >= 10;
      if (slowRetry && !this.store.get('auth', 'creds')?.me?.id) {
        this.change('error');
        this.retryCount = 0;
        return;
      }
      this.change('reconnecting');
      const delay = slowRetry ? 60000 : code === DisconnectReason.restartRequired && this.retryCount === 0
        ? 500 : Math.min(30000, 1000 * 2 ** this.retryCount);
      if (!slowRetry) this.retryCount++;
      this.logger.info({ event: 'whatsapp_retry_scheduled', code, delayMs: delay }, 'Nova tentativa de conexão agendada');
      this.retryTimer = setTimeout(() => this.connect().catch(() => this.logger.warn({ event: 'reconnect_failed' }, 'Reconexão falhou')), delay);
      this.retryTimer.unref?.();
    }
  }
  detach() {
    this.manualStop = true;
    ++this.generation;
    clearTimeout(this.retryTimer);
    clearTimeout(this.pairingTimer);
    this.retryCount = 0;
    const socket = this.socket;
    this.socket = null;
    this.qr = null;
    this.connectedAt = null;
    this.processor.setTransport(null);
    this.change('disconnected');
    return socket;
  }
  endDetached(socket, error) {
    // Um transporte antigo pode aguardar indefinidamente o fechamento remoto.
    // A geração já foi invalidada e ele não pode mais escrever na sessão.
    Promise.resolve().then(() => socket?.end(error)).catch(() =>
      this.logger.warn({ event: 'whatsapp_end_failed' }, 'Falha ao encerrar o transporte antigo'));
  }
  async disconnect() {
    this.endDetached(this.detach());
    return this.status();
  }
  async logout() {
    if (this.logoutTask) return this.logoutTask;
    const connected = this.state === 'connected';
    const socket = this.detach();
    this.store.clear('auth');
    this.change('logged_out');
    this.lastDisconnectCode = null;
    this.logoutTask = (async () => {
      let timer;
      try {
        if (connected && socket) {
          await Promise.race([socket.logout(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('logout_timeout')), 5000);
          })]);
        }
      } catch {
        this.logger.warn({ event: 'whatsapp_logout_remote_failed' }, 'Sessão local limpa; remoção no celular não confirmada');
      } finally {
        clearTimeout(timer);
        this.endDetached(socket);
      }
      return this.status();
    })();
    try { return await this.logoutTask; }
    finally { this.logoutTask = null; }
  }
}
