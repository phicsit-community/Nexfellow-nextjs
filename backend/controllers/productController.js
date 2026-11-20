const mongoose = require("mongoose");
const Product = require("../models/productModel");
const ProductReview = require("../models/productReviewModel");
const ExpressError = require("../utils/ExpressError");
const { uploadOnBunny, removeFromBunny } = require("../utils/attachments");
const path = require("path");
const { FEEDBACK_FOCUS_OPTIONS } = require("../models/productModel");
const { REVIEW_TAGS } = require("../models/productReviewModel");
const NotificationService = require("../utils/notificationService");
const User = require("../models/userModel");
const CreditService = require("../services/creditService");
const CreditTransaction = require("../models/creditTransactionModel");
const { getUserPlan } = require("../utils/planUtils");

const getBunnyStoragePath = (cdnUrl) => {
  try {
    const url = new URL(cdnUrl);
    return url.pathname.startsWith("/") ? url.pathname.slice(1) : url.pathname;
  } catch {
    return null;
  }
};

const MIN_REVIEWS_TO_LAUNCH = 5;

// Fields the owner can update before launch (all editable fields)
const ALLOWED_UPDATE_FIELDS = [
  "name",
  "tagline",
  "description",
  "category",
  "buildStage",
  "feedbackFocus",
  "specificQuestion",
  "productUrl",
  "demoVideo",
];

// Fields the owner can still update after launch — identity fields (name, tagline, category)
// are locked once a product is publicly listed to prevent silent misrepresentation.
const POST_LAUNCH_UPDATE_FIELDS = [
  "description",
  "buildStage",
  "feedbackFocus",
  "specificQuestion",
  "productUrl",
  "demoVideo",
];

function assertValidId(id) {
  if (!mongoose.Types.ObjectId.isValid(id))
    throw new ExpressError("Invalid ID", 400);
}

// Links shown on Launches must go somewhere real. The model's /^https?:\/\/.+/ accepts
// "https://aa", which sent "Visit Website" to a site the maker never entered (#76).
function isPublicUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname.includes(".");
  } catch {
    return false;
  }
}

// Empty is fine (drafts are partial); anything else must be a real link.
function assertLinks(body) {
  if (body.productUrl && !isPublicUrl(body.productUrl))
    throw new ExpressError("Enter a valid product URL, like https://focusdock.app", 400);
  if (body.demoVideo && !isPublicUrl(body.demoVideo))
    throw new ExpressError("Enter a valid demo video URL, like https://loom.com/share/…", 400);
}

// POST /products
const createProduct = async (req, res) => {
  const {
    name,
    tagline,
    description,
    category,
    buildStage,
    feedbackFocus,
    specificQuestion,
    productUrl,
    demoVideo,
  } = req.body;

  assertLinks(req.body);

  if (feedbackFocus) {
    if (!Array.isArray(feedbackFocus))
      throw new ExpressError("feedbackFocus must be an array", 400);
    if (feedbackFocus.length > 3)
      throw new ExpressError("feedbackFocus can have at most 3 items", 400);
    for (const item of feedbackFocus) {
      if (!FEEDBACK_FOCUS_OPTIONS.includes(item))
        throw new ExpressError(`Invalid feedbackFocus item: "${item}"`, 400);
    }
  }

  // Products must always start as drafts — status cannot be set on creation.
  const product = new Product({
    name,
    tagline,
    description,
    category,
    buildStage,
    feedbackFocus,
    specificQuestion,
    productUrl,
    demoVideo,
    status: "draft",
    owner: req.userId,
  });

  await product.save();
  res.status(201).json(product);
};

