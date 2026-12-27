import type { CreateWalletOptions } from './modules/wallet';
import type { SpendableUtxo, utxoSelectionResult } from './modules/utxoSelection';
import type { AddressEntry, TxEntry, UtxoEntry } from './types/cache';
import type { Network } from './types/electrum';
import type { Balance } from './types/wallet';
import type { FeeSizer } from './modules/feeService';
import { CacheType, ChangeType } from './types/cache';
import browser from 'webextension-polyfill';
import * as secp256k1 from '@bitcoinerlab/secp256k1';
import * as bitcoin from 'bitcoinjs-lib';
import { wallet } from './modules/wallet';
import { accountManager } from './accountManager';
import { defaultPreferences, preferenceManager, type Preferences } from './preferenceManager';
import { scanManager } from './scanManager';
import { SupersededConnectError, electrumService } from './modules/electrumService';
import { historyService } from './modules/txHistoryService';
import { feeService } from './modules/feeService';
import { logger } from './utils/logger';
import { selectUtxo } from './modules/utxoSelection';
import { coinKey, getAccountCacheKey, getCacheKey, selectByChain } from './utils/cache';
import { buildSpendPsbt } from './utils/psbt';
import { getBitcoinPrice } from './modules/blockonomics';
import { scriptTypeFromAddress } from './utils/crypto';
import { deleteSessionPassword, getSessionPassword } from './utils/sessionStorageHelper';
import { convertToSlip0132 } from './utils/xpubConverter';
import bs58check from 'bs58check';

bitcoin.initEccLib(secp256k1);

/**
 * Manages the wallet lifecycle, including initialization, restoration, creation,
 * account management, and preferences synchronization.
 */
export class WalletManager {
  // Lock and logout wait for a restore or switch still decrypting with a password it read earlier,
  // and a restore queued behind them reads the session password fresh and finds none.
  private sessionQueue: Promise<unknown> = Promise.resolve();
  private sessionGeneration = 0;

  /** Bumped by lock and logout; a caller reading the vault outside the queue compares it to spot a lock that landed meanwhile. */
  getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  private serializeSession<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.sessionQueue.then(fn, fn);
    this.sessionQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Initializes the wallet manager by loading preferences and initializing the wallet.
   * @returns {Promise<void>} A promise that resolves when initialization is complete.
   */
  async init(): Promise<void> {
    await wallet.init();
  }

  lock(): Promise<void> {
    return this.serializeSession(async () => {
      this.sessionGeneration += 1;
      wallet.clear();
      await deleteSessionPassword();
    });
  }

  lockIfSessionExpired(): Promise<boolean> {
    return this.serializeSession(async () => {
      if (await getSessionPassword()) return false;
      this.sessionGeneration += 1;
      wallet.clear();
      return true;
    });
  }

  logout(): Promise<void> {
    return this.serializeSession(async () => {
      this.sessionGeneration += 1;
      await accountManager.destroy();
      await scanManager.clearCache();
      await historyService.clearCache();
      await wallet.destroy();
      await preferenceManager.update(defaultPreferences);
      await deleteSessionPassword();
    });
  }

  switchNetwork(network: Network): Promise<boolean> {
    return this.serializeSession(() => this.runSwitchNetwork(network));
  }

