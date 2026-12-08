import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, createAccount, mintTo, getAccount, transfer, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { expect } from "chai";
import { GbVault } from "../target/types/gb_vault";

// Run with `npm test`: it builds with the `short-timelock` and `any-mint`
// features so the timelock can be waited out in seconds and a test mint can
// stand in for USDC. Never deploy that build.

const USDC = (n: number) => new BN(Math.round(n * 1_000_000));
const name16 = (s: string) => Array.from(Buffer.concat([Buffer.from(s), Buffer.alloc(16)]).subarray(0, 16));
const sleep = (s: number) => new Promise(r => setTimeout(r, s * 1000));

async function fails(p: Promise<unknown>, code: string) {
  try { await p; } catch (e: any) {
    const msg = String(e?.error?.errorCode?.code ?? e?.message ?? e);
    expect(msg).to.contain(code);
    return;
  }
  expect.fail(`expected ${code}`);
}

describe("gb-vault", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.GbVault as Program<GbVault>;
  const conn = provider.connection;
  const manager = (provider.wallet as anchor.Wallet).payer;
  const guardian = Keypair.generate();
  const feed = Keypair.generate();
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const issuer = Keypair.generate(); // stands in for a holding such as Huma PST

  let usdc: PublicKey, vault: PublicKey, shareMint: PublicKey, reserve: PublicKey, escrow: PublicKey;
  let aliceUsdc: PublicKey, aliceShares: PublicKey, bobUsdc: PublicKey, bobShares: PublicKey;
  let managerUsdc: PublicKey, issuerUsdc: PublicKey, newIssuerUsdc: PublicKey;
  const TIMELOCK = 2; // seconds; allowed only by the short-timelock test build

  const pdaOf = (v: PublicKey, s: string) => PublicKey.findProgramAddressSync([Buffer.from(s), v.toBuffer()], program.programId)[0];
  const ticketPda = (t: number) => PublicKey.findProgramAddressSync(
    [Buffer.from("request"), vault.toBuffer(), new BN(t).toArrayLike(Buffer, "le", 8)], program.programId)[0];
  const params = (over: Record<string, unknown> = {}) => ({
    guardian: guardian.publicKey, valueFeed: feed.publicKey, feeBps: 50, liquidityFloorBps: 1000, maxAprBps: 2000,
    timelockSecs: new BN(TIMELOCK), maxStalenessSecs: new BN(3600), depositCap: USDC(5_000_000), ...over,
  });
  async function initOther(over: Record<string, unknown>) {
    const m = await createMint(conn, manager, manager.publicKey, null, 6);
    const [v2] = PublicKey.findProgramAddressSync([Buffer.from("vault"), m.toBuffer(), manager.publicKey.toBuffer()], program.programId);
    return program.methods.initialize(params(over) as any).accountsPartial({
      manager: manager.publicKey, usdcMint: m, vault: v2, shareMint: pdaOf(v2, "shares"), reserve: pdaOf(v2, "reserve"),
      escrow: pdaOf(v2, "escrow"),
    }).rpc();
  }
  const fetchV = () => program.account.vault.fetch(vault);
  const bal = async (a: PublicKey) => Number((await getAccount(conn, a)).amount);
  const holdingIs = async () => (await fetchV()).holdings[0];

  const deposit = (who: Keypair, usdcAcc: PublicKey, sharesAcc: PublicKey, amount: BN, min = new BN(0)) =>
    program.methods.deposit(amount, min).accountsPartial({ user: who.publicKey, vault, shareMint, reserve,
      userUsdc: usdcAcc, userShares: sharesAcc, tokenProgram: TOKEN_PROGRAM_ID }).signers([who]).rpc();
  const withdraw = (shares: BN, min: BN) =>
    program.methods.withdraw(shares, min).accountsPartial({ user: alice.publicKey, vault, shareMint, reserve,
      userUsdc: aliceUsdc, userShares: aliceShares, tokenProgram: TOKEN_PROGRAM_ID }).signers([alice]).rpc();
  const allocate = (amount: BN, destination = issuerUsdc) =>
    program.methods.allocate(0, amount).accountsPartial({ manager: manager.publicKey, vault, reserve, shareMint, destination,
      tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  const juniorAccts = () => ({ manager: manager.publicKey, vault, reserve, shareMint, managerUsdc, tokenProgram: TOKEN_PROGRAM_ID });
  const fundJunior = (amount: BN) => program.methods.fundJunior(amount).accountsPartial(juniorAccts()).rpc();
  const withdrawJunior = (amount: BN) => program.methods.withdrawJunior(amount).accountsPartial(juniorAccts()).rpc();
  const report = (values: BN[], signer = feed) =>
    program.methods.reportValues(values).accountsPartial({ valueFeed: signer.publicKey, vault }).signers([signer]).rpc();
  const propose = (dest: PublicKey, cap: number) =>
    program.methods.proposeHolding(0, name16("Huma PST"), dest, cap).accountsPartial({ manager: manager.publicKey, vault }).rpc();
  const execute = () => program.methods.executePending().accountsPartial({ vault }).rpc();
  async function requestW(who: Keypair, sharesAcc: PublicKey, shares: BN, minPrice = new BN(0)) {
    const t = (await fetchV()).queueNext.toNumber();
    await program.methods.requestWithdraw(shares, minPrice).accountsPartial({ user: who.publicKey, vault, escrow,
      userShares: sharesAcc, request: ticketPda(t), tokenProgram: TOKEN_PROGRAM_ID }).signers([who]).rpc();
    return t;
  }
  const claimNext = (ticket: number, owner: PublicKey, ownerUsdc: PublicKey, ownerShares: PublicKey) =>
    program.methods.claimNext().accountsPartial({ vault, shareMint, reserve, escrow, request: ticketPda(ticket), owner,
      ownerUsdc, ownerShares, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  const cancel = (ticket: number) =>
    program.methods.cancelWithdraw().accountsPartial({ user: alice.publicKey, vault, escrow, userShares: aliceShares,
      request: ticketPda(ticket), tokenProgram: TOKEN_PROGRAM_ID }).signers([alice]).rpc();

  before(async () => {
    for (const k of [guardian, feed, alice, bob, issuer]) {
      await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 2 * LAMPORTS_PER_SOL));
    }
    usdc = await createMint(conn, manager, manager.publicKey, null, 6);
    aliceUsdc = await createAccount(conn, manager, usdc, alice.publicKey);
    bobUsdc = await createAccount(conn, manager, usdc, bob.publicKey);
    managerUsdc = await createAccount(conn, manager, usdc, manager.publicKey);
    issuerUsdc = await createAccount(conn, manager, usdc, issuer.publicKey);
    newIssuerUsdc = await createAccount(conn, manager, usdc, Keypair.generate().publicKey);
    await mintTo(conn, manager, usdc, aliceUsdc, manager, 100_000_000_000);
    await mintTo(conn, manager, usdc, bobUsdc, manager, 10_000_000_000);
    await mintTo(conn, manager, usdc, managerUsdc, manager, 10_000_000_000);
    [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), usdc.toBuffer(), manager.publicKey.toBuffer()], program.programId);
    shareMint = pdaOf(vault, "shares");
    reserve = pdaOf(vault, "reserve");
    escrow = pdaOf(vault, "escrow");
  });

  // ---------------------------------------------------------------- launch terms

  it("creates the vault with its rules", async () => {
    await program.methods.initialize(params() as any)
      .accountsPartial({ manager: manager.publicKey, usdcMint: usdc, vault, shareMint, reserve, escrow }).rpc();
    aliceShares = await createAccount(conn, manager, shareMint, alice.publicKey);
    bobShares = await createAccount(conn, manager, shareMint, bob.publicKey);
    const v = await fetchV();
    expect(v.feeBps).to.equal(50);
    expect(v.cash.toNumber()).to.equal(0);
  });

  it("refuses launch terms outside the limits", async () => {
    await fails(initOther({ feeBps: 51 }), "FeeTooHigh");
    await fails(initOther({ timelockSecs: new BN(0) }), "TimelockTooShort");
    await fails(initOther({ liquidityFloorBps: 999 }), "BadBps");
    await fails(initOther({ guardian: manager.publicKey }), "RolesOverlap");
    await fails(initOther({ valueFeed: manager.publicKey }), "RolesOverlap");
  });

  // ---------------------------------------------------------------- first-loss capital

  it("takes no deposits until the manager's first-loss capital is in", async () => {
    await fails(deposit(alice, aliceUsdc, aliceShares, USDC(1)), "JuniorTooThin");
    await fundJunior(USDC(2_000));
    const v = await fetchV();
    expect(v.juniorCapital.toNumber()).to.equal(2_000_000_000);
    expect(v.cash.toNumber()).to.equal(2_000_000_000);
  });

  it("takes a deposit at one share per dollar, with a minimum-shares guard", async () => {
    await fails(deposit(alice, aliceUsdc, aliceShares, USDC(98_000), USDC(98_000).addn(1)), "Slippage");
    await deposit(alice, aliceUsdc, aliceShares, USDC(98_000), USDC(98_000));
    expect(await bal(aliceShares)).to.equal(98_000_000_000);
  });

  it("refuses a deposit that would thin first-loss capital below 2%", async () => {
    // $2,000 covers up to $100,000 of holders' money.
    await fails(deposit(alice, aliceUsdc, aliceShares, USDC(3_000)), "JuniorTooThin");
  });

  // ---------------------------------------------------------------- mandate and real cash

  it("will not send money anywhere outside the mandate", async () => {
    await fails(allocate(USDC(1)), "BadIndex");
  });

  it("refuses the vault's own reserve as a destination", async () => {
    await fails(propose(reserve, 2000), "ReserveAlias");
  });

  it("makes a new holding wait for the timelock", async () => {
    await propose(issuerUsdc, 2000);
    await fails(execute(), "TimelockActive");
    await sleep(TIMELOCK + 1);
    await execute();
    expect((await fetchV()).holdings[0].capBps).to.equal(2000);
  });

  it("enforces the cap and books only cash that really left", async () => {
    await fails(allocate(USDC(20_001)), "OverCap");
    await allocate(USDC(20_000));
    const v = await fetchV();
    expect(await bal(reserve)).to.equal(80_000_000_000);
    expect(v.cash.toNumber()).to.equal(80_000_000_000);
    expect(v.holdings[0].principal.toNumber()).to.equal(20_000_000_000);
    expect(await bal(issuerUsdc)).to.equal(20_000_000_000);
  });

  it("rejects a destination swapped in at call time", async () => {
    const rogue = await createAccount(conn, manager, usdc, Keypair.generate().publicKey);
    await fails(allocate(USDC(1), rogue), "NotInMandate");
  });

  it("ignores cash sent straight to the reserve until it is booked against a holding", async () => {
    await transfer(conn, issuer, issuerUsdc, reserve, issuer, 100_000_000);
    let v = await fetchV();
    expect(await bal(reserve)).to.equal(80_100_000_000);
    expect(v.cash.toNumber()).to.equal(80_000_000_000); // not counted
    const rec = (amount: BN) => program.methods.reconcileReceipt(0, amount)
      .accountsPartial({ manager: manager.publicKey, valueFeed: feed.publicKey, vault, reserve }).signers([feed]).rpc();
    await fails(rec(USDC(100).addn(1)), "NoUnbookedCash");
    await rec(USDC(100));
    v = await fetchV();
    expect(v.cash.toNumber()).to.equal(80_100_000_000);
    expect(v.holdings[0].value.toNumber()).to.equal(19_900_000_000);
    expect(v.holdings[0].principal.toNumber()).to.equal(19_900_000_000);
  });

  // ---------------------------------------------------------------- values and losses

  it("only lets the value feed report values", async () => {
    await fails(report([USDC(19_900)], alice), "");
  });

  it("caps value rises, lets losses through, and puts losses on first-loss capital", async () => {
    await fails(report([USDC(20_000)]), "ValueJumpTooLarge");
    await report([USDC(19_400)]);
    expect((await fetchV()).juniorCapital.toNumber()).to.equal(1_500_000_000); // took the whole $500
  });

  it("stops deposits once a loss thins first-loss capital, until it is topped up", async () => {
    await fails(deposit(alice, aliceUsdc, aliceShares, USDC(1)), "JuniorTooThin");
    await fundJunior(USDC(500));
    expect((await fetchV()).juniorCapital.toNumber()).to.equal(2_000_000_000);
  });

  // ---------------------------------------------------------------- guardian

  it("a cap cut cancels a pending raise for that holding", async () => {
    await propose(issuerUsdc, 3000);
    expect((await fetchV()).pending).to.not.equal(null);
    await propose(issuerUsdc, 1000);
    const v = await fetchV();
    expect(v.holdings[0].capBps).to.equal(1000);
    expect(v.pending).to.equal(null);
  });

  it("a freeze cancels pending changes and blocks new money", async () => {
    await propose(issuerUsdc, 3000);
    await program.methods.flagHolding(0).accountsPartial({ guardian: guardian.publicKey, vault }).signers([guardian]).rpc();
    const h = await holdingIs();
    expect(h.frozen).to.equal(true);
    expect(h.capBps).to.equal(0);
    expect((await fetchV()).pending).to.equal(null);
    await fails(execute(), "NothingPending");
    await fails(allocate(USDC(1)), "Frozen");
  });

  it("pauses deposits and allocations separately; exits stay open", async () => {
    const pause = (d: boolean, a: boolean, who: Keypair) => program.methods.setPause(d, a)
      .accountsPartial({ signer: who.publicKey, vault }).signers(who === manager ? [] : [who]).rpc();
    await pause(true, true, manager);
    await fails(deposit(alice, aliceUsdc, aliceShares, USDC(1)), "Paused");
    await fails(pause(false, false, manager), "Unauthorized");
    // Holders' assets are $98,000 less a few cents of fee, on 98,000 shares.
    await fails(withdraw(USDC(10_000), USDC(10_000).addn(1)), "Slippage");
    const before = await bal(aliceUsdc);
    await withdraw(USDC(10_000), USDC(9_999));
    expect((await bal(aliceUsdc)) - before).to.be.within(9_999_000_000, 10_000_000_000);
    await pause(false, false, guardian);
  });

  // ---------------------------------------------------------------- queue

  it("runs the queue first in, first out, with partial fills", async () => {
    await deposit(bob, bobUsdc, bobShares, USDC(2_000));
    const bobHeld = await bal(bobShares);
    const cash = (await fetchV()).cash.toNumber(); // about $72,600
    const t0 = await requestW(alice, aliceShares, USDC(80_000));
    const t1 = await requestW(bob, bobShares, new BN(bobHeld));
    // Bob cannot jump ahead of Alice.
    await fails(claimNext(t1, bob.publicKey, bobUsdc, bobShares), "ConstraintSeeds");
    // Alice's request is bigger than the cash, so it is part-filled with all the cash there is.
    const before = await bal(aliceUsdc);
    await claimNext(t0, alice.publicKey, aliceUsdc, aliceShares);
    const paid = (await bal(aliceUsdc)) - before;
    expect(paid).to.be.within(cash - 2, cash);
    const left = (await program.account.withdrawRequest.fetch(ticketPda(t0))).shares.toNumber();
    expect(left).to.be.within(7_300_000_000, 7_500_000_000);
    // Instant withdrawals wait behind the queue.
    await fails(withdraw(USDC(1), USDC(0)), "NotEnoughLiquidity");

    // The issuer repays through the program: value and principal fall as the cash arrives.
    await program.methods.repay(0, USDC(19_400)).accountsPartial({ payer: issuer.publicKey, vault, reserve,
      payerUsdc: issuerUsdc, tokenProgram: TOKEN_PROGRAM_ID }).signers([issuer]).rpc();
    const h = await holdingIs();
    expect(h.value.toNumber()).to.equal(0);
    expect(h.principal.toNumber()).to.equal(500_000_000);

    await claimNext(t0, alice.publicKey, aliceUsdc, aliceShares);
    expect(await conn.getAccountInfo(ticketPda(t0))).to.equal(null);
    const bobBefore = await bal(bobUsdc);
    await claimNext(t1, bob.publicKey, bobUsdc, bobShares);
    expect((await bal(bobUsdc)) - bobBefore).to.be.within(1_999_000_000, 2_000_000_000);
    const v = await fetchV();
    expect(v.queuedShares.toNumber()).to.equal(0);
    expect(v.queueHead.toNumber()).to.equal(2);
  });

  it("lets holders cancel anywhere in the queue, and the queue skips the gap", async () => {
    const start = await bal(aliceShares);
    const a = await requestW(alice, aliceShares, USDC(1_000));
    const b = await requestW(alice, aliceShares, USDC(1_000));
    await cancel(b);                                            // further back: emptied, kept for now
    expect((await program.account.withdrawRequest.fetch(ticketPda(b))).shares.toNumber()).to.equal(0);
    await cancel(a);                                            // at the head: closed at once
    await program.methods.skipClosed().accountsPartial({ vault, request: ticketPda(b), owner: alice.publicKey }).rpc();
    expect(await conn.getAccountInfo(ticketPda(b))).to.equal(null);
    expect(await bal(aliceShares)).to.equal(start);
    expect((await fetchV()).queueHead.toNumber()).to.equal(b + 1);
  });

  it("returns queued shares instead of paying below the holder's minimum price", async () => {
    const start = await bal(aliceShares);
    const t = await requestW(alice, aliceShares, USDC(1_000), new BN(2_000_000)); // wants $2 a share
    await claimNext(t, alice.publicKey, aliceUsdc, aliceShares);
    expect(await bal(aliceShares)).to.equal(start);
    expect(await conn.getAccountInfo(ticketPda(t))).to.equal(null);
  });

  // ---------------------------------------------------------------- write-downs and destinations

  it("needs the guardian to restore a written-down value, never above what is owed", async () => {
    await fails(report([USDC(100)]), "ValueJumpTooLarge"); // a zero mark cannot creep back up
    const recover = (value: BN) => program.methods.recoverValue(0, value)
      .accountsPartial({ valueFeed: feed.publicKey, guardian: guardian.publicKey, vault }).signers([feed, guardian]).rpc();
    await fails(recover(USDC(501)), "AboveOutstanding");
    await recover(USDC(100));
    // The recovery refills first-loss capital first.
    expect((await fetchV()).juniorCapital.toNumber()).to.equal(2_100_000_000);
  });

  it("changes a destination only after the old position is settled or written off", async () => {
    await propose(newIssuerUsdc, 1000);
    await sleep(TIMELOCK + 1);
    await fails(execute(), "HoldingNotEmpty"); // $500 of principal is still out
    await program.methods.writeOff(0).accountsPartial({ manager: manager.publicKey, guardian: guardian.publicKey, vault })
      .signers([guardian]).rpc();
    let v = await fetchV();
    expect(v.juniorCapital.toNumber()).to.equal(2_000_000_000); // the $100 came back off it
    expect(v.holdings[0].writtenOff.toNumber()).to.equal(500_000_000); // the claim stays on record
    await fails(execute(), "HoldingNotEmpty");                          // so the holding cannot be re-pointed yet
    await program.methods.abandonClaim(0).accountsPartial({ manager: manager.publicKey, guardian: guardian.publicKey, vault })
      .signers([guardian]).rpc();
    await execute();
    const h = await holdingIs();
    expect(h.destination.toBase58()).to.equal(newIssuerUsdc.toBase58());
    expect(h.frozen).to.equal(false); // a fresh, waited-out proposal lifts the freeze
  });

  // ---------------------------------------------------------------- fees and the manager's capital

  it("accrues the fee for time held and pays it in cash", async () => {
    await program.methods.accrueFee().accountsPartial({ vault }).rpc();
    const owed = (await fetchV()).feeOwed.toNumber();
    expect(owed).to.be.greaterThan(0);
    const before = await bal(managerUsdc);
    await program.methods.claimFee().accountsPartial(juniorAccts()).rpc();
    expect((await bal(managerUsdc)) - before).to.be.at.least(owed);
    expect((await fetchV()).feeOwed.toNumber()).to.equal(0);
  });

  it("keeps first-loss capital locked while holders are in the vault", async () => {
    await fails(withdrawJunior(USDC(1_900)), "JuniorTooThin");
  });
});
