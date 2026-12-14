import { randomBytes } from 'node:crypto';
import { loadServerConfig } from '../config.js';
import { issuePeer, listPeers, openStore, revokePeer } from '../db/store.js';
import { generatePeerSecret, hashPeerSecret } from '../net/auth.js';

function usage(): never {
  console.error(
    'usage: peers issue --owner <discord_id> --name <display_name> | peers revoke <instance_id> | peers list',
  );
  process.exit(2);
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const [command, ...rest] = process.argv.slice(2);
const config = loadServerConfig();
const store = openStore(config.dbPath);

try {
  if (command === 'issue') {
    const owner = flag(rest, '--owner');
    const name = flag(rest, '--name');
    if (!owner || !name) usage();
    const instanceId = `inst_${randomBytes(6).toString('hex')}`;
    const secret = generatePeerSecret();
    issuePeer(store, instanceId, owner, name, hashPeerSecret(secret));
    console.log(`instance_id: ${instanceId}`);
    console.log(`peer_secret: ${secret}`);
    console.log('(store peer_secret in the client .env as BOARD_PEER_SECRET - shown only once)');
  } else if (command === 'revoke') {
    const instanceId = rest[0];
    if (!instanceId) usage();
    console.log(revokePeer(store, instanceId) ? `revoked ${instanceId}` : `no active peer ${instanceId}`);
  } else if (command === 'list') {
    for (const peer of listPeers(store)) {
      console.log(
        `${peer.instance_id}\t${peer.display_name}\towner=${peer.owner_discord_id}\t${peer.revoked_at ? 'revoked' : 'active'}`,
      );
    }
  } else {
    usage();
  }
} finally {
  store.close();
}
