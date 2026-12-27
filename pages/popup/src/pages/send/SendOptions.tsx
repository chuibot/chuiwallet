import type * as React from 'react';
import { ConnectionNotice } from '@src/components/ConnectionNotice';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { AmountInputField } from '@src/components/AmountInputField';
import { FeeOption } from '@src/components/FeeOption';
import { useEffect, useRef, useState } from 'react';
import { pricingCurrency } from '@extension/backend/src/utils/fiat';
import { getBtcFiatRate } from '@src/utils';
import { Button } from '@src/components/Button';
import Header from '@src/components/Header';
import { useWalletContext } from '@src/context/WalletContext';
import { sendMessage } from '@src/utils/bridge';
import {
  getContextBalanceForCurrency,
  getCurrencyMeta,
  getSendAmountPrecision,
  isSupportedSendCurrency,
} from '@src/utils/currencyMeta';
import { currencyMapping, type BalanceData, type Currencies } from '@src/types';
import {
  ChainType,
  type ChainBalance,
  type ChainFeeEstimate,
  type ChainMaxSendEstimate,
} from '@extension/backend/src/adapters/IChainAdapter';
import Skeleton from 'react-loading-skeleton';

interface SendOptionsState {
  destinationAddress?: string;
  balance?: number;
}

const DECIMAL_INPUT_REGEX = /^\d*\.?\d*$/;

function formatInputAmount(value: number, digits: number): string {
  if (!Number.isFinite(value)) return '';

  return value.toFixed(digits).replace(/\.?0+$/, '');
}

function normalizeDecimalAmount(value: string): string {
  const trimmedValue = value.trim();

  if (trimmedValue.startsWith('.')) {
    return `0${trimmedValue}`;
  }

  if (trimmedValue.endsWith('.')) {
    return trimmedValue.slice(0, -1);
  }

  return trimmedValue;
}

function btcToSats(btc: number): number {
  return Math.round(btc * 1e8);
}

