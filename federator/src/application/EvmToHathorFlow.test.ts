import { TransferNotReadyError } from '../domain/errors';
import { TransactionType } from '../domain/transactionTypes';
import type { CrossEvent } from '../ports/BridgePort';
import type { EvmChainPort } from '../ports/EvmChainPort';
import { WalletOperationError } from '../ports/HathorWalletPort';
import { FakeAllowTokens, FakeBridge } from '../ports/testSupport/FakeBridge';
import { FakeHathorFederation } from '../ports/testSupport/FakeHathorFederation';
import { FakeHathorWallet } from '../ports/testSupport/FakeHathorWallet';
import { InstantClock, RecordingLogger, RecordingMetrics } from '../ports/testSupport/fakes';
import { EvmToHathorFlow } from './EvmToHathorFlow';
import { ProposalCoordinator } from './ProposalCoordinator';

const EVM_CHAIN_ID = 42161;
const HATHOR_CHAIN_ID = 31;
const TX_HASH = '0xCROSSTX';
const RECEIVER = 'HRECEIVER';

/** A token native to the EVM chain: it has to be minted on Hathor. */
const EVM_NATIVE = {
  evmToken: '0xEVMTOKEN',
  hathorToken: 'htrEVMTOKEN',
  originChainId: EVM_CHAIN_ID,
  evmTokenContract: '0xEVMTOKEN',
};
/** A token native to Hathor: it was locked in the multisig and is transferred back. */
// Like HTR on mainnet: evmToken is uidToAddress(uid), which AllowTokens never lists; the limits
// live on the side token.
const HATHOR_NATIVE = {
  evmToken: '0xHTRPSEUDO',
  hathorToken: 'htrNATIVE',
  originChainId: HATHOR_CHAIN_ID,
  evmTokenContract: '0xSIDETOKEN',
};

function crossEvent(overrides: Partial<CrossEvent> = {}): CrossEvent {
  return {
    transactionHash: TX_HASH,
    blockHash: '0xBLOCK',
    blockNumber: 100,
    logIndex: 0,
    receiver: RECEIVER,
    sender: '0xSENDER',
    amount: 1_500_000_000_000_000_000n, // 1.5 of an 18-decimal token -> 150 on Hathor
    tokenAddress: EVM_NATIVE.evmToken,
    originChainId: EVM_CHAIN_ID,
    destinationChainId: HATHOR_CHAIN_ID,
    ...overrides,
  };
}

class FakeChain implements EvmChainPort {
  /** Well past the block the fixture events sit in, so depth is not what a test is about. */
  public head = 1_000;
  async getBlockNumber(): Promise<number> {
    return this.head;
  }
  async isSyncing(): Promise<boolean> {
    return false;
  }
}

async function build(options: { authorityPoolTarget?: number | undefined; multisigOrder?: number } = {}) {
  const wallet = new FakeHathorWallet();
  await wallet.start();
  const bridge = new FakeBridge().addMapping(EVM_NATIVE).addMapping(HATHOR_NATIVE);
  const allowTokens = new FakeAllowTokens();
  const chain = new FakeChain();
  const federation = new FakeHathorFederation();
  const logger = new RecordingLogger();
  const metrics = new RecordingMetrics();

  const coordinator = new ProposalCoordinator({
    wallet,
    federation,
    logger,
    metrics,
    clock: new InstantClock(),
    options: { federatorAddress: '0xFED', multisigOrder: options.multisigOrder ?? 1, numSignatures: 2 },
  });

  const flow = new EvmToHathorFlow({
    wallet,
    bridge,
    allowTokens,
    chain,
    coordinator,
    logger,
    evmChainId: EVM_CHAIN_ID,
    hathorChainId: HATHOR_CHAIN_ID,
    // The fixtures use readable stand-ins for addresses; real ones are covered with the checker.
    isValidReceiver: (address) => address.startsWith('H'),
    inputLockTtlMs: 1_800_000,
    authorityPoolTarget: options.authorityPoolTarget,
  });

  return { flow, wallet, bridge, allowTokens, chain, federation, logger, metrics };
}

