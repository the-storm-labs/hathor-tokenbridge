import { TransferNotReadyError } from '../domain/errors';
import type { HardStopConfig } from '../domain/hardStop';
import { deriveEvmOriginIdentity } from '../domain/hathorOrigin';
import { TransactionType } from '../domain/transactionTypes';
import type { EvmFederationPort, VoteReceipt, VoteRequest } from '../ports/EvmFederationPort';
import type { HistoryEntry } from '../ports/HathorWalletPort';
import type { RevertedTransfer, RevertedTransferStorePort } from '../ports/RevertedTransferStorePort';
import { FakeAllowTokens, FakeBridge } from '../ports/testSupport/FakeBridge';
import { FakeHathorFederation } from '../ports/testSupport/FakeHathorFederation';
import { FakeHathorWallet } from '../ports/testSupport/FakeHathorWallet';
import { InstantClock, RecordingLogger, RecordingMetrics } from '../ports/testSupport/fakes';
import { EvmVoter } from './EvmVoter';
import { HathorToEvmFlow } from './HathorToEvmFlow';
import type { HathorTransfer } from './HathorToEvmFlow';
import { ProposalCoordinator } from './ProposalCoordinator';

const EVM_CHAIN_ID = 42161;
const HATHOR_CHAIN_ID = 31;
const MULTISIG = 'HFakeMultisigAddress0';
const SENDER = 'HSENDER';
const DESTINATION = '0xE23d59ef0c1F63B53234b00a1e1EaBEf822397D2';
const TX_ID = 'a'.repeat(64);
const MELT_ID = 'b'.repeat(64);

const EVM_NATIVE = {
  evmToken: '0xEVMTOKEN',
  hathorToken: 'htrEVMTOKEN',
  originChainId: EVM_CHAIN_ID,
  evmTokenContract: '0xEVMTOKEN',
};
// Like HTR on mainnet: evmToken is uidToAddress(uid), which AllowTokens never lists; the limits
// live on the side token.
const HATHOR_NATIVE = {
  evmToken: '0xHTRPSEUDO',
  hathorToken: 'htrNATIVE',
  originChainId: HATHOR_CHAIN_ID,
  evmTokenContract: '0xSIDETOKEN',
};

class FakeEvmFederation implements EvmFederationPort {
  public receipt: VoteReceipt = { status: true };
  public votes: VoteRequest[] = [];
  async getTransactionId(): Promise<string> {
    return '0xVOTEID';
  }
  async transactionWasProcessed(): Promise<boolean> {
    return false;
  }
  async hasVoted(): Promise<boolean> {
    return false;
  }
  async vote(request: VoteRequest): Promise<VoteReceipt> {
    this.votes.push(request);
    return this.receipt;
  }
}

class FakeRevertedStore implements RevertedTransferStorePort {
  private readonly entries = new Map<string, RevertedTransfer>();
  async has(id: string): Promise<boolean> {
    return this.entries.has(id);
  }
  async record(id: string, details: RevertedTransfer): Promise<void> {
    this.entries.set(id, details);
  }
}

/** Builds the base64 data-output script carrying an EVM destination. */
function destinationScript(address: string): string {
  const data = Buffer.from(address, 'utf-8');
  return Buffer.concat([Buffer.from([data.length]), data, Buffer.from([0xac])]).toString('base64');
}

/** Indexed access that fails loudly, so fixture tweaks need no non-null assertions. */
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`No element at index ${index}`);
  }
  return item;
}

function incomingTx(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    txId: TX_ID,
    timestamp: 1_700_000_000,
    version: 1,
    isVoided: false,
    inputs: [
      {
        value: 150n,
        tokenData: 1,
        script: '',
        token: EVM_NATIVE.hathorToken,
        decoded: { type: 'P2PKH', address: SENDER, timelock: null },
      },
    ],
    outputs: [
      {
        value: 150n,
        tokenData: 1,
        script: '',
        token: EVM_NATIVE.hathorToken,
        decoded: { type: 'MultiSig', address: MULTISIG, timelock: null },
        spentBy: null,
      },
      {
        value: 0n,
        tokenData: 0,
        script: destinationScript(DESTINATION),
        token: '00',
        decoded: { timelock: null },
        spentBy: null,
      },
    ],
    ...overrides,
  };
}

/**
 * Delivers a transaction the way the wallet actually would: it is already in the wallet's history
 * by the time the flow is handed it. The melt validator re-reads it from there, so a test that
 * skips this step exercises "origin transaction unknown" rather than the path it means to.
 */
async function deliver(flow: HathorToEvmFlow, wallet: FakeHathorWallet, tx: HistoryEntry): Promise<boolean> {
  wallet.history = [tx];
  return flow.handleIncoming(tx);
}