  private async runSwitchNetwork(network: Network): Promise<boolean> {
    const sessionPassword = await getSessionPassword();
    if (!sessionPassword) return false;

    const previousPrefs = preferenceManager.get();
    const previousNetwork = previousPrefs.activeNetwork;
    const previousAccountIndex = previousPrefs.activeAccountIndex;
    electrumService.disconnect('switchNetwork');

    try {
      await preferenceManager.update({ activeNetwork: network });
      await wallet.restore(network, sessionPassword);
      scanManager.clear();
      await this.ensureDefaultAccount();
      await electrumService.init(network);
      await electrumService.connect();
      await accountManager.init(preferenceManager.get().activeAccountIndex);
      await scanManager.init();
      historyService.reset();
      return true;
    } catch (err) {
      // A newer switch already owns the connection and the preferences; rolling back here
      // would overwrite its state with ours.
      if (err instanceof SupersededConnectError) throw err;
      // A failed electrumService.connect() emits a reasonless 'disconnected'
      // which the background listener treats as a real drop and starts
      // reconnecting against the failed target. Re-tag the teardown with
      // 'switchNetwork' so the background cancels that in-flight retry
      // before we rebuild state for the previous network.
      electrumService.disconnect('switchNetwork');
      // Without a full rollback, the 'switchNetwork' disconnect reason suppresses
      // auto-reconnect and the wallet sits permanently on "Disconnected". We also
      // restore the previous account index — ensureDefaultAccount() may have moved
      // it before init/connect failed, which would otherwise leave the previous
      // network paired with the new network's account index.
      logger.error('switchNetwork failed, rolling back to previous network', err);
      await preferenceManager.update({
        activeNetwork: previousNetwork,
        activeAccountIndex: previousAccountIndex,
      });
      await wallet.restore(previousNetwork, sessionPassword).catch(() => undefined);
      await accountManager.init(previousAccountIndex).catch(() => undefined);
      scanManager.clear();
      await scanManager.init().catch(() => undefined);
      // Only reconnect after init for the previous network actually succeeded —
      // otherwise this.rpcClient is still the failed target-network client and
      // connect() would reach for the wrong server while prefs sit on previous.
      let restoredElectrum = false;
      try {
        await electrumService.init(previousNetwork);
        restoredElectrum = true;
      } catch (restoreErr) {
        logger.error('rollback electrum init failed', restoreErr);
      }
      if (restoredElectrum) {
        void electrumService.connect().catch(error => logger.error('rollback reconnect failed', error));
      } else {
        // The 'switchNetwork' teardown above told the background to stop retrying. Without a
        // reasonless event here nothing would ever reconnect.
        electrumService.disconnect();
      }
      throw err;
    }
  }

  /**
   * Switch only the EVM (Ethereum) network without affecting Bitcoin.
   * Updates the activeEvmNetwork preference only.
   */
  async switchEvmNetwork(network: Network) {
    await preferenceManager.update({ activeEvmNetwork: network });
    return true;
  }

  public switchAccount(accountListIndex: number): Promise<Preferences> {
    return this.serializeSession(() => this.runSwitchAccount(accountListIndex));
  }

  private async runSwitchAccount(accountListIndex: number): Promise<Preferences> {
    const account = accountManager.accounts[accountListIndex];
    if (!account) {
      throw new Error('Account not found');
    }

    const sessionPassword = await getSessionPassword();
    if (!sessionPassword) {
      throw new Error('Password is required');
    }

    const prefs = preferenceManager.get();
    const networkChanged = prefs.activeNetwork !== account.network;

    if (networkChanged) {
      const previousNetwork = prefs.activeNetwork;
      const previousAccountIndex = prefs.activeAccountIndex;
      try {
        electrumService.disconnect('switchNetwork');
        await preferenceManager.update({ activeNetwork: account.network, activeAccountIndex: accountListIndex });
        await wallet.restore(account.network, sessionPassword);
        await electrumService.init(account.network);
        await electrumService.connect();
        await accountManager.init(accountListIndex);
        scanManager.clear();
        await scanManager.init();
        historyService.reset();
        return preferenceManager.get();
      } catch (err) {
        if (err instanceof SupersededConnectError) throw err;
        // Re-tag the teardown so the background cancels any auto-reconnect
        // that the failed connect()'s reasonless 'disconnected' triggered.
        electrumService.disconnect('switchNetwork');
        logger.error('switchAccount network change failed, rolling back', err);
        await preferenceManager.update({ activeNetwork: previousNetwork, activeAccountIndex: previousAccountIndex });
        await wallet.restore(previousNetwork, sessionPassword).catch(() => undefined);
        await accountManager.init(previousAccountIndex).catch(() => undefined);
        scanManager.clear();
        await scanManager.init().catch(() => undefined);
        // Same guard as switchNetwork: only reconnect after rollback init
        // succeeds, otherwise we'd reconnect the failed target-network client.
        let restoredElectrum = false;
        try {
          await electrumService.init(previousNetwork);
          restoredElectrum = true;
        } catch (restoreErr) {
          logger.error('rollback electrum init failed', restoreErr);
        }
        if (restoredElectrum) {
          void electrumService.connect().catch(error => logger.error('rollback reconnect failed', error));
        }
        throw err;
      }
    }

    await this.setActiveAccountIndex(accountListIndex);
    scanManager.clear();
    await scanManager.init();
    historyService.reset();
    return preferenceManager.get();
  }

