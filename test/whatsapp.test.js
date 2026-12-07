import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { WhatsAppManager } from '../src/whatsapp.js';
import { config, logger, memoryStore } from './helpers.js';

function setup(t) {
  const store = memoryStore();
  const sockets = [];
  const processor = { setTransport(send, downloadAudio) { this.send = send; this.downloadAudio = downloadAudio; }, accept() {} };
  const manager = new WhatsAppManager({ store, config: config(), processor, logger,
    socketFactory(options) {
      const socket = { ev: new EventEmitter(), options, end() {}, async logout() {}, async sendMessage() {} };
      sockets.push(socket); return socket;
    },
  });
  t.after(async () => { await manager.disconnect(); store.close(); });
  return { manager, store, sockets, processor };
}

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
