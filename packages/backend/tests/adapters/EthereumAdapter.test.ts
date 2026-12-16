import { ethers } from 'ethers';
import { resetChromeStorage } from '../helpers/chromeMock';
import {
  getFetchCalls,
  installFetchMock,
  jsonResponse,
  mockFetch,
  resetFetchMock,
  restoreFetch,
} from '../helpers/fetchMock';
import { EthereumAdapter, parseIndexerTransactions } from '../../src/adapters/EthereumAdapter';
import { ChainType } from '../../src/adapters/IChainAdapter';
import { ERC20_TOKEN_DEFINITIONS, getErc20ContractAddress } from '../../src/adapters/erc20TokenDefinitions';
import { assetPriceService } from '../../src/modules/assetPriceService';
import { chainBalanceCache } from '../../src/modules/chainBalanceCache';
import { chainTransactionHistoryCache } from '../../src/modules/chainTransactionHistoryCache';
import { Network } from '../../src/types/electrum';
import { preferenceManager, defaultPreferences } from '../../src/preferenceManager';

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const USDT_MAINNET = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const TX_HASH = '0x' + 'ab'.repeat(32);

/** A USDT transfer row as Blockscout and Routescan return it from `tokentx`. It has no isError field. */
const usdtTransferRow = {
  blockNumber: '26037279',
  timeStamp: '1790131439',
  hash: '0x20cf21103cf1905ead489bd66b9bb0574b5f91e9f954a523004cd8bf637edc73',
  nonce: '0',
  blockHash: '0xfc4e798093e26d42cca4c20e98a06ff6e8aee23b122d813755d888d85d4a2a78',
  from: '0xb3ee029bad05648d64ea36a8b78a703a1d24f913',
  contractAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  to: '0xc2648a4c18d19ec15bcf885b8917ce8b407eb921',
  value: '11100000',
  tokenName: 'Tether',
  tokenSymbol: 'USDT',
  tokenDecimal: '6',
  transactionIndex: '184',
  gas: '46479',
  gasPrice: '53110812',
  gasUsed: '46097',
  cumulativeGasUsed: '40919984',
  input: 'deprecated',
  confirmations: '6185',
};

describe('ERC20_TOKEN_DEFINITIONS', () => {
  it('contains USDT on mainnet only', () => {
    expect(ERC20_TOKEN_DEFINITIONS.USDT.contracts[Network.Mainnet]).toMatch(/^0x[a-fA-F0-9]{40}$/);
    expect(ERC20_TOKEN_DEFINITIONS.USDT.contracts[Network.Testnet]).toBeUndefined();
  });

  it('contains USDC with mainnet + testnet contracts', () => {
    expect(ERC20_TOKEN_DEFINITIONS.USDC.contracts[Network.Mainnet]).toMatch(/^0x[a-fA-F0-9]{40}$/);
    expect(ERC20_TOKEN_DEFINITIONS.USDC.contracts[Network.Testnet]).toMatch(/^0x[a-fA-F0-9]{40}$/);
  });

  it('has no contract under two tokens', () => {
    for (const network of [Network.Mainnet, Network.Testnet]) {
      const addresses = Object.values(ERC20_TOKEN_DEFINITIONS)
        .map(token => token.contracts[network]?.toLowerCase())
        .filter(Boolean);
      expect(new Set(addresses).size).toBe(addresses.length);
    }
  });
});

describe('getErc20ContractAddress', () => {
  it('resolves a known token by symbol+network', () => {
    expect(getErc20ContractAddress('USDT', Network.Mainnet)).toBe(
      ERC20_TOKEN_DEFINITIONS.USDT.contracts[Network.Mainnet],
    );
  });
  it('returns undefined for unknown tokens', () => {
    expect(getErc20ContractAddress('UNKNOWN', Network.Mainnet)).toBeUndefined();
  });
});