  async verifyPassword(password: string): Promise<boolean> {
    try {
      const success = await wallet.decryptVault(password);
      return !!success;
    } catch {
      return false;
    }
  }

  /**
   * Get current receiving/change address
   * @param changeType
   */
  public getAddress(changeType: ChangeType = ChangeType.External) {
    const nextIndex = selectByChain(scanManager.nextReceiveIndex, scanManager.nextChangeIndex, changeType);
    return this.deriveAddress(changeType === ChangeType.External ? 0 : 1, nextIndex);
  }

  /**
   * Aggregate confirmed/unconfirmed balance for the active account by summing UTXOs
   * from both external(0/receive) and internal(1/change) chains.
   */
  public async getBalance(options: { includeFiat?: boolean } = {}): Promise<Balance> {
    const activeAccount = accountManager.getActiveAccount();
    if (!activeAccount) {
      return { confirmed: 0, unconfirmed: 0, confirmedUsd: 0, unconfirmedUsd: 0 };
    }

    const receiveKey = getCacheKey(CacheType.Utxo, ChangeType.External);
    const changeKey = getCacheKey(CacheType.Utxo, ChangeType.Internal);
    const txKey = getCacheKey(CacheType.Tx, ChangeType.External);
    const payload = await browser.storage.local.get([receiveKey, changeKey, txKey]);

    const toPairs = (v: unknown): [number, UtxoEntry][] => (Array.isArray(v) ? (v as [number, UtxoEntry][]) : []);
    const receivePairs = toPairs(payload[receiveKey]);
    const changePairs = toPairs(payload[changeKey]);
    const ownChangeCoins = this.ownChangeCoins(payload[txKey]);

    let confirmed = 0;
    let unconfirmed = 0;

    const processUtxos = (pairs: [number, UtxoEntry][], isInternalChain: boolean) => {
      for (const [index, entry] of pairs) {
        if (!entry?.utxos) continue;
        for (const u of entry.utxos) {
          // 1. Strictly Confirmed: Has been mined into a block (height > 0)
          const isConfirmed = u.height && u.height > 0;

          // 2. Trusted Pending: unconfirmed change from a payment this wallet sent.
          // We trust our own change outputs immediately so the user's balance doesn't flicker/drop.
          const isTrustedChange = isInternalChain && !isConfirmed && ownChangeCoins.has(coinKey(index, u));

          if (isConfirmed || isTrustedChange) {
            confirmed += u.value;
          } else {
            unconfirmed += u.value;
          }
        }
      }
    };

    // External Chain (Receive): Only count as confirmed if actually mined
    processUtxos(receivePairs, false);

    // Internal Chain (Change): Count as confirmed if mined OR if it's our own pending change
    processUtxos(changePairs, true);

    let confirmedUsd = 0;
    let unconfirmedUsd = 0;
    if (options.includeFiat === false) return { confirmed, unconfirmed, confirmedUsd, unconfirmedUsd };

    try {
      const fiatCurrency = preferenceManager.get().fiatCurrency || 'USD';
      const rate = await getBitcoinPrice(fiatCurrency === 'BTC' ? 'USD' : fiatCurrency);
      confirmedUsd = (confirmed / 1e8) * rate;
      unconfirmedUsd = (unconfirmed / 1e8) * rate;
    } catch {
      console.error('Error getting Bitcoin price');
    }

    return { confirmed, unconfirmed, confirmedUsd, unconfirmedUsd };
  }

