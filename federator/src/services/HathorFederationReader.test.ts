import type { EvmToHathorFlow } from '../application/EvmToHathorFlow';
import type { HathorToEvmFlow } from '../application/HathorToEvmFlow';
import { TransferNotReadyError } from '../domain/errors';
import type { FederationEvent, FederationTransfer } from '../domain/federationEvents';
import { TransactionType } from '../domain/transactionTypes';
import type { EvmChainPort } from '../ports/EvmChainPort';
import { FakeCursorStore } from '../ports/testSupport/FakeCursorStore';
import { FakeHathorFederation } from '../ports/testSupport/FakeHathorFederation';
import { FakeHathorWallet } from '../ports/testSupport/FakeHathorWallet';
import { RecordingLogger, RecordingMetrics } from '../ports/testSupport/fakes';
import { HATHOR_FEDERATION_READER, HathorFederationReader } from './HathorFederationReader';

class FakeChain implements EvmChainPort {
  public head = 1_000;
  public syncing = false;
  async getBlockNumber(): Promise<number> {
    return this.head;
  }
  async isSyncing(): Promise<boolean> {
    return this.syncing;
  }
}

const transfer = (overrides: Partial<FederationTransfer> = {}): FederationTransfer => ({
  transactionId: 'tx-1',
  originalTokenAddress: '0xTOKEN',
  transactionHash: '0xHASH',
  value: 150n,
  sender: 'HSENDER',
  receiver: '0xRECEIVER',
  transactionType: TransactionType.MINT,
  ...overrides,
});

async function build(options: { maxPagesPerRun?: number } = {}) {
  const chain = new FakeChain();
  const federation = new FakeHathorFederation();
  const wallet = new FakeHathorWallet();
  await wallet.start();
  const cursors = new FakeCursorStore();
  const logger = new RecordingLogger();
  const metrics = new RecordingMetrics();

  const evmCalls: string[] = [];
  const meltCalls: string[] = [];
  const settleCalls: string[] = [];

  const evmToHathor = {
    transfer: async (p: { transactionHash: string }) => {
      evmCalls.push(p.transactionHash);
      return true;
    },
  } as unknown as EvmToHathorFlow;

  /** What the Hathor flow does with the next calls; a test swaps it to make a transfer not ready. */
  const hathorBehaviour = { onCall: (_hathorTxId: string): void => undefined };
  const settledWith: string[] = [];

  const hathorToEvm = {
    advanceMelt: async (p: { hathorTxId: string }) => {
      meltCalls.push(p.hathorTxId);
      hathorBehaviour.onCall(p.hathorTxId);
      return true;
    },
    settleMeltedTransfer: async (p: { hathorTxId: string }, meltTxId: string) => {
      settleCalls.push(p.hathorTxId);
      settledWith.push(meltTxId);
      hathorBehaviour.onCall(p.hathorTxId);
      return true;
    },
  } as unknown as HathorToEvmFlow;

  const time = { now: 1_700_000_000_000 };

  const reader = new HathorFederationReader({
    chain,
    federation,
    wallet,
    evmToHathor,
    hathorToEvm,
    cursors,
    logger,
    metrics,
    fromBlock: 0,
    confirmationBlocks: 4,
    inputLockTtlMs: 1_800_000,
    notReadyBudgetMs: 60_000,
    now: () => time.now,
    ...(options.maxPagesPerRun === undefined ? {} : { maxPagesPerRun: options.maxPagesPerRun }),
  });

  return {
    reader,
    chain,
    federation,
    wallet,
    cursors,
    logger,
    metrics,
    evmCalls,
    meltCalls,
    settleCalls,
    settledWith,
    hathorBehaviour,
    time,
  };
}

/** Records an event at a block the reader will consider settled. */
function at(block: number, event: FederationEvent) {
  return { block, event };
}

describe('HathorFederationReader guards', () => {
  it('does not read while the state chain node is syncing', async () => {
    const { reader, chain, federation, evmCalls, logger } = await build();
    chain.syncing = true;
    federation.events.push(at(100, { kind: 'proposed', ...transfer(), txHex: 'beef' }));

    await reader.run();
    expect(evmCalls).toEqual([]);
    expect(logger.at('warn')).toMatch(/still syncing/);
  });

  it('stays behind the confirmation depth', async () => {
    const { reader, chain, federation, evmCalls } = await build();
    chain.head = 1_000; // settled head is 996
    federation.events.push(at(999, { kind: 'proposed', ...transfer(), txHex: 'beef' }));

    await reader.run();
    expect(evmCalls).toEqual([]);
  });

  it('does nothing when the state chain is too young to have settled blocks', async () => {
    const { reader, chain, cursors, logger } = await build();
    chain.head = 2; // shallower than the 4-block confirmation depth

    await reader.run();
    expect(cursors.blocks.size).toBe(0);
    expect(logger.at('debug')).toMatch(/nothing is settled yet/);
  });

  it('does nothing when the cursor is already at the settled head', async () => {
    const { reader, cursors, logger } = await build();
    await cursors.setBlockCursor(HATHOR_FEDERATION_READER, 996);

    await reader.run();
    expect(logger.at('debug')).toMatch(/Nothing new on the state chain/);
  });
});