describe('parseIndexerTransactions — untrusted response validation', () => {
  const validTx = {
    hash: TX_HASH,
    from: '0x1111111111111111111111111111111111111111',
    to: '0x2222222222222222222222222222222222222222',
    value: '1000000000000000000',
    gasUsed: '21000',
    gasPrice: '1000000000',
    timeStamp: '1700000000',
    confirmations: '10',
    isError: '0',
  };

  it('parses a well-formed response', () => {
    const txs = parseIndexerTransactions({ status: '1', result: [validTx] });
    expect(txs).toHaveLength(1);
    expect(txs[0].hash).toBe(TX_HASH);
    expect(txs[0].amount).toBe(1);
    expect(txs[0].confirmations).toBe(10);
    expect(txs[0].status).toBe('confirmed');
  });

  it('returns [] for a non-object, wrong-status, or non-array response', () => {
    expect(parseIndexerTransactions(null)).toEqual([]);
    expect(parseIndexerTransactions('garbage')).toEqual([]);
    expect(parseIndexerTransactions(['x'])).toEqual([]);
    expect(parseIndexerTransactions({ status: '0', result: [validTx] })).toEqual([]);
    expect(parseIndexerTransactions({ status: '1', result: 'nope' })).toEqual([]);
  });

  it('drops entries with missing or non-integer numeric fields (no NaN leaks through)', () => {
    const result = [
      { ...validTx, value: undefined },
      { ...validTx, gasUsed: 'abc' },
      { ...validTx, confirmations: '1.5' },
      { ...validTx, timeStamp: 'not-a-number' },
      validTx,
    ];
    const txs = parseIndexerTransactions({ status: '1', result });
    expect(txs).toHaveLength(1);
    expect(txs[0].hash).toBe(TX_HASH);
    expect(Number.isNaN(txs[0].timestamp)).toBe(false);
    expect(Number.isNaN(txs[0].confirmations)).toBe(false);
  });

  it('drops rows with oversized digit-only numeric fields without throwing', () => {
    const result = [
      { ...validTx, value: '1'.repeat(100) },
      { ...validTx, gasUsed: '9'.repeat(20) },
      { ...validTx, gasPrice: '9'.repeat(40) },
      { ...validTx, timeStamp: '9'.repeat(20) },
      { ...validTx, confirmations: '9'.repeat(20) },
      validTx,
    ];
    let txs: ReturnType<typeof parseIndexerTransactions> = [];
    expect(() => {
      txs = parseIndexerTransactions({ status: '1', result });
    }).not.toThrow();
    expect(txs).toHaveLength(1);
    expect(txs[0].hash).toBe(TX_HASH);
  });

  it('drops rows whose hash is not a transaction hash, so it can never steer a link', () => {
    const HEX64 = 'ab'.repeat(32);
    const result = [
      { ...validTx, hash: '../../../../settings/advanced/reveal-seed?' },
      { ...validTx, hash: '../address/0x3333333333333333333333333333333333333333' },
      { ...validTx, hash: `0x${HEX64}#x` },
      { ...validTx, hash: `0x${HEX64}?q=1` },
      { ...validTx, hash: `0x${HEX64}/../../settings` },
      { ...validTx, hash: '%2e%2e%2fsettings' },
      { ...validTx, hash: ` 0x${HEX64}` },
      { ...validTx, hash: `0x${HEX64}\n` },
      { ...validTx, hash: `0x${HEX64.slice(1)}` },
      { ...validTx, hash: `0x${HEX64}a` },
      { ...validTx, hash: `0x${'g'.repeat(64)}` },
      { ...validTx, hash: HEX64 },
      validTx,
    ];
    const txs = parseIndexerTransactions({ status: '1', result });
    expect(txs.map(tx => tx.hash)).toEqual([TX_HASH]);
  });

  it('drops token rows with malformed or oversized tokenDecimal', () => {
    const result = [
      { ...validTx, tokenDecimal: '1e309' },
      { ...validTx, tokenDecimal: '999' },
      { ...validTx, tokenDecimal: '6' },
    ];
    const txs = parseIndexerTransactions({ status: '1', result }, '0xtoken');
    expect(txs).toHaveLength(1);
    expect(txs[0].amount).toBe(parseFloat(ethers.formatUnits('1000000000000000000', 6)));
  });

  it('parses token transfer rows, which carry no isError field', () => {
    const txs = parseIndexerTransactions({ status: '1', result: [usdtTransferRow] }, USDT_MAINNET);
    expect(txs).toHaveLength(1);
    expect(txs[0].amount).toBe(11.1);
    expect(txs[0].status).toBe('confirmed');
  });

  it('keeps each transfer event when one transaction emits several', () => {
    const toMerchant = usdtTransferRow;
    const toFeeWallet = { ...usdtTransferRow, to: '0x3333333333333333333333333333333333333333', value: '100000' };
    const txs = parseIndexerTransactions({ status: '1', result: [toMerchant, toFeeWallet, toMerchant] }, USDT_MAINNET);

    expect(txs.map(tx => tx.hash)).toEqual([toMerchant.hash, toMerchant.hash, toMerchant.hash]);
    expect(new Set(txs.map(tx => tx.historyId)).size).toBe(3);
  });

  it('identifies native transactions by their hash', () => {
    const [tx] = parseIndexerTransactions({ status: '1', result: [{ ...validTx, hash: '0x' + 'AB'.repeat(32) }] });
    expect(tx.historyId).toBe(TX_HASH);
  });

  it('still requires isError on native transaction rows', () => {
    const { isError, ...nativeRowWithoutIsError } = validTx;
    void isError;
    expect(parseIndexerTransactions({ status: '1', result: [nativeRowWithoutIsError] })).toEqual([]);
  });

  it('drops a row whose isError is present but not a string', () => {
    expect(parseIndexerTransactions({ status: '1', result: [{ ...validTx, isError: 1 }] })).toEqual([]);
    expect(
      parseIndexerTransactions({ status: '1', result: [{ ...usdtTransferRow, isError: 1 }] }, USDT_MAINNET),
    ).toEqual([]);
  });

  it('defaults to 18 decimals when tokenDecimal is absent on a token row', () => {
    const txs = parseIndexerTransactions({ status: '1', result: [validTx] }, '0xtoken');
    expect(txs).toHaveLength(1);
    expect(txs[0].amount).toBe(parseFloat(ethers.formatUnits('1000000000000000000', 18)));
  });
});

describe('EthereumAdapter — metadata + key derivation', () => {
  beforeEach(async () => {
    resetChromeStorage();
    Object.defineProperty(preferenceManager, 'preferences', {
      value: { ...defaultPreferences },
      writable: true,
      configurable: true,
    });
  });

  it('exposes ETH metadata', () => {
    const a = new EthereumAdapter();
    expect(a.chainType).toBe(ChainType.Ethereum);
    expect(a.symbol).toBe('ETH');
    expect(a.decimals).toBe(18);
  });

  it('initWithMnemonic + deriveAddress yield BIP-44 addresses for the canonical test mnemonic', () => {
    const a = new EthereumAdapter();
    a.initWithMnemonic(TEST_MNEMONIC, 0);
    const a0 = a.deriveAddress(0, 0);
    const a1 = a.deriveAddress(0, 1);
    expect(a0).toMatch(/^0x[a-fA-F0-9]{40}$/);
    expect(a1).toMatch(/^0x[a-fA-F0-9]{40}$/);
    expect(a0).not.toEqual(a1);
    expect(a0.toLowerCase()).toBe('0x9858effd232b4033e47d90003d41ec34ecaeda94');
  });

  it('deriveAddress throws when initWithMnemonic was not called', () => {
    const a = new EthereumAdapter();
    expect(() => a.deriveAddress(0, 0)).toThrow(/not initialized/);
  });

  it('clearKeys() drops the in-memory hd node', () => {
    const a = new EthereumAdapter();
    a.initWithMnemonic(TEST_MNEMONIC, 0);
    a.clearKeys();
    expect(() => a.deriveAddress(0, 0)).toThrow(/not initialized/);
  });

  it('getReceivingAddress uses the active address index seeded by initWithMnemonic', () => {
    const a = new EthereumAdapter();
    a.initWithMnemonic(TEST_MNEMONIC, 3);
    expect(a.getReceivingAddress()).toBe(a.deriveAddress(0, 3));
  });

  it('disconnect() is idempotent and does not throw', async () => {
    const a = new EthereumAdapter();
    await a.disconnect();
    await a.disconnect();
  });
});