/** A deposit of `amount` of `token` into the multisig, addressed to DESTINATION. */
function deposit(token: string, amount: bigint, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  const base = incomingTx();
  return {
    ...base,
    inputs: [{ ...at(base.inputs, 0), token, value: amount }],
    outputs: [{ ...at(base.outputs, 0), token, value: amount }, at(base.outputs, 1)],
    ...overrides,
  };
}

/** What a federation event would say about a deposit, when it says the truth. */
function announced(tx: HistoryEntry, overrides: Partial<HathorTransfer> = {}): HathorTransfer {
  const funds = at(tx.outputs, 0);
  return {
    hathorSenderAddress: SENDER,
    evmReceiverAddress: DESTINATION,
    hathorAmount: funds.value,
    hathorTokenAddress: funds.token,
    hathorTxId: tx.txId,
    ...overrides,
  };
}

/** The multisig's melt of `amount` of `token`, as it sits in the wallet's history once pushed. */
function meltOf(token: string, amount: bigint, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  const own = { type: 'MultiSig', address: MULTISIG, timelock: null };
  const authority = { value: 0b10n, tokenData: 0b1000_0001, script: '', token, decoded: own };
  return {
    txId: MELT_ID,
    timestamp: 1_700_000_100,
    version: 1,
    isVoided: false,
    inputs: [authority, { value: amount, tokenData: 1, script: '', token, decoded: own }],
    outputs: [{ ...authority, spentBy: null }],
    ...overrides,
  };
}

async function build(
  options: {
    multisigOrder?: number;
    minConfirmations?: number;
    authorityPoolTarget?: number | undefined;
    hardStop?: HardStopConfig | undefined;
  } = {},
) {
  const wallet = new FakeHathorWallet();
  await wallet.start();
  const bridge = new FakeBridge().addMapping(EVM_NATIVE).addMapping(HATHOR_NATIVE);
  const allowTokens = new FakeAllowTokens();
  const federation = new FakeHathorFederation();
  const evmFederation = new FakeEvmFederation();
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

  const voter = new EvmVoter({
    federation: evmFederation,
    revertedTransfers: new FakeRevertedStore(),
    logger,
    metrics,
    federatorAddress: '0xFED',
  });

  const flow = new HathorToEvmFlow({
    wallet,
    bridge,
    allowTokens,
    coordinator,
    voter,
    logger,
    evmChainId: EVM_CHAIN_ID,
    hathorChainId: HATHOR_CHAIN_ID,
    inputLockTtlMs: 1_800_000,
    minConfirmations: options.minConfirmations ?? 1,
    multisigOrder: options.multisigOrder ?? 1,
    authorityPoolTarget: options.authorityPoolTarget,
    hardStop: options.hardStop,
  });

  return { flow, wallet, bridge, allowTokens, federation, evmFederation, logger, metrics };
}

describe('HathorToEvmFlow: deciding whether to act', () => {
  it('waits until the transaction has enough confirmations', async () => {
    const { flow, wallet, federation, evmFederation } = await build();
    wallet.confirmations.set(TX_ID, 0);

    expect(await deliver(flow, wallet, incomingTx())).toBe(false);
    expect(federation.submitted).toEqual([]);
    expect(evmFederation.votes).toEqual([]);
  });

  it('requires more confirmations the later this federator sits in the multisig', async () => {
    // Each federator waits longer than the one before it, so they do not all race to propose.
    const { flow, wallet } = await build({ multisigOrder: 3, minConfirmations: 2 });
    wallet.confirmations.set(TX_ID, 5); // needs 2 * 3 = 6

    expect(await deliver(flow, wallet, incomingTx())).toBe(false);
  });

  it('ignores a voided transaction', async () => {
    const { flow, wallet, federation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);

    expect(await deliver(flow, wallet, incomingTx({ isVoided: true }))).toBe(true);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('info')).toMatch(/voided/);
  });

  it('ignores a transaction that pays an address which is not ours', async () => {
    const { flow, wallet, federation } = await build();
    wallet.confirmations.set(TX_ID, 10);

    const elsewhere = incomingTx();
    const outputs = [...elsewhere.outputs];
    outputs[0] = { ...at(outputs, 0), decoded: { type: 'MultiSig', address: 'HSOMEONEELSE', timelock: null } };

    expect(await deliver(flow, wallet, { ...elsewhere, outputs })).toBe(true);
    expect(federation.submitted).toEqual([]);
  });

  it('ignores its own mint, which pays two tokens back to the multisig', async () => {
    // The mint this federator performs returns HTR change and the token authorities to the
    // multisig, so it carries two tokens and cannot be read as a bridge request. That is a
    // verdict, not a failure: it must be shrugged off as done, not raised as an error that
    // promises a retry it can never satisfy.
    const { flow, wallet, federation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);

    const mint = incomingTx();
    const outputs = [
      ...mint.outputs,
      {
        value: 42n,
        tokenData: 0,
        script: '',
        token: '00',
        decoded: { type: 'MultiSig', address: MULTISIG, timelock: null },
        spentBy: null,
      },
    ];

    expect(await deliver(flow, wallet, { ...mint, outputs })).toBe(true);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toBe('');
    expect(logger.at('info')).toMatch(/not a bridge request/);
  });

  it('ignores a transaction carrying no EVM destination', async () => {
    const { flow, wallet, federation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);

    const noData = incomingTx();
    expect(await deliver(flow, wallet, { ...noData, outputs: [at(noData.outputs, 0)] })).toBe(true);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('info')).toMatch(/no EVM destination/);
  });

  it('ignores a transaction moving no custom token into the multisig', async () => {
    const { flow, wallet, federation } = await build();
    wallet.confirmations.set(TX_ID, 10);

    expect(await deliver(flow, wallet, incomingTx({ outputs: [] }))).toBe(true);
    expect(federation.submitted).toEqual([]);
  });

  it('reads funds that have already been spent, so a history replay still sees them', async () => {
    // By the time history is replayed the outputs may have been consumed by the melt this very
    // flow created. Requiring them unspent would make the replay silently skip its own work.
    const { flow, wallet, federation } = await build();
    wallet.confirmations.set(TX_ID, 10);

    const spent = incomingTx();
    const outputs = [...spent.outputs];
    outputs[0] = { ...at(outputs, 0), spentBy: 'somelatertx' };

    await deliver(flow, wallet, { ...spent, outputs });
    expect(federation.submitted).not.toEqual([]);
  });
});