describe('HathorFederationReader event routing', () => {
  it('re-enters the EVM flow for a mint proposal it has just seen', async () => {
    const { reader, federation, evmCalls } = await build();
    federation.events.push(at(100, { kind: 'proposed', ...transfer(), txHex: 'beef' }));

    await reader.run();
    expect(evmCalls).toEqual(['0xHASH']);
  });

  it('re-enters the flow on a signature, so it can push once quorum is reached', async () => {
    const { reader, federation, evmCalls } = await build();
    federation.events.push(
      at(100, {
        kind: 'signed',
        ...transfer(),
        member: '0xOTHER',
        signed: true,
        signature: 'pub|0:a',
      }),
    );

    await reader.run();
    expect(evmCalls).toEqual(['0xHASH']);
  });

  it('re-enters the flow on a failure, so the transfer can be retried', async () => {
    const { reader, federation, evmCalls } = await build();
    federation.events.push(at(100, { kind: 'failed', ...transfer() }));

    await reader.run();
    expect(evmCalls).toEqual(['0xHASH']);
  });

  it('routes a melt to the Hathor flow rather than the EVM one', async () => {
    const { reader, federation, evmCalls, meltCalls } = await build();
    federation.events.push(
      at(100, { kind: 'proposed', ...transfer({ transactionType: TransactionType.MELT }), txHex: 'beef' }),
    );

    await reader.run();
    expect(evmCalls).toEqual([]);
    expect(meltCalls).toEqual(['0xHASH']);
  });
});

describe('HathorFederationReader settled proposals', () => {
  it('votes on the EVM side once a melt has settled', async () => {
    // A melt is only half the transfer: the tokens are burned, but nothing has been released yet.
    const { reader, federation, settleCalls, settledWith } = await build();
    federation.events.push(
      at(100, {
        kind: 'sent',
        ...transfer({ transactionType: TransactionType.MELT }),
        processed: true,
        hathorTxId: 'htrtx',
      }),
    );

    await reader.run();
    expect(settleCalls).toEqual(['0xHASH']);
    // The melt the event names goes along, so the flow can check it happened.
    expect(settledWith).toEqual(['htrtx']);
  });

  it('does not vote when a melt was reported unsent (processed=false)', async () => {
    // processed=false is the failure marker: the push did not reach Hathor and nothing was burned,
    // so there is nothing to release yet.
    const { reader, federation, settleCalls, logger } = await build();
    federation.events.push(
      at(100, {
        kind: 'sent',
        ...transfer({ transactionType: TransactionType.MELT }),
        processed: false,
        hathorTxId: '4d616e75616c20436865636b205472616e73616374696f6e0000000000000000',
      }),
    );

    await reader.run();
    expect(settleCalls).toEqual([]);
    expect(logger.lines.some((l) => l.level === 'warn' && /unsent/.test(l.message))).toBe(true);
  });

  it('votes once the same melt is later reported processed', async () => {
    // On the deployed contract sent=false leaves the proposal open; a later successful push emits
    // its own ProposalSent with processed=true, and that is the one that carries the vote.
    const { reader, federation, settleCalls } = await build();
    const melt = transfer({ transactionType: TransactionType.MELT });
    federation.events.push(
      at(100, { kind: 'sent', ...melt, processed: false, hathorTxId: 'marker' }),
      at(101, { kind: 'sent', ...melt, processed: false, hathorTxId: 'marker' }),
      at(102, { kind: 'sent', ...melt, processed: true, hathorTxId: 'htrtx' }),
    );

    await reader.run();
    expect(settleCalls).toEqual(['0xHASH']);
  });

  it('does nothing further when a mint settles', async () => {
    // A mint completes on Hathor; there is no second leg.
    const { reader, federation, settleCalls, evmCalls } = await build();
    federation.events.push(at(100, { kind: 'sent', ...transfer(), processed: true, hathorTxId: 'htrtx' }));

    await reader.run();
    expect(settleCalls).toEqual([]);
    expect(evmCalls).toEqual([]);
  });
});