  public async getFeeEstimates(toAddress: string, amountSats?: number) {
    try {
      const account = accountManager.getActiveAccount();
      if (amountSats === undefined) {
        return await feeService.getFeeEstimates([], toAddress, account.network, account.scriptType);
      }
      const utxos = this.sweepableUtxos(await this.getUtxos());
      return await feeService.getFeeEstimatesAt(account.network, satPerVb =>
        this.paymentFeeSats(utxos, toAddress, amountSats, satPerVb),
      );
    } catch (error) {
      console.log(error);
      return undefined;
    }
  }

  private paymentFeeSats(utxos: SpendableUtxo[], toAddress: string, amountSats: number, satPerVb: number): number {
    const account = accountManager.getActiveAccount();
    const feeSizer = feeService.createFeeSizer(satPerVb, account.scriptType, scriptTypeFromAddress(toAddress));
    try {
      return selectUtxo(utxos, amountSats, feeSizer, feeService.DUST[account.scriptType]).fee;
    } catch {
      const feeOfSpendingEveryCoin = feeSizer(utxos.length, true);
      return feeOfSpendingEveryCoin;
    }
  }

  /**
   * UTXOs eligible for a sweep. Mirrors getBalance's spendable definition: confirmed external
   * UTXOs plus our own pending change (trusted immediately); never unconfirmed external deposits.
   */
  private sweepableUtxos(utxos: SpendableUtxo[]): SpendableUtxo[] {
    return utxos.filter(u => u.height > 0 || u.isOwnChange);
  }

  /** Inputs, fee, and amount for sweeping every spendable UTXO to `to` in one output, no change. */
  private sweepAmount(
    utxos: SpendableUtxo[],
    feeSizer: FeeSizer,
  ): { inputs: SpendableUtxo[]; amountSats: number; feeSats: number } {
    const inputs = this.sweepableUtxos(utxos);
    const total = inputs.reduce((sum, u) => sum + u.value, 0);
    const feeSats = feeSizer(inputs.length, false);
    return { inputs, amountSats: total - feeSats, feeSats };
  }

  public async getMaxSendAmount(
    toAddress: string,
    feerateSatPerVb: number,
  ): Promise<{ amountSats: number; feeSats: number }> {
    const utxos = await this.getUtxos();
    const account = accountManager.getActiveAccount();
    const toScript = scriptTypeFromAddress(toAddress);
    const feeSizer = feeService.createFeeSizer(feerateSatPerVb, account.scriptType, toScript);
    const { inputs, amountSats, feeSats } = this.sweepAmount(utxos, feeSizer);
    if (inputs.length === 0 || amountSats < feeService.DUST[toScript]) throw new Error('Insufficient funds');
    return { amountSats, feeSats };
  }

  private ownChangeCoins(txHistory: unknown): Set<string | undefined> {
    const payments = Array.isArray(txHistory) ? (txHistory as [string, TxEntry][]) : [];
    return new Set(payments.map(([, payment]) => payment.ownChangeCoin));
  }

