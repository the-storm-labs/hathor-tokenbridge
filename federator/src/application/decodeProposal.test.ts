import { WalletOperationError } from '../ports/HathorWalletPort';
import { FakeHathorWallet } from '../ports/testSupport/FakeHathorWallet';
import { decodeProposal } from './decodeProposal';

async function walletThatThrows(thrown: unknown) {
  const wallet = new FakeHathorWallet();
  await wallet.start();
  wallet.decodeTxHex = async () => {
    throw thrown;
  };
  return wallet;
}

describe('decodeProposal', () => {
  it('hands back the decoded proposal', async () => {
    const wallet = new FakeHathorWallet();
    await wallet.start();
    wallet.decoded.set('beef', { inputs: [], outputs: [] });

    expect(await decodeProposal(wallet, 'beef')).toEqual({ proposal: { inputs: [], outputs: [] } });
  });

  it('turns a hex that does not parse into a final refusal', async () => {
    const wallet = await walletThatThrows(new Error('Invalid transaction hex'));

    expect(await decodeProposal(wallet, 'zz')).toEqual({
      refusal: {
        valid: false,
        reason: 'The proposal could not be decoded: Invalid transaction hex',
        retryable: false,
      },
    });
  });

  it('marks an input the wallet does not know yet as worth coming back to', async () => {
    const wallet = await walletThatThrows(new WalletOperationError('input 0 spends an unknown output'));

    expect(await decodeProposal(wallet, 'beef')).toMatchObject({ refusal: { valid: false, retryable: true } });
  });

  it('copes with something thrown that is not an Error', async () => {
    const wallet = await walletThatThrows('boom');

    expect(await decodeProposal(wallet, 'beef')).toMatchObject({
      refusal: { reason: 'The proposal could not be decoded: boom', retryable: false },
    });
  });
});