describe('HathorToEvmFlow: a token native to the EVM chain', () => {
  it('melts on Hathor rather than voting straight away', async () => {
    const { flow, wallet, federation, evmFederation } = await build();
    wallet.confirmations.set(TX_ID, 10);

    await deliver(flow, wallet, incomingTx());

    expect(wallet.proposals).toEqual([
      expect.objectContaining({ kind: 'melt', token: EVM_NATIVE.hathorToken, amount: 150n }),
    ]);
    expect(federation.submitted[0]).toMatchObject({
      kind: 'proposal',
      identity: expect.objectContaining({ transactionType: TransactionType.MELT }),
    });
    // The vote waits for the melt to settle.
    expect(evmFederation.votes).toEqual([]);
  });

  it('adds a melt authority to the proposal while the pool is below its target', async () => {
    const { flow, wallet, federation } = await build({ authorityPoolTarget: 2 });
    wallet.confirmations.set(TX_ID, 10);

    await deliver(flow, wallet, incomingTx());

    expect(wallet.proposals[0]).toMatchObject({ kind: 'melt', extraAuthority: true });
    expect(federation.submitted[0]).toMatchObject({ kind: 'proposal' });
  });

  it('adds no melt authority once the pool is at its target', async () => {
    const { flow, wallet } = await build({ authorityPoolTarget: 2 });
    wallet.authorityCounts.set(`${EVM_NATIVE.hathorToken}:melt`, 2);
    wallet.confirmations.set(TX_ID, 10);

    await deliver(flow, wallet, incomingTx());

    expect(wallet.proposals[0]).toMatchObject({ kind: 'melt', extraAuthority: false });
  });

  it('votes in the bridge 18-decimal unit even for a 6-decimal token', async () => {
    // USDC is the production case. The bridge stores limits in 18 decimals and divides a voted
    // amount by 10^(18-decimals) on release, so voting in the token's own decimals would release
    // a millionth of the transfer - and would never clear the minimum in the first place.
    const { flow, wallet, bridge, evmFederation } = await build();
    bridge.decimals.set(EVM_NATIVE.evmToken, 6);
    const origin = incomingTx(); // 1.50 on Hathor
    wallet.history = [origin, meltOf(EVM_NATIVE.hathorToken, 150n)];
    wallet.confirmations.set(TX_ID, 10);

    await flow.settleMeltedTransfer(announced(origin), MELT_ID);

    expect(evmFederation.votes[0]?.amount).toBe(1_500_000_000_000_000_000n);
  });

  it('votes on the EVM side once the melt has settled', async () => {
    const { flow, wallet, evmFederation } = await build();
    const origin = incomingTx();
    wallet.history = [origin, meltOf(EVM_NATIVE.hathorToken, 150n)];
    wallet.confirmations.set(TX_ID, 10);

    expect(await flow.settleMeltedTransfer(announced(origin), MELT_ID)).toBe(true);

    const expected = deriveEvmOriginIdentity(SENDER, TX_ID, 'bytes');
    expect(evmFederation.votes).toEqual([
      {
        originalTokenAddress: EVM_NATIVE.evmToken,
        sender: expected.sender,
        receiver: DESTINATION,
        amount: 1_500_000_000_000_000_000n, // 150 at two decimals -> 1.5 of an 18-decimal token
        blockHash: expected.idHash,
        transactionHash: expected.idHash,
        logIndex: 129,
        originChainId: HATHOR_CHAIN_ID,
        destinationChainId: EVM_CHAIN_ID,
      },
    ]);
  });
});