describe('EvmToHathorFlow', () => {
  it('mints on Hathor for a token native to the EVM chain', async () => {
    const { flow, wallet, bridge, federation } = await build();
    bridge.crossEvents.push(crossEvent());

    await flow.transfer({
      senderAddress: '0xSENDER',
      receiverAddress: RECEIVER,
      evmAmount: 1_500_000_000_000_000_000n,
      evmTokenAddress: EVM_NATIVE.evmToken,
      transactionHash: TX_HASH,
    });

    expect(wallet.proposals).toEqual([
      expect.objectContaining({
        kind: 'mint',
        token: EVM_NATIVE.hathorToken,
        amount: 150n, // converted from 18 decimals down to Hathor's two
        receiverAddress: RECEIVER,
        markInputsAsUsed: true,
        inputLockTtlMs: 1_800_000,
        fixedAddress: 'HFakeMultisigAddress0',
      }),
    ]);
    expect(federation.submitted[0]).toMatchObject({
      kind: 'proposal',
      identity: expect.objectContaining({ transactionType: TransactionType.MINT }),
    });
  });

  it('transfers on Hathor for a token native to Hathor', async () => {
    const { flow, wallet, bridge, federation } = await build();
    bridge.crossEvents.push(crossEvent({ tokenAddress: HATHOR_NATIVE.evmToken, originChainId: HATHOR_CHAIN_ID }));

    await flow.transfer({
      senderAddress: '0xSENDER',
      receiverAddress: RECEIVER,
      evmAmount: 1_500_000_000_000_000_000n,
      evmTokenAddress: HATHOR_NATIVE.evmToken,
      transactionHash: TX_HASH,
    });

    expect(wallet.proposals).toEqual([
      expect.objectContaining({
        kind: 'transfer',
        outputs: [{ address: RECEIVER, value: 150n, token: HATHOR_NATIVE.hathorToken }],
      }),
    ]);
    expect(federation.submitted[0]).toMatchObject({
      identity: expect.objectContaining({ transactionType: TransactionType.TRANSFER }),
    });
  });

  it('uses the token own decimals rather than assuming 18', async () => {
    const { flow, wallet, bridge } = await build();
    bridge.decimals.set(EVM_NATIVE.evmToken, 6);
    bridge.crossEvents.push(crossEvent({ amount: 1_500_000n }));

    await flow.transfer({
      senderAddress: '0xSENDER',
      receiverAddress: RECEIVER,
      evmAmount: 1_500_000n, // 1.5 of a 6-decimal token
      evmTokenAddress: EVM_NATIVE.evmToken,
      transactionHash: TX_HASH,
    });

    expect(wallet.proposals[0]).toMatchObject({ amount: 150n });
  });

  it('refuses to propose when no Cross event backs the transfer', async () => {
    // The identity may have come off a contract event another federator wrote. The originating
    // event is the only thing that proves funds were actually locked.
    const { flow, federation, logger } = await build();

    expect(
      await flow.transfer({
        senderAddress: '0xSENDER',
        receiverAddress: RECEIVER,
        evmAmount: 1_500_000_000_000_000_000n,
        evmTokenAddress: EVM_NATIVE.evmToken,
        transactionHash: TX_HASH,
      }),
    ).toBe(false);

    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/No Cross event found/);
  });

  it('refuses a proposal that mints a different amount than the event locked', async () => {
    const { flow, wallet, bridge, federation, logger } = await build();
    bridge.crossEvents.push(crossEvent());

    // Another federator proposed a mint of 999 for an event that locked 150.
    federation.proposedTxHex = 'tampered';
    federation.signedBy.add('0xFED');
    federation.signatures = ['pubA|0:a', 'pubB|0:b'];
    wallet.decoded.set('tampered', {
      inputs: [
        { value: 1n, tokenData: 0b1000_0001, script: '', token: EVM_NATIVE.hathorToken, decoded: {}, mine: true },
      ],
      outputs: [
        {
          value: 999n,
          tokenData: 1,
          script: '',
          token: EVM_NATIVE.hathorToken,
          decoded: { type: 'P2PKH', address: RECEIVER, timelock: null },
          mine: false,
        },
        // The recreated mint authority, kept by the multisig: only the amount is tampered with.
        {
          value: 1n,
          tokenData: 0b1000_0001,
          script: '',
          token: EVM_NATIVE.hathorToken,
          decoded: { type: 'MultiSig', address: 'HFakeMultisigAddress0', timelock: null },
          mine: true,
        },
      ],
    });

    await flow.transfer({
      senderAddress: '0xSENDER',
      receiverAddress: RECEIVER,
      evmAmount: 1_500_000_000_000_000_000n,
      evmTokenAddress: EVM_NATIVE.evmToken,
      transactionHash: TX_HASH,
    });

    expect(wallet.pushed).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to push .*mints 999 .* locked 150/);
  });

  it('sets aside a transfer whose destination is not a Hathor address', async () => {
    // The EVM side takes any string. Nothing can be built for this one, now or later.
    const { flow, wallet, bridge, federation, logger } = await build();
    bridge.crossEvents.push(crossEvent({ receiver: 'not-an-address' }));

    expect(
      await flow.transfer({
        senderAddress: '0xSENDER',
        receiverAddress: 'not-an-address',
        evmAmount: 1_500_000_000_000_000_000n,
        evmTokenAddress: EVM_NATIVE.evmToken,
        transactionHash: TX_HASH,
      }),
    ).toBe(true);

    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/"not-an-address" as its Hathor destination/);
  });

  it('sets aside a transfer naming a token the bridge does not list', async () => {
    const { flow, wallet, federation, logger } = await build();

    expect(
      await flow.transfer({
        senderAddress: '0xSENDER',
        receiverAddress: RECEIVER,
        evmAmount: 1n,
        evmTokenAddress: '0xUNLISTED',
        transactionHash: TX_HASH,
      }),
    ).toBe(true);

    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/0xUNLISTED, a token the bridge does not list/);
  });

  it('lets a lookup failure that is not about the token through', async () => {
    const { flow, bridge } = await build();
    bridge.mappingByEvmToken = async () => {
      throw new Error('rpc unavailable');
    };

    await expect(
      flow.transfer({
        senderAddress: '0xSENDER',
        receiverAddress: RECEIVER,
        evmAmount: 1n,
        evmTokenAddress: EVM_NATIVE.evmToken,
        transactionHash: TX_HASH,
      }),
    ).rejects.toThrow(/rpc unavailable/);
  });
});