// GET /products/stats
const getDashboardStats = async (req, res) => {
  const ownerId = new mongoose.Types.ObjectId(req.userId);

  const totalProducts = await Product.countDocuments({
    owner: ownerId,
    status: { $ne: "archived" },
  });

  const productIds = await Product.find({
    owner: ownerId,
    status: { $ne: "archived" },
  }).distinct("_id");

  if (productIds.length === 0) {
    return res
      .status(200)
      .json({ totalProducts: 0, totalReviews: 0, avgRating: 0, responseRate: null });
  }

  const [stats] = await ProductReview.aggregate([
    { $match: { product: { $in: productIds } } },
    {
      $group: {
        _id: null,
        totalReviews: { $sum: 1 },
        avgRating: { $avg: "$rating" },
        // Reviews the owner has replied to at least once
        responded: {
          $sum: {
            $cond: [{ $in: [ownerId, { $ifNull: ["$replies.author", []] }] }, 1, 0],
          },
        },
      },
    },
    {
      $project: {
        _id: 0,
        totalReviews: 1,
        responded: 1,
        avgRating: { $round: ["$avgRating", 1] },
      },
    },
  ]);

  const totalReviews = stats?.totalReviews ?? 0;
  res.status(200).json({
    totalProducts,
    totalReviews,
    avgRating: stats?.avgRating ?? 0,
    // % of reviews answered by the owner; null when there is nothing to answer
    responseRate: totalReviews > 0 ? Math.round((stats.responded / totalReviews) * 100) : null,
  });
};

// GET /products/my
const getMyProducts = async (req, res) => {
  const ownerId = new mongoose.Types.ObjectId(req.userId);
  const includeArchived = req.query.includeArchived === "true";

  const matchStage = { owner: ownerId };
  if (!includeArchived) matchStage.status = { $ne: "archived" };

  const products = await Product.aggregate([
    { $match: matchStage },
    { $sort: { createdAt: -1 } },
    {
      $lookup: {
        from: "productreviews",
        localField: "_id",
        foreignField: "product",
        as: "reviews",
      },
    },
    {
      $addFields: {
        totalReviews: { $size: "$reviews" },
        avgRating: {
          $cond: [
            { $eq: [{ $size: "$reviews" }, 0] },
            0,
            { $round: [{ $avg: "$reviews.rating" }, 1] },
          ],
        },
      },
    },
    // Never expose the upvotes array (voter IDs) to clients.
    { $project: { reviews: 0, upvotes: 0 } },
  ]);

  res.status(200).json(products);
};

// GET /products/:id
const getProductById = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id, { upvotes: 0 }).populate(
    "owner",
    "name username picture"
  );
  if (!product) throw new ExpressError("Product not found", 404);

  // Visibility guard: drafts and archived products are only visible to their owner.
  // in_review products are visible to any authenticated user (they need to review).
  // launched products are publicly readable (but better served via /launches/:id).
  if (
    (product.status === "draft" || product.status === "archived") &&
    product.owner._id.toString() !== req.userId
  ) {
    throw new ExpressError("Product not found", 404);
  }

  const reviews = await ProductReview.find({ product: product._id })
    .populate("reviewer", "name username picture")
    .populate("replies.author", "name username picture")
    .sort({ createdAt: -1 })
    .limit(10);

  const [stats] = await ProductReview.aggregate([
    { $match: { product: product._id } },
    {
      $group: {
        _id: null,
        totalReviews: { $sum: 1 },
        avgRating: { $avg: "$rating" },
      },
    },
    {
      $project: {
        _id: 0,
        totalReviews: 1,
        avgRating: { $round: ["$avgRating", 1] },
      },
    },
  ]);

  res.status(200).json({
    product,
    reviews,
    stats: stats ?? { totalReviews: 0, avgRating: 0 },
  });
};

