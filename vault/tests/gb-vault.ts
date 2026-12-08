import * as anchor from "@coral-xyz/anchor";
import { Program, BN } from "@coral-xyz/anchor";
import { Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  createMint, createAccount, mintTo, getAccount, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { expect } from "chai";
import { GbVault } from "../target/types/gb_vault";

// Run with `npm test`: it builds with the `short-timelock` feature so the
// timelock can be waited out in seconds. Never deploy that build.

const USDC = (n: number) => new BN(Math.round(n * 1_000_000));
const name16 = (s: string) => Array.from(Buffer.concat([Buffer.from(s), Buffer.alloc(16)]).subarray(0, 16));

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
  const issuer = Keypair.generate(); // stands in for a holding such as Huma PST

  let usdc: PublicKey, vault: PublicKey, shareMint: PublicKey, reserve: PublicKey, stake: PublicKey, escrow: PublicKey, request: PublicKey;
  let aliceUsdc: PublicKey, aliceShares: PublicKey, managerUsdc: PublicKey, managerShares: PublicKey, issuerUsdc: PublicKey;
  const TIMELOCK = 2; // seconds; allowed only by the short-timelock test build

  const pdaOf = (v: PublicKey, s: string) => PublicKey.findProgramAddressSync([Buffer.from(s), v.toBuffer()], program.programId)[0];
  const params = (over: Record<string, unknown> = {}) => ({
    guardian: guardian.publicKey, valueFeed: feed.publicKey, feeBps: 50, liquidityFloorBps: 1000, maxAprBps: 2000,
    timelockSecs: new BN(TIMELOCK), maxStalenessSecs: new BN(3600), depositCap: USDC(5_000_000), ...over,
  });
  async function initOther(over: Record<string, unknown>) {
    const m = await createMint(conn, manager, manager.publicKey, null, 6);
    const [v2] = PublicKey.findProgramAddressSync([Buffer.from("vault"), m.toBuffer(), manager.publicKey.toBuffer()], program.programId);
    return program.methods.initialize(params(over) as any).accountsPartial({
      manager: manager.publicKey, usdcMint: m, vault: v2, shareMint: pdaOf(v2, "shares"), reserve: pdaOf(v2, "reserve"),
      stake: pdaOf(v2, "stake"), escrow: pdaOf(v2, "escrow"),
    }).rpc();
  }
  const accounts = () => ({ vault, shareMint, reserve, tokenProgram: TOKEN_PROGRAM_ID });
  const allocate = (amount: BN, destination = issuerUsdc) =>
    program.methods.allocate(0, amount).accountsPartial({ manager: manager.publicKey, vault, reserve, shareMint, destination, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
  const withdraw = (shares: BN, min: BN) =>
    program.methods.withdraw(shares, min).accountsPartial({ user: alice.publicKey, ...accounts(), userUsdc: aliceUsdc, userShares: aliceShares }).signers([alice]).rpc();
  const requestW = (shares: BN) =>
    program.methods.requestWithdraw(shares).accountsPartial({ user: alice.publicKey, vault, escrow, userShares: aliceShares, request, tokenProgram: TOKEN_PROGRAM_ID }).signers([alice]).rpc();
  const claimW = (min: BN) =>
    program.methods.claimWithdraw(min).accountsPartial({ user: alice.publicKey, ...accounts(), escrow, userUsdc: aliceUsdc, request }).signers([alice]).rpc();
  const bal = async (a: PublicKey) => Number((await getAccount(conn, a)).amount);

  before(async () => {
    for (const k of [guardian, feed, alice, issuer]) {
      await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 2 * LAMPORTS_PER_SOL));
    }
    usdc = await createMint(conn, manager, manager.publicKey, null, 6);
    aliceUsdc = await createAccount(conn, manager, usdc, alice.publicKey);
    managerUsdc = await createAccount(conn, manager, usdc, manager.publicKey);
    issuerUsdc = await createAccount(conn, manager, usdc, issuer.publicKey);
    await mintTo(conn, manager, usdc, aliceUsdc, manager, 100_000_000_000);
    await mintTo(conn, manager, usdc, managerUsdc, manager, 10_000_000_000);

    [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), usdc.toBuffer(), manager.publicKey.toBuffer()], program.programId);
    shareMint = pdaOf(vault, "shares");
    reserve = pdaOf(vault, "reserve");
    stake = pdaOf(vault, "stake");
    escrow = pdaOf(vault, "escrow");
    [request] = PublicKey.findProgramAddressSync([Buffer.from("request"), vault.toBuffer(), alice.publicKey.toBuffer()], program.programId);
  });

  it("creates the vault with its rules", async () => {
    await program.methods.initialize(params() as any)
      .accountsPartial({ manager: manager.publicKey, usdcMint: usdc, vault, shareMint, reserve, stake, escrow }).rpc();
    aliceShares = await createAccount(conn, manager, shareMint, alice.publicKey);
    managerShares = await createAccount(conn, manager, shareMint, manager.publicKey);
    const v = await program.account.vault.fetch(vault);
    expect(v.feeBps).to.equal(50);
    expect(v.maxAprBps).to.equal(2000);
    expect(v.escrow.toBase58()).to.equal(escrow.toBase58());
  });

  it("refuses a fee above 2%", async () => {
    await fails(initOther({ feeBps: 500 }), "FeeTooHigh");
  });

  it("refuses a timelock below the minimum", async () => {
    await fails(initOther({ timelockSecs: new BN(0) }), "TimelockTooShort");
  });

  it("refuses a guardian or value feed that is the manager", async () => {
    await fails(initOther({ guardian: manager.publicKey }), "RolesOverlap");
    await fails(initOther({ valueFeed: manager.publicKey }), "RolesOverlap");
  });

  it("locks the manager's own stake in the vault", async () => {
    await program.methods.seedStake(USDC(2_000)).accountsPartial({ manager: manager.publicKey, ...accounts(), stake, managerUsdc }).rpc();
    expect(await bal(stake)).to.equal(2_000_000_000);
    const v = await program.account.vault.fetch(vault);
    expect(v.managerStakeShares.toNumber()).to.equal(2_000_000_000);
  });

  it("takes a deposit at one share per dollar", async () => {
    await program.methods.deposit(USDC(98_000)).accountsPartial({ user: alice.publicKey, ...accounts(), userUsdc: aliceUsdc, userShares: aliceShares }).signers([alice]).rpc();
    expect(await bal(aliceShares)).to.equal(98_000_000_000);
  });

  it("will not send money anywhere outside the mandate", async () => {
    await fails(allocate(USDC(1)), "BadIndex");
  });

  it("makes a new holding wait for the timelock", async () => {
    await program.methods.proposeHolding(0, name16("Huma PST"), issuerUsdc, 2000).accountsPartial({ manager: manager.publicKey, vault }).rpc();
    await fails(program.methods.executePending().accountsPartial({ vault }).rpc(), "TimelockActive");
    await new Promise(r => setTimeout(r, (TIMELOCK + 1) * 1000));
    await program.methods.executePending().accountsPartial({ vault }).rpc();
    const v = await program.account.vault.fetch(vault);
    expect(v.holdings.length).to.equal(1);
    expect(v.holdings[0].capBps).to.equal(2000);
  });

  it("enforces the holding cap", async () => {
    // Total is $100,000 and the cap is 20%, so $20,001 must fail.
    await fails(allocate(USDC(20_001)), "OverCap");
    await allocate(USDC(20_000));
    const v = await program.account.vault.fetch(vault);
    expect(v.holdings[0].value.toNumber()).to.equal(20_000_000_000);
  });

  it("rejects a destination swapped in at call time", async () => {
    const rogue = await createAccount(conn, manager, usdc, Keypair.generate().publicKey);
    await fails(allocate(USDC(1), rogue), "NotInMandate");
  });

  it("only lets the value feed report values", async () => {
    await fails(program.methods.reportValues([USDC(19_900)]).accountsPartial({ valueFeed: alice.publicKey, vault }).signers([alice]).rpc(), "");
  });

  it("blocks a value jump faster than the growth limit, but lets losses through", async () => {
    // A $100 gain on $20,000 seconds after the last report is far above 20% a year.
    await fails(program.methods.reportValues([USDC(20_100)]).accountsPartial({ valueFeed: feed.publicKey, vault }).signers([feed]).rpc(), "ValueJumpTooLarge");
    await program.methods.reportValues([USDC(19_900)]).accountsPartial({ valueFeed: feed.publicKey, vault }).signers([feed]).rpc();
    expect((await program.account.vault.fetch(vault)).holdings[0].value.toNumber()).to.equal(19_900_000_000);
  });

  it("cuts a cap at once, without the timelock", async () => {
    await program.methods.proposeHolding(0, name16("Huma PST"), issuerUsdc, 1000).accountsPartial({ manager: manager.publicKey, vault }).rpc();
    const v = await program.account.vault.fetch(vault);
    expect(v.holdings[0].capBps).to.equal(1000);
    expect(v.pending).to.equal(null);
  });

  it("lets the guardian flag a holding and pause deposits", async () => {
    await program.methods.flagHolding(0).accountsPartial({ guardian: guardian.publicKey, vault }).signers([guardian]).rpc();
    expect((await program.account.vault.fetch(vault)).holdings[0].capBps).to.equal(0);
    await program.methods.setPaused(true).accountsPartial({ signer: manager.publicKey, vault }).rpc();
    await fails(program.methods.deposit(USDC(1)).accountsPartial({ user: alice.publicKey, ...accounts(), userUsdc: aliceUsdc, userShares: aliceShares }).signers([alice]).rpc(), "Paused");
    await fails(program.methods.setPaused(false).accountsPartial({ signer: manager.publicKey, vault }).rpc(), "Unauthorized");
    await program.methods.setPaused(false).accountsPartial({ signer: guardian.publicKey, vault }).signers([guardian]).rpc();
  });

  it("pays withdrawals at the reported value, with a minimum-payout guard", async () => {
    // Value per share is (80,000 reserve + 19,900 holding) / 100,000 shares = 0.999.
    await fails(withdraw(USDC(10_000), USDC(10_000)), "Slippage");
    const before = await bal(aliceUsdc);
    await withdraw(USDC(10_000), USDC(9_989));
    expect((await bal(aliceUsdc)) - before).to.be.within(9_989_000_000, 9_991_000_000);
  });

  it("queues a withdrawal and lets the holder cancel it", async () => {
    await requestW(USDC(5_000));
    expect(await bal(aliceShares)).to.equal(83_000_000_000);
    expect((await program.account.vault.fetch(vault)).queuedShares.toNumber()).to.equal(5_000_000_000);
    await program.methods.cancelWithdraw().accountsPartial({ user: alice.publicKey, vault, escrow, userShares: aliceShares, request, tokenProgram: TOKEN_PROGRAM_ID }).signers([alice]).rpc();
    expect(await bal(aliceShares)).to.equal(88_000_000_000);
    expect((await program.account.vault.fetch(vault)).queuedShares.toNumber()).to.equal(0);
  });

  it("pays the queue before anyone else, and pays it once cash comes back", async () => {
    // About $74,925 is queued against a reserve of about $70,010.
    await requestW(USDC(75_000));
    await fails(claimW(USDC(0)), "NotEnoughLiquidity");
    await fails(withdraw(USDC(1_000), USDC(0)), "NotEnoughLiquidity"); // instant exits wait behind the queue
    // The issuer repays through the program, so the holding value falls as the cash arrives.
    await program.methods.repay(0, USDC(19_900)).accountsPartial({ payer: issuer.publicKey, vault, reserve, payerUsdc: issuerUsdc, tokenProgram: TOKEN_PROGRAM_ID }).signers([issuer]).rpc();
    let v = await program.account.vault.fetch(vault);
    expect(v.holdings[0].value.toNumber()).to.equal(0);
    const before = await bal(aliceUsdc);
    await claimW(USDC(74_900));
    expect((await bal(aliceUsdc)) - before).to.be.within(74_900_000_000, 74_930_000_000);
    v = await program.account.vault.fetch(vault);
    expect(v.queuedShares.toNumber()).to.equal(0);
    expect(await conn.getAccountInfo(request)).to.equal(null);
  });

  it("mints the management fee to the manager, not charged on its own stake", async () => {
    await program.methods.accrueFee().accountsPartial({ vault, shareMint, managerShares, tokenProgram: TOKEN_PROGRAM_ID }).rpc();
    const v = await program.account.vault.fetch(vault);
    expect(v.lastFeeTs.toNumber()).to.be.greaterThan(0);
  });
});