describe('HathorFederationReader input locks', () => {
  it('marks inputs another federator has claimed before doing anything else', async () => {
    // Ordering is the point: knowing which UTXOs are spoken for stops this federator building a
    // competing proposal over the same ones.
    const { reader, federation, wallet } = await build();
    federation.events.push(
      at(100, { kind: 'lock', txHex: 'claimed-hex' }),
      at(101, { kind: 'proposed', ...transfer(), txHex: 'beef' }),
    );

    await reader.run();
    expect(wallet.lockedInputs).toEqual([{ txHex: 'claimed-hex', ttlMs: 1_800_000 }]);
  });

  it('keeps going when marking the inputs fails', async () => {
    // Worst case is losing a race the on-chain state resolves anyway.
    const { reader, federation, wallet, evmCalls, logger } = await build();
    wallet.lockProposalInputs = async () => {
      throw new Error('wallet busy');
    };
    federation.events.push(
      at(100, { kind: 'lock', txHex: 'claimed-hex' }),
      at(101, { kind: 'proposed', ...transfer(), txHex: 'beef' }),
    );

    await reader.run();
    expect(logger.at('warn')).toMatch(/Could not mark another federator claimed inputs/);
    expect(evmCalls).toEqual(['0xHASH']);
  });
});

describe('HathorFederationReader cursor', () => {
  it('advances only on the general pass, not the lock pass', async () => {
    const { reader, chain, cursors } = await build();
    chain.head = 1_000;

    await reader.run();
    expect(await cursors.getBlockCursor(HATHOR_FEDERATION_READER, 0)).toBe(996);
  });

  it('counts a completed run', async () => {
    const { reader, metrics } = await build();
    await reader.run();
    expect(metrics.counts.hathorRunCompleted).toBe(1);
  });
});

describe('HathorFederationReader: events whose transfer is not ready', () => {
  const melt = (transactionHash: string) => transfer({ transactionType: TransactionType.MELT, transactionHash });
  const sent = (transactionHash: string): FederationEvent => ({
    kind: 'sent',
    ...melt(transactionHash),
    processed: true,
    hathorTxId: `melt-of-${transactionHash}`,
  });

  it('handles the events behind one that is not ready, and holds the cursor at it', async () => {
    // One event that cannot be acted on yet must not keep every transfer behind it waiting - and
    // must not be forgotten either: the next run, or a restart, starts from it again.
    const { reader, federation, cursors, settleCalls, evmCalls, hathorBehaviour, logger } = await build();
    await cursors.setBlockCursor(HATHOR_FEDERATION_READER, 50);
    hathorBehaviour.onCall = (hathorTxId) => {
      if (hathorTxId === 'not-yet') {
        throw new TransferNotReadyError('Origin transaction not-yet is unknown to this wallet or voided.');
      }
    };
    federation.events.push(
      at(100, sent('not-yet')),
      at(101, sent('ready')),
      at(600, { kind: 'proposed', ...transfer(), txHex: 'beef' }),
    );

    await reader.run();

    expect(settleCalls).toEqual(['not-yet', 'ready']);
    expect(evmCalls).toEqual(['0xHASH']);
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(50);
    expect(logger.at('info')).toMatch(/Leaving a federation event for a later run: Origin transaction not-yet/);
  });

  it('acts on the event once its transfer is ready, and lets the cursor go', async () => {
    const { reader, federation, cursors, settleCalls, hathorBehaviour } = await build();
    let ready = false;
    hathorBehaviour.onCall = () => {
      if (!ready) {
        throw new TransferNotReadyError('not yet');
      }
    };
    federation.events.push(at(100, sent('deposit')));

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBeUndefined();

    ready = true;
    await reader.run();
    expect(settleCalls).toEqual(['deposit', 'deposit']);
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(996);
  });

  it('gives up on an event that stays not ready past the budget, and says so', async () => {
    // An event can name a transaction that will never exist. It gets its time, and no more.
    const { reader, federation, cursors, hathorBehaviour, time, logger } = await build();
    hathorBehaviour.onCall = () => {
      throw new TransferNotReadyError('Origin transaction nowhere is unknown to this wallet or voided.');
    };
    federation.events.push(at(100, sent('nowhere')));

    await reader.run();
    time.now += 60_000;
    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBeUndefined();
    expect(logger.at('error')).toBe('');

    time.now += 1;
    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(996);
    expect(logger.at('error')).toMatch(/Giving up on a federation event after 60s: .*nowhere.* It needs manual review/);
  });

  it('times each event on its own', async () => {
    const { reader, chain, federation, cursors, hathorBehaviour, time, logger } = await build();
    hathorBehaviour.onCall = () => {
      throw new TransferNotReadyError('not yet');
    };
    federation.events.push(at(100, sent('first')));
    await reader.run();

    time.now += 50_000;
    chain.head = 2_000;
    federation.events.push(at(1_500, sent('second')));
    await reader.run();

    // The first has run out; the second, found later, still holds the cursor.
    time.now += 20_000;
    await reader.run();
    expect(logger.at('error')).toMatch(/Giving up/);
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(1_350); // the page before the one it is in

    time.now += 40_001;
    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(1_996);
  });

  it('forgets events it gave up on long ago', async () => {
    const { reader, federation, hathorBehaviour, time, logger } = await build();
    hathorBehaviour.onCall = () => {
      throw new TransferNotReadyError('not yet');
    };
    federation.events.push(at(100, sent('old')));
    await reader.run();

    // Past four budgets the entry is dropped, so the same event found again starts a fresh wait.
    time.now += 5 * 60_000;
    federation.events.push(at(101, sent('new')));
    await reader.run();
    const infos = logger.lines.filter(
      (line) => line.level === 'info' && /Leaving a federation event/.test(line.message),
    );
    expect(infos).toHaveLength(3);
  });

  it('still stops on a failure that says nothing about the transfer', async () => {
    const { reader, federation, cursors, hathorBehaviour } = await build();
    hathorBehaviour.onCall = () => {
      throw new Error('rpc unavailable');
    };
    federation.events.push(at(100, sent('deposit')));

    await expect(reader.run()).rejects.toThrow(/rpc unavailable/);
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBeUndefined();
  });

  it('uses the real clock and a default budget when given neither', async () => {
    const { chain, federation, wallet, cursors, logger, metrics } = await build();
    const reader = new HathorFederationReader({
      chain,
      federation,
      wallet,
      evmToHathor: {} as EvmToHathorFlow,
      hathorToEvm: {
        settleMeltedTransfer: async () => {
          throw new TransferNotReadyError('not yet');
        },
      } as unknown as HathorToEvmFlow,
      cursors,
      logger,
      metrics,
      fromBlock: 0,
      confirmationBlocks: 4,
      inputLockTtlMs: 1_800_000,
    });
    federation.events.push(at(100, sent('deposit')));

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBeUndefined();
    expect(logger.at('info')).toMatch(/Leaving a federation event for a later run/);
  });
});