// PUT /products/:id
const updateProduct = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (product.status === "archived")
    throw new ExpressError("Cannot edit an archived product", 400);

  assertLinks(req.body);

  if (req.body.feedbackFocus !== undefined) {
    if (!Array.isArray(req.body.feedbackFocus))
      throw new ExpressError("feedbackFocus must be an array", 400);
    if (req.body.feedbackFocus.length > 3)
      throw new ExpressError("feedbackFocus can have at most 3 items", 400);
    for (const item of req.body.feedbackFocus) {
      if (!FEEDBACK_FOCUS_OPTIONS.includes(item))
        throw new ExpressError(`Invalid feedbackFocus item: "${item}"`, 400);
    }
  }

  // Once launched, identity fields are locked to prevent misrepresentation in the feed.
  const allowedFields =
    product.status === "launched" ? POST_LAUNCH_UPDATE_FIELDS : ALLOWED_UPDATE_FIELDS;

  const updates = {};
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) updates[field] = req.body[field];
  }

  if (Object.keys(updates).length === 0)
    throw new ExpressError("No valid fields to update", 400);

  Object.assign(product, updates);
  await product.save();
  res.status(200).json(product);
};

// POST /products/:id/logo
const uploadLogo = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (!req.file) throw new ExpressError("No file provided", 400);

  const ext = path.extname(req.file.originalname).toLowerCase();
  const targetPath = `products/logos/${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;

  const result = await uploadOnBunny(req.file.path, targetPath);
  if (!result?.url) throw new ExpressError("Logo upload failed", 500);

  // Remove previous logo from CDN storage using its storage path, not the CDN URL
  if (product.logo) {
    const cdnBase = process.env.BUNNY_CDN_URL || "";
    const oldStoragePath = cdnBase ? product.logo.replace(cdnBase + "/", "") : null;
    if (oldStoragePath && !oldStoragePath.startsWith("http")) {
      await removeFromBunny(oldStoragePath).catch((err) =>
        console.error("Failed to remove old logo from CDN:", err.message)
      );
    }
  }

  product.logo = result.url;
  await product.save();
  res.status(200).json({ logo: product.logo });
};

// POST /products/:id/submit
const submitProduct = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (!["draft", "launched"].includes(product.status))
    throw new ExpressError("Only draft or launched products can be submitted", 400);

  // Drafts may be partial — check completeness before any credits are spent.
  if (product.status === "draft") {
    const missing = [];
    if (!product.tagline) missing.push("tagline");
    if (!product.productUrl) missing.push("product URL");
    else if (!isPublicUrl(product.productUrl)) missing.push("a valid product URL");
    if (!product.category) missing.push("category");
    if (!product.buildStage) missing.push("build stage");
    if (!product.feedbackFocus?.length) missing.push("feedback focus");
    if (missing.length)
      throw new ExpressError(`Finish your draft before submitting — missing ${missing.join(", ")}`, 400);
  }

  // Credit gate: submitting for feedback costs 20 credits
  const creditBalance = await CreditService.getBalance(req.userId);
  if (creditBalance < 20) {
    throw new ExpressError(
      `Insufficient credits — 20 required to submit for feedback (you have ${creditBalance})`,
      402
    );
  }
  await CreditService.spend({
    userId: req.userId,
    eventCode: "SUBMIT_FOR_FEEDBACK",
    idempotencyKey: `SUBMIT_FOR_FEEDBACK:${req.userId}:${product._id}`,
    entityRef: { model: "Product", id: product._id },
  });

  product.status = "in_review";
  await product.save();

  // Notify owner
  NotificationService.createAndSendNotification({
    title: "Product submitted for review",
    message: `Your product <strong>${product.name}</strong> has been submitted and is now live for community feedback.`,
    senderId: null,
    senderModel: "System",
    recipients: [req.userId],
    type: "system",
    priority: "normal",
    meta: { productId: product._id },
  }).catch((err) => console.error("Submit owner notification failed:", err.message));

  // Notify followers asynchronously so the response isn't delayed
  User.findById(req.userId).select("followers username").lean().then((owner) => {
    if (owner?.followers?.length) {
      NotificationService.createAndSendNotification({
        title: "New product submitted",
        message: `<strong>${owner.username}</strong> just submitted <strong>${product.name}</strong> for community feedback.`,
        senderId: req.userId,
        senderModel: "User",
        recipients: owner.followers,
        type: "system",
        priority: "normal",
        meta: { productId: product._id },
      }).catch((err) => console.error("Submit follower notification failed:", err.message));
    }
  }).catch((err) => console.error("Failed to fetch owner followers for submit notification:", err.message));

  res.status(200).json({ message: "Product submitted for review", product });
};

// POST /products/:id/launch
const launchProduct = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (product.status !== "in_review")
    throw new ExpressError("Only products in review can be launched", 400);

  const reviewCount = await ProductReview.countDocuments({ product: product._id });
  if (reviewCount < MIN_REVIEWS_TO_LAUNCH)
    throw new ExpressError(
      `You need at least ${MIN_REVIEWS_TO_LAUNCH} reviews before launching (you have ${reviewCount})`,
      400
    );

  product.status = "launched";
  await product.save();

  // Notify owner
  NotificationService.createAndSendNotification({
    title: "Your product is live! 🚀",
    message: `Congratulations! <strong>${product.name}</strong> is now publicly launched on NexFellow.`,
    senderId: null,
    senderModel: "System",
    recipients: [req.userId],
    type: "milestone",
    priority: "high",
    meta: { productId: product._id },
  }).catch((err) => console.error("Launch owner notification failed:", err.message));

  // Notify followers asynchronously
  User.findById(req.userId).select("followers username").lean().then((owner) => {
    if (owner?.followers?.length) {
      NotificationService.createAndSendNotification({
        title: "New product launched",
        message: `<strong>${owner.username}</strong> just launched <strong>${product.name}</strong> on NexFellow. Check it out!`,
        senderId: req.userId,
        senderModel: "User",
        recipients: owner.followers,
        type: "system",
        priority: "normal",
        meta: { productId: product._id },
      }).catch((err) => console.error("Launch follower notification failed:", err.message));
    }
  }).catch((err) => console.error("Failed to fetch owner followers for launch notification:", err.message));

  res.status(200).json({ message: "Product launched successfully", product });
};

// POST /products/:id/boost
// Pins the product at the top of Launches for 24h. Costs 30 credits (BOOST_PRODUCT).
const boostProduct = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (!["in_review", "launched"].includes(product.status))
    throw new ExpressError("Only submitted or launched products can be boosted", 400);

  const now = new Date();
  if (product.boostedUntil && product.boostedUntil > now)
    throw new ExpressError("This product is already boosted", 400);

  // boostCount is read before the spend and used as the idempotency anchor —
  // a retried/double-clicked request reads the same count and dedupes,
  // while a genuinely new boost later (after boostCount has since incremented) charges again.
  await CreditService.spend({
    userId: req.userId,
    eventCode: "BOOST_PRODUCT",
    idempotencyKey: `BOOST_PRODUCT:${req.userId}:${product._id}:${product.boostCount}`,
    entityRef: { model: "Product", id: product._id },
  });

  const boostedUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const updated = await Product.findOneAndUpdate(
    { _id: product._id, boostedUntil: { $not: { $gt: now } } },
    { $set: { boostedUntil }, $inc: { boostCount: 1 } },
    { new: true }
  );

  // A concurrent duplicate request already applied the boost — credits were
  // already deduped above, just return the current state.
  res.status(200).json({ message: "Product boosted for 24 hours", product: updated || (await Product.findById(product._id)) });
};

// GET /products/:id/gtm-report
// Unlocks (25 credits, once per product) an auto-generated insights report
// built from this product's own review/upvote data plus a category benchmark.
const getGtmReport = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (!["in_review", "launched"].includes(product.status))
    throw new ExpressError("GTM reports are only available for submitted or launched products", 400);

  // The report is built before credits are spent, so a failed build never charges.
  const [reviewAgg, tagAgg, topReview, categoryBenchmark] = await Promise.all([
    ProductReview.aggregate([
      { $match: { product: product._id } },
      {
        $group: {
          _id: null,
          totalReviews: { $sum: 1 },
          avgRating: { $avg: "$rating" },
          dist5: { $sum: { $cond: [{ $eq: ["$rating", 5] }, 1, 0] } },
          dist4: { $sum: { $cond: [{ $eq: ["$rating", 4] }, 1, 0] } },
          dist3: { $sum: { $cond: [{ $eq: ["$rating", 3] }, 1, 0] } },
          dist2: { $sum: { $cond: [{ $eq: ["$rating", 2] }, 1, 0] } },
          dist1: { $sum: { $cond: [{ $eq: ["$rating", 1] }, 1, 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          totalReviews: 1,
          avgRating: { $round: ["$avgRating", 1] },
          dist5: 1, dist4: 1, dist3: 1, dist2: 1, dist1: 1,
        },
      },
    ]),
    ProductReview.aggregate([
      { $match: { product: product._id } },
      { $unwind: "$tags" },
      { $group: { _id: "$tags", count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $project: { _id: 0, tag: "$_id", count: 1 } },
    ]),
    ProductReview.findOne({ product: product._id })
      .sort({ helpfulCount: -1, createdAt: -1 })
      .select("content rating helpfulCount")
      .lean(),
    Product.aggregate([
      {
        $match: {
          category: product.category,
          status: { $in: ["in_review", "launched"] },
          _id: { $ne: product._id },
        },
      },
      {
        $lookup: {
          from: "productreviews",
          localField: "_id",
          foreignField: "product",
          as: "reviews",
          pipeline: [{ $project: { rating: 1 } }],
        },
      },
      {
        $group: {
          _id: null,
          sampleSize: { $sum: 1 },
          ratedCount: { $sum: { $cond: [{ $gt: [{ $size: "$reviews" }, 0] }, 1, 0] } },
          avgUpvotes: { $avg: "$upvoteCount" },
          // Unreviewed products have no rating, so the inner $avg is null and the outer $avg skips them.
          avgRating: { $avg: { $avg: "$reviews.rating" } },
        },
      },
      {
        $project: {
          _id: 0,
          sampleSize: 1,
          ratedCount: 1,
          avgUpvotes: { $round: [{ $ifNull: ["$avgUpvotes", 0] }, 1] },
          // null, not 0, when no product in the category has a review yet.
          avgRating: { $cond: [{ $gt: ["$ratedCount", 0] }, { $round: ["$avgRating", 1] }, null] },
        },
      },
    ]),
  ]);

  const stats = reviewAgg[0] ?? {
    totalReviews: 0, avgRating: 0, dist5: 0, dist4: 0, dist3: 0, dist2: 0, dist1: 0,
  };
  const benchmark = categoryBenchmark[0] ?? { sampleSize: 0, ratedCount: 0, avgUpvotes: 0, avgRating: null };

  const insights = [];
  if (stats.totalReviews === 0) {
    insights.push("No reviews yet — insights will get sharper once feedback comes in.");
  } else {
    if (benchmark.ratedCount > 0) {
      insights.push(
        stats.avgRating >= benchmark.avgRating
          ? `Your average rating (${stats.avgRating}) is at or above the ${product.category} category average (${benchmark.avgRating}).`
          : `Your average rating (${stats.avgRating}) is below the ${product.category} category average (${benchmark.avgRating}) — worth digging into your lowest-rated reviews.`
      );
    } else if (benchmark.sampleSize > 0) {
      insights.push(`No other ${product.category} product has been rated yet, so there's no rating benchmark to compare against.`);
    }
    if (benchmark.sampleSize > 0) {
      insights.push(
        product.upvoteCount >= benchmark.avgUpvotes
          ? `Your upvotes (${product.upvoteCount}) are at or above the category average (${benchmark.avgUpvotes}).`
          : `Your upvotes (${product.upvoteCount}) are below the category average (${benchmark.avgUpvotes}) — consider promoting your launch to your network.`
      );
    }
    if (tagAgg.length > 0) {
      insights.push(`Most common feedback theme: "${tagAgg[0].tag}" (${tagAgg[0].count} mention${tagAgg[0].count === 1 ? "" : "s"}).`);
    }
  }

  const idempotencyKey = `ACCESS_GTM_REPORT:${req.userId}:${product._id}`;
  const alreadyUnlocked = await CreditTransaction.findOne({ idempotencyKey }).lean();
  if (!alreadyUnlocked) {
    await CreditService.spend({
      userId: req.userId,
      eventCode: "ACCESS_GTM_REPORT",
      idempotencyKey,
      entityRef: { model: "Product", id: product._id },
    });
  }

  res.status(200).json({
    product: { _id: product._id, name: product.name, category: product.category, upvoteCount: product.upvoteCount },
    stats,
    tagCounts: tagAgg,
    topReview: topReview || null,
    benchmark,
    insights,
  });
};