describe('EthereumAdapter — estimateFee', () => {
  beforeEach(() => {
    Object.defineProperty(preferenceManager, 'preferences', {
      value: { ...defaultPreferences, fiatCurrency: 'EUR' },
      writable: true,
      configurable: true,
    });
    jest.spyOn(assetPriceService, 'getUsdPrices').mockResolvedValue({ ethereum: 2000 });
  });

  afterEach(() => jest.restoreAllMocks());

  it('tags each fee with the currency it was priced in', async () => {
    const adapter = new EthereumAdapter();
    stubFeeReads(adapter);

    const estimates = await adapter.estimateFee('0x2222222222222222222222222222222222222222');

    expect(estimates.map(e => e.fiatCurrency)).toEqual(['EUR', 'EUR', 'EUR']);
    expect(assetPriceService.getUsdPrices).toHaveBeenCalledWith(['ethereum'], 'eur');
  });

  it('tags each quote with the network it was taken on', async () => {
    const adapter = new EthereumAdapter();
    await adapter.init(Network.Testnet);
    stubFeeReads(adapter);

    const estimates = await adapter.estimateFee('0x2222222222222222222222222222222222222222');

    expect(estimates.map(e => e.sendOptions?.network)).toEqual([Network.Testnet, Network.Testnet, Network.Testnet]);
  });
});

/** Replaces the RPC reads estimateFee makes with a flat 20 gwei gas price. */
function stubFeeReads(adapter: EthereumAdapter): void {
  const internals = adapter as unknown as Record<string, unknown>;
  internals.provider = {
    getFeeData: async () => ({ gasPrice: BigInt('20000000000') }),
    getBlock: async () => null,
  };
  internals.getRecentFeeMarket = async () => null;
  internals.getRpcPriorityFee = async () => null;
}