describe('HathorToEvmFlow: a token native to Hathor', () => {
  it('votes on the EVM side directly, with no melt', async () => {
    const { flow, wallet, federation, evmFederation } = await build();
    wallet.confirmations.set(TX_ID, 10);

    const nativeTx = incomingTx();
    const inputs = [{ ...at(nativeTx.inputs, 0), token: HATHOR_NATIVE.hathorToken }];
    const outputs = [...nativeTx.outputs];
    outputs[0] = { ...at(outputs, 0), token: HATHOR_NATIVE.hathorToken };

    await deliver(flow, wallet, { ...nativeTx, inputs, outputs });

    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(evmFederation.votes).toHaveLength(1);
    const expected = deriveEvmOriginIdentity(SENDER, TX_ID, 'text');
    expect(evmFederation.votes[0]).toMatchObject({
      originalTokenAddress: HATHOR_NATIVE.evmToken,
      receiver: DESTINATION,
      blockHash: expected.idHash,
      transactionHash: expected.idHash,
    });
  });

  it("applies the side token's minimum, not the unlisted pseudo-address's zero limits", async () => {
    // AllowTokens lists the side token only. Reading the pseudo-address gave min 0, so a deposit
    // under the real minimum was voted anyway.
    const { flow, wallet, allowTokens, evmFederation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);
    allowTokens.limits = { allowed: false, min: 0n, mediumAmount: 0n, largeAmount: 0n };
    allowTokens.limitsByToken.set(HATHOR_NATIVE.evmTokenContract, {
      allowed: true,
      min: 10n ** 20n,
      mediumAmount: 0n,
      largeAmount: 0n,
    });

    const nativeTx = incomingTx();
    const inputs = [{ ...at(nativeTx.inputs, 0), token: HATHOR_NATIVE.hathorToken }];
    const outputs = [...nativeTx.outputs];
    outputs[0] = { ...at(outputs, 0), token: HATHOR_NATIVE.hathorToken };

    expect(await deliver(flow, wallet, { ...nativeTx, inputs, outputs })).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(logger.at('info')).toMatch(/below the minimum/);
  });
});

describe('HathorToEvmFlow: the melt validator guards its origin', () => {
  // The validator reads the origin again from the wallet each time it runs - before proposing,
  // before signing, before pushing - whatever the flow was handed when it was entered.

  it('refuses to propose when the wallet does not hold the origin transaction', async () => {
    const { flow, wallet, federation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);
    wallet.history = [];

    expect(await flow.handleIncoming(incomingTx())).toBe(false);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to propose .*unknown or voided/);
  });

  it('waits rather than signs while the wallet does not hold the origin transaction', async () => {
    const { flow, wallet, federation } = await build({ multisigOrder: 2 });
    wallet.confirmations.set(TX_ID, 10);
    wallet.history = [];
    federation.proposedTxHex = 'someone-elses-melt';

    await expect(flow.handleIncoming(incomingTx())).rejects.toThrow(TransferNotReadyError);
    expect(federation.submitted).toEqual([]);
  });

  it('refuses when the origin, read again, does not say what the proposal says', async () => {
    // What the flow was handed and what the wallet holds disagree. The wallet's copy decides.
    const { flow, wallet, federation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);
    wallet.history = [deposit(EVM_NATIVE.hathorToken, 100n)];

    expect(await flow.handleIncoming(deposit(EVM_NATIVE.hathorToken, 150n))).toBe(false);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/is not what origin transaction a+ states/);
  });

  it('refuses when the origin has since stopped being a deposit', async () => {
    const { flow, wallet, federation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);
    wallet.history = [incomingTx({ version: 3 })];

    expect(await flow.handleIncoming(incomingTx())).toBe(false);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to propose .*version 3/);
  });

  it('refuses a melt proposal that does not decode', async () => {
    const { flow, wallet, federation, logger } = await build({ multisigOrder: 2 });
    wallet.confirmations.set(TX_ID, 10);
    federation.proposedTxHex = 'garbage';
    wallet.decodeTxHex = async () => {
      throw new Error('Invalid transaction hex');
    };

    expect(await deliver(flow, wallet, incomingTx())).toBe(true);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/Refusing to sign .*could not be decoded/);
  });
});

/**
 * Everything on the coordination contract is one member's word. These are events that member
 * could write on its own - no other federator has to agree for them to be emitted - and what this
 * federator does on reading them. Nothing here may lead to a vote or a signature unless the
 * Hathor transaction the event points at backs it, field for field.
 */