/**
 * The federator in these tests did not build the proposal: it found one on the coordination
 * contract, written by another member, and has to decide whether to put its signature on it.
 * Everything it is told - the transfer's fields and the transaction itself - is that member's
 * word. What it checks them against is the lock on the EVM side.
 */
describe('EvmToHathorFlow: signing what another federator proposed', () => {
  const LOCKED = 1_500_000_000_000_000_000n;
  const CLAIM = {
    senderAddress: '0xSENDER',
    receiverAddress: RECEIVER,
    evmAmount: LOCKED,
    evmTokenAddress: EVM_NATIVE.evmToken,
    transactionHash: TX_HASH,
  };

  /** A second EVM-native token, worth far less than the first. */
  const CHEAP = {
    evmToken: '0xCHEAPTOKEN',
    hathorToken: 'htrCHEAP',
    originChainId: EVM_CHAIN_ID,
    evmTokenContract: '0xCHEAPTOKEN',
  };

  /**
   * Puts an honest-looking mint of `amount` to `receiver` on the contract, as a member at order 1
   * would have, and leaves this federator (order 2) to sign it.
   */
  async function proposed(mint: { token?: string; amount?: bigint; receiver?: string } = {}) {
    const context = await build({ multisigOrder: 2 });
    context.bridge.addMapping(CHEAP);
    const txHex = await context.wallet.createMintProposal({
      token: mint.token ?? EVM_NATIVE.hathorToken,
      amount: mint.amount ?? 150n,
      receiverAddress: mint.receiver ?? RECEIVER,
      markInputsAsUsed: false,
      inputLockTtlMs: 0,
      fixedAddress: 'HFakeMultisigAddress0',
    });
    context.wallet.proposals.length = 0;
    context.wallet.signatures.set(txHex, 'pubME|0:sig');
    context.federation.proposedTxHex = txHex;
    const signed = () => context.federation.submitted.filter((entry) => entry.kind === 'signature');
    return { ...context, txHex, signed };
  }

  it('signs a proposal that restates the lock and settles it exactly', async () => {
    const { flow, bridge, signed } = await proposed();
    bridge.crossEvents.push(crossEvent());

    await flow.transfer(CLAIM);
    expect(signed()).toHaveLength(1);
  });

  it.each([
    ['a different sender', { senderAddress: '0xsender' }, {}],
    ['a different receiver', { receiverAddress: 'HSOMEONEELSE' }, { receiver: 'HSOMEONEELSE' }],
    ['a different amount', { evmAmount: LOCKED * 2n }, { amount: 300n }],
    ['a smaller amount', { evmAmount: LOCKED / 2n }, { amount: 75n }],
  ])('does not sign for the same lock restated with %s', async (_what, claimed, mint) => {
    // Every variation is a different transfer to the coordination contract. Only the one that
    // says what the lock itself says may be settled.
    const { flow, bridge, signed, logger } = await proposed(mint);
    bridge.crossEvents.push(crossEvent());

    await flow.transfer({ ...CLAIM, ...claimed });

    expect(signed()).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to sign .*emitted no Cross event to Hathor with the token, amount/);
  });

  it('does not sign a mint of one token backed by a lock of another', async () => {
    // The lock is real and the numbers match; only the token is not the one that was locked.
    const { flow, bridge, signed, logger } = await proposed();
    bridge.crossEvents.push(crossEvent({ tokenAddress: CHEAP.evmToken }));

    await flow.transfer(CLAIM);

    expect(signed()).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to sign/);
  });

  it('does not sign for a lock bound for another chain', async () => {
    const { flow, bridge, signed } = await proposed();
    bridge.crossEvents.push(crossEvent({ destinationChainId: 1 }));

    await flow.transfer(CLAIM);
    expect(signed()).toEqual([]);
  });

  it('does not sign a proposal that pays the minted tokens to another address', async () => {
    const { flow, bridge, signed, logger } = await proposed({ receiver: 'HSOMEONEELSE' });
    bridge.crossEvents.push(crossEvent());

    await flow.transfer(CLAIM);

    expect(signed()).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to sign .*neither the multisig nor the receiver/);
  });

  it('matches a proposal against the right lock when one transaction made several', async () => {
    const { flow, bridge, signed } = await proposed({ amount: 300n });
    bridge.crossEvents.push(crossEvent({ logIndex: 0 }), crossEvent({ logIndex: 1, amount: LOCKED * 2n }));

    await flow.transfer({ ...CLAIM, evmAmount: LOCKED * 2n });
    expect(signed()).toHaveLength(1);
  });

  it('waits rather than signs while the lock is not as deep as its amount requires', async () => {
    const { flow, bridge, chain, allowTokens, signed } = await proposed();
    bridge.crossEvents.push(crossEvent({ blockNumber: 100 }));
    allowTokens.limits = { allowed: true, min: 0n, mediumAmount: 10n ** 18n, largeAmount: 10n ** 20n };
    allowTokens.confirmations = {
      smallAmountConfirmations: 1,
      mediumAmountConfirmations: 5,
      largeAmountConfirmations: 10,
    };

    // 1.5 tokens is a medium amount here: five confirmations, and it has four.
    chain.head = 104;
    await expect(flow.transfer(CLAIM)).rejects.toThrow(TransferNotReadyError);
    await expect(flow.transfer(CLAIM)).rejects.toThrow(/has 4 of the 5 confirmations/);
    expect(signed()).toEqual([]);

    chain.head = 105;
    await flow.transfer(CLAIM);
    expect(signed()).toHaveLength(1);
  });

  it('asks a large amount for the large depth and a small one for the small depth', async () => {
    const { flow, bridge, chain, allowTokens, signed } = await proposed();
    bridge.crossEvents.push(crossEvent({ blockNumber: 100 }));
    allowTokens.confirmations = {
      smallAmountConfirmations: 1,
      mediumAmountConfirmations: 5,
      largeAmountConfirmations: 10,
    };

    allowTokens.limits = { allowed: true, min: 0n, mediumAmount: 1n, largeAmount: 10n ** 18n };
    chain.head = 109;
    await expect(flow.transfer(CLAIM)).rejects.toThrow(/has 9 of the 10 confirmations/);

    allowTokens.limits = { allowed: true, min: 0n, mediumAmount: 10n ** 19n, largeAmount: 10n ** 20n };
    chain.head = 101;
    await flow.transfer(CLAIM);
    expect(signed()).toHaveLength(1);
  });

  it('uses the depths as the contract states them, not scaled by its own place in the order', async () => {
    const { flow, bridge, chain, allowTokens, signed } = await proposed();
    bridge.crossEvents.push(crossEvent({ blockNumber: 100 }));
    allowTokens.baseConfirmations = {
      smallAmountConfirmations: 2,
      mediumAmountConfirmations: 2,
      largeAmountConfirmations: 2,
    };
    allowTokens.confirmations = {
      smallAmountConfirmations: 4,
      mediumAmountConfirmations: 4,
      largeAmountConfirmations: 4,
    };

    chain.head = 102;
    await flow.transfer(CLAIM);
    expect(signed()).toHaveLength(1);
  });

  it('does not sign for a token the bridge no longer allows', async () => {
    const { flow, bridge, allowTokens, signed, logger } = await proposed();
    bridge.crossEvents.push(crossEvent());
    allowTokens.limits = { allowed: false, min: 0n, mediumAmount: 0n, largeAmount: 0n };

    await flow.transfer(CLAIM);

    expect(signed()).toEqual([]);
    expect(logger.at('error')).toMatch(/is not allowed on the bridge/);
  });

  it('waits rather than refuses when the lock cannot be found yet', async () => {
    const { flow, signed } = await proposed();

    await expect(flow.transfer(CLAIM)).rejects.toThrow(TransferNotReadyError);
    expect(signed()).toEqual([]);
  });

  it('does not sign a proposal that does not decode', async () => {
    const { flow, wallet, bridge, signed, logger } = await proposed();
    bridge.crossEvents.push(crossEvent());
    wallet.decodeTxHex = async () => {
      throw new Error('Invalid transaction hex');
    };

    await flow.transfer(CLAIM);

    expect(signed()).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to sign .*could not be decoded: Invalid transaction hex/);
  });

  it('waits when the proposal spends an output the wallet does not know yet', async () => {
    const { flow, wallet, bridge, signed } = await proposed();
    bridge.crossEvents.push(crossEvent());
    wallet.decodeTxHex = async () => {
      throw new WalletOperationError('Cannot decode the proposal: input 0 spends an output this wallet does not know.');
    };

    await expect(flow.transfer(CLAIM)).rejects.toThrow(TransferNotReadyError);
    expect(signed()).toEqual([]);
  });

  it('does not sign a transfer back to Hathor that pays somebody else', async () => {
    const context = await build({ multisigOrder: 2 });
    const { flow, wallet, bridge, federation, logger } = context;
    bridge.crossEvents.push(crossEvent({ tokenAddress: HATHOR_NATIVE.evmToken, originChainId: HATHOR_CHAIN_ID }));

    // Nets to zero, and takes more from the multisig than the transfer is for.
    federation.proposedTxHex = 'redirected';
    wallet.signatures.set('redirected', 'pubME|0:sig');
    const io = { tokenData: 1, script: '', token: HATHOR_NATIVE.hathorToken };
    wallet.decoded.set('redirected', {
      inputs: [{ ...io, value: 1_000n, decoded: { type: 'MultiSig', address: 'HFakeMultisigAddress0' }, mine: true }],
      outputs: [
        { ...io, value: 150n, decoded: { type: 'P2PKH', address: RECEIVER, timelock: null }, mine: false },
        { ...io, value: 850n, decoded: { type: 'P2PKH', address: 'HSOMEONEELSE', timelock: null }, mine: false },
      ],
    });

    await flow.transfer({ ...CLAIM, evmTokenAddress: HATHOR_NATIVE.evmToken });

    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(
      /Refusing to sign .*to HSOMEONEELSE, which is neither the multisig nor the receiver/,
    );
  });
});