// DELETE /products/:id
const deleteProduct = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);

  if (product.logo) {
    const storagePath = getBunnyStoragePath(product.logo);
    if (storagePath) await removeFromBunny(storagePath);
  }
  for (const screenshotUrl of product.screenshots) {
    const storagePath = getBunnyStoragePath(screenshotUrl);
    if (storagePath) await removeFromBunny(storagePath);
  }

  await ProductReview.deleteMany({ product: product._id });
  await product.deleteOne();

  res.status(200).json({ message: "Product deleted" });
};

// POST /products/:id/screenshots
const uploadScreenshots = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Forbidden", 403);
  if (!req.files || req.files.length === 0)
    throw new ExpressError("No files provided", 400);

  const plan = getUserPlan(req.user);
  if (product.screenshots.length + req.files.length > plan.screenshotsPerProduct)
    throw new ExpressError(
      `Your ${req.user.subscriptionTier} plan allows a maximum of ${plan.screenshotsPerProduct} screenshot(s) per product.`,
      403
    );

  const uploadedResults = [];
  try {
    for (const file of req.files) {
      const ext = path.extname(file.originalname).toLowerCase();
      const targetPath = `products/screenshots/${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
      const result = await uploadOnBunny(file.path, targetPath);
      if (!result?.url) throw new Error("Upload failed for " + file.originalname);
      uploadedResults.push(result);
    }
  } catch (err) {
    for (const r of uploadedResults) {
      await removeFromBunny(r.path).catch(() => {});
    }
    throw new ExpressError("Screenshot upload failed: " + err.message, 500);
  }

  product.screenshots.push(...uploadedResults.map((r) => r.url));
  await product.save();
  res.status(200).json({ screenshots: product.screenshots });
};

// POST /products/:id/reviews
const createReview = async (req, res) => {
  assertValidId(req.params.id);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() === req.userId)
    throw new ExpressError("You cannot review your own product", 403);
  if (!["in_review", "launched"].includes(product.status))
    throw new ExpressError("This product is not open for feedback", 400);

  const existing = await ProductReview.findOne({
    product: product._id,
    reviewer: req.userId,
  });
  if (existing)
    throw new ExpressError("You have already reviewed this product", 400);

  const { rating, content, tags } = req.body;

  // Explicit range check — !rating would silently reject a valid rating of 0.
  const ratingNum = Number(rating);
  if (!Number.isInteger(ratingNum) || ratingNum < 1 || ratingNum > 5)
    throw new ExpressError("rating must be an integer between 1 and 5", 400);

  if (!content || typeof content !== "string" || content.trim().length < 10)
    throw new ExpressError("content must be at least 10 characters", 400);

  // Validate tags against the enum before hitting the DB.
  const tagsArr = tags || [];
  if (!Array.isArray(tagsArr))
    throw new ExpressError("tags must be an array", 400);
  for (const tag of tagsArr) {
    if (!REVIEW_TAGS.includes(tag))
      throw new ExpressError(`Invalid tag: "${tag}"`, 400);
  }

  const review = new ProductReview({
    product: product._id,
    reviewer: req.userId,
    rating: ratingNum,
    content: content.trim(),
    tags: tagsArr,
    round: product.reviewRound,
  });

  await review.save();
  await review.populate("reviewer", "name username picture");
  res.status(201).json(review);

  // Fire-and-forget: streak update failure must never break the review submission.
  // Giving feedback no longer earns credits directly — only the 7-day streak milestone does.
  CreditService.recordReviewSubmitted(req.userId).catch((err) =>
    console.error("Streak update (createReview):", err.message)
  );
};

// GET /products/:id/reviews
const getReviews = async (req, res) => {
  assertValidId(req.params.id);

  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
  const { tag } = req.query;

  const filter = { product: req.params.id };
  if (tag) {
    if (!REVIEW_TAGS.includes(tag))
      throw new ExpressError("Invalid tag filter", 400);
    filter.tags = tag;
  }

  const [reviews, total] = await Promise.all([
    ProductReview.find(filter)
      .populate("reviewer", "name username picture")
      .populate("replies.author", "name username picture")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    ProductReview.countDocuments(filter),
  ]);

  res.status(200).json({ reviews, total, page, totalPages: Math.ceil(total / limit) });
};

// POST /products/:id/reviews/:reviewId/reply
const replyToReview = async (req, res) => {
  assertValidId(req.params.id);
  assertValidId(req.params.reviewId);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);

  const review = await ProductReview.findOne({
    _id: req.params.reviewId,
    product: req.params.id,
  });
  if (!review) throw new ExpressError("Review not found", 404);

  const { content, parentReplyId } = req.body;
  if (!content || typeof content !== "string" || !content.trim())
    throw new ExpressError("Reply content is required", 400);

  const newReply = { author: req.userId, content: content.trim() };
  if (parentReplyId && mongoose.Types.ObjectId.isValid(parentReplyId)) {
    newReply.parentReplyId = parentReplyId;
  }
  review.replies.push(newReply);
  await review.save();
  await review.populate("replies.author", "name username picture");
  res.status(200).json(review);
};

// POST /products/:id/reviews/:reviewId/helpful
const markHelpful = async (req, res) => {
  assertValidId(req.params.id);
  assertValidId(req.params.reviewId);

  const userId = new mongoose.Types.ObjectId(req.userId);

  const [review, product] = await Promise.all([
    ProductReview.findOne(
      { _id: req.params.reviewId, product: req.params.id },
      { reviewer: 1 }
    ),
    Product.findById(req.params.id).select("owner"),
  ]);
  if (!review) throw new ExpressError("Review not found", 404);

  // Reviewer cannot mark their own review as helpful.
  if (review.reviewer.equals(userId))
    throw new ExpressError("You cannot mark your own review as helpful", 403);

  // Atomic toggle — same pattern as toggleUpvote.
  const marked = await ProductReview.findOneAndUpdate(
    { _id: review._id, helpfulBy: { $ne: userId } },
    { $addToSet: { helpfulBy: userId }, $inc: { helpfulCount: 1 } },
    { new: true, select: "helpfulCount" }
  );

  if (marked) {
    res.status(200).json({ helpfulCount: marked.helpfulCount, marked: true });

    // Credit the voter +2 only when the vote comes from the product's own author (fire-and-forget)
    if (product?.owner?.equals(userId)) {
      CreditService.award({
        userId: req.userId,
        eventCode: "REVIEW_HELPFUL_VOTE",
        idempotencyKey: `REVIEW_HELPFUL_VOTE:${req.userId}:${review._id}`,
        entityRef: { model: "ProductReview", id: review._id },
      }).catch((err) => console.error("Credit (helpful vote):", err.message));
    }

    // Milestone +20 when the review crosses 10 helpful votes (fires exactly once)
    if (marked.helpfulCount === 10) {
      CreditService.award({
        userId: review.reviewer.toString(),
        eventCode: "REVIEW_10_HELPFUL",
        idempotencyKey: `REVIEW_10_HELPFUL:${review.reviewer}:${review._id}`,
        entityRef: { model: "ProductReview", id: review._id },
      }).catch((err) => console.error("Credit (10 helpful milestone):", err.message));
    }
    return;
  }

  const unmarked = await ProductReview.findOneAndUpdate(
    { _id: review._id, helpfulBy: userId },
    { $pull: { helpfulBy: userId }, $inc: { helpfulCount: -1 } },
    { new: true, select: "helpfulCount" }
  );

  if (unmarked) {
    const safeCount = Math.max(0, unmarked.helpfulCount);
    if (unmarked.helpfulCount < 0) {
      await ProductReview.findByIdAndUpdate(review._id, { $set: { helpfulCount: 0 } });
    }
    return res.status(200).json({ helpfulCount: safeCount, marked: false });
  }

  throw new ExpressError("Review not found", 404);
};

// DELETE /products/:id/reviews/:reviewId
const deleteReview = async (req, res) => {
  assertValidId(req.params.id);
  assertValidId(req.params.reviewId);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);

  const review = await ProductReview.findOne({
    _id: req.params.reviewId,
    product: req.params.id,
  });
  if (!review) throw new ExpressError("Review not found", 404);

  const isReviewer = review.reviewer.toString() === req.userId;
  const isOwner = product.owner.toString() === req.userId;
  if (!isReviewer && !isOwner)
    throw new ExpressError("Not authorized to delete this review", 403);

  await ProductReview.findByIdAndDelete(review._id);
  res.status(200).json({ deleted: true });
};

// DELETE /products/:id/reviews/:reviewId/replies/:replyId
const deleteReply = async (req, res) => {
  assertValidId(req.params.id);
  assertValidId(req.params.reviewId);
  assertValidId(req.params.replyId);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);

  const review = await ProductReview.findOne({
    _id: req.params.reviewId,
    product: req.params.id,
  });
  if (!review) throw new ExpressError("Review not found", 404);

  const reply = review.replies.id(req.params.replyId);
  if (!reply) throw new ExpressError("Reply not found", 404);

  const isAuthor = reply.author.toString() === req.userId;
  const isOwner = product.owner.toString() === req.userId;
  if (!isAuthor && !isOwner)
    throw new ExpressError("Not authorized to delete this reply", 403);

  // Also remove any child replies that reference this reply as parent
  review.replies = review.replies.filter(
    r => r._id.toString() !== req.params.replyId && r.parentReplyId?.toString() !== req.params.replyId
  );
  await review.save();
  await review.populate("replies.author", "name username picture");
  res.status(200).json({ replies: review.replies });
};

// PUT /products/:id/reviews/:reviewId/resolve
const resolveReview = async (req, res) => {
  assertValidId(req.params.id);
  assertValidId(req.params.reviewId);

  const product = await Product.findById(req.params.id);
  if (!product) throw new ExpressError("Product not found", 404);
  if (product.owner.toString() !== req.userId)
    throw new ExpressError("Only the product owner can resolve reviews", 403);

  const review = await ProductReview.findOne({
    _id: req.params.reviewId,
    product: req.params.id,
  });
  if (!review) throw new ExpressError("Review not found", 404);

  review.resolved = !review.resolved;
  await review.save();
  res.status(200).json({ resolved: review.resolved });
};

module.exports = {
  createProduct,
  getDashboardStats,
  getMyProducts,
  getProductById,
  updateProduct,
  submitProduct,
  launchProduct,
  boostProduct,
  getGtmReport,
  deleteProduct,
  uploadScreenshots,
  uploadLogo,
  createReview,
  getReviews,
  replyToReview,
  markHelpful,
  resolveReview,
  deleteReview,
  deleteReply,
};