describe('HathorToEvmFlow: events another federator wrote', () => {
  const HTR = {
    evmToken: '0xHTRUIDPSEUDO',
    hathorToken: '00',
    originChainId: HATHOR_CHAIN_ID,
    evmTokenContract: '0xAHTR',
  };

  async function withDeposit(origin: HistoryEntry | undefined, melt?: HistoryEntry) {
    const context = await build({ multisigOrder: 2 });
    context.bridge.addMapping(HTR);
    context.wallet.history = [origin, melt].filter((tx): tx is HistoryEntry => tx !== undefined);
    if (origin) {
      context.wallet.confirmations.set(origin.txId, 10);
    }
    const nothingDone = () => {
      expect(context.evmFederation.votes).toEqual([]);
      expect(context.federation.submitted).toEqual([]);
      expect(context.wallet.proposals).toEqual([]);
    };
    return { ...context, nothingDone };
  }

  describe('a melt reported as settled', () => {
    it('is not voted on when the deposit it names does not exist', async () => {
      const { flow, nothingDone } = await withDeposit(undefined);
      const claim = announced(incomingTx());

      await expect(flow.settleMeltedTransfer(claim, MELT_ID)).rejects.toThrow(TransferNotReadyError);
      nothingDone();
    });

    it.each([
      ['another receiver', { evmReceiverAddress: '0x1111111111111111111111111111111111111111' }],
      ['a larger amount', { hathorAmount: 15_000n }],
      ['another sender', { hathorSenderAddress: 'HANOTHERSENDER' }],
      ['another token', { hathorTokenAddress: '00' }],
    ])('is not voted on when it names a real deposit with %s', async (_what, lie) => {
      const origin = incomingTx();
      const { flow, logger, nothingDone } = await withDeposit(origin, meltOf(EVM_NATIVE.hathorToken, 150n));

      expect(await flow.settleMeltedTransfer(announced(origin, lie), MELT_ID)).toBe(true);
      nothingDone();
      expect(logger.at('error')).toMatch(/does not match that transaction/);
    });

    it('is not voted on when the deposit is voided', async () => {
      // The wallet answers "unknown or voided" for both, and a voided one stays that way.
      const origin = incomingTx({ isVoided: true });
      const { flow, nothingDone } = await withDeposit(origin, meltOf(EVM_NATIVE.hathorToken, 150n));

      await expect(flow.settleMeltedTransfer(announced(origin), MELT_ID)).rejects.toThrow(TransferNotReadyError);
      nothingDone();
    });

    it('is not voted on while the deposit has no confirmation, whatever the configured minimum', async () => {
      const origin = incomingTx();
      const context = await build({ minConfirmations: 0 });
      context.wallet.history = [origin, meltOf(EVM_NATIVE.hathorToken, 150n)];
      context.wallet.confirmations.set(TX_ID, 0);

      await expect(context.flow.settleMeltedTransfer(announced(origin), MELT_ID)).rejects.toThrow(
        /has 0 of 1 confirmations/,
      );
      expect(context.evmFederation.votes).toEqual([]);
    });

    it('is not voted on for a token native to Hathor, which is never melted', async () => {
      const origin = deposit('00', 40_000n);
      const { flow, logger, nothingDone } = await withDeposit(origin, meltOf('00', 40_000n));

      expect(await flow.settleMeltedTransfer(announced(origin), MELT_ID)).toBe(true);
      nothingDone();
      expect(logger.at('warn')).toMatch(/is native to Hathor and is never melted/);
    });

    it('is not voted on when the melt it names is not in the wallet', async () => {
      const origin = incomingTx();
      const { flow, nothingDone } = await withDeposit(origin);

      await expect(flow.settleMeltedTransfer(announced(origin), MELT_ID)).rejects.toThrow(
        /Melt transaction b+ is unknown to this wallet or voided/,
      );
      nothingDone();
    });

    it.each([
      ['melts a different amount', meltOf(EVM_NATIVE.hathorToken, 10n)],
      ['melts another token', meltOf('htrOTHER', 150n)],
      [
        'only moves the token, with no melt authority',
        meltOf(EVM_NATIVE.hathorToken, 150n, {
          inputs: [
            {
              value: 150n,
              tokenData: 1,
              script: '',
              token: EVM_NATIVE.hathorToken,
              decoded: { type: 'MultiSig', address: MULTISIG },
            },
          ],
          outputs: [],
        }),
      ],
    ])('is not voted on when the transaction it names %s', async (_what, melt) => {
      const origin = incomingTx();
      const { flow, logger, nothingDone } = await withDeposit(origin, melt);

      expect(await flow.settleMeltedTransfer(announced(origin), MELT_ID)).toBe(true);
      nothingDone();
      expect(logger.at('error')).toMatch(/Ignoring a melt reported for a+/);
    });

    it('is not voted on when the transaction it points at is one of the federation own', async () => {
      // Funded by the multisig, paying change back to it, and carrying a destination: it has the
      // shape of a deposit and is not one.
      const own = incomingTx({
        inputs: [{ ...at(incomingTx().inputs, 0), decoded: { type: 'MultiSig', address: MULTISIG, timelock: null } }],
      });
      const { flow, logger, nothingDone } = await withDeposit(own, meltOf(EVM_NATIVE.hathorToken, 150n));

      expect(await flow.settleMeltedTransfer(announced(own, { hathorSenderAddress: MULTISIG }), MELT_ID)).toBe(true);
      nothingDone();
      expect(logger.at('error')).toMatch(/funded by the multisig itself/);
    });

    it('is not voted on for a token the bridge does not list', async () => {
      const origin = deposit('htrUNLISTED', 150n);
      const { flow, logger, nothingDone } = await withDeposit(origin, meltOf('htrUNLISTED', 150n));

      expect(await flow.settleMeltedTransfer(announced(origin), MELT_ID)).toBe(true);
      nothingDone();
      expect(logger.at('info')).toMatch(/a token the bridge does not list/);
    });
  });

  describe('a melt proposed or signed', () => {
    it('is joined when it restates the deposit', async () => {
      const origin = incomingTx();
      const { flow, wallet, federation } = await withDeposit(origin);
      const txHex = await wallet.createMeltProposal({
        token: EVM_NATIVE.hathorToken,
        amount: 150n,
        markInputsAsUsed: false,
        inputLockTtlMs: 0,
        fixedAddress: MULTISIG,
      });
      federation.proposedTxHex = txHex;
      wallet.signatures.set(txHex, 'pubME|0:sig|1:sig');

      expect(await flow.advanceMelt(announced(origin))).toBe(true);
      expect(federation.submitted).toEqual([expect.objectContaining({ kind: 'signature' })]);
    });

    it('never leads to a vote for a token native to Hathor', async () => {
      // Such a transfer has no proposal at all: its release is voted from the wallet's history,
      // once, under its own id. An event is not a second way in.
      const origin = deposit('00', 40_000n);
      const { flow, logger, nothingDone } = await withDeposit(origin);

      expect(await flow.advanceMelt(announced(origin))).toBe(true);
      nothingDone();
      expect(logger.at('warn')).toMatch(/is native to Hathor, and such a transfer is settled from the wallet history/);
    });

    it('never leads to a vote for a Hathor-native deposit that does not exist', async () => {
      const { flow, nothingDone } = await withDeposit(undefined);

      await expect(flow.advanceMelt(announced(deposit('00', 40_000n)))).rejects.toThrow(TransferNotReadyError);
      nothingDone();
    });

    it.each([
      ['another receiver', { evmReceiverAddress: '0x1111111111111111111111111111111111111111' }],
      ['the receiver in another case', { evmReceiverAddress: DESTINATION.toLowerCase() }],
      ['a larger amount', { hathorAmount: 15_000n }],
      ['another sender', { hathorSenderAddress: 'HANOTHERSENDER' }],
    ])('is not signed when it names a real deposit with %s', async (_what, lie) => {
      const origin = incomingTx();
      const { flow, wallet, federation, logger, nothingDone } = await withDeposit(origin);
      federation.proposedTxHex = 'their-melt';
      wallet.signatures.set('their-melt', 'pubME|0:sig');

      expect(await flow.advanceMelt(announced(origin, lie))).toBe(true);
      nothingDone();
      expect(logger.at('error')).toMatch(/does not match that transaction/);
    });

    it('is not signed when the proposal sends funds anywhere but the multisig', async () => {
      const origin = incomingTx();
      const { flow, wallet, federation, logger } = await withDeposit(origin);
      const own = { type: 'MultiSig', address: MULTISIG, timelock: null };
      const token = EVM_NATIVE.hathorToken;
      // Melts the right amount, recreates the authority - and takes HTR out on the side.
      wallet.decoded.set('their-melt', {
        inputs: [
          { value: 0b10n, tokenData: 0b1000_0001, script: '', token, decoded: own, mine: true },
          { value: 150n, tokenData: 1, script: '', token, decoded: own, mine: true },
          { value: 5_000_000n, tokenData: 0, script: '', token: '00', decoded: own, mine: true },
        ],
        outputs: [
          { value: 0b10n, tokenData: 0b1000_0001, script: '', token, decoded: own, mine: true },
          {
            value: 5_000_000n,
            tokenData: 0,
            script: '',
            token: '00',
            decoded: { type: 'P2PKH', address: 'HSOMEONEELSE', timelock: null },
            mine: false,
          },
        ],
      });
      federation.proposedTxHex = 'their-melt';
      wallet.signatures.set('their-melt', 'pubME|0:sig|1:sig|2:sig');

      expect(await flow.advanceMelt(announced(origin))).toBe(true);
      expect(federation.submitted).toEqual([]);
      expect(logger.at('error')).toMatch(/Refusing to sign .*to HSOMEONEELSE, which is neither the multisig nor/);
    });
  });
});

