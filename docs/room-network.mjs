import { createRoomGame, maxPlayers, roomAlphabet } from './room-game.mjs?v=18';
import { reportMiss } from './miss-log.mjs?v=1';
import { stunServers, turnServers } from './room-servers.mjs?v=1';

const protocol = 'krillion-room-v2';
const connectionTimeout = 14000;
// A join tries this many times, each waiting attemptTimeout, before it reports a failure.
const joinAttempts = 3;
const attemptTimeout = 9000;
// Errors from the room service that are worth another try rather than a message to the player.
const transientErrors = new Set(['network', 'server-error', 'socket-error', 'socket-closed', 'timeout']);
const peerOptions = { config: { iceServers: [...stunServers, ...turnServers] } };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const peerId = (code) => `${protocol}-${code.toLowerCase()}`;
let library;

async function getPeer() {
  library ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = new URL('./vendor/peerjs-1.5.5.min.js', import.meta.url);
    script.onload = () => {
      const Peer = globalThis.peerjs?.Peer ?? globalThis.Peer;
      if (Peer) resolve(Peer);
      else reject(new Error('Multiplayer could not load. Try again.'));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('Multiplayer could not load. Try again.'));
    };
    document.head.append(script);
  });
  try {
    return await library;
  } catch (error) {
    library = null;
    throw error;
  }
}

function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((byte) => roomAlphabet[byte % roomAlphabet.length]).join('');
}

// Registers with the PeerJS room service. A slow or busy service is tried again a few times, so a
// player does not have to reload the page.
async function openPeer(id) {
  const Peer = await getPeer();
  if (!globalThis.RTCPeerConnection) throw new Error('This browser does not support multiplayer connections.');
  for (let attempt = 1; ; attempt += 1) {
    const peer = id ? new Peer(id, peerOptions) : new Peer(peerOptions);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Object.assign(new Error('The room service did not respond. Try again.'), { type: 'timeout' })), connectionTimeout);
        peer.on('open', () => {
          clearTimeout(timer);
          resolve();
        });
        peer.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      stayRegistered(peer);
      return peer;
    } catch (error) {
      peer.destroy();
      if (attempt >= 3 || !transientErrors.has(error.type)) {
        throw transientErrors.has(error.type) ? new Error('The room service did not respond. Try again in a moment.') : error;
      }
      await pause(1000 * attempt);
    }
  }
}

// Keeps a peer registered with the room service. Chromebooks drop the connection when they sleep
// or change networks, and a host that is not registered cannot be found by its room code. One
// reconnect can fail, for example while the service still holds the old session, so this keeps
// trying with a growing delay. Connections already made carry on in the meantime.
function stayRegistered(peer) {
  let delay = 1000;
  let timer;
  const retry = () => {
    clearTimeout(timer);
    if (peer.destroyed || !peer.disconnected) return;
    timer = setTimeout(() => {
      if (peer.destroyed || !peer.disconnected) return;
      try {
        peer.reconnect();
      } catch {
        // The next disconnected or error event schedules another try.
      }
      delay = Math.min(delay * 2, 15000);
      retry();
    }, delay);
  };
  peer.on('open', () => {
    delay = 1000;
    clearTimeout(timer);
  });
  peer.on('disconnected', retry);
  peer.on('error', (error) => {
    if (error.type !== 'peer-unavailable') retry();
  });
  const wake = () => {
    if (!peer.destroyed && peer.disconnected) {
      delay = 1000;
      retry();
    }
  };
  globalThis.addEventListener?.('online', wake);
  document.addEventListener('visibilitychange', wake);
  peer.on('close', () => {
    clearTimeout(timer);
    globalThis.removeEventListener?.('online', wake);
    document.removeEventListener('visibilitychange', wake);
  });
}

