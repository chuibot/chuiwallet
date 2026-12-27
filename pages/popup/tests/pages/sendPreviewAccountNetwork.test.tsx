import { renderToStaticMarkup } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router-dom';
import { Network } from '@src/types';
import { SendPreview } from '@src/pages/send/SendPreview';

const DESTINATION = '0x227Aa7F451650D4853F043d0f5062D1D83194a65';

const mockPreferences = {
  activeNetwork: Network.Mainnet,
  activeEvmNetwork: Network.Testnet,
  activeAccountIndex: 1,
  fiatCurrency: 'USD',
};

const mockAccounts = [{ name: 'Account #1' }, { name: 'Savings' }];

jest.mock('@src/context/WalletContext', () => ({
  useWalletContext: () => ({ preferences: mockPreferences, activeAccount: mockAccounts[1], connected: 'connected' }),
}));

jest.mock('@src/utils/bridge', () => ({ sendMessage: jest.fn() }));

beforeAll(() => {
  (globalThis as unknown as { chrome: unknown }).chrome = { runtime: { getURL: (path: string) => path } };
});

function renderPreview(currency: string, state: unknown): string {
  return renderToStaticMarkup(
    <StaticRouter location={{ pathname: `/send/${currency}/preview`, state }}>
      <Routes>
        <Route path="/send/:currency/preview" element={<SendPreview />} />
      </Routes>
    </StaticRouter>,
  );
}

const quote = (sendOptions?: unknown) => ({
  destinationAddress: DESTINATION,
  amount: '0.001',
  amountUsd: 1.37,
  feeAmount: 0.000042,
  feeUsd: 0.06,
  fiatCurrency: 'USD',
  sendOptions,
});

describe('the confirmation screen shows who pays and on which network', () => {
  it('shows the paying account and the Ethereum network of the quote', () => {
    const html = renderPreview(
      'eth',
      quote({ network: Network.Testnet, gasLimit: '21000', gasPriceWei: '2000000000' }),
    );

    expect(html).toContain('Savings');
    expect(html).toContain('Ethereum Sepolia');
  });

  it('shows the Ethereum network for a token send', () => {
    mockPreferences.activeEvmNetwork = Network.Mainnet;
    const html = renderPreview(
      'usdt',
      quote({ network: Network.Mainnet, gasLimit: '65000', gasPriceWei: '2000000000' }),
    );
    mockPreferences.activeEvmNetwork = Network.Testnet;

    expect(html).toContain('Savings');
    expect(html).toContain('Ethereum Mainnet');
  });

  it('shows the paying account and the Bitcoin network', () => {
    const html = renderPreview('btc', { ...quote(), destinationAddress: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' });

    expect(html).toContain('Savings');
    expect(html).toContain('Bitcoin Mainnet');
  });
});
