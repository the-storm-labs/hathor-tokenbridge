import {
  AUTHORITY_TOKEN_DATA,
  MINT_AUTHORITY_VALUE,
  input,
  meltAuthorityInput,
  meltAuthorityOutput,
  mintAuthorityInput,
  mintAuthorityOutput,
  output,
  tx,
} from '../testSupport/builders';
import {
  validateMeltProposal,
  validateMintProposal,
  validateOriginTransaction,
  validateTransferProposal,
} from './proposals';

const RECEIVER = 'HRECEIVER';
const receiverOutput = (value: bigint, token = 'TOKEN') =>
  output({ value, token, mine: false, decoded: { type: 'P2PKH', address: RECEIVER, timelock: null } });
const outsiderOutput = (value: bigint, token = 'TOKEN') =>
  output({ value, token, mine: false, decoded: { type: 'P2PKH', address: 'HOUTSIDER', timelock: null } });

describe('validateMintProposal', () => {
  const validMint = tx({
    inputs: [mintAuthorityInput()],
    outputs: [receiverOutput(500n), mintAuthorityOutput()],
  });

  it('accepts a proposal minting exactly the locked amount', () => {
    expect(validateMintProposal(validMint, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toEqual({
      valid: true,
    });
  });

  it('rejects a proposal without the mint authority', () => {
    const noAuthority = tx({ inputs: [], outputs: [receiverOutput(500n)] });
    const result = validateMintProposal(noAuthority, { token: 'TOKEN', amount: 500n, receiver: RECEIVER });
    expect(result).toMatchObject({ valid: false });
    expect(result).toHaveProperty('reason', expect.stringMatching(/mint authority/));
  });

  it('rejects a proposal that does not actually mint', () => {
    const notAMint = tx({
      inputs: [mintAuthorityInput(), input({ value: 500n })],
      outputs: [receiverOutput(500n), mintAuthorityOutput()],
    });
    expect(validateMintProposal(notAMint, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/Not a mint operation/),
    });
  });

  it('rejects a proposal minting more than was locked', () => {
    expect(validateMintProposal(validMint, { token: 'TOKEN', amount: 400n, receiver: RECEIVER })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/mints 500 .* locked 400/),
    });
  });

  it('rejects a proposal sweeping an unrelated token out of the multisig', () => {
    const sweeping = tx({
      inputs: [mintAuthorityInput()],
      outputs: [receiverOutput(500n), output({ token: 'OTHER', mine: false, value: 1n })],
    });
    expect(validateMintProposal(sweeping, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/other than TOKEN/),
    });
  });

  it('rejects a mint of a token other than the one expected', () => {
    const wrongToken = tx({ inputs: [mintAuthorityInput('OTHER')], outputs: [receiverOutput(500n, 'OTHER')] });
    expect(validateMintProposal(wrongToken, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toMatchObject({
      valid: false,
    });
  });
});

describe('validateMeltProposal', () => {
  const validMelt = tx({
    inputs: [meltAuthorityInput(), input({ value: 500n })],
    outputs: [meltAuthorityOutput()],
  });

  it('accepts a proposal melting exactly the amount that arrived', () => {
    expect(validateMeltProposal(validMelt, { token: 'TOKEN', amount: 500n })).toEqual({ valid: true });
  });

  it('rejects a proposal without the melt authority', () => {
    const noAuthority = tx({ inputs: [input({ value: 500n })], outputs: [] });
    expect(validateMeltProposal(noAuthority, { token: 'TOKEN', amount: 500n })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/melt authority/),
    });
  });

  it('rejects a proposal that does not actually melt', () => {
    const notAMelt = tx({ inputs: [meltAuthorityInput()], outputs: [output({ value: 500n }), meltAuthorityOutput()] });
    expect(validateMeltProposal(notAMelt, { token: 'TOKEN', amount: 500n })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/Not a melt operation/),
    });
  });

  it('rejects a proposal melting more than arrived', () => {
    expect(validateMeltProposal(validMelt, { token: 'TOKEN', amount: 400n })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/melts 500 .* moved 400/),
    });
  });

  it('accepts a melt that returns change to the multisig', () => {
    const withChange = tx({
      inputs: [meltAuthorityInput(), input({ value: 800n })],
      outputs: [output({ value: 300n }), meltAuthorityOutput()],
    });
    expect(validateMeltProposal(withChange, { token: 'TOKEN', amount: 500n })).toEqual({ valid: true });
  });
});

