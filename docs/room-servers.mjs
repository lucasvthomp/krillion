// Servers that help two browsers find a connection to each other.
//
// STUN servers tell each browser its public address so the two can connect directly. That fails on
// many school and office networks, which block direct connections between devices. A TURN server
// then relays the game's traffic instead. PeerJS's free TURN servers no longer respond, so add your
// own here: for example from a free account with Metered Open Relay or ExpressTURN. Use the
// relay's port 443 entries where offered, since networks rarely block that port. These credentials
// are visible to anyone who opens the site, so use a free or limited account.
//
// turnServers example:
// [{ urls: ['turn:example.relay.com:443?transport=tcp', 'turns:example.relay.com:443'],
//    username: 'user', credential: 'password' }]
export const stunServers = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
export const turnServers = [];