export async function hostRoom(name, loadRounds, onPacket, onClose) {
  let code, peer;
  for (let attempt = 0; !peer && attempt < 3; attempt += 1) {
    code = newCode();
    try {
      peer = await openPeer(peerId(code));
    } catch (error) {
      if (error.type !== 'unavailable-id') throw error;
    }
  }
  if (!peer) throw new Error('Could not reserve a room code. Try again.');

  const connections = new Map();
  let closed = false;
  let waiting = 0;
  const engine = createRoomGame({
    code, name, loadRounds, onMiss: reportMiss,
    publicUpdate(packet) {
      for (const connection of connections.values()) if (connection.open) connection.send(packet);
      onPacket(packet);
    },
    privateUpdate(id, packet) {
      if (id === 'host') onPacket(packet);
      else if (connections.get(id)?.open) connections.get(id).send(packet);
    },
  });

  const close = () => {
    if (closed) return;
    closed = true;
    engine.close();
    peer.destroy();
    connections.clear();
  };
  peer.on('close', () => {
    if (closed) return;
    close();
    onClose('The room connection closed.');
  });
  peer.on('connection', (connection) => {
    if (connection.label !== protocol || waiting >= maxPlayers || connections.get(connection.peer)?.open) {
      connection.close();
      return;
    }
    waiting += 1;
    let joined = false;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      waiting -= 1;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      release();
      connection.close();
    }, connectionTimeout);

    connection.on('data', (packet) => {
      if (closed || !packet || typeof packet !== 'object') return;
      if (joined) {
        engine.act(connection.peer, packet);
        return;
      }
      if (!held || packet.type !== 'hello') return;
      release();
      // A player whose join is retried arrives again on a new connection. One still open is kept;
      // one that went quiet gives way to the new one.
      const previous = connections.get(connection.peer);
      if (previous?.open) {
        connection.close();
        return;
      }
      if (previous) {
        connections.delete(connection.peer);
        engine.leave(connection.peer);
      }
      connections.set(connection.peer, connection);
      const error = engine.join(connection.peer, packet.name);
      if (error) {
        connections.delete(connection.peer);
        connection.send({ type: 'reject', message: error });
        setTimeout(() => connection.close(), 300);
      } else joined = true;
    });
    const remove = () => {
      release();
      if (!joined || connections.get(connection.peer) !== connection) return;
      connections.delete(connection.peer);
      engine.leave(connection.peer);
    };
    connection.on('close', remove);
    connection.on('error', () => {
      remove();
      connection.close();
    });
  });

  return { id: 'host', state: engine.snapshot(), send: (packet) => engine.act('host', packet), close };
}

export async function joinRoom(code, name, onPacket, onClose) {
  const peer = await openPeer();
  let connected = false;
  let closed = false;
  let connection;
  const close = () => {
    if (closed) return;
    closed = true;
    peer.destroy();
  };

  let initial;
  try {
    initial = await new Promise((resolve, reject) => {
      let attempt = 0;
      let timer;
      let settled = false;
      // A retry is waiting to start; events from the connection it replaces are ignored.
      let retrying = false;
      // Before the room is joined a failed try starts another, up to joinAttempts; after it is
      // joined, a lost connection ends the session.
      const fail = (message) => {
        clearTimeout(timer);
        if (closed) return;
        if (connected) {
          close();
          onClose(message);
        } else if (!settled) {
          settled = true;
          reject(new Error(message));
        }
      };
      const retryOr = (message, current) => {
        if (connected || settled || closed || retrying || current !== connection) return;
        clearTimeout(timer);
        retrying = true;
        if (attempt >= joinAttempts) {
          fail(message);
          return;
        }
        current?.close();
        setTimeout(tryConnect, 800);
      };
      const tryConnect = () => {
        retrying = false;
        if (closed || settled) return;
        attempt += 1;
        const current = peer.connect(peerId(code), { label: protocol, serialization: 'json', reliable: true });
        connection = current;
        if (!current) {
          retryOr('The room connection could not start. Try again.', current);
          return;
        }
        timer = setTimeout(() => retryOr(turnServers.length ?
          'Could not reach the host. Check the code and try again.' :
          'Could not reach the host. School and work networks can block multiplayer, so try again or use another network.', current), attemptTimeout);
        current.on('open', () => current.send({ type: 'hello', name }));
        current.on('data', (packet) => {
          if (closed || current !== connection || !packet || typeof packet !== 'object') return;
          if (!connected) {
            if (packet.type === 'reject') fail(packet.message);
            if (packet.type === 'state') {
              clearTimeout(timer);
              connected = true;
              settled = true;
              resolve(packet);
            }
          } else onPacket(packet);
        });
        current.on('close', () => {
          if (connected && current === connection) fail('The room host disconnected.');
          else retryOr('The room host disconnected.', current);
        });
        current.on('error', () => {
          if (connected && current === connection) fail('The connection to the room was interrupted.');
          else retryOr('Could not connect to the room. Try again.', current);
        });
      };
      // The service reports a missing room as peer-unavailable. The host may be reconnecting, so
      // that is tried again too before the player is told the code was not found.
      peer.on('error', (error) => {
        if (connected) {
          if (!transientErrors.has(error.type) && error.type !== 'peer-unavailable') fail('Could not connect to the room. Try again.');
          return;
        }
        if (error.type === 'peer-unavailable' && attempt >= 2) {
          fail('No room found with that code. Check that the host is still online.');
          return;
        }
        retryOr(error.type === 'peer-unavailable' ?
          'No room found with that code. Check that the host is still online.' :
          'Could not connect to the room. Try again.', connection);
      });
      tryConnect();
    });
  } catch (error) {
    close();
    throw error;
  }
  return {
    id: peer.id,
    state: initial,
    send(packet) {
      if (connection.open) connection.send(packet);
    },
    close,
  };
}