describe('authority outputs of a mint or melt', () => {
  const EXPECTED = { token: 'TOKEN', amount: 500n, receiver: RECEIVER };
  const mint = (...authorities: ReturnType<typeof mintAuthorityOutput>[]) =>
    tx({ inputs: [mintAuthorityInput()], outputs: [receiverOutput(500n), ...authorities] });
  const melt = (...authorities: ReturnType<typeof meltAuthorityOutput>[]) =>
    tx({ inputs: [meltAuthorityInput(), input({ value: 500n })], outputs: authorities });

  it('accepts the recreated authority plus one for the pool, whatever this federator is set to', () => {
    expect(validateMintProposal(mint(mintAuthorityOutput(), mintAuthorityOutput()), EXPECTED)).toEqual({ valid: true });
    expect(validateMeltProposal(melt(meltAuthorityOutput(), meltAuthorityOutput()), EXPECTED)).toEqual({ valid: true });
  });

  it('rejects a proposal that does not recreate the authority it spends', () => {
    expect(validateMintProposal(mint(), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/does not recreate the mint authority/),
    });
    expect(validateMeltProposal(melt(), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/does not recreate the melt authority/),
    });
  });

  it('rejects more authorities than any proposer builds', () => {
    const three = mint(mintAuthorityOutput(), mintAuthorityOutput(), mintAuthorityOutput());
    expect(validateMintProposal(three, EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/creates 3 mint authorities .* at most 2/),
    });
  });

  it('rejects an authority sent anywhere but the multisig', () => {
    const outside = mintAuthorityOutput({
      mine: false,
      decoded: { type: 'P2PKH', address: 'HOUTSIDER', timelock: null },
    });
    expect(validateMintProposal(mint(mintAuthorityOutput(), outside), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/to HOUTSIDER, which is not the multisig/),
    });
  });

  it('rejects an authority whose owner the decoder could not tell', () => {
    const unknownOwner = meltAuthorityOutput({ mine: undefined });
    expect(validateMeltProposal(melt(unknownOwner), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/not the multisig/),
    });
  });

  it('rejects an authority of the other kind', () => {
    expect(validateMintProposal(mint(mintAuthorityOutput(), meltAuthorityOutput()), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/other than a mint authority/),
    });
    expect(validateMeltProposal(melt(mintAuthorityOutput()), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/other than a melt authority/),
    });
  });

  it('rejects an authority granting both kinds at once', () => {
    const both = mintAuthorityOutput({ value: 0b11n });
    expect(validateMintProposal(mint(both), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/other than a mint authority/),
    });
  });

  it('rejects an authority for another token', () => {
    expect(validateMeltProposal(melt(meltAuthorityOutput({ token: 'OTHER' })), EXPECTED)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/token OTHER, which is not part of this transfer/),
    });
  });
});

describe('validateTransferProposal', () => {
  const validTransfer = tx({
    inputs: [input({ value: 800n })],
    outputs: [receiverOutput(500n), output({ value: 300n })], // 300 change back to the multisig
  });

  it('accepts a proposal paying the receiver the locked amount', () => {
    expect(validateTransferProposal(validTransfer, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toEqual({
      valid: true,
    });
  });

  it('rejects a proposal that changes the supply', () => {
    const creating = tx({ inputs: [input({ value: 300n })], outputs: [receiverOutput(500n)] });
    expect(validateTransferProposal(creating, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/Not a transfer operation/),
    });
  });

  it('rejects a proposal that nets to zero but pays the wrong address', () => {
    // The whole reason the receiver's own total is checked: the net balance says nothing about
    // who got paid.
    const wrongPayee = tx({
      inputs: [input({ value: 800n })],
      outputs: [
        output({ value: 500n, mine: false, decoded: { type: 'P2PKH', address: 'OUTSIDER', timelock: null } }),
        output({ value: 300n }),
      ],
    });
    expect(validateTransferProposal(wrongPayee, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/to OUTSIDER, which is neither the multisig nor the receiver/),
    });
  });

  it('rejects a proposal paying the receiver the wrong amount', () => {
    expect(validateTransferProposal(validTransfer, { token: 'TOKEN', amount: 400n, receiver: RECEIVER })).toMatchObject(
      { valid: false, reason: expect.stringMatching(/pays 500 .* locked 400/) },
    );
  });

  it('rejects a transfer proposal sweeping an unrelated token', () => {
    const sweeping = tx({
      inputs: [input({ value: 800n })],
      outputs: [receiverOutput(500n), output({ value: 300n }), output({ token: 'OTHER', mine: false, value: 1n })],
    });
    expect(validateTransferProposal(sweeping, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/other than TOKEN/),
    });
  });

  it('sums multiple outputs to the same receiver', () => {
    const split = tx({
      inputs: [input({ value: 800n })],
      outputs: [receiverOutput(200n), receiverOutput(300n), output({ value: 300n })],
    });
    expect(validateTransferProposal(split, { token: 'TOKEN', amount: 500n, receiver: RECEIVER })).toEqual({
      valid: true,
    });
  });
});

