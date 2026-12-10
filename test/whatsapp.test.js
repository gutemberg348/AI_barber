import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { WhatsAppManager } from '../src/whatsapp.js';
import { config, logger, memoryStore } from './helpers.js';

function setup(t, options = {}) {
  const store = memoryStore();
  const sockets = [];
  const processor = { setTransport(send, downloadAudio) { this.send = send; this.downloadAudio = downloadAudio; }, accept() {} };
  const manager = new WhatsAppManager({ store, config: config(), processor, logger,
    socketFactory(options) {
      const socket = { ev: new EventEmitter(), options, end() {}, async logout() {}, async sendMessage() {} };
      sockets.push(socket); return socket;
    }, ...options,
  });
  t.after(async () => { await manager.disconnect(); store.close(); });
  return { manager, store, sockets, processor };
}

test('erro 500 reutiliza a sessão após várias quedas e lembra a versão aceita ao reiniciar', async t => {
  const version = [2, 3000, 1234567890];
  const { manager, sockets, store, processor } = setup(t, { resolveVersion: async () => ({ version, isLatest: true }) });
  await manager.connect();
  sockets[0].options.auth.creds.me = { id: 'test@s.whatsapp.net' };
  sockets[0].ev.emit('creds.update');
  const saved = store.get('auth', 'creds');
  const close = { connection: 'close', lastDisconnect: { error: { statusCode: 500 } } };
  for (let i = 0; i < 12; i++) {
    await manager.onUpdate(close, sockets[i]);
    assert.equal(manager.state, 'reconnecting');
    assert.equal(manager.status().qrAvailable, false);
    await manager.connect();
    assert.deepEqual(sockets[i + 1].options.auth.creds, saved);
    assert.deepEqual(sockets[i + 1].options.version, version);
  }
  await manager.onUpdate({ connection: 'open' }, sockets.at(-1));
  assert.equal(manager.retryCount, 0);
  await manager.disconnect();
  const restarted = new WhatsAppManager({ store, processor, config: config(), logger,
    socketFactory(options) {
      assert.deepEqual(options.version, version);
      assert.deepEqual(options.auth.creds, saved);
      return { ev: new EventEmitter(), end() {} };
    },
  });
  try { await restarted.connect(); }
  finally { await restarted.disconnect(); }
});

test('após 405 consulta a versão do WhatsApp Web, mantém vínculo e registra QR sem conteúdo privado', async t => {
  const events = [];
  const version = [2, 3000, 1234567890];
  let lookups = 0;
  const { manager, sockets, store } = setup(t, {
    logger: { info: data => events.push(data), warn: data => events.push(data), error: assert.fail },
    resolveVersion: async () => { lookups++; return { version, isLatest: true }; },
  });
  await manager.connect();
  assert.equal(lookups, 0);
  sockets[0].ev.emit('creds.update');
  const key = sockets[0].options.auth.creds.noiseKey;
  await manager.onUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 405 } } } }, sockets[0]);
  await manager.connect();
  assert.equal(lookups, 1);
  assert.deepEqual(sockets[1].options.version, version);
  assert.deepEqual(store.get('auth', 'creds').noiseKey, key);
  await manager.onUpdate({ qr: 'private-pairing-code' }, sockets[1]);
  await manager.qrCode(); await manager.qrCode();
  assert.equal(events.filter(e => e.event === 'whatsapp_qr_rendered').length, 1);
  assert.ok(events.some(e => e.event === 'whatsapp_qr_received'));
  assert.ok(!JSON.stringify(events).includes('private-pairing-code'));
});

test('desconectar durante a consulta de versão impede abertura tardia de socket', async t => {
  let finish;
  const { manager, sockets } = setup(t, { resolveVersion: () => new Promise(resolve => { finish = resolve; }) });
  await manager.connect();
  await manager.onUpdate({ connection: 'close', lastDisconnect: { error: { statusCode: 405 } } }, sockets[0]);
  const reconnect = manager.connect();
  await manager.disconnect();
  finish({ version: [2, 3000, 5678], isLatest: true }); await reconnect;
  assert.equal(sockets.length, 1); assert.equal(manager.state, 'disconnected');
});