export const SendOptions: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { currency } = useParams<{ currency: Currencies }>();
  const { balance, chainBalances, preferences } = useWalletContext();
  const states = (location.state as SendOptionsState | null) ?? null;
  const meta = getCurrencyMeta(currency);
  const assetDigits = getSendAmountPrecision(currency);
  const usesSeparateFeeAsset = Boolean(meta.networkFeeSymbol);

  const [assetAmount, setAssetAmount] = useState('');
  const [usdAmount, setUsdAmount] = useState('');
  const [fiatRate, setFiatRate] = useState<number | null>(null);
  const fiatLabel = preferences?.fiatCurrency || 'USD';
  // The fiat rate keeps the currency it was priced in, since another window can change the preference meanwhile.
  const [rateCurrency, setRateCurrency] = useState(fiatLabel);
  const [selectedFeeIndex, setSelectedFeeIndex] = useState<number>(1);
  const [feeOptions, setFeeOptions] = useState<ChainFeeEstimate[]>([]);
  const [feeEstimatesLoading, setFeeEstimatesLoading] = useState<boolean>(false);
  const [balanceLoading, setBalanceLoading] = useState<boolean>(typeof states?.balance !== 'number');
  const [availableBalance, setAvailableBalance] = useState<number | null>(
    typeof states?.balance === 'number' ? states.balance : null,
  );
  const [availableGasBalance, setAvailableGasBalance] = useState<number | null>(
    meta.chain === ChainType.Ethereum ? (chainBalances?.[ChainType.Ethereum]?.confirmed ?? null) : null,
  );
  const [lastEditedField, setLastEditedField] = useState<'asset' | 'usd'>('asset');
  const [error, setError] = useState('');
  const [isMaxSend, setIsMaxSend] = useState(false);
  const [maxSendLoading, setMaxSendLoading] = useState(false);
  // Fee to display for the current max selection, when it differs from the plain estimate
  // (BTC sweep fee scales with the real input count). Null when not a max send.
  const [maxSendFee, setMaxSendFee] = useState<number | null>(null);
  // Guards against a stale estimateMaxSend response overwriting a newer one.
  const maxSendRequestRef = useRef(0);
  const isPageOpenRef = useRef(false);

  useEffect(() => {
    isPageOpenRef.current = true;
    return () => {
      isPageOpenRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!currency) {
      navigate('/dashboard', { replace: true });
      return;
    }

    if (!isSupportedSendCurrency(currency)) {
      navigate(`/dashboard/${currency}/activity`, { replace: true });
      return;
    }

    if (!states?.destinationAddress) {
      navigate(`/send/${currency}`, { replace: true });
    }
  }, [currency, navigate, states?.destinationAddress]);

  useEffect(() => {
    if (!currency || !isSupportedSendCurrency(currency)) return;

    const contextBalance = getContextBalanceForCurrency(currency, balance, chainBalances);
    if (contextBalance !== null) {
      setAvailableBalance(contextBalance);
      if (meta.chain === ChainType.Ethereum) {
        setAvailableGasBalance(chainBalances?.[ChainType.Ethereum]?.confirmed ?? null);
      }
      setBalanceLoading(false);
      return;
    }

    if (
      typeof states?.balance === 'number' &&
      (meta.chain !== ChainType.Ethereum || chainBalances?.[ChainType.Ethereum] !== undefined)
    ) {
      setAvailableBalance(states.balance);
      if (meta.chain === ChainType.Ethereum) {
        setAvailableGasBalance(chainBalances?.[ChainType.Ethereum]?.confirmed ?? null);
      }
      setBalanceLoading(false);
      return;
    }

    if (typeof states?.balance === 'number') {
      setAvailableBalance(states.balance);
    }

    let cancelled = false;
    setBalanceLoading(true);

    (async () => {
      try {
        if (currency === 'btc') {
          const nextBalance = await sendMessage<BalanceData>('wallet.getBalance');
          if (!cancelled) {
            setAvailableBalance(nextBalance.confirmed / 1e8);
          }
          return;
        }

        const nextBalance = await sendMessage<ChainBalance>('chain.getBalance', { chain: ChainType.Ethereum });
        if (!cancelled) {
          if (meta.tokenSymbol) {
            setAvailableBalance(nextBalance.tokens?.[meta.tokenSymbol]?.balance ?? 0);
          } else {
            setAvailableBalance(nextBalance.confirmed);
          }
          setAvailableGasBalance(nextBalance.confirmed);
        }
      } catch (fetchError) {
        console.error('Failed to load send balance', fetchError);
        if (!cancelled) {
          setError('Failed to load balance');
        }
      } finally {
        if (!cancelled) {
          setBalanceLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [balance, chainBalances, currency, meta.chain, meta.tokenSymbol, states?.balance]);

  useEffect(() => {
    if (!currency || !isSupportedSendCurrency(currency)) return;

    let cancelled = false;

    const pricedIn = pricingCurrency(fiatLabel);
    // Cached rates are reused only when tagged with this currency; the balance refresh lands after a change.
    const canUseCachedRates = chainBalances?.[ChainType.Ethereum]?.fiatCurrency === pricedIn;
    const applyRate = (rate: number | null, rateFiatCurrency: string | undefined) => {
      if (cancelled) return;
      // A rate without its currency cannot convert fiat input.
      setFiatRate(rateFiatCurrency ? rate : null);
      if (rateFiatCurrency) setRateCurrency(rateFiatCurrency);
    };

    (async () => {
      try {
        if (currency === 'btc') {
          applyRate(await getBtcFiatRate(pricedIn), pricedIn);
          return;
        }

        if (meta.tokenSymbol) {
          const existingTokenRate = chainBalances?.[ChainType.Ethereum]?.tokens?.[meta.tokenSymbol]?.fiatRate;
          if (canUseCachedRates && existingTokenRate !== undefined && existingTokenRate > 0) {
            applyRate(existingTokenRate, pricedIn);
            return;
          }

          const ethBalance = await sendMessage<ChainBalance>('chain.getBalance', { chain: ChainType.Ethereum });
          applyRate(ethBalance.tokens?.[meta.tokenSymbol]?.fiatRate ?? null, ethBalance.fiatCurrency);
          return;
        }

        const existingRate = chainBalances?.[ChainType.Ethereum]?.nativeFiatRate;
        if (canUseCachedRates && existingRate !== undefined && existingRate > 0) {
          applyRate(existingRate, pricedIn);
          return;
        }

        const ethBalance = await sendMessage<ChainBalance>('chain.getBalance', { chain: ChainType.Ethereum });
        applyRate(ethBalance.nativeFiatRate ?? null, ethBalance.fiatCurrency);
      } catch (rateError) {
        console.error('Failed to load fiat rate', rateError);
        if (!cancelled) {
          setFiatRate(null);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [chainBalances, currency, fiatLabel, meta.tokenSymbol]);

  useEffect(() => {
    if (!currency || !isSupportedSendCurrency(currency) || !states?.destinationAddress) return;

    let cancelled = false;
    setFeeEstimatesLoading(true);

    (async () => {
      try {
        const estimates = await sendMessage<ChainFeeEstimate[]>('chain.estimateFee', {
          chain: meta.chain,
          to: states.destinationAddress,
          ...(meta.tokenSymbol ? { options: { tokenSymbol: meta.tokenSymbol } } : {}),
        });

        if (!cancelled) {
          setFeeOptions(estimates);
          setSelectedFeeIndex(estimates.length > 1 ? 1 : 0);
        }
      } catch (feeError) {
        console.error('Failed to load fee estimates', feeError);
        if (!cancelled) {
          setFeeOptions([]);
          const feeErrorMessage = String((feeError as Error)?.message || '');
          setError(
            feeErrorMessage.toLowerCase().includes('unavailable on this network')
              ? feeErrorMessage
              : 'Failed to load network fees',
          );
        }
      } finally {
        if (!cancelled) {
          setFeeEstimatesLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [currency, meta.chain, meta.tokenSymbol, states?.destinationAddress]);

  useEffect(() => {
    if (fiatRate === null) {
      if (lastEditedField === 'asset' && usdAmount !== '') {
        setUsdAmount('');
      }
      return;
    }

    if (lastEditedField === 'asset') {
      const parsedAssetAmount = Number.parseFloat(assetAmount);
      if (assetAmount === '' || Number.isNaN(parsedAssetAmount)) {
        if (usdAmount !== '') {
          setUsdAmount('');
        }
        return;
      }

      const nextUsdAmount = formatInputAmount(parsedAssetAmount * fiatRate, 2);
      if (nextUsdAmount !== usdAmount) {
        setUsdAmount(nextUsdAmount);
      }
      return;
    }

    const parsedUsdAmount = Number.parseFloat(usdAmount);
    if (usdAmount === '' || Number.isNaN(parsedUsdAmount)) {
      if (assetAmount !== '') {
        setAssetAmount('');
      }
      return;
    }

    const nextAssetAmount = formatInputAmount(parsedUsdAmount / fiatRate, assetDigits);
    if (nextAssetAmount !== assetAmount) {
      setAssetAmount(nextAssetAmount);
    }
  }, [assetAmount, assetDigits, fiatRate, lastEditedField, usdAmount]);

  const selectedFee = feeOptions[selectedFeeIndex];
  const amountFiatLabel = fiatRate !== null ? rateCurrency : fiatLabel;

  // Drop max-send state and invalidate any in-flight estimate so a late response can't
  // overwrite a manually edited amount.
  const clearMaxSend = () => {
    maxSendRequestRef.current++;
    setIsMaxSend(false);
    setMaxSendFee(null);
    setMaxSendLoading(false);
  };

  // The max always comes from the backend. BTC's fee scales with the real input count, and
  // ETH's has to clear `value + gas` to the wei, so netting a fee estimate off a displayed
  // float balance either under- or overshoots — and overshooting gets the send rejected.
  const runMaxSend = async () => {
    if (!selectedFee || !states?.destinationAddress) return;
    const requestId = ++maxSendRequestRef.current;
    setMaxSendLoading(true);
    try {
      const estimate = await sendMessage<ChainMaxSendEstimate>('chain.estimateMaxSend', {
        chain: meta.chain,
        to: states.destinationAddress,
        options: {
          ...selectedFee.sendOptions,
          ...(meta.tokenSymbol ? { tokenSymbol: meta.tokenSymbol } : {}),
        },
      });
      if (requestId !== maxSendRequestRef.current) return;

      // Sent verbatim: the backend derived it from integer units, so trimming it here would
      // strand the difference and re-introduce the rounding this string exists to avoid.
      const maxAmount = estimate.amountString;
      const hasSendableAmount = Number.parseFloat(maxAmount) > 0;
      const lacksGas = usesSeparateFeeAsset && availableGasBalance !== null && availableGasBalance < estimate.fee;

      setIsMaxSend(true);
      setMaxSendFee(estimate.fee);
      setLastEditedField('asset');
      setAssetAmount(hasSendableAmount ? maxAmount : '');
      setError(
        lacksGas
          ? `Insufficient ${meta.networkFeeSymbol} for network fee`
          : hasSendableAmount
            ? ''
            : 'Insufficient balance',
      );
    } catch (maxSendError) {
      if (requestId !== maxSendRequestRef.current) return;
      console.error('Failed to compute max send amount', maxSendError);
      setIsMaxSend(false);
      setMaxSendFee(null);
      setAssetAmount('');
      setUsdAmount('');
      setError('Insufficient funds');
    } finally {
      if (requestId === maxSendRequestRef.current) setMaxSendLoading(false);
    }
  };

  // Re-derive the max amount if the user switches fee speed after hitting "Send Max" —
  // a higher rate can eat into the amount a lower rate had left affordable.
  useEffect(() => {
    if (!isMaxSend || !selectedFee || !states?.destinationAddress) return;
    void runMaxSend();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFeeIndex]);

  const handleFeeSelect = (index: number) => {
    if (index === selectedFeeIndex) return;
    // Drop the amount that was netted against the old fee so it can't be sent before the
    // re-estimate lands.
    if (isMaxSend) {
      maxSendRequestRef.current++;
      setMaxSendFee(null);
      setAssetAmount('');
      setUsdAmount('');
      setMaxSendLoading(true);
    }
    setSelectedFeeIndex(index);
  };

  const feeForAmount = async (amount: string): Promise<ChainFeeEstimate | undefined> => {
    const feeDependsOnAmount = meta.chain === ChainType.Bitcoin && !isMaxSend;
    if (!feeDependsOnAmount) return selectedFee;

    setFeeEstimatesLoading(true);
    try {
      const estimates = await sendMessage<ChainFeeEstimate[]>('chain.estimateFee', {
        chain: meta.chain,
        to: states?.destinationAddress,
        amount,
      });
      return estimates[selectedFeeIndex];
    } catch (feeError) {
      console.error('Failed to load the fee for this amount', feeError);
      return undefined;
    } finally {
      setFeeEstimatesLoading(false);
    }
  };

  const handleNext = async () => {
    if (!currency || !states?.destinationAddress || !selectedFee) {
      return;
    }

    const normalizedAssetAmount = normalizeDecimalAmount(assetAmount);
    const parsedAssetAmount = Number.parseFloat(normalizedAssetAmount);
    if (!normalizedAssetAmount || Number.isNaN(parsedAssetAmount) || parsedAssetAmount <= 0) {
      setError('Please input amount');
      return;
    }

    if (availableBalance === null) {
      setError('Balance is still loading');
      return;
    }

    const quotedFee = await feeForAmount(normalizedAssetAmount);
    if (!isPageOpenRef.current) return;
    if (!quotedFee) {
      setError('Failed to load network fees');
      return;
    }

    if (usesSeparateFeeAsset) {
      // A max send's amount came from a fresh on-chain read, so re-checking it against the
      // cached balance can only reject an amount that is in fact affordable.
      if (!isMaxSend && availableBalance < parsedAssetAmount) {
        setError(`Insufficient ${meta.symbol} balance`);
        return;
      }

      if (availableGasBalance === null) {
        setError(`${meta.networkFeeSymbol} balance is still loading`);
        return;
      }

      if (availableGasBalance < quotedFee.fee) {
        setError(`Insufficient ${meta.networkFeeSymbol} for network fee`);
        return;
      }
    } else if (!isMaxSend) {
      // Skip this check for a max send: the amount was already derived from the fee it's
      // netted against, so re-checking against a re-subtracted fee only risks rounding drift.
      const lacksFunds =
        meta.chain === ChainType.Bitcoin
          ? btcToSats(availableBalance) < btcToSats(parsedAssetAmount) + btcToSats(quotedFee.fee)
          : availableBalance - quotedFee.fee < parsedAssetAmount;
      if (lacksFunds) {
        setError('Insufficient funds');
        return;
      }
    }

    // For a max send, show the fee the amount was actually netted against, not the flat estimate.
    // Only when the fee shares the asset — fiatRate prices the asset, not a separate gas token.
    const showsNettedFee = isMaxSend && !usesSeparateFeeAsset && maxSendFee !== null;
    const feeAmount = showsNettedFee ? maxSendFee : quotedFee.fee;
    const feeUsd = showsNettedFee
      ? fiatRate !== null
        ? maxSendFee * fiatRate
        : undefined
      : quotedFee.fiatCurrency
        ? quotedFee.fiatAmount
        : undefined;

    navigate(`/send/${currency}/preview`, {
      state: {
        accountIndex: preferences.activeAccountIndex,
        destinationAddress: states.destinationAddress,
        amount: normalizedAssetAmount,
        amountUsd: fiatRate !== null && usdAmount !== '' ? Number(usdAmount) : undefined,
        feeAmount,
        feeUsd,
        fiatCurrency: amountFiatLabel,
        feeFiatCurrency: showsNettedFee ? rateCurrency : quotedFee.fiatCurrency,
        feeName: quotedFee.name,
        rateValue: quotedFee.rateValue,
        rateUnit: quotedFee.rateUnit,
        sendOptions: {
          ...quotedFee.sendOptions,
          ...(meta.tokenSymbol ? { tokenSymbol: meta.tokenSymbol } : {}),
          // Only BTC sweeps on the backend; ETH's max is the exact amount computed here.
          ...(isMaxSend && meta.chain === ChainType.Bitcoin ? { isMax: true } : {}),
        },
      },
    });
  };

  const handleAssetAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    if (value !== '' && !DECIMAL_INPUT_REGEX.test(value)) {
      return;
    }

    const valueParts = value.split('.');
    if (valueParts[1] && valueParts[1].length > assetDigits) {
      return;
    }

    setError('');
    clearMaxSend();
    setLastEditedField('asset');
    setAssetAmount(value);
  };

  const handleUsdAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const value = e.target.value;
    if (value !== '' && !DECIMAL_INPUT_REGEX.test(value)) {
      return;
    }

    const valueParts = value.split('.');
    if (valueParts[1] && valueParts[1].length > 2) {
      return;
    }

    setError('');
    clearMaxSend();
    setLastEditedField('usd');
    setUsdAmount(value);
  };

  const handleSetMaxAmount = () => {
    if (availableBalance === null || !selectedFee) {
      return;
    }

    void runMaxSend();
  };

  if (!currency || !isSupportedSendCurrency(currency) || !states?.destinationAddress) {
    return null;
  }

  return (
    <div className="relative flex flex-col items-center text-white bg-dark h-full px-4 pt-12 pb-[19px]">
      <Header title={`Send ${currencyMapping[currency]}`} />
      <ConnectionNotice className="mt-3" />

      <div className="flex flex-col mt-8 w-full text-lg font-bold leading-8 text-white">
        <div className="z-10 self-start">Amount to send</div>
        <div className="flex items-center gap-3 whitespace-nowrap">
          <AmountInputField
            label={meta.symbol}
            placeholder={`0 ${meta.symbol}`}
            id="assetAmount"
            value={assetAmount}
            onChange={handleAssetAmountChange}
            hasIcon={true}
            currency={currency}
            disabled={feeEstimatesLoading || balanceLoading || maxSendLoading}
          />
          <span className="mt-7 text-[20px]">=</span>
          <AmountInputField
            label={amountFiatLabel}
            placeholder={`0 ${amountFiatLabel}`}
            id="usdAmount"
            value={usdAmount}
            onChange={handleUsdAmountChange}
            hasIcon={false}
            disabled={feeEstimatesLoading || fiatRate === null || maxSendLoading}
          />
        </div>
        {fiatRate === null && (
          <div className="mt-2 text-xs font-normal text-foreground-79 self-end">
            {preferences?.fiatCurrency || 'USD'} unavailable
          </div>
        )}
        <button
          className="flex gap-1 items-center self-end mt-2 text-sm font-medium text-center text-primary-yellow"
          onClick={handleSetMaxAmount}
          disabled={feeEstimatesLoading || balanceLoading || maxSendLoading || !selectedFee}>
          <span className="self-stretch my-auto">Send Max</span>
        </button>
        {usesSeparateFeeAsset && (
          <div className="mt-2 text-xs font-normal text-foreground-79 self-start">
            Network fee will be paid in {meta.networkFeeSymbol}
          </div>
        )}
      </div>

      <div className="flex flex-col mt-4 w-full items-end">
        <div className="self-start text-lg font-bold leading-8 text-white mb-0.5">Choose fees</div>
        <div className="flex gap-2 items-center text-center">
          <div className="flex gap-2 items-center self-stretch my-auto min-w-[240px] w-[346px]">
            {feeEstimatesLoading ? (
              <>
                <Skeleton className="!w-[110px] !h-[110px] !rounded-2xl" />
                <Skeleton className="!w-[110px] !h-[110px] !rounded-2xl" />
                <Skeleton className="!w-[110px] !h-[110px] !rounded-2xl" />
              </>
            ) : (
              feeOptions.map((option, index) => (
                <FeeOption
                  key={`${option.name ?? option.speed ?? 'fee'}-${index}`}
                  name={option.name}
                  fee={option.fee}
                  fiatAmount={option.fiatCurrency ? option.fiatAmount : undefined}
                  rateValue={option.rateValue}
                  rateUnit={option.rateUnit}
                  symbol={meta.symbol}
                  fiatCurrency={option.fiatCurrency ?? fiatLabel}
                  selected={selectedFeeIndex === index}
                  disabled={maxSendLoading}
                  onSelect={() => handleFeeSelect(index)}
                />
              ))
            )}
          </div>
        </div>
      </div>

      <div className="absolute w-full bottom-0 flex flex-col justify-start items-center">
        <Button
          className="mb-2"
          onClick={handleNext}
          disabled={!assetAmount || feeEstimatesLoading || balanceLoading || maxSendLoading || !selectedFee}>
          Next
        </Button>
        {error && <div className="w-full mt-2 p-2 bg-red-600 text-center">{error}</div>}
      </div>
    </div>
  );
};