describe('validateOriginTransaction', () => {
  it('accepts a settled version-1 transaction', () => {
    expect(validateOriginTransaction(tx({ txId: 'abc' }))).toEqual({ valid: true });
  });

  it('rejects a voided transaction', () => {
    expect(validateOriginTransaction(tx({ txId: 'abc', isVoided: true }))).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/voided/),
    });
  });

  it('rejects a transaction of another version', () => {
    // Version 1 is a regular transaction; anything else is a block or a different structure.
    expect(validateOriginTransaction(tx({ txId: 'abc', version: 3 }))).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/version 3/),
    });
  });
});

/**
 * A proposal is signed by every federator that finds it valid. These are proposals that settle a
 * real transfer correctly on the face of it - right token, right net amount, right receiver paid -
 * and do something else besides. Each must be refused by every one of the three validators it
 * could be dressed up as.
 */
describe('what a proposal may spend and where it may send it', () => {
  const MINT = { token: 'TOKEN', amount: 500n, receiver: RECEIVER };
  const MELT = { token: 'TOKEN', amount: 500n };
  const TRANSFER = { token: 'TOKEN', amount: 500n, receiver: RECEIVER };
  const htr = { token: '00', tokenData: 0 };

  const mintWith = (extraInputs: ReturnType<typeof input>[], extraOutputs: ReturnType<typeof output>[]) =>
    tx({
      inputs: [mintAuthorityInput(), ...extraInputs],
      outputs: [receiverOutput(500n), mintAuthorityOutput(), ...extraOutputs],
    });
  const meltWith = (extraInputs: ReturnType<typeof input>[], extraOutputs: ReturnType<typeof output>[]) =>
    tx({
      inputs: [meltAuthorityInput(), input({ value: 500n }), ...extraInputs],
      outputs: [meltAuthorityOutput(), ...extraOutputs],
    });
  const transferWith = (extraInputs: ReturnType<typeof input>[], extraOutputs: ReturnType<typeof output>[]) =>
    tx({
      inputs: [input({ value: 500n }), ...extraInputs],
      outputs: [receiverOutput(500n), ...extraOutputs],
    });

  const everyKind = (
    extraInputs: ReturnType<typeof input>[],
    extraOutputs: ReturnType<typeof output>[],
  ): Array<[string, ReturnType<typeof validateMintProposal>]> => [
    ['mint', validateMintProposal(mintWith(extraInputs, extraOutputs), MINT)],
    ['melt', validateMeltProposal(meltWith(extraInputs, extraOutputs), MELT)],
    ['transfer', validateTransferProposal(transferWith(extraInputs, extraOutputs), TRANSFER)],
  ];

  it('accepts HTR spent from the multisig and returned to it', () => {
    // The deposit a mint pays and the change it gets back; the HTR a melt is refunded.
    for (const [kind, result] of everyKind([input({ ...htr, value: 100n })], [output({ ...htr, value: 100n })])) {
      expect([kind, result]).toEqual([kind, { valid: true }]);
    }
  });

  it("refuses the multisig's HTR sent to anyone else", () => {
    const leak = everyKind([input({ ...htr, value: 100n })], [outsiderOutput(100n, '00')]);
    for (const [kind, result] of leak) {
      expect([kind, result.valid]).toEqual([kind, false]);
    }
  });

  it('refuses the bridged token sent to anyone but the receiver, even when the net amount is right', () => {
    // Token taken from the multisig alongside the transfer, and paid out to a third address.
    const leak = everyKind([input({ value: 900n })], [outsiderOutput(900n)]);
    for (const [kind, result] of leak) {
      expect([kind, result]).toEqual([
        kind,
        { valid: false, reason: expect.stringMatching(/to HOUTSIDER, which is neither the multisig nor the receiver/) },
      ]);
    }
  });

  it('refuses a mint that creates the right amount but pays it to another address', () => {
    const elsewhere = tx({ inputs: [mintAuthorityInput()], outputs: [outsiderOutput(500n), mintAuthorityOutput()] });
    expect(validateMintProposal(elsewhere, MINT)).toMatchObject({ valid: false });
  });

  it('refuses a mint that pays the receiver only part of what it creates', () => {
    const skimmed = tx({
      inputs: [mintAuthorityInput()],
      outputs: [receiverOutput(100n), output({ value: 400n }), mintAuthorityOutput()],
    });
    expect(validateMintProposal(skimmed, MINT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/pays 100 of TOKEN to HRECEIVER .* locked 500/),
    });
  });

  it('refuses an output whose script is not an address script', () => {
    // A data output, or any script the decoder cannot attribute to an owner: `mine` is undefined.
    const unreadable = output({ ...htr, value: 1n, mine: undefined, decoded: { timelock: null } });
    for (const [kind, result] of everyKind([input({ ...htr, value: 1n })], [unreadable])) {
      expect([kind, result]).toEqual([
        kind,
        { valid: false, reason: expect.stringMatching(/a script that is not an address/) },
      ]);
    }
  });

  it('refuses a timelocked output, even one that stays with the multisig', () => {
    const locked = output({
      ...htr,
      value: 100n,
      decoded: { type: 'MultiSig', address: 'MULTISIG', timelock: 4_102_444_800 },
    });
    for (const [kind, result] of everyKind([input({ ...htr, value: 100n })], [locked])) {
      expect([kind, result]).toEqual([kind, { valid: false, reason: expect.stringMatching(/is timelocked/) }]);
    }
  });

  it('refuses a timelocked payment to the receiver', () => {
    const lockedPayment = tx({
      inputs: [input({ value: 500n })],
      outputs: [
        output({ value: 500n, mine: false, decoded: { type: 'P2PKH', address: RECEIVER, timelock: 4_102_444_800 } }),
      ],
    });
    expect(validateTransferProposal(lockedPayment, TRANSFER)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/is timelocked/),
    });
  });

  it('refuses an input that is not an output of the multisig', () => {
    for (const mine of [false, undefined]) {
      for (const [kind, result] of everyKind(
        [input({ ...htr, value: 100n, mine })],
        [output({ ...htr, value: 100n })],
      )) {
        expect([kind, result]).toEqual([
          kind,
          { valid: false, reason: expect.stringMatching(/does not spend an output of the multisig/) },
        ]);
      }
    }
  });

  it('refuses a third token, spent or created', () => {
    const spent = everyKind([input({ token: 'OTHER', value: 7n })], [output({ token: 'OTHER', value: 7n })]);
    for (const [kind, result] of spent) {
      expect([kind, result]).toEqual([
        kind,
        { valid: false, reason: expect.stringMatching(/token OTHER, which is not part of this transfer/) },
      ]);
    }
  });

  it('refuses a mint or melt that spends an authority it has no use for', () => {
    // The other kind for the same token, or any kind for another: spent and never recreated.
    expect(validateMintProposal(mintWith([meltAuthorityInput()], []), MINT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/spends an authority other than a mint authority/),
    });
    expect(validateMeltProposal(meltWith([mintAuthorityInput()], []), MELT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/spends an authority other than a melt authority/),
    });
    expect(validateMeltProposal(meltWith([meltAuthorityInput('OTHER')], []), MELT)).toMatchObject({ valid: false });
  });

  it('refuses an authority over HTR, which has none', () => {
    // HTR is allowed in any proposal as a balance. An authority claiming to be for it is not one
    // of the bridged token's, whatever its bits say.
    const htrAuthority = { token: '00', tokenData: AUTHORITY_TOKEN_DATA, value: MINT_AUTHORITY_VALUE };
    expect(validateMintProposal(mintWith([input(htrAuthority)], []), MINT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/spends an authority for token 00, not TOKEN/),
    });
    expect(validateMintProposal(mintWith([], [output(htrAuthority)]), MINT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/creates an authority for token 00, not TOKEN/),
    });
  });

  it('refuses a mint or melt that hands back fewer authorities than it spends', () => {
    expect(validateMintProposal(mintWith([mintAuthorityInput(), mintAuthorityInput()], []), MINT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/spends 3 mint authorities for TOKEN but recreates only 1/),
    });
    expect(validateMeltProposal(meltWith([meltAuthorityInput()], []), MELT)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/spends 2 melt authorities for TOKEN but recreates only 1/),
    });
  });

  it('refuses a transfer that touches a token authority at all', () => {
    for (const authority of [mintAuthorityInput(), meltAuthorityInput()]) {
      expect(validateTransferProposal(transferWith([authority], []), TRANSFER)).toMatchObject({
        valid: false,
        reason: expect.stringMatching(/must not spend or create token authorities/),
      });
    }
    expect(validateTransferProposal(transferWith([], [mintAuthorityOutput()]), TRANSFER)).toMatchObject({
      valid: false,
      reason: expect.stringMatching(/must not spend or create token authorities/),
    });
  });

  it('accepts a transfer of HTR itself, with change', () => {
    const htrTransfer = tx({
      inputs: [input({ ...htr, value: 800n })],
      outputs: [receiverOutput(500n, '00'), output({ ...htr, value: 300n })],
    });
    expect(validateTransferProposal(htrTransfer, { token: '00', amount: 500n, receiver: RECEIVER })).toEqual({
      valid: true,
    });
  });
});