  public async getUtxos(): Promise<SpendableUtxo[]> {
    // Storage keys written by ScanManager
    const rxUtxoKey = getCacheKey(CacheType.Utxo, ChangeType.External);
    const chUtxoKey = getCacheKey(CacheType.Utxo, ChangeType.Internal);
    const rxAddrKey = getCacheKey(CacheType.Address, ChangeType.External);
    const chAddrKey = getCacheKey(CacheType.Address, ChangeType.Internal);
    const txKey = getCacheKey(CacheType.Tx, ChangeType.External);

    const [store, tipHeader] = await Promise.all([
      browser.storage.local.get([rxUtxoKey, chUtxoKey, rxAddrKey, chAddrKey, txKey]),
      electrumService.getTipHeader().catch(err => {
        logger.warn('Tip consensus unavailable, so confirmation counts are unknown', err);
        return null;
      }),
    ]);
    const tipHeight = tipHeader?.height ?? 0;

    const toMap = <T>(v: unknown) => new Map<number, T>(Array.isArray(v) ? (v as [number, T][]) : []);
    const rxUtxo = toMap<UtxoEntry>(store[rxUtxoKey]);
    const chUtxo = toMap<UtxoEntry>(store[chUtxoKey]);
    const rxAddr = toMap<AddressEntry>(store[rxAddrKey]);
    const chAddr = toMap<AddressEntry>(store[chAddrKey]);
    const ownChangeCoins = this.ownChangeCoins(store[txKey]);

    const scriptType = accountManager.getActiveAccount().scriptType;

    const flatten = (m: Map<number, UtxoEntry>, a: Map<number, AddressEntry>, chain: ChangeType) =>
      Array.from(m.entries()).flatMap(([index, entry]) =>
        (entry?.utxos ?? []).map(
          u =>
            ({
              txid: u.txid,
              vout: u.vout,
              value: u.value,
              height: u.height,
              confirmations: tipHeight > 0 && u.height > 0 ? Math.max(0, tipHeight - u.height + 1) : 0,
              address: a.get(index)?.address ?? '',
              index,
              chain,
              scriptType,
              isOwnChange: chain === ChangeType.Internal && ownChangeCoins.has(coinKey(index, u)),
            }) as SpendableUtxo,
        ),
      );

    return [...flatten(rxUtxo, rxAddr, ChangeType.External), ...flatten(chUtxo, chAddr, ChangeType.Internal)];
  }

  /**
   * Builds, signs, and broadcasts a PAYMENT (spend to one recipient).
   */
  public async sendPayment(
    to: string,
    amountSats: number,
    feerateSatPerVb: number,
    isMax = false,
    quotedFeeSats = Infinity,
  ): Promise<string> {
    logger.log(`Sending ${amountSats} to ${to} at the rate of ${feerateSatPerVb}`);
    const utxos = await this.getUtxos();
    const account = accountManager.getActiveAccount();
    const changeScript = account.scriptType;
    const toScript = scriptTypeFromAddress(to);
    const feeSizer = feeService.createFeeSizer(feerateSatPerVb, changeScript, toScript);

    let selectedUtxo: utxoSelectionResult;
    let sendAmountSats: number;
    if (isMax) {
      const swept = this.sweepAmount(utxos, feeSizer);
      if (swept.inputs.length === 0 || swept.amountSats < feeService.DUST[toScript]) {
        throw new Error('Insufficient funds');
      }
      // Broadcast exactly what the preview approved; if the sweep shifted since, abort.
      if (swept.amountSats !== amountSats) throw new Error('Max send amount changed');
      sendAmountSats = amountSats;
      selectedUtxo = { inputs: swept.inputs, change: 0, fee: swept.feeSats };
    } else {
      sendAmountSats = amountSats;
      selectedUtxo = selectUtxo(this.sweepableUtxos(utxos), amountSats, feeSizer, feeService.DUST[changeScript]);
      if (selectedUtxo.fee > quotedFeeSats) throw new Error('Network fee changed');
    }

    const changeIndex = scanManager.nextChangeIndex;
    const outputs: Array<{ address: string; value: number }> = [{ address: to, value: sendAmountSats }];
    if (selectedUtxo.change > 0) {
      const changeAddr = this.getAddress(ChangeType.Internal);
      if (!changeAddr) throw new Error('Unable to derive change address');
      outputs.push({ address: changeAddr, value: selectedUtxo.change });
    }

    const masterFp = wallet.getMasterFingerprint();
    const psbt = await buildSpendPsbt({
      inputs: selectedUtxo.inputs,
      outputs,
      account: account,
      masterFingerprint: masterFp,
      getPrevTxHex: (txid: string) => electrumService.getRawTransaction(txid), // Todo: only used for legacy P2PKH, consider depracation
    });
    const txHex = wallet.signPsbt(selectedUtxo.inputs, psbt);
    const localTxid = bitcoin.Transaction.fromHex(txHex).getId();
    const serverTxid = await electrumService.broadcastTx(txHex);
    if (serverTxid !== localTxid) {
      logger.warn(`Electrum returned a divergent txid: server=${serverTxid} local=${localTxid}`);
    }

    try {
      await historyService.addOptimisticPending({
        txid: localTxid,
        toAddress: to,
        fromAddress: selectedUtxo.inputs[0].address,
        amountSats: sendAmountSats,
        feeSats: selectedUtxo.fee,
        ownChangeCoin: coinKey(changeIndex, {
          txid: localTxid,
          vout: outputs.length - 1,
          value: selectedUtxo.change,
        }),
      });
    } catch (err) {
      logger.warn('Failed to record optimistic pending tx', err);
    }

    // Awaited (not fire-and-forget) so the MV3 service worker stays alive long
    // enough for the canonical entry to replace the optimistic one.
    await Promise.allSettled([
      scanManager.forwardScan().catch(err => logger.warn('Post-send forward scan failed', err)),
      scanManager.forwardScan(ChangeType.Internal).catch(err => logger.warn('Post-send change-chain scan failed', err)),
    ]);

    return localTxid;
  }