describe('HathorToEvmFlow: what counts as a deposit', () => {
  const HTR = {
    evmToken: '0xHTRUIDPSEUDO',
    hathorToken: '00',
    originChainId: HATHOR_CHAIN_ID,
    evmTokenContract: '0xAHTR',
  };

  async function buildWithHtr() {
    const built = await build();
    built.bridge.addMapping(HTR);
    built.wallet.confirmations.set(TX_ID, 10);
    return built;
  }

  it('does not count a transaction the multisig itself funded', async () => {
    // What a transfer the federation pushed looks like from the wallet: HTR out of the multisig,
    // change back into it. Carrying a destination does not make it a deposit.
    const { flow, wallet, evmFederation, logger } = await buildWithHtr();
    const own = deposit('00', 39_000_000n, {
      inputs: [
        {
          value: 39_000_100n,
          tokenData: 0,
          script: '',
          token: '00',
          decoded: { type: 'MultiSig', address: MULTISIG, timelock: null },
        },
      ],
    });

    expect(await deliver(flow, wallet, own)).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(logger.at('info')).toMatch(/funded by the multisig itself; it is not a deposit/);
  });

  it('does not count funds the multisig cannot move yet', async () => {
    const { flow, wallet, evmFederation } = await buildWithHtr();
    const locked = deposit('00', 40_000n);
    const outputs = [
      { ...at(locked.outputs, 0), decoded: { type: 'MultiSig', address: MULTISIG, timelock: 4_102_444_800 } },
      at(locked.outputs, 1),
    ];

    expect(await deliver(flow, wallet, { ...locked, outputs })).toBe(true);
    expect(evmFederation.votes).toEqual([]);
  });

  it('counts only the part of a deposit that is not timelocked', async () => {
    const { flow, wallet, evmFederation } = await buildWithHtr();
    const mixed = deposit('00', 40_000n);
    const funds = at(mixed.outputs, 0);
    const outputs = [
      { ...funds, value: 10_000n },
      { ...funds, value: 30_000n, decoded: { type: 'MultiSig', address: MULTISIG, timelock: 4_102_444_800 } },
      at(mixed.outputs, 1),
    ];

    await deliver(flow, wallet, { ...mixed, outputs });
    expect(evmFederation.votes).toEqual([expect.objectContaining({ amount: 10_000n * 10n ** 16n })]);
  });

  it('waits for a block to confirm a deposit even when configured to wait for none', async () => {
    const built = await build({ minConfirmations: 0 });
    built.bridge.addMapping(HTR);
    built.wallet.confirmations.set(TX_ID, 0);

    expect(await deliver(built.flow, built.wallet, deposit('00', 40_000n))).toBe(false);
    expect(built.evmFederation.votes).toEqual([]);

    built.wallet.confirmations.set(TX_ID, 1);
    expect(await deliver(built.flow, built.wallet, deposit('00', 40_000n))).toBe(true);
    expect(built.evmFederation.votes).toHaveLength(1);
  });

  it('sets aside a transaction naming more than one destination', async () => {
    const { flow, wallet, evmFederation, logger } = await buildWithHtr();
    const two = deposit('00', 40_000n);
    const second = {
      ...at(two.outputs, 1),
      script: destinationScript('0x1111111111111111111111111111111111111111'),
    };

    expect(await deliver(flow, wallet, { ...two, outputs: [...two.outputs, second] })).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(logger.at('info')).toMatch(/not a bridge request: Transaction carries 2 different bridge destinations/);
  });

  it('sets aside a deposit of a token the bridge does not list', async () => {
    const { flow, wallet, evmFederation, federation, logger } = await buildWithHtr();

    expect(await deliver(flow, wallet, deposit('htrUNLISTED', 150n))).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('info')).toMatch(/a token the bridge does not list/);
  });

  it('lets a failure that is not about the token through', async () => {
    const { flow, wallet, bridge } = await buildWithHtr();
    bridge.mappingByHathorToken = async () => {
      throw new Error('rpc unavailable');
    };

    await expect(deliver(flow, wallet, deposit('00', 40_000n))).rejects.toThrow(/rpc unavailable/);
  });

  it('lets a failure to read the transaction that is not about its shape through', async () => {
    const { flow, wallet } = await buildWithHtr();
    const broken = deposit('00', 40_000n);
    Object.defineProperty(broken, 'outputs', {
      get() {
        throw new Error('storage unavailable');
      },
    });

    await expect(flow.handleIncoming(broken)).rejects.toThrow(/storage unavailable/);
    expect(wallet.proposals).toEqual([]);
  });
});

