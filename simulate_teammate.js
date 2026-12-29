const { RelayClient } = require('./src/main/relay_client');
const Settings = require('./src/main/settings');
const readline = require('readline');

const cfg = Settings.load();
const acct = Settings.claudeAccountInfo();

const PEER_NAME = process.argv[2] || 'Teammate';
const LOCAL_NAME = cfg.userName || 'You';
const TOPIC = cfg.topic || 'claude-duo-shared';
const PASSPHRASE = cfg.passphrase || Settings.DEFAULT_PASSPHRASE;
const SERVER = cfg.server || Settings.DEFAULT_SERVER;
const DEVICE_ID = `${PEER_NAME.toLowerCase().replace(/[^a-z0-9]/g, '')}-sim-${Math.random().toString(36).slice(2, 6)}`;

const client = new RelayClient({
  userName: PEER_NAME,
  passphrase: PASSPHRASE,
  topic: TOPIC,
  relayUrl: SERVER,
  deviceId: DEVICE_ID,
  accountHash: acct.accountHash
});

const resetsAt = Math.floor(Date.now() / 1000) + 10800;

let peerState = {
  fiveHourUsedPct: 42,
  fiveHourUpdatedAt: Date.now(),
  fiveHourResetsAt: resetsAt,
  sevenDayUsedPct: 28,
  accountHash: acct.accountHash,
  local: {
    name: PEER_NAME,
    active: false,
    rollingQ: 180000,
    tokens5h: 94000,
    model: 'Sonnet 4.6',
    window: { resetsAt, q: 180000, tokens: 94000 }
  },
  reservation: {
    holder: null,
    until: null,
    setAt: Date.now()
  }
};

function printMenu() {
  console.log('\n======================================================');
  console.log(`     CLAUDE-DUO TEAMMATE SIMULATOR (Node.js E2EE)`);
  console.log('======================================================');
  console.log(`Simulating Teammate: ${PEER_NAME} (${DEVICE_ID})`);
  console.log(`Your Name in App:   ${LOCAL_NAME}`);
  console.log(`Account Match Hash: ${acct.accountHash ? acct.accountHash.slice(0, 8) + '...' : 'NONE (not signed in)'}`);
  console.log(`Server / Topic:     ${SERVER} / ${TOPIC}`);
  console.log('------------------------------------------------------');
  console.log(`  1. Send Ping to ${LOCAL_NAME}`);
  console.log(`  2. Set ${PEER_NAME} ACTIVE`);
  console.log(`  3. Set ${PEER_NAME} IDLE`);
  console.log(`  4. ${PEER_NAME} Reserves 20m Focus`);
  console.log(`  5. ${PEER_NAME} Releases Focus`);
  console.log('  6. Simulate High Usage (Push 5h Limit to 88%)');
  console.log('  7. Simulate Clean Offline (Leave)');
  console.log('  0. Exit');
  console.log('======================================================');
  process.stdout.write('Choose an option: ');
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

printMenu();

rl.on('line', async (line) => {
  const choice = line.trim();
  switch (choice) {
    case '1': {
      client.publishState({
        ...peerState,
        lastPing: {
          sender: PEER_NAME,
          message: `Hey ${LOCAL_NAME}! Are you running Claude Code right now?`,
          ts: Date.now()
        }
      });
      console.log('[OK] Ping sent.');
      break;
    }
    case '2': {
      peerState.local.active = true;
      peerState.local.lastActiveTime = Date.now();
      client.publishState(peerState);
      console.log(`[OK] ${PEER_NAME} set ACTIVE.`);
      break;
    }
    case '3': {
      peerState.local.active = false;
      client.publishState(peerState);
      console.log(`[OK] ${PEER_NAME} set IDLE.`);
      break;
    }
    case '4': {
      const now = Date.now();
      peerState.reservation = { holder: PEER_NAME, until: now + (20 * 60 * 1000), setAt: now };
      client.publishState(peerState);
      console.log('[OK] Focus reservation sent.');
      break;
    }
    case '5': {
      peerState.reservation = { holder: null, until: null, setAt: Date.now() };
      client.publishState(peerState);
      console.log('[OK] Focus released.');
      break;
    }
    case '6': {
      peerState.fiveHourUsedPct = 88;
      peerState.fiveHourUpdatedAt = Date.now();
      client.publishState(peerState);
      console.log('[OK] Quota updated to 88%.');
      break;
    }
    case '7': {
      await client.publishLeave(peerState);
      console.log('[OK] Sent offline leave notice.');
      break;
    }
    case '0': {
      await client.publishLeave(peerState);
      process.exit(0);
      break;
    }
    default:
      console.log('Invalid option.');
      break;
  }
  setTimeout(printMenu, 300);
});