  /**
   * Attempts to restore the wallet from the session password, if one is stored.
   * @returns {Promise<boolean>} True if restoration was successful, false otherwise.
   */
  restoreIfPossible(): Promise<boolean> {
    return this.serializeSession(async () => {
      const sessionPassword = await getSessionPassword();
      if (!wallet.isRestorable() || !sessionPassword) {
        return false;
      }

      await wallet.restore(preferenceManager.get().activeNetwork, sessionPassword);
      await this.ensureDefaultAccount();
      return true;
    });
  }

  /**
   * Get the mnemonic of the current wallet
   * @param password
   */
  public async getMnemonic(password: string) {
    return await wallet.getMnemonic(password);
  }

  /** Account-level zpub/ypub for the active account. Null if locked or no active account. */
  public getXpub() {
    return this.getAccountXpub(accountManager.activeAccountIndex);
  }

  /** Account-level zpub/ypub for any account, without making it active. */
  public getAccountXpub(listIndex: number): string | null {
    // master xpub is null when the wallet is locked, so bail before exporting anything
    if (!wallet.getXpub()) return null;

    const account = accountManager.accounts[listIndex];
    if (!account) return null;

    // has to be the account node (depth 3), anything higher won't match the receive addresses
    if (bs58check.decode(account.xpub)[4] !== 3) {
      throw new Error('Refusing to export non-account-level extended public key');
    }

    return convertToSlip0132(account.xpub, account.scriptType, account.network);
  }

  /**
   * Next unused receive/change address for any account, without making it active.
   * Reads that account's own scan cache so a dApp request never moves the wallet's selection.
   */
  public async getAccountAddress(listIndex: number, changeType: ChangeType): Promise<string | null> {
    const account = accountManager.accounts[listIndex];
    if (!account) return null;

    if (listIndex === accountManager.activeAccountIndex) {
      return this.getAddress(changeType) ?? null;
    }

    const historyKey = getAccountCacheKey(account, CacheType.History, changeType);
    const stored = await browser.storage.local.get(historyKey);
    const entries = stored[historyKey];
    const highestUsed = Array.isArray(entries)
      ? (entries as [number, unknown][]).reduce((highest, [index]) => Math.max(highest, index), -1)
      : -1;

    return wallet.deriveAddress(account, changeType === ChangeType.External ? 0 : 1, highestUsed + 1) ?? null;
  }

  /**
   * BIP-44 address index the EVM adapter derives for an account (m/44'/60'/0'/0/{index}).
   * Keyed off the account's HD index, not its position in the list, so the EVM address
   * stays put when accounts on another network are added or the network is switched.
   */
  public getEvmAddressIndex(listIndex: number = accountManager.activeAccountIndex): number | null {
    return accountManager.accounts[listIndex]?.index ?? null;
  }

  /**
   * Check if current wallet is restorable
   */
  public isRestorable(): boolean {
    return wallet.isRestorable();
  }