describe('HathorToEvmFlow: transfer limits', () => {
  it('ignores an amount below the token minimum', async () => {
    const { flow, wallet, allowTokens, federation, evmFederation, logger } = await build();
    wallet.confirmations.set(TX_ID, 10);
    allowTokens.limits = { allowed: true, min: 10n ** 20n, mediumAmount: 0n, largeAmount: 0n };

    expect(await deliver(flow, wallet, incomingTx())).toBe(true);
    expect(federation.submitted).toEqual([]);
    expect(evmFederation.votes).toEqual([]);
    expect(logger.at('info')).toMatch(/below the minimum/);
  });

  it('acts on an amount exactly at the minimum', async () => {
    const { flow, wallet, allowTokens, federation } = await build();
    wallet.confirmations.set(TX_ID, 10);
    allowTokens.limits = {
      allowed: true,
      min: 1_500_000_000_000_000_000n,
      mediumAmount: 0n,
      largeAmount: 0n,
    };

    await deliver(flow, wallet, incomingTx());
    expect(federation.submitted).not.toEqual([]);
  });
});

describe('HathorToEvmFlow: hard stop', () => {
  const HTR = {
    evmToken: '0xHTRUIDPSEUDO',
    hathorToken: '00',
    originChainId: HATHOR_CHAIN_ID,
    evmTokenContract: '0xAHTR',
  };
  const USDC = {
    evmToken: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    hathorToken: 'hUSDC',
    originChainId: EVM_CHAIN_ID,
    evmTokenContract: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  };

  async function buildWithCappedTokens() {
    const built = await build();
    built.bridge.addMapping(HTR).addMapping(USDC, 6);
    built.wallet.confirmations.set(TX_ID, 10);
    return built;
  }

  it('does not vote to release more than 400,000 HTR', async () => {
    const { flow, wallet, evmFederation, logger } = await buildWithCappedTokens();

    expect(await deliver(flow, wallet, deposit('00', 40_000_001n))).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(logger.at('error')).toMatch(/HARD STOP.*400000 HTR/);
  });

  it('still votes on exactly 400,000 HTR', async () => {
    const { flow, wallet, evmFederation } = await buildWithCappedTokens();

    await deliver(flow, wallet, deposit('00', 40_000_000n));
    expect(evmFederation.votes).toHaveLength(1);
  });

  it('does not propose, sign or push a melt of more than 1,000 USDC', async () => {
    const { flow, wallet, federation, logger } = await buildWithCappedTokens();

    expect(await deliver(flow, wallet, deposit('hUSDC', 100_001n))).toBe(true);
    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/HARD STOP.*1000 USDC/);
  });

  it('does not vote to release a settled melt of more than 1,000 USDC', async () => {
    const { flow, wallet, evmFederation, logger } = await buildWithCappedTokens();
    const origin = deposit('hUSDC', 100_001n);
    wallet.history = [origin, meltOf('hUSDC', 100_001n)];

    expect(await flow.settleMeltedTransfer(announced(origin), MELT_ID)).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(logger.at('error')).toMatch(/HARD STOP/);
  });

  it('still votes on a settled melt of exactly 1,000 USDC', async () => {
    const { flow, wallet, evmFederation } = await buildWithCappedTokens();
    const origin = deposit('hUSDC', 100_000n);
    wallet.history = [origin, meltOf('hUSDC', 100_000n)];

    await flow.settleMeltedTransfer(announced(origin), MELT_ID);
    expect(evmFederation.votes).toHaveLength(1);
  });
});