describe('EthereumAdapter — sendPayment network binding', () => {
  const TO = '0x2222222222222222222222222222222222222222';

  beforeEach(() => {
    Object.defineProperty(preferenceManager, 'preferences', {
      value: { ...defaultPreferences },
      writable: true,
      configurable: true,
    });
    jest.spyOn(assetPriceService, 'getUsdPrices').mockResolvedValue({ ethereum: 2000 });
  });

  afterEach(() => jest.restoreAllMocks());

  function spyOnCreateProvider(adapter: EthereumAdapter) {
    return jest.spyOn(
      adapter as unknown as { createProvider: (url: string, timeoutMs?: number) => ethers.JsonRpcProvider },
      'createProvider',
    );
  }

  it('refuses a Sepolia quote after a switch to mainnet, before it builds a transaction', async () => {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    await adapter.init(Network.Testnet);
    stubFeeReads(adapter);
    const [quote] = await adapter.estimateFee(TO);

    await adapter.init(Network.Mainnet);
    const createProvider = spyOnCreateProvider(adapter);

    await expect(adapter.sendPayment(TO, '0.5', quote.sendOptions)).rejects.toThrow(
      'This send does not match the active Ethereum network',
    );
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('refuses a token quote from another network instead of calling its contract here', async () => {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    await adapter.init(Network.Mainnet);
    const createProvider = spyOnCreateProvider(adapter);

    await expect(
      adapter.sendPayment(TO, '10', {
        network: Network.Testnet,
        tokenSymbol: 'USDT',
        tokenAddress: '0x3333333333333333333333333333333333333333',
        gasLimit: '65000',
        gasPriceWei: '20000000000',
      }),
    ).rejects.toThrow('This send does not match the active Ethereum network');
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('refuses a send that does not say which network it was quoted on', async () => {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    await adapter.init(Network.Mainnet);
    const createProvider = spyOnCreateProvider(adapter);

    await expect(adapter.sendPayment(TO, '0.5', { gasLimit: '21000', gasPriceWei: '20000000000' })).rejects.toThrow(
      'This send does not match the active Ethereum network',
    );
    await expect(adapter.sendPayment(TO, '0.5')).rejects.toThrow(
      'This send does not match the active Ethereum network',
    );
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('goes ahead with a quote from the active network', async () => {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    await adapter.init(Network.Testnet);
    stubFeeReads(adapter);
    const [quote] = await adapter.estimateFee(TO);
    const createProvider = spyOnCreateProvider(adapter);

    // A zero amount stops the send after the network check, before anything is broadcast.
    await expect(adapter.sendPayment(TO, '0', quote.sendOptions)).rejects.toThrow('greater than 0');
    expect(createProvider).toHaveBeenCalledTimes(1);
  });
});

describe('EthereumAdapter — estimateMaxSend', () => {
  const GAS_LIMIT = '21000';
  const MAX_FEE_PER_GAS_WEI = '30000000000'; // 30 gwei
  const RESERVE_WEI = BigInt(GAS_LIMIT) * BigInt(MAX_FEE_PER_GAS_WEI);

  function adapterWithBalance(balanceWei: bigint, tokenBalance?: bigint): EthereumAdapter {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    const provider = {
      getBalance: async () => balanceWei,
      call: async () => ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [tokenBalance ?? BigInt(0)]),
      getFeeData: async () => ({ maxFeePerGas: BigInt(MAX_FEE_PER_GAS_WEI), gasPrice: BigInt(MAX_FEE_PER_GAS_WEI) }),
    };
    (adapter as unknown as { provider: unknown }).provider = provider;
    return adapter;
  }

  it('nets the reserve gas cost off the balance in wei', async () => {
    const balanceWei = ethers.parseEther('1');
    const adapter = adapterWithBalance(balanceWei);

    const estimate = await adapter.estimateMaxSend('0x2222222222222222222222222222222222222222', {
      gasLimit: GAS_LIMIT,
      maxFeePerGasWei: MAX_FEE_PER_GAS_WEI,
      maxPriorityFeePerGasWei: '1000000000',
    });

    expect(estimate.amountString).toBe(ethers.formatEther(balanceWei - RESERVE_WEI));
    expect(estimate.fee).toBe(parseFloat(ethers.formatEther(RESERVE_WEI)));
  });

  // The node rejects the transaction unless value + gasLimit * maxFeePerGas fits inside the
  // balance, so the quoted max must never round up past it.
  // The quote is what the popup sends verbatim; anything trimmed off is stranded in the account.
  it('quotes the sweep to the wei, leaving nothing behind', async () => {
    const balanceWei = BigInt('1234567890123456789');
    const adapter = adapterWithBalance(balanceWei);

    const estimate = await adapter.estimateMaxSend('0x2222222222222222222222222222222222222222', {
      gasLimit: GAS_LIMIT,
      maxFeePerGasWei: MAX_FEE_PER_GAS_WEI,
    });

    expect(ethers.parseEther(estimate.amountString)).toBe(balanceWei - RESERVE_WEI);
  });

  it('quotes an amount the balance still covers once gas is added, down to the wei', async () => {
    const balanceWei = BigInt('1234567890123456789');
    const adapter = adapterWithBalance(balanceWei);

    const estimate = await adapter.estimateMaxSend('0x2222222222222222222222222222222222222222', {
      gasLimit: GAS_LIMIT,
      maxFeePerGasWei: MAX_FEE_PER_GAS_WEI,
    });

    expect(ethers.parseEther(estimate.amountString) + RESERVE_WEI).toBeLessThanOrEqual(balanceWei);
  });

  it('returns zero rather than a negative amount when gas exceeds the balance', async () => {
    const adapter = adapterWithBalance(BigInt(1));

    const estimate = await adapter.estimateMaxSend('0x2222222222222222222222222222222222222222', {
      gasLimit: GAS_LIMIT,
      maxFeePerGasWei: MAX_FEE_PER_GAS_WEI,
    });

    expect(estimate.amountString).toBe('0.0');
    expect(estimate.amount).toBe(0);
  });

  it('falls back to the network fee data when no fee options are supplied', async () => {
    const balanceWei = ethers.parseEther('2');
    const adapter = adapterWithBalance(balanceWei);

    const estimate = await adapter.estimateMaxSend('0x2222222222222222222222222222222222222222');

    expect(estimate.amountString).toBe(ethers.formatEther(balanceWei - RESERVE_WEI));
  });

  it('offers the whole token balance, since gas is paid in ETH', async () => {
    const tokenBalance = BigInt('12345678'); // 12.345678 USDT
    const adapter = adapterWithBalance(ethers.parseEther('1'), tokenBalance);

    const estimate = await adapter.estimateMaxSend('0x2222222222222222222222222222222222222222', {
      gasLimit: '65000',
      maxFeePerGasWei: MAX_FEE_PER_GAS_WEI,
      tokenSymbol: 'USDT',
    });

    expect(estimate.amountString).toBe('12.345678');
    expect(estimate.fee).toBe(parseFloat(ethers.formatEther(BigInt(65000) * BigInt(MAX_FEE_PER_GAS_WEI))));
  });

  it('rejects a token that has no contract on the active network', async () => {
    const adapter = adapterWithBalance(ethers.parseEther('1'));
    await adapter.init(Network.Mainnet);
    (adapter as unknown as { provider: unknown }).provider = { getBalance: async () => BigInt(0) };

    await expect(
      adapter.estimateMaxSend('0x2222222222222222222222222222222222222222', { tokenSymbol: 'NOPE' }),
    ).rejects.toThrow(/unavailable on this network/);
  });
});

describe('EthereumAdapter — balance reads', () => {
  const USDT_RAW = BigInt('1054470000'); // 1,054.47 USDT
  const MAINNET_RPC_URLS = (EthereumAdapter as unknown as { PUBLIC_RPC: Record<Network, string[]> }).PUBLIC_RPC[
    Network.Mainnet
  ];

  type FakeRpc = { getBalance: () => Promise<bigint>; call: () => Promise<string> };

  const healthyRpc = (usdtRaw = USDT_RAW): FakeRpc => ({
    getBalance: async () => BigInt(0),
    call: async () => ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [usdtRaw]),
  });

  const downRpc = (): FakeRpc => ({
    getBalance: async () => {
      throw new Error('rpc down');
    },
    call: async () => {
      throw new Error('rpc down');
    },
  });

  /** Mainnet adapter whose endpoints map, in list order, to the given fake RPCs. Other URLs get `otherRpc`. */
  async function adapterWithRpcs(
    rpcs: FakeRpc[],
    otherRpc?: FakeRpc,
  ): Promise<{ adapter: EthereumAdapter; createdUrls: string[] }> {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    const createdUrls: string[] = [];
    (adapter as unknown as { createProvider: (url: string) => FakeRpc | undefined }).createProvider = url => {
      createdUrls.push(url);
      return rpcs[MAINNET_RPC_URLS.indexOf(url)] ?? otherRpc;
    };
    await adapter.init(Network.Mainnet);
    return { adapter, createdUrls };
  }

  beforeEach(async () => {
    resetChromeStorage();
    await chainBalanceCache.clear();
    Object.defineProperty(preferenceManager, 'preferences', {
      value: { ...defaultPreferences },
      writable: true,
      configurable: true,
    });
    jest.spyOn(assetPriceService, 'getUsdPrices').mockResolvedValue({ ethereum: 2000, tether: 1 });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('reads the USDT balance on-chain', async () => {
    const { adapter } = await adapterWithRpcs([healthyRpc(), healthyRpc(), healthyRpc()]);

    const balance = await adapter.getBalance();

    expect(balance.tokens?.USDT.balance).toBe(1054.47);
    expect(balance.tokens?.USDT.balanceFiat).toBe(1054.47);
  });

  it('falls back to the next endpoint and stays on the one that answered', async () => {
    const { adapter, createdUrls } = await adapterWithRpcs([downRpc(), healthyRpc(), healthyRpc()]);

    expect((await adapter.getBalance()).tokens?.USDT.balance).toBe(1054.47);
    expect((await adapter.getBalance()).tokens?.USDT.balance).toBe(1054.47);
    expect(createdUrls).toEqual([MAINNET_RPC_URLS[0], MAINNET_RPC_URLS[1]]);
  });

  it('does not let overlapping reads skip the endpoint that works', async () => {
    const { adapter, createdUrls } = await adapterWithRpcs([downRpc(), healthyRpc(), downRpc()]);

    const results = await Promise.allSettled([adapter.getBalance(), adapter.getBalance()]);
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled']);

    const providersCreated = createdUrls.length;
    await adapter.getBalance();
    expect(createdUrls).toHaveLength(providersCreated);
  });

  it('rejects a refresh that spans a network switch instead of caching mixed networks', async () => {
    const switcher: { adapter?: EthereumAdapter } = {};
    const switchesNetworkMidRead: FakeRpc = {
      ...healthyRpc(),
      getBalance: async () => {
        await switcher.adapter?.init(Network.Testnet);
        return BigInt(0);
      },
    };
    const { adapter } = await adapterWithRpcs([switchesNetworkMidRead, healthyRpc(), healthyRpc()], healthyRpc());
    switcher.adapter = adapter;
    const address = adapter.getReceivingAddress();

    await expect(adapter.getBalance()).rejects.toThrow('network changed');
    expect(await chainBalanceCache.get({ chain: ChainType.Ethereum, network: Network.Mainnet, address })).toBeNull();
  });

  it('moves on when an endpoint stalls', async () => {
    jest.useFakeTimers();
    const stalled: FakeRpc = { getBalance: () => new Promise<bigint>(() => {}), call: () => new Promise(() => {}) };
    const { adapter } = await adapterWithRpcs([stalled, healthyRpc(), healthyRpc()]);

    const pending = adapter.getBalance();
    await jest.advanceTimersByTimeAsync(8_000);

    expect((await pending).tokens?.USDT.balance).toBe(1054.47);
  });

  it('rejects instead of reporting zero when the token read fails everywhere', async () => {
    const tokenReadFails = (): FakeRpc => ({ ...healthyRpc(), call: downRpc().call });
    const { adapter } = await adapterWithRpcs([tokenReadFails(), tokenReadFails(), tokenReadFails()]);

    await expect(adapter.getBalance()).rejects.toThrow('rpc down');
    expect(await adapter.getCachedBalance()).toBeNull();
  });

  it('tags the balance and its cached copy with the pricing currency', async () => {
    preferenceManager.get().fiatCurrency = 'EUR';
    const { adapter } = await adapterWithRpcs([healthyRpc(), healthyRpc(), healthyRpc()]);

    const balance = await adapter.getBalance();

    expect(balance.fiatCurrency).toBe('EUR');
    expect(assetPriceService.getUsdPrices).toHaveBeenCalledWith(expect.anything(), 'eur');
    expect((await adapter.getCachedBalance())?.fiatCurrency).toBe('EUR');
  });

  it('returns the balance it read even when saving it to storage fails', async () => {
    const { adapter } = await adapterWithRpcs([healthyRpc(), healthyRpc(), healthyRpc()]);
    jest
      .spyOn(chrome.storage.local, 'set')
      .mockImplementation(() => Promise.reject(new Error('QUOTA_BYTES quota exceeded')));

    const balance = await adapter.getBalance();

    expect(balance.tokens?.USDT.balance).toBe(1054.47);
  });
});

describe('EthereumAdapter — RPC request timeouts', () => {
  const ETHERS_DEFAULT_TIMEOUT_MS = 300_000;

  it('bounds every request made through a read provider', async () => {
    const adapter = new EthereumAdapter();
    await adapter.init(Network.Mainnet);

    const provider = (adapter as unknown as { provider: ethers.JsonRpcProvider }).provider;
    expect(provider._getConnection().timeout).toBe(8_000);
  });

  it("keeps ethers' default timeout for sends so a slow broadcast is not reported as failed", async () => {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    await adapter.init(Network.Mainnet);
    const createProvider = jest.spyOn(
      adapter as unknown as { createProvider: (url: string, timeoutMs?: number) => ethers.JsonRpcProvider },
      'createProvider',
    );

    await expect(
      adapter.sendPayment('0x2222222222222222222222222222222222222222', '0', { network: Network.Mainnet }),
    ).rejects.toThrow('greater than 0');

    const sendProvider = createProvider.mock.results.at(-1)?.value as ethers.JsonRpcProvider;
    expect(sendProvider._getConnection().timeout).toBe(ETHERS_DEFAULT_TIMEOUT_MS);
  });
});

describe('EthereumAdapter — transaction history', () => {
  beforeAll(() => installFetchMock());
  afterAll(() => restoreFetch());

  beforeEach(async () => {
    resetChromeStorage();
    resetFetchMock();
    await chainTransactionHistoryCache.clear();
  });

  afterEach(() => jest.useRealTimers());

  async function usdtAdapter(): Promise<EthereumAdapter> {
    const adapter = new EthereumAdapter();
    adapter.initWithMnemonic(TEST_MNEMONIC, 0);
    await adapter.init(Network.Mainnet);
    return adapter;
  }

  const INDEXERS = /blockscout\.com|routescan\.io/;
  const calledHosts = () => getFetchCalls().map(call => new URL(call.url).host);

  it('falls back to Routescan when Blockscout fails', async () => {
    mockFetch('blockscout.com', () => jsonResponse({}, { status: 503 }));
    mockFetch('routescan.io', () => jsonResponse({ status: '1', message: 'OK', result: [usdtTransferRow] }));
    const adapter = await usdtAdapter();

    const history = await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(history.map(tx => tx.hash)).toEqual([usdtTransferRow.hash]);
    expect(calledHosts()).toEqual(['eth.blockscout.com', 'api.routescan.io']);
  });

  const CANONICAL_BLOCK = '0xcanonical';
  const ORPHANED_BLOCK = '0xorphaned';

  /** Answers receipt lookups on every RPC endpoint with `lookup`. */
  function withReceipts(adapter: EthereumAdapter, lookup: (hash: string) => Promise<{ blockHash: string } | null>) {
    const provider = { getTransactionReceipt: jest.fn(lookup) };
    const internals = adapter as unknown as { provider: unknown; createProvider: () => unknown };
    internals.provider = provider;
    internals.createProvider = () => provider;
    return provider.getTransactionReceipt;
  }

  it('keeps only the canonical block when a reorged transaction is listed in two', async () => {
    const orphanedEvents = [
      { ...usdtTransferRow, blockHash: ORPHANED_BLOCK },
      { ...usdtTransferRow, blockHash: ORPHANED_BLOCK, value: '5000000' },
    ];
    const canonicalEvent = { ...usdtTransferRow, blockHash: CANONICAL_BLOCK };
    mockFetch(INDEXERS, () =>
      jsonResponse({ status: '1', message: 'OK', result: [...orphanedEvents, canonicalEvent] }),
    );
    const adapter = await usdtAdapter();
    withReceipts(adapter, async () => ({ blockHash: CANONICAL_BLOCK }));

    const history = await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(history.map(tx => tx.amount)).toEqual([11.1]);
  });

  it('keeps the canonical copy of a reorged ETH transaction', async () => {
    const nativeRow = { ...usdtTransferRow, isError: '0' };
    mockFetch(INDEXERS, () =>
      jsonResponse({
        status: '1',
        message: 'OK',
        result: [
          { ...nativeRow, blockHash: ORPHANED_BLOCK, timeStamp: '1790131400' },
          { ...nativeRow, blockHash: CANONICAL_BLOCK, timeStamp: '1790131439' },
        ],
      }),
    );
    const adapter = await usdtAdapter();
    withReceipts(adapter, async () => ({ blockHash: CANONICAL_BLOCK }));

    const history = await adapter.getTransactionHistory();

    expect(history.map(tx => tx.timestamp)).toEqual([1790131439]);
  });

  it('drops a reorged transaction the chain no longer has, and keeps the rest', async () => {
    const otherTransfer = { ...usdtTransferRow, hash: `0x${'ab'.repeat(32)}`, blockHash: '0xother' };
    mockFetch(INDEXERS, () =>
      jsonResponse({
        status: '1',
        message: 'OK',
        result: [
          { ...usdtTransferRow, blockHash: CANONICAL_BLOCK },
          { ...usdtTransferRow, blockHash: ORPHANED_BLOCK },
          otherTransfer,
        ],
      }),
    );
    const adapter = await usdtAdapter();
    withReceipts(adapter, async () => null);

    const history = await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(history.map(tx => tx.hash)).toEqual([otherTransfer.hash]);
  });

  it('moves to the next indexer when no RPC can place a reorged transaction', async () => {
    const otherTransfer = { ...usdtTransferRow, hash: `0x${'ab'.repeat(32)}`, blockHash: '0xother' };
    const canonicalTransfer = { ...usdtTransferRow, blockHash: CANONICAL_BLOCK };
    mockFetch('blockscout.com', () =>
      jsonResponse({
        status: '1',
        message: 'OK',
        result: [canonicalTransfer, { ...usdtTransferRow, blockHash: ORPHANED_BLOCK }, otherTransfer],
      }),
    );
    mockFetch('routescan.io', () =>
      jsonResponse({ status: '1', message: 'OK', result: [canonicalTransfer, otherTransfer] }),
    );
    const adapter = await usdtAdapter();
    withReceipts(adapter, async () => {
      throw new Error('rpc down');
    });

    const history = await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(history.map(tx => tx.hash).sort()).toStrictEqual([usdtTransferRow.hash, otherTransfer.hash].sort());
    expect(calledHosts()).toEqual(['eth.blockscout.com', 'api.routescan.io']);
  });

  /** Drops the in-memory copy so the next read comes from storage, as after a browser restart. */
  const reloadHistoryCache = () =>
    (chainTransactionHistoryCache as unknown as { caches: Map<string, unknown> }).caches.clear();

  it('only looks up receipts for transactions listed in more than one block', async () => {
    mockFetch(INDEXERS, () => jsonResponse({ status: '1', message: 'OK', result: [usdtTransferRow] }));
    const adapter = await usdtAdapter();
    const getReceipt = withReceipts(adapter, async () => ({ blockHash: CANONICAL_BLOCK }));

    await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });
    await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(getReceipt).not.toHaveBeenCalled();
  });

  it('tries Routescan when every Blockscout row fails validation', async () => {
    mockFetch('blockscout.com', () =>
      jsonResponse({ status: '1', message: 'OK', result: [{ ...usdtTransferRow, value: 'not-a-number' }] }),
    );
    mockFetch('routescan.io', () => jsonResponse({ status: '1', message: 'OK', result: [usdtTransferRow] }));
    const adapter = await usdtAdapter();

    const history = await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(history.map(tx => tx.hash)).toEqual([usdtTransferRow.hash]);
    expect(calledHosts()).toEqual(['eth.blockscout.com', 'api.routescan.io']);
  });

  it('keeps the valid rows when only some fail validation', async () => {
    const invalidRow = { ...usdtTransferRow, hash: '0xbad', value: 'not-a-number' };
    mockFetch(INDEXERS, () => jsonResponse({ status: '1', message: 'OK', result: [usdtTransferRow, invalidRow] }));
    const adapter = await usdtAdapter();

    const history = await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(history.map(tx => tx.hash)).toEqual([usdtTransferRow.hash]);
    expect(calledHosts()).toEqual(['eth.blockscout.com']);
  });

  it('only asks Routescan when Blockscout has failed', async () => {
    mockFetch(INDEXERS, () => jsonResponse({ status: '1', message: 'OK', result: [usdtTransferRow] }));
    const adapter = await usdtAdapter();

    await adapter.getTransactionHistory({ tokenSymbol: 'USDT' });

    expect(calledHosts()).toEqual(['eth.blockscout.com']);
  });

  it('uses the Sepolia indexers on testnet', async () => {
    mockFetch('blockscout.com', () => jsonResponse({}, { status: 503 }));
    mockFetch('routescan.io', () => jsonResponse({ status: '0', message: 'No transactions found', result: [] }));
    const adapter = await usdtAdapter();
    await adapter.init(Network.Testnet);

    await adapter.getTransactionHistory({ tokenSymbol: 'USDC' });

    const urls = getFetchCalls().map(call => call.url);
    expect(urls[0]).toContain('eth-sepolia.blockscout.com');
    expect(urls[1]).toContain('/network/testnet/evm/11155111/');
  });

  it('shows no history for a token with no contract on the active network', async () => {
    mockFetch(INDEXERS, () => jsonResponse({ status: '1', message: 'OK', result: [usdtTransferRow] }));
    const adapter = await usdtAdapter();
    await adapter.init(Network.Testnet);
    const [saved] = parseIndexerTransactions({ status: '1', result: [usdtTransferRow] }, USDT_MAINNET);
    await chainTransactionHistoryCache.merge(
      {
        chain: ChainType.Ethereum,
        network: Network.Testnet,
        address: adapter.getReceivingAddress(),
        assetKey: 'usdt',
      },
      [saved],
    );

    await expect(adapter.getCachedTransactionHistory({ tokenSymbol: 'USDT' })).resolves.toEqual([]);
    await expect(adapter.getTransactionHistory({ tokenSymbol: 'USDT' })).resolves.toEqual([]);
    expect(getFetchCalls()).toHaveLength(0);
  });

  it('rejects when every indexer returns an error, so the popup can say so', async () => {
    mockFetch(INDEXERS, () => jsonResponse({ status: '0', message: 'Max rate limit reached', result: null }));
    const adapter = await usdtAdapter();

    await expect(adapter.getTransactionHistory({ tokenSymbol: 'USDT' })).rejects.toThrow('Max rate limit reached');
  });

  it('rejects when every indexer is unreachable', async () => {
    mockFetch(INDEXERS, () => jsonResponse({}, { status: 503 }));
    const adapter = await usdtAdapter();

    await expect(adapter.getTransactionHistory({ tokenSymbol: 'USDT' })).rejects.toThrow('HTTP 503');
  });

  it('rejects a response body that is not an indexer payload', async () => {
    mockFetch(INDEXERS, () => jsonResponse(null));
    const adapter = await usdtAdapter();

    await expect(adapter.getTransactionHistory({ tokenSymbol: 'USDT' })).rejects.toThrow('malformed');
  });

  it('gives up on indexer requests that stall', async () => {
    jest.useFakeTimers();
    mockFetch(
      INDEXERS,
      (_url, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('indexer request aborted')));
        }),
    );
    const adapter = await usdtAdapter();

    const assertion = expect(adapter.getTransactionHistory({ tokenSymbol: 'USDT' })).rejects.toThrow('aborted');
    await jest.advanceTimersByTimeAsync(20_000);
    await assertion;
  });

  describe('history refresh lifecycle', () => {
    const indexerAnswers = (...rows: object[]) =>
      mockFetch(INDEXERS, () => jsonResponse({ status: '1', message: 'OK', result: rows }));
    const usdtScope = (adapter: EthereumAdapter) => ({
      chain: ChainType.Ethereum,
      network: Network.Mainnet,
      address: adapter.getReceivingAddress(),
      assetKey: 'usdt',
    });
    const storedAmounts = async (adapter: EthereumAdapter) => {
      reloadHistoryCache();
      return (await chainTransactionHistoryCache.get(usdtScope(adapter))).map(tx => tx.amount).sort();
    };
    const refresh = (adapter: EthereumAdapter) => adapter.getTransactionHistory({ tokenSymbol: 'USDT' });
    const secondEvent = { ...usdtTransferRow, to: '0x3333333333333333333333333333333333333333', value: '100000' };

    it('migrates a hash-keyed USDT record from older versions without duplicating it', async () => {
      const adapter = await usdtAdapter();
      const [parsed] = parseIndexerTransactions({ status: '1', result: [usdtTransferRow] }, USDT_MAINNET);
      const { historyId, blockHash, ...legacyRecord } = parsed;
      void historyId;
      void blockHash;
      await chainTransactionHistoryCache.merge(usdtScope(adapter), [legacyRecord]);
      reloadHistoryCache();
      indexerAnswers(usdtTransferRow);

      const history = await refresh(adapter);

      expect(history).toHaveLength(1);
      expect(history[0].historyId).toBeDefined();
      expect(await storedAmounts(adapter)).toStrictEqual([11.1]);
    });

    it('keeps distinct transfer events of one transaction across refreshes and reloads', async () => {
      const adapter = await usdtAdapter();
      indexerAnswers(usdtTransferRow, secondEvent);

      await refresh(adapter);
      reloadHistoryCache();
      const history = await refresh(adapter);

      expect(history.map(tx => tx.amount).sort()).toStrictEqual([0.1, 11.1]);
      expect(await storedAmounts(adapter)).toStrictEqual([0.1, 11.1]);
    });

    it('replaces a cached event from an abandoned block with the canonical one, in storage too', async () => {
      const adapter = await usdtAdapter();
      const getReceipt = withReceipts(adapter, async () => ({ blockHash: CANONICAL_BLOCK }));
      indexerAnswers({ ...usdtTransferRow, blockHash: ORPHANED_BLOCK, value: '10000000' });
      await refresh(adapter);

      reloadHistoryCache();
      resetFetchMock();
      indexerAnswers({ ...usdtTransferRow, blockHash: CANONICAL_BLOCK, value: '7000000' });
      const history = await refresh(adapter);

      expect(history.map(tx => tx.amount)).toStrictEqual([7]);
      expect(await storedAmounts(adapter)).toStrictEqual([7]);
      expect(getReceipt).toHaveBeenCalledTimes(1);
    });

    it('removes a transaction the chain no longer has from storage, even when no history remains', async () => {
      const adapter = await usdtAdapter();
      withReceipts(adapter, async () => null);
      indexerAnswers({ ...usdtTransferRow, blockHash: ORPHANED_BLOCK });
      await refresh(adapter);

      resetFetchMock();
      indexerAnswers(
        { ...usdtTransferRow, blockHash: ORPHANED_BLOCK },
        { ...usdtTransferRow, blockHash: '0xorphaned2' },
      );
      const history = await refresh(adapter);

      expect(history).toStrictEqual([]);
      expect(await storedAmounts(adapter)).toStrictEqual([]);
    });

    it('treats an RPC failure as an error, never as proof a transaction is gone', async () => {
      const adapter = await usdtAdapter();
      withReceipts(adapter, async () => {
        throw new Error('rpc down');
      });
      indexerAnswers({ ...usdtTransferRow, blockHash: CANONICAL_BLOCK });
      await refresh(adapter);

      resetFetchMock();
      indexerAnswers(
        { ...usdtTransferRow, blockHash: CANONICAL_BLOCK },
        { ...usdtTransferRow, blockHash: ORPHANED_BLOCK },
      );

      await expect(refresh(adapter)).rejects.toThrow('rpc down');
      expect(await storedAmounts(adapter)).toStrictEqual([11.1]);
    });

    it('abandons a refresh that spans a network switch before it touches the original cache', async () => {
      const adapter = await usdtAdapter();
      const getReceipt = withReceipts(adapter, async () => null);
      indexerAnswers({ ...usdtTransferRow, blockHash: CANONICAL_BLOCK });
      await refresh(adapter);

      resetFetchMock();
      let releaseBody!: (body: object) => void;
      const body = new Promise<object>(resolve => {
        releaseBody = resolve;
      });
      const fetchStarted = new Promise<void>(started =>
        mockFetch(INDEXERS, () => {
          started();
          return body.then(jsonResponse);
        }),
      );
      const pending = refresh(adapter);
      await fetchStarted;
      await adapter.init(Network.Testnet);
      releaseBody({
        status: '1',
        message: 'OK',
        result: [
          { ...usdtTransferRow, blockHash: CANONICAL_BLOCK },
          { ...usdtTransferRow, blockHash: ORPHANED_BLOCK },
        ],
      });

      await expect(pending).rejects.toThrow('network changed');
      expect(getReceipt).not.toHaveBeenCalled();
      expect(await storedAmounts(adapter)).toStrictEqual([11.1]);
    });
  });

  it('treats status "0" with an empty result as an empty history', async () => {
    mockFetch('blockscout.com', () => jsonResponse({ status: '0', message: 'No transactions found', result: [] }));
    const adapter = await usdtAdapter();

    await expect(adapter.getTransactionHistory({ tokenSymbol: 'USDT' })).resolves.toEqual([]);
  });

  describe('network binding', () => {
    const sepoliaRow = {
      historyId: '0xsepolia',
      hash: '0xsepolia',
      from: '0x1111111111111111111111111111111111111111',
      to: '0x2222222222222222222222222222222222222222',
      amount: 1,
      fee: 0.001,
      timestamp: 1_790_000_000,
      confirmations: 3,
      status: 'confirmed' as const,
      chain: ChainType.Ethereum,
    };

    // The adapter has switched to Sepolia while the popup still names mainnet.
    async function sepoliaAdapterWithSavedRow(): Promise<EthereumAdapter> {
      const adapter = new EthereumAdapter();
      adapter.initWithMnemonic(TEST_MNEMONIC, 0);
      await adapter.init(Network.Testnet);
      await chainTransactionHistoryCache.merge(
        { chain: ChainType.Ethereum, network: Network.Testnet, address: adapter.getReceivingAddress() },
        [sepoliaRow],
      );
      return adapter;
    }

    it('refuses a saved history read for another network', async () => {
      const adapter = await sepoliaAdapterWithSavedRow();

      await expect(adapter.getCachedTransactionHistory({ network: Network.Mainnet })).rejects.toThrow(
        'This history read does not match the active Ethereum network',
      );
    });

    it('refuses a history refresh for another network before it asks an indexer', async () => {
      mockFetch(INDEXERS, () => jsonResponse({ status: '1', message: 'OK', result: [] }));
      const adapter = await sepoliaAdapterWithSavedRow();

      await expect(adapter.getTransactionHistory({ network: Network.Mainnet })).rejects.toThrow(
        'This history read does not match the active Ethereum network',
      );
      expect(getFetchCalls()).toHaveLength(0);
    });

    it('reads history for the network it was asked for', async () => {
      const adapter = await sepoliaAdapterWithSavedRow();

      const history = await adapter.getCachedTransactionHistory({ network: Network.Testnet });

      expect(history.map(tx => tx.hash)).toEqual([sepoliaRow.hash]);
    });
  });
});
