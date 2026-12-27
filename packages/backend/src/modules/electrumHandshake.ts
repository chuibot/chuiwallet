import * as bitcoin from 'bitcoinjs-lib';
import { Network } from '../types/electrum';
import { verifyMerkleProof } from '../utils/merkle';

const HEADER_HEX_LENGTH = 160;
const HEX_RE = /^[0-9a-f]+$/i;

/** Generic on purpose: a product-specific name would let every server fingerprint this wallet. */
export const ELECTRUM_CLIENT_NAME = 'electrum-client';
export const ELECTRUM_PROTOCOL_VERSION = '1.4';

export type ChainCheckpoint = { height: number; hash: string };

/**
 * Block a server must be able to serve, and whose hash identifies the chain it is on.
 * Mainnet sits past height 478,559 because Bitcoin and Bitcoin Cash share every block below
 * it. Neither is genesis: every node answers genesis from a built-in constant, so it proves
 * nothing about whether the server can actually serve chain data.
 */
export const CHAIN_CHECKPOINTS: Readonly<Record<Network, ChainCheckpoint>> = {
  [Network.Mainnet]: {
    height: 500_000,
    hash: '00000000000000000024fb37364cbf81fd49cc2d51c09c75c35433c3a1945d04',
  },
  [Network.Testnet]: {
    height: 40_000,
    hash: '000000000000000c1a1fad82b0e133f4772802b6dff7a95990580ae2e15c634f',
  },
};

export type HeaderCheckpoint = { height: number; headerTreeRoot: string; bits: number };

export const HEADER_CHECKPOINTS: Readonly<Partial<Record<Network, HeaderCheckpoint>>> = {
  [Network.Mainnet]: {
    height: 975_000,
    headerTreeRoot: 'e6353905d47d8447a463b8413e5776896c0c09c553c619fc9cc1a4033b345a87',
    bits: 0x1701e5ac,
  },
};

const MAX_TARGET_GROWTH_SINCE_CHECKPOINT = BigInt(4);

export function blockHashFromHeader(headerHex: string): string {
  if (headerHex.length !== HEADER_HEX_LENGTH) {
    throw new RangeError(`Invalid header hex length: expected ${HEADER_HEX_LENGTH}, got ${headerHex.length}`);
  }
  if (!HEX_RE.test(headerHex)) {
    throw new RangeError('Invalid header hex: expected hexadecimal characters');
  }

  const hash = bitcoin.crypto.hash256(Buffer.from(headerHex, 'hex'));
  return Buffer.from(hash).reverse().toString('hex');
}

export function isCheckpointHeader(headerHex: string, network: Network): boolean {
  try {
    return blockHashFromHeader(headerHex) === CHAIN_CHECKPOINTS[network].hash;
  } catch {
    return false;
  }
}

export function isHeaderUnderCheckpoint(
  headerHex: string,
  height: number,
  branch: string[],
  checkpoint: HeaderCheckpoint,
): boolean {
  try {
    const rootInHeaderByteOrder = Buffer.from(checkpoint.headerTreeRoot, 'hex').reverse().toString('hex');
    return verifyMerkleProof(blockHashFromHeader(headerHex), height, branch, rootInHeaderByteOrder);
  } catch {
    return false;
  }
}

function targetFromBits(bits: number): bigint {
  return BigInt(`0x${bitcoin.Block.calculateTarget(bits).toString('hex')}`);
}

export function hasEnoughWork(headerHex: string, checkpoint?: HeaderCheckpoint): boolean {
  try {
    const block = bitcoin.Block.fromHex(headerHex);
    if (!block.checkProofOfWork()) return false;
    if (!checkpoint) return true;
    const easiestTargetAllowed = targetFromBits(checkpoint.bits) * MAX_TARGET_GROWTH_SINCE_CHECKPOINT;
    return targetFromBits(block.bits) <= easiestTargetAllowed;
  } catch {
    return false;
  }
}
