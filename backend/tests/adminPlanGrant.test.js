// Admin plan grants (PUT /admin/users/:userId/plan), the monthly credit cron
// for granted plans, and a paid Dodo activation replacing a grant.
//
// Needs a throwaway replica-set MongoDB (CreditService uses transactions):
//   mongod --replSet rs0 --port 27018 --dbpath /tmp/x --fork --logpath /tmp/x.log
//   mongosh --port 27018 --eval 'rs.initiate()'
//   TEST_MONGO_URL="mongodb://127.0.0.1:27018/plangrant?replicaSet=rs0" node --test tests/*.test.js
// The database is dropped before and after the run.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const MONGO_URL = process.env.TEST_MONGO_URL;

// Stub outbound services before anything requires them
const stub = (request, exports) => {
  const id = require.resolve(request, { paths: [path.join(__dirname, "..")] });
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub("dodopayments", class {
  constructor() {
    this.webhooks = { unwrap: (raw) => JSON.parse(raw) };
  }
});
stub("./utils/mailSender", async () => {});
stub("./utils/notificationService", { createAndSendNotification: async () => {} });

const mongoose = require("mongoose");
const User = require("../models/userModel");
const Profile = require("../models/profileModel");
const Subscription = require("../models/subscriptionModel");
const CreditTransaction = require("../models/creditTransactionModel");
const admin = require("../controllers/adminController");
const payments = require("../controllers/Payments");
const userController = require("../controllers/userController");
const annualCreditGrantCron = require("../jobs/annualCreditGrantCron");
const { getAdminUserDetails } = require("../services/adminUserFeed");

const DAY = 24 * 60 * 60 * 1000;
const future = (days) => new Date(Date.now() + days * DAY);
const past = (days) => new Date(Date.now() - days * DAY);

let seq = 0;
const makeUser = async ({ coin = 0, ...fields } = {}) => {
  seq += 1;
  const user = await User.create({ name: `User ${seq}`, username: `user${seq}`, email: `user${seq}@test.dev`, ...fields });
  const profile = await Profile.create({ userId: user._id, coin });
  await User.updateOne({ _id: user._id }, { profile: profile._id });
  return user;
};

const call = async (handler, req) => {
  const out = { status: 200, body: undefined };
  const res = {
    status(code) { out.status = code; return this; },
    json(body) { out.body = body; return this; },
    send(body) { out.body = body; return this; },
    end() { return this; },
  };
  await handler(req, res);
  return out;
};

const setPlan = (user, body) =>
  call(admin.setUserPlan, { params: { userId: user._id.toString() }, body, adminId: "admin1" });

const coins = async (user) => (await Profile.findOne({ userId: user._id })).coin;
const load = (user) => User.findById(user._id).select("+dodoSubscriptionId");

before(async () => {
  if (!MONGO_URL) return;
  // autoIndex off: User.createdCommunity and Profile.referralCodeString are
  // non-sparse unique indexes that reject a second document without them.
  // Collections and the indexes these tests rely on are built up front,
  // since transactions can't create them.
  await mongoose.connect(MONGO_URL, { autoIndex: false });
  await mongoose.connection.dropDatabase();
  await Promise.all([User, Profile].map((m) => m.createCollection()));
  await Promise.all([Subscription, CreditTransaction].map((m) => m.createIndexes()));
});

after(async () => {
  if (!MONGO_URL) return;
  // activateSubscription grants credits fire-and-forget; let it land
  await new Promise((r) => setTimeout(r, 300));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const it = (name, fn) => test(name, { skip: !MONGO_URL && "set TEST_MONGO_URL" }, fn);

it("rejects bad input and leaves the user untouched", async () => {
  const user = await makeUser();
  assert.equal((await setPlan(user, { plan: "gold", expiresAt: future(30) })).status, 400);
  assert.equal((await setPlan(user, { plan: "founder" })).status, 400);
  assert.equal((await setPlan(user, { plan: "founder", expiresAt: past(1) })).status, 400);
  assert.equal((await setPlan(user, { plan: "founder", expiresAt: "not a date" })).status, 400);
  const missing = { params: { userId: new mongoose.Types.ObjectId().toString() }, body: { plan: "founder", expiresAt: future(30) } };
  assert.equal((await call(admin.setUserPlan, missing)).status, 404);
  assert.equal((await call(admin.setUserPlan, { ...missing, params: { userId: "nope" } })).status, 404);
  assert.equal((await load(user)).subscriptionTier, "free");
  assert.equal(await Subscription.countDocuments({ userId: user._id }), 0);
});

it("grants a plan with monthly credits", async () => {
  const user = await makeUser({ coin: 50 });
  const expiresAt = future(90);
  const res = await setPlan(user, { plan: "founder", expiresAt: expiresAt.toISOString(), monthlyCredits: true });

  assert.equal(res.status, 200);
  assert.equal(res.body.user.plan, "founder");
  assert.equal(new Date(res.body.user.subscriptionExpiresAt).getTime(), expiresAt.getTime());
  assert.equal(res.body.account.paysThroughDodo, false);
  assert.equal(res.body.account.monthlyCredits, true);
  assert.equal(res.body.creditError, null);
  assert.equal(res.body.stats.credits, 650);

  const db = await load(user);
  assert.equal(db.subscriptionTier, "founder");
  assert.equal(db.subscriptionInterval, null);
  assert.equal(db.planBadge, "orange");
  assert.equal(db.verificationBadge, true);
  assert.ok(Date.now() - db.lastSubscriptionCreditGrantAt.getTime() < 60_000);

  const subs = await Subscription.find({ userId: user._id });
  assert.equal(subs.length, 1);
  assert.equal(subs[0].status, "active");
  assert.equal(subs[0].eventType, "admin_grant");
  assert.equal(subs[0].plan, "founder");

  const tx = await CreditTransaction.findOne({ userId: user._id, eventCode: "SUBSCRIPTION_CREDIT_GRANT" });
  assert.equal(tx.delta, 600);
  assert.equal(tx.source, "admin");
  assert.match(tx.adminNote, /founder plan until .* by admin admin1/);
});

it("trims a balance above the rollover cap before the first grant", async () => {
  const user = await makeUser({ coin: 500 });
  await setPlan(user, { plan: "builder_pro", expiresAt: future(30), monthlyCredits: true });
  assert.equal(await coins(user), 100 + 200);
});

it("grants without credits when monthly credits are off", async () => {
  const user = await makeUser({ coin: 10 });
  const res = await setPlan(user, { plan: "builder_pro", expiresAt: future(30), monthlyCredits: false });
  assert.equal(res.status, 200);
  assert.equal(res.body.account.monthlyCredits, false);
  assert.equal(await coins(user), 10);
  const db = await load(user);
  assert.equal(db.planBadge, "blue");
  assert.equal(db.lastSubscriptionCreditGrantAt, null);
});

it("extending keeps the monthly schedule and replaces the grant record", async () => {
  const user = await makeUser();
  await setPlan(user, { plan: "builder_pro", expiresAt: future(30), monthlyCredits: true });
  const anchor = (await load(user)).lastSubscriptionCreditGrantAt;
  assert.equal(await coins(user), 200);

  const res = await setPlan(user, { plan: "founder", expiresAt: future(120), monthlyCredits: true });
  assert.equal(res.status, 200);
  assert.equal(await coins(user), 200, "no second grant in the same month");
  assert.equal((await load(user)).lastSubscriptionCreditGrantAt.getTime(), anchor.getTime());

  const subs = await Subscription.find({ userId: user._id }).sort({ createdAt: 1 });
  assert.deepEqual(subs.map((s) => [s.plan, s.status]), [["builder_pro", "cancelled"], ["founder", "active"]]);

  await setPlan(user, { plan: "founder", expiresAt: future(120), monthlyCredits: false });
  assert.equal((await load(user)).lastSubscriptionCreditGrantAt, null);
  assert.equal(await Subscription.countDocuments({ userId: user._id, status: "active" }), 1);
});

it("refuses users paying through Dodo", async () => {
  const user = await makeUser({
    subscriptionTier: "builder_pro",
    subscriptionExpiresAt: future(10),
    subscriptionInterval: "monthly",
    dodoSubscriptionId: "sub_live",
  });
  assert.equal((await setPlan(user, { plan: "founder", expiresAt: future(30) })).status, 409);
  assert.equal((await setPlan(user, { plan: "free" })).status, 409);
  const db = await load(user);
  assert.equal(db.subscriptionTier, "builder_pro");
  assert.equal(db.dodoSubscriptionId, "sub_live");
  assert.equal((await getAdminUserDetails(user._id.toString())).account.paysThroughDodo, true);
});

it("a lapsed Dodo plan can be granted over, clearing the stale ids", async () => {
  const user = await makeUser({
    subscriptionTier: "founder",
    subscriptionExpiresAt: past(2),
    dodoSubscriptionId: "sub_old",
    lastSubscriptionCreditGrantAt: past(400),
  });
  const res = await setPlan(user, { plan: "builder_pro", expiresAt: future(30), monthlyCredits: false });
  assert.equal(res.status, 200);
  assert.equal(res.body.account.paysThroughDodo, false);
  const db = await load(user);
  assert.equal(db.dodoSubscriptionId, null);
  assert.equal(db.lastSubscriptionCreditGrantAt, null, "an old anchor would make the cron back-pay");
});

it("revoking drops to free and keeps credits already added", async () => {
  const user = await makeUser();
  await setPlan(user, { plan: "founder", expiresAt: future(30), monthlyCredits: true });
  const res = await setPlan(user, { plan: "free" });

  assert.equal(res.status, 200);
  assert.equal(res.body.user.plan, "free");
  const db = await load(user);
  assert.equal(db.subscriptionTier, "free");
  assert.equal(db.subscriptionExpiresAt, null);
  assert.equal(db.planBadge, null);
  assert.equal(db.verificationBadge, false);
  assert.equal(db.lastSubscriptionCreditGrantAt, null);
  assert.equal(await Subscription.countDocuments({ userId: user._id, status: "active" }), 0);
  assert.equal(await coins(user), 600);
});

it("monthly credit cron tops up granted plans and leaves monthly Dodo plans alone", async () => {
  const granted = await makeUser({ subscriptionTier: "builder_pro", subscriptionExpiresAt: future(60), lastSubscriptionCreditGrantAt: past(35) });
  // Next grant falls due an hour ago, but access ends in 12 hours: no new month
  const anchor = new Date();
  anchor.setUTCMonth(anchor.getUTCMonth() - 1);
  const ending = await makeUser({
    subscriptionTier: "builder_pro",
    subscriptionExpiresAt: new Date(Date.now() + DAY / 2),
    lastSubscriptionCreditGrantAt: new Date(anchor.getTime() - DAY / 24),
  });
  const monthlyDodo = await makeUser({
    subscriptionTier: "founder", subscriptionInterval: "monthly", dodoSubscriptionId: "sub_m",
    subscriptionExpiresAt: future(5), lastSubscriptionCreditGrantAt: past(40),
  });
  const annualDodo = await makeUser({
    subscriptionTier: "founder", subscriptionInterval: "annual", dodoSubscriptionId: "sub_a",
    subscriptionExpiresAt: future(300), lastSubscriptionCreditGrantAt: past(35),
  });

  await annualCreditGrantCron();
  await annualCreditGrantCron(); // idempotent

  assert.equal(await coins(granted), 200);
  assert.equal((await CreditTransaction.findOne({ userId: granted._id })).source, "admin");
  assert.equal(await coins(ending), 0);
  assert.equal(await coins(monthlyDodo), 0);
  assert.equal(await coins(annualDodo), 600);
  assert.equal((await CreditTransaction.findOne({ userId: annualDodo._id })).source, "payment");
});

it("a paid Dodo activation replaces the grant", async () => {
  const user = await makeUser();
  await setPlan(user, { plan: "builder_pro", expiresAt: future(30) });

  const event = {
    type: "subscription.active",
    data: {
      subscription_id: "sub_new",
      customer: { customer_id: "cus_1" },
      next_billing_date: future(30).toISOString(),
      recurring_pre_tax_amount: 1900,
      currency: "USD",
      metadata: { userId: user._id.toString(), planId: "founder", interval: "monthly" },
    },
  };
  const res = await call(payments.handleWebhook, { rawBody: JSON.stringify(event), headers: { "webhook-id": "wh_1" } });
  assert.equal(res.status, 200);

  const subs = await Subscription.find({ userId: user._id }).sort({ createdAt: 1 });
  assert.deepEqual(subs.map((s) => [s.eventType, s.status]), [["admin_grant", "cancelled"], ["subscription.active", "active"]]);
  const db = await load(user);
  assert.equal(db.subscriptionTier, "founder");
  assert.equal(db.dodoSubscriptionId, "sub_new");
  assert.equal((await setPlan(user, { plan: "free" })).status, 409);
});

it("/user/profile tells the Wallet whether Dodo bills the plan", async () => {
  const granted = await makeUser();
  await setPlan(granted, { plan: "founder", expiresAt: future(30) });
  const paying = await makeUser({ subscriptionTier: "founder", subscriptionExpiresAt: future(30), dodoSubscriptionId: "sub_p" });

  const profileOf = async (user) => (await call(userController.profile, { userId: user._id.toString() })).body;
  const grantedProfile = await profileOf(granted);
  assert.equal(grantedProfile.subscriptionTier, "founder");
  assert.equal(grantedProfile.billedByDodo, false);
  assert.equal((await profileOf(paying)).billedByDodo, true);
  assert.equal("dodoSubscriptionId" in (await profileOf(paying)), false, "the id itself stays private");
});
