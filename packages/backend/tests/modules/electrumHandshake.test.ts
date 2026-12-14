import {
  CHAIN_CHECKPOINTS,
  ELECTRUM_CLIENT_NAME,
  ELECTRUM_PROTOCOL_VERSION,
  HEADER_CHECKPOINTS,
  blockHashFromHeader,
  hasEnoughWork,
  isCheckpointHeader,
  isHeaderUnderCheckpoint,
} from '../../src/modules/electrumHandshake';
import { Network } from '../../src/types/electrum';
import { BLOCK_500000, BLOCK_975100, GENESIS_HEADER } from '../helpers/electrumFixtures';

const MAINNET_500000_HEADER =
  '000000201929eb850a74427d0440cf6b518308837566cd6d0662790000000000000000001f6231ed3de07345b607ec2a39b2d01bec2fe10dfb7f516ba4958a42691c95316d0a385a459600185599fc5c';
const TESTNET4_CHECKPOINT_HEADER =
  '0020b42b030216aa3bfeb2cffb069ffe3a9b0de3db50c75112279e4f1200000000000000456d7ffa5b03f0e8a4a2e10c296a2d140128e32728886aa304135e8d1cd1d0caeac2c06604fa54195ec4d06c';
// Same height, different chain: the BTC header with its prev-hash swapped out.
const BCH_500000_HEADER =
  '00000020e8a1b1c07e5b1c8f0e8f2c7e2a3d4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c1f6231ed3de07345b607ec2a39b2d01bec2fe10dfb7f516ba4958a42691c95316d0a385a459600185599fc5c';

describe('blockHashFromHeader', () => {
  it('derives the canonical block hash from an 80-byte header', () => {
    expect(blockHashFromHeader(MAINNET_500000_HEADER)).toBe(CHAIN_CHECKPOINTS[Network.Mainnet].hash);
  });

  it('rejects a header that is not 160 hex chars', () => {
    expect(() => blockHashFromHeader('00'.repeat(79))).toThrow(RangeError);
  });
});

describe('isCheckpointHeader', () => {
  it('accepts the real header for the active network checkpoint', () => {
    expect(isCheckpointHeader(MAINNET_500000_HEADER, Network.Mainnet)).toBe(true);
    expect(isCheckpointHeader(TESTNET4_CHECKPOINT_HEADER, Network.Testnet)).toBe(true);
  });

  // Bitcoin and Bitcoin Cash share every block up to 478,559, so the checkpoint sits past the fork.
  it('rejects a same-height header from a different chain', () => {
    expect(isCheckpointHeader(BCH_500000_HEADER, Network.Mainnet)).toBe(false);
  });

  it('rejects a header belonging to another network', () => {
    expect(isCheckpointHeader(TESTNET4_CHECKPOINT_HEADER, Network.Mainnet)).toBe(false);
    expect(isCheckpointHeader(MAINNET_500000_HEADER, Network.Testnet)).toBe(false);
  });

  it('rejects malformed input without throwing', () => {
    expect(isCheckpointHeader('', Network.Mainnet)).toBe(false);
    expect(isCheckpointHeader('zz'.repeat(80), Network.Mainnet)).toBe(false);
  });
});

describe('handshake identity', () => {
  it('uses a generic client name so servers cannot fingerprint the wallet', () => {
    expect(ELECTRUM_CLIENT_NAME).not.toMatch(/chui/i);
    expect(ELECTRUM_PROTOCOL_VERSION).toBe('1.4');
  });

  it('defines a checkpoint for every supported network', () => {
    for (const network of Object.values(Network)) {
      expect(CHAIN_CHECKPOINTS[network].hash).toMatch(/^[0-9a-f]{64}$/);
      expect(CHAIN_CHECKPOINTS[network].height).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('isHeaderUnderCheckpoint', () => {
  const checkpoint = HEADER_CHECKPOINTS[Network.Mainnet]!;
  const { header, height, branchUnderCheckpoint975000: branch } = BLOCK_500000;

  it('accepts a real header with the branch that ties it to the checkpoint', () => {
    expect(isHeaderUnderCheckpoint(header, height, branch, checkpoint)).toBe(true);
  });

  it('rejects an invented header', () => {
    const invented = '00'.repeat(36) + 'ab'.repeat(32) + '00'.repeat(12);
    expect(isHeaderUnderCheckpoint(invented, height, branch, checkpoint)).toBe(false);
  });

  it('rejects a real header presented at another height', () => {
    expect(isHeaderUnderCheckpoint(header, height - 1, branch, checkpoint)).toBe(false);
  });

  it('rejects a branch that was tampered with', () => {
    const tampered = [...branch];
    tampered[3] = 'ff'.repeat(32);
    expect(isHeaderUnderCheckpoint(header, height, tampered, checkpoint)).toBe(false);
  });

  it('rejects malformed input without throwing', () => {
    expect(isHeaderUnderCheckpoint('zz', height, branch, checkpoint)).toBe(false);
    expect(isHeaderUnderCheckpoint(header, height, ['not hex'], checkpoint)).toBe(false);
  });
});

describe('hasEnoughWork', () => {
  const checkpoint = HEADER_CHECKPOINTS[Network.Mainnet];

  it('accepts a real block mined after the checkpoint', () => {
    expect(hasEnoughWork(BLOCK_975100.header, checkpoint)).toBe(true);
  });

  it('rejects a header whose hash misses its own target', () => {
    const withAnotherNonce = BLOCK_975100.header.slice(0, 152) + '00000000';
    expect(hasEnoughWork(withAnotherNonce, checkpoint)).toBe(false);
  });

  it('rejects valid proof-of-work at a far lower difficulty than the checkpoint', () => {
    expect(hasEnoughWork(GENESIS_HEADER, checkpoint)).toBe(false);
  });

  it('accepts any valid proof-of-work on a network without a header checkpoint', () => {
    expect(HEADER_CHECKPOINTS[Network.Testnet]).toBeUndefined();
    expect(hasEnoughWork(TESTNET4_CHECKPOINT_HEADER, undefined)).toBe(true);
    expect(hasEnoughWork(TESTNET4_CHECKPOINT_HEADER.slice(0, 152) + '00000000', undefined)).toBe(false);
  });

  it('rejects malformed input without throwing', () => {
    expect(hasEnoughWork('00'.repeat(80), checkpoint)).toBe(false);
    expect(hasEnoughWork('zz', checkpoint)).toBe(false);
  });
});