describe('EvmToHathorFlow: the mint authority pool', () => {
  async function mintOnce(authorityPoolTarget: number | undefined, held?: number) {
    const context = await build({ authorityPoolTarget });
    if (held !== undefined) {
      context.wallet.authorityCounts.set(`${EVM_NATIVE.hathorToken}:mint`, held);
    }
    context.bridge.crossEvents.push(crossEvent());
    await context.flow.transfer({
      senderAddress: '0xSENDER',
      receiverAddress: RECEIVER,
      evmAmount: 1_500_000_000_000_000_000n,
      evmTokenAddress: EVM_NATIVE.evmToken,
      transactionHash: TX_HASH,
    });
    return context;
  }

  it('adds no authority when the pool is off', async () => {
    const { wallet } = await mintOnce(undefined);
    expect(wallet.proposals[0]).toMatchObject({ kind: 'mint', extraAuthority: false });
  });

  it('adds one while the multisig holds fewer than the target, and the proposal still validates', async () => {
    const { wallet, federation } = await mintOnce(3, 1);
    expect(wallet.proposals[0]).toMatchObject({ kind: 'mint', extraAuthority: true });
    expect(federation.submitted[0]).toMatchObject({ kind: 'proposal' });
  });

  it('stops once the pool is full', async () => {
    const { wallet } = await mintOnce(3, 3);
    expect(wallet.proposals[0]).toMatchObject({ kind: 'mint', extraAuthority: false });
  });
});