test('connect é idempotente; QR expira e desaparece ao conectar; disconnect preserva credenciais', async t => {
  const { manager, store, sockets, processor } = setup(t);
  await Promise.all([manager.connect(), manager.connect()]);
  assert.equal(sockets.length, 1);
  sockets[0].ev.emit('creds.update');
  await manager.onUpdate({ qr: 'example-qr-payload' }, sockets[0]);
  assert.equal(manager.status().qrAvailable, true);
  assert.match((await manager.qrCode()).qrDataUrl, /^data:image\/png;base64,/);
  manager.qr.expiresAt = 1; assert.equal(await manager.qrCode(), null);
  await manager.onUpdate({ connection: 'open' }, sockets[0]);
  assert.equal(manager.status().connected, true); assert.equal(manager.status().qrAvailable, false);
  assert.equal(typeof processor.send, 'function');
  assert.equal(typeof processor.downloadAudio, 'function');
  await manager.disconnect();
  assert.equal(manager.status().connected, false); assert.ok(store.get('auth', 'creds'));
  sockets[0].ev.emit('connection.update', { connection: 'open' });
  assert.equal(manager.status().connected, false);
});

test('restartRequired agenda reconexão; logout limpa sessão e não reconecta', async t => {
  const { manager, store, sockets } = setup(t);
  await manager.connect(); sockets[0].ev.emit('creds.update');
  await manager.onUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } } }, sockets[0]);
  assert.equal(manager.state, 'reconnecting'); assert.ok(manager.retryTimer);
  await manager.connect();
  assert.equal(sockets.length, 2);
  await manager.onUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } } }, sockets[1]);
  assert.equal(manager.state, 'logged_out'); assert.equal(store.get('auth', 'creds'), null); assert.equal(manager.manualStop, true);
});

test('conexão substituída exige intervenção em vez de loop de reconexão', async t => {
  const { manager, sockets } = setup(t);
  await manager.connect();
  await manager.onUpdate({ connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionReplaced } } } }, sockets[0]);
  assert.equal(manager.state, 'error'); assert.equal(manager.manualStop, true);
});

test('sessão inválida pode ser redefinida e parear novamente sem afetar pedidos', async t => {
  const { manager, store, sockets } = setup(t);
  store.set('pending', 'teste', { state: 'prepared' });
  await manager.connect();
  const old = sockets[0];
  old.ev.emit('creds.update');
  await old.options.auth.keys.set({ session: { old: 'persistida' } });
  await manager.onUpdate({ connection: 'close', lastDisconnect: { error: { statusCode: DisconnectReason.badSession } } }, old);
  assert.equal(manager.status().lastDisconnectCode, 500);
  await manager.logout();
  await manager.connect();
  old.ev.emit('creds.update');
  await old.options.auth.keys.set({ session: { old: 'tardia' } });
  old.ev.emit('connection.update', { qr: 'expirado' });
  assert.equal(store.count('auth'), 0);
  assert.equal(manager.status().qrAvailable, false);
  assert.deepEqual(store.get('pending', 'teste'), { state: 'prepared' });
  sockets[1].ev.emit('connection.update', { qr: 'novo' });
  assert.equal((await manager.qrCode()).qr, 'novo');
});

test('logout remoto com falha ainda permite gerar novo QR', async t => {
  const { manager, store, sockets } = setup(t);
  await manager.connect();
  await manager.onUpdate({ connection: 'open' }, sockets[0]);
  sockets[0].ev.emit('creds.update');
  sockets[0].logout = async () => { throw new Error('rede caiu'); };
  sockets[0].end = () => new Promise(() => {});
  const reset = manager.logout();
  const connect = manager.connect();
  await Promise.all([reset, connect]);
  assert.equal(store.get('auth', 'creds'), null);
  assert.equal(sockets.length, 2);
  sockets[1].ev.emit('connection.update', { qr: 'novo' });
  assert.equal((await manager.qrCode()).qr, 'novo');
});

test('pareamento travado ou QR expirado sem substituto reconecta com credenciais preservadas', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { manager, store, sockets } = setup(t);
  await manager.connect();
  sockets[0].ev.emit('creds.update');
  t.mock.timers.tick(45000);
  assert.equal(manager.status().state, 'reconnecting');
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].ev.emit('connection.update', { qr: 'primeiro' });
  t.mock.timers.tick(70000);
  assert.equal(manager.status().state, 'reconnecting');
  assert.equal(manager.status().qrAvailable, false);
  assert.ok(store.get('auth', 'creds'));
  t.mock.timers.tick(2000);
  sockets[2].ev.emit('connection.update', { qr: 'segundo' });
  assert.equal((await manager.qrCode()).qr, 'segundo');
});