describe('HathorToEvmFlow: configured hard stop', () => {
  // A testnet setup: ceilings low enough to exercise with small amounts, and its own USDC.
  const TESTNET_USDC = '0x1111111111111111111111111111111111111112';
  const hardStop = { htrMaxHathorAmount: 1_000n, usdcMaxHathorAmount: 50n, usdcContract: TESTNET_USDC };

  it('applies the configured ceilings, matching USDC by the configured contract', async () => {
    const { flow: configured, bridge, wallet, federation, evmFederation, logger } = await build({ hardStop });
    bridge
      .addMapping({
        evmToken: '0xHTRUIDPSEUDO',
        hathorToken: '00',
        originChainId: HATHOR_CHAIN_ID,
        evmTokenContract: '0xAHTR',
      })
      .addMapping(
        { evmToken: TESTNET_USDC, hathorToken: 'tUSDC', originChainId: EVM_CHAIN_ID, evmTokenContract: TESTNET_USDC },
        6,
      );
    wallet.confirmations.set(TX_ID, 10);

    expect(await deliver(configured, wallet, deposit('00', 1_001n))).toBe(true);
    expect(await deliver(configured, wallet, deposit('tUSDC', 51n))).toBe(true);
    const origin = deposit('tUSDC', 51n);
    wallet.history = [origin, meltOf('tUSDC', 51n)];
    expect(await configured.settleMeltedTransfer(announced(origin), MELT_ID)).toBe(true);
    expect(evmFederation.votes).toEqual([]);
    expect(wallet.proposals).toEqual([]);
    expect(federation.submitted).toEqual([]);
    expect(logger.at('error')).toMatch(/HARD STOP.*10 HTR/);
    expect(logger.at('error')).toMatch(/HARD STOP.*0\.50 USDC/);

    await deliver(configured, wallet, deposit('00', 1_000n));
    expect(evmFederation.votes).toHaveLength(1);
  });
});