describe('EvmToHathorFlow: hard stop', () => {
  const USDC_ADDRESS = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
  const USDC = {
    evmToken: USDC_ADDRESS,
    hathorToken: 'hUSDC',
    originChainId: EVM_CHAIN_ID,
    evmTokenContract: USDC_ADDRESS,
  };
  const HTR = {
    evmToken: '0xHTRUIDPSEUDO',
    hathorToken: '00',
    originChainId: HATHOR_CHAIN_ID,
    evmTokenContract: '0xAHTR',
  };

  async function buildWithCappedTokens() {
    const built = await build();
    built.bridge.addMapping(USDC, 6).addMapping(HTR);
    return built;
  }

  const cross = (evmTokenAddress: string, evmAmount: bigint) => ({
    senderAddress: '0xSENDER',
    receiverAddress: RECEIVER,
    evmAmount,
    evmTokenAddress,
    transactionHash: TX_HASH,
  });

  it('does not mint more than 1,000 USDC on Hathor', async () => {
    const { flow, wallet, bridge, federation, logger } = await buildWithCappedTokens();
    bridge.crossEvents.push(crossEvent({ tokenAddress: USDC_ADDRESS, amount: 1_000_000_001n }));

    expect(await flow.transfer(cross(USDC_ADDRESS, 1_000_000_001n))).toBe(true);
    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/HARD STOP.*1000 USDC/);
  });

  it('still mints exactly 1,000 USDC', async () => {
    const { flow, wallet, bridge } = await buildWithCappedTokens();
    bridge.crossEvents.push(crossEvent({ tokenAddress: USDC_ADDRESS, amount: 1_000_000_000n }));

    await flow.transfer(cross(USDC_ADDRESS, 1_000_000_000n));
    expect(wallet.proposals).toEqual([expect.objectContaining({ kind: 'mint', amount: 100_000n })]);
  });

  it('does not transfer more than 400,000 HTR back to Hathor', async () => {
    const { flow, wallet, bridge, federation, logger } = await buildWithCappedTokens();
    const amount = 400_000_010_000_000_000_000_000n; // 400,000.01 aHTR
    bridge.crossEvents.push(crossEvent({ tokenAddress: HTR.evmToken, originChainId: HATHOR_CHAIN_ID, amount }));

    expect(await flow.transfer(cross(HTR.evmToken, amount))).toBe(true);
    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/HARD STOP.*400000 HTR/);
  });
});