  /**
   * Derive new receiving address for the active account
   * @param chain
   * @param index
   */
  public deriveAddress(chain: number, index: number): string | undefined {
    // Derived through the account manager, the same source the UTXO cache keys and the
    // signing paths use, so an address can never belong to a different account than the coins.
    const activeAccount = accountManager.accounts[accountManager.activeAccountIndex];
    if (!activeAccount) {
      throw new Error('No active account available');
    }
    // Todo: (Optional) Check if wallet is restored/unlocked

    return wallet.deriveAddress(activeAccount, chain, index);
  }

  /**
   * Gets the index of the active account from preferences.
   * @returns {number} The active account index.
   */
  public getActiveAccountListIndex(): number {
    return preferenceManager.get().activeAccountIndex;
  }

  /**
   * Gets the highest account index
   */
  public getHighestAccountIndex(): number {
    const networkAccounts = accountManager.accounts.filter(a => a.network === preferenceManager.get().activeNetwork);
    if (networkAccounts.length === 0) {
      return -1;
    }
    return Math.max(...networkAccounts.map(a => a.index));
  }

  /**
   * Creates a new wallet with the provided mnemonic and password, and ensures a default account.
   * @param {string} mnemonic - The mnemonic phrase for the new wallet.
   * @param {string} password - The password to encrypt the vault.
   * @returns {Promise<void>} A promise that resolves when creation is complete.
   */
  public async createWallet(mnemonic: string | undefined, password: string): Promise<void> {
    await wallet.create({
      network: preferenceManager.get().activeNetwork,
      mnemonic,
      password,
    } as CreateWalletOptions);
    await scanManager.clearCache();
    await historyService.clearCache();
    await this.ensureDefaultAccount(true); // Force creation for new wallets
  }

  /**
   * Derive and set the next account as active
   */
  public async deriveNextAccount() {
    await accountManager.init(preferenceManager.get().activeAccountIndex);
    const activeNetwork = preferenceManager.get().activeNetwork;
    const usedIndices = new Set(accountManager.accounts.filter(a => a.network === activeNetwork).map(a => a.index));
    let nextIndex = 0;
    while (usedIndices.has(nextIndex)) {
      nextIndex++;
    }
    const account = wallet.deriveAccount(nextIndex);
    const activeAccountIndex = await accountManager.add(account);
    await this.setActiveAccountIndex(activeAccountIndex);
  }

  public async createAccount() {
    await this.deriveNextAccount();
    await accountManager.init(preferenceManager.get().activeAccountIndex);
    scanManager.clear();
    await scanManager.init();
    historyService.reset();
    return preferenceManager.get();
  }

  /**
   * Ensures the active account index points at a real account on the active network,
   * deriving account 0 when the network has none yet.
   *
   * An already-valid selection is kept: this runs on every restore, so overwriting it
   * would silently drop the user's chosen account back to the first one.
   * @param {boolean} [forceCreate=false] - If true, derives and activates account 0 regardless.
   * @private
   */
  private async ensureDefaultAccount(forceCreate: boolean = false): Promise<void> {
    const activeNetwork = preferenceManager.get().activeNetwork;

    if (!forceCreate) {
      const currentIndex = preferenceManager.get().activeAccountIndex;
      if (accountManager.accounts[currentIndex]?.network === activeNetwork) {
        await this.setActiveAccountIndex(currentIndex);
        return;
      }
    }

    let defaultAccountIndex = accountManager.accounts.findIndex(a => a.network === activeNetwork && a.index === 0);

    if (forceCreate || defaultAccountIndex === -1) {
      const defaultAccount = wallet.deriveAccount(0);
      defaultAccountIndex = await accountManager.add(defaultAccount);
    }

    await this.setActiveAccountIndex(defaultAccountIndex);
  }

  /**
   * Move the persisted preference and the in-memory account manager together. The UI and the
   * scan runtime read the preference while derivation and cache keys read the account manager;
   * if the two drift, the wallet hands out addresses and keys from two different accounts and
   * scanning stops (both scan guards bail on the mismatch).
   * @private
   */
  private async setActiveAccountIndex(listIndex: number): Promise<void> {
    await preferenceManager.update({ activeAccountIndex: listIndex });
    await accountManager.init(listIndex);
  }
}

export const walletManager = new WalletManager();