describe('HathorFederationReader: a long gap', () => {
  it('closes it one window per run, keeping what each run read', async () => {
    // A federator back after days away has hundreds of thousands of blocks to read. Taking them all
    // in one run meant one failed request near the end threw the whole run away - every run.
    const { reader, chain, federation, cursors, evmCalls, logger } = await build({ maxPagesPerRun: 2 });
    chain.head = 2_004; // settled head 2000; a window is 2 pages of 450 blocks
    federation.events.push(
      at(100, { kind: 'proposed', ...transfer({ transactionHash: '0xFIRST' }), txHex: 'beef' }),
      at(1_500, { kind: 'proposed', ...transfer({ transactionHash: '0xLATER' }), txHex: 'beef' }),
    );

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(900);
    expect(evmCalls).toEqual(['0xFIRST']);
    expect(logger.at('info')).toMatch(/Catching up on the state chain: reading blocks 1\.\.900; 1100 more/);

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(1_800);
    expect(evmCalls).toEqual(['0xFIRST', '0xLATER']);

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(2_000);
  });

  it('keeps the progress of earlier runs when a later one fails', async () => {
    const { reader, chain, federation, cursors } = await build({ maxPagesPerRun: 1 });
    chain.head = 2_004;

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(450);

    const getEvents = federation.getEvents.bind(federation);
    federation.getEvents = async () => {
      throw new Error('Rate limit exceeded');
    };
    await expect(reader.run()).rejects.toThrow(/Rate limit/);
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(450);

    federation.getEvents = getEvents;
    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(900);
  });

  it('marks claimed inputs only within the window it reads', async () => {
    // The lock pass and the general pass cover the same window, so a lock is still marked before
    // anything after it is proposed.
    const { reader, chain, federation, wallet } = await build({ maxPagesPerRun: 1 });
    chain.head = 2_004;
    federation.events.push(at(100, { kind: 'lock', txHex: 'early' }), at(1_000, { kind: 'lock', txHex: 'late' }));

    await reader.run();
    expect(wallet.lockedInputs.map((lock) => lock.txHex)).toEqual(['early']);
  });

  it('reads everything at once when the gap fits one window', async () => {
    const { reader, chain, cursors, logger } = await build();
    chain.head = 4_004; // within the default window of 10 pages of 450 blocks

    await reader.run();
    expect(cursors.blocks.get(HATHOR_FEDERATION_READER)).toBe(4_000);
    expect(logger.at('info')).not.toMatch(/Catching up/);
  });
});
