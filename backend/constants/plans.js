const PLANS = Object.freeze({
  free: {
    postCharLimit: 500,
    imagesPerPost: 1,
    screenshotsPerProduct: 1,
    credits: 30,
    broadcastsPerMonth: 0,
    badge: null,
    builderMapAccess: "view_only",
    dodoProductIds: { monthly: null, annual: null },
  },
  builder_pro: {
    postCharLimit: 2000,
    imagesPerPost: 2,
    screenshotsPerProduct: 2,
    credits: 200,
    // Unused credits above this cap are trimmed before each month's grant —
    // matches the "rollover up to 100" copy on the pricing page.
    rolloverCap: 100,
    broadcastsPerMonth: 3,
    badge: "blue",
    builderMapAccess: "full",
    dodoProductIds: {
      monthly: process.env.DODO_PROD_BUILDER_PRO_MONTHLY,
      annual: process.env.DODO_PROD_BUILDER_PRO_ANNUAL,
    },
  },
  founder: {
    postCharLimit: 5000,
    imagesPerPost: 4,
    screenshotsPerProduct: 4,
    credits: 600,
    // Unused credits above this cap are trimmed before each month's grant —
    // matches the "rollover up to 300" copy on the pricing page.
    rolloverCap: 300,
    broadcastsPerMonth: Infinity,
    badge: "orange",
    builderMapAccess: "full",
    dodoProductIds: {
      monthly: process.env.DODO_PROD_FOUNDER_MONTHLY,
      annual: process.env.DODO_PROD_FOUNDER_ANNUAL,
    },
  },
});

const VALID_PLAN_IDS = Object.keys(PLANS).filter((p) => p !== "free");
const VALID_INTERVALS = ["monthly", "annual"];

// Subscription.eventType for plans an admin grants without a Dodo payment
const ADMIN_GRANT_EVENT = "admin_grant";

module.exports = { PLANS, VALID_PLAN_IDS, VALID_INTERVALS, ADMIN_GRANT_EVENT };
