const NotificationService = require("../utils/notificationService");
const Comment = require("../models/commentModel");
const Post = require("../models/postModel");
const Community = require("../models/communityModel");
const { getIo } = require("../utils/websocket");
const mongoose = require("mongoose");

// Helper to check content-admin moderator or owner of community
async function userIsContentAdminOrOwner(communityId, userId) {
  if (
    !mongoose.Types.ObjectId.isValid(communityId) ||
    !mongoose.Types.ObjectId.isValid(userId)
  )
    return false;

  const community = await Community.findById(communityId).populate(
    "owner moderators.user"
  );
  if (!community) return false;

  if (community.owner.equals(userId)) return true;

  return community.moderators.some(
    (mod) =>
      mod.user && mod.user._id.equals(userId) && mod.role === "content-admin"
  );
}

// Create a new comment or reply with mentions support
exports.createComment = async (req, res) => {
  const { content, parentCommentId, replyToCommentId, mentions } = req.body; // mentions array added
  const { postId } = req.params;

  try {
    const post = await Post.findById(postId).populate("author");
    if (!post) return res.status(404).json({ message: "Post not found" });

    // Threads are one level deep: a reply to a reply is stored under the thread's root
    // (parentCommentId), but it's addressed to the reply that was answered (replyToCommentId).
    let replyContent = content;
    let repliedTo = null;
    if (parentCommentId) {
      if (replyToCommentId && mongoose.Types.ObjectId.isValid(replyToCommentId)) {
        repliedTo = await Comment.findOne({ _id: replyToCommentId, post: postId }).populate("author", "username");
      }
      if (!repliedTo) {
        repliedTo = await Comment.findById(parentCommentId).populate("author", "username");
      }
      if (repliedTo?.author?.username) {
        replyContent = `replying to ${repliedTo.author.username}: ${content}`;
      }
    }

    const comment = new Comment({
      author: req.user._id,
      content: replyContent,
      post: postId,
      parentComment: parentCommentId || null,
      mentions: mentions || [], // set mentions array
    });

    await comment.save();

    // Update parent comment's reply array if applicable
    if (parentCommentId) {
      const parentComment = await Comment.findByIdAndUpdate(
        parentCommentId,
        { $push: { reply: comment._id } },
        { new: true }
      );
      if (!parentComment)
        return res.status(404).json({ message: "Parent comment not found" });

      // Notify the author of the comment that was answered, if different user (reply notification)
      const repliedToAuthor = repliedTo?.author?._id || parentComment.author;
      if (!repliedToAuthor.equals(req.user._id)) {
        const postLink = `${process.env.SITE_URL}/post/${postId}`;
        await NotificationService.createAndSendNotification({
          title: "Comment reply",
          message: `${req.user.username} replied to your comment: "${content}" <a href="${postLink}" target="_blank" style="color: #007bff; text-decoration: underline;">View Post</a>`,
          senderId: req.user._id,
          senderModel: "User",
          recipients: [repliedToAuthor],
          postId,
          type: "system",
          priority: "normal",
        });
      }
    } else {
      // Notify post author if different user (new comment notification)
      if (!post.author._id.equals(req.user._id)) {
        const postLink = `${process.env.SITE_URL}/post/${postId}`;
        await NotificationService.createAndSendNotification({
          title: "New comment",
          message: `${req.user.username} commented on your post <a href="${postLink}" target="_blank" style="color: #007bff; text-decoration: underline;">View Post</a>`,
          senderId: req.user._id,
          senderModel: "User",
          recipients: [post.author._id],
          postId,
          type: "system",
          priority: "normal",
        });
      }
    }

    // Notify mentioned users (excluding the author)
    if (mentions && mentions.length > 0) {
      const uniqueMentions = [...new Set(mentions.map(String))].filter(
        (id) => id !== String(req.user._id)
      );
      if (uniqueMentions.length > 0) {
        const postLink = `${process.env.SITE_URL}/post/${postId}`;
        await NotificationService.createAndSendNotification({
          title: "Mentioned in a comment",
          message: `${req.user.username} mentioned you in a comment: "${content.substring(0, 50)}". <a href="${postLink}" target="_blank" style="color: #007bff; text-decoration: underline;">View Comment</a>`,
          senderId: req.user._id,
          senderModel: "User",
          recipients: uniqueMentions,
          postId,
          type: "system",
          priority: "normal",
        });
      }
    }

    // Update post with new comment
    const updatedPost = await Post.findByIdAndUpdate(
      postId,
      { $push: { comments: comment._id } },
      { new: true, projection: { comments: 1 } }
    );

    const io = getIo();
    io.emit("commentAdded", comment);

    res.status(201).json({
      message: "Comment created successfully",
      comment,
      // post.comments holds replies too, so this is the count the post card shows
      commentCount: updatedPost?.comments.length,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error creating comment", error });
  }
};

// Fetch comments with nested replies (up to depth 5)
exports.getCommentsWithReplies = async (req, res) => {
  const { postId } = req.params;

  try {
    const populateReplies = (function createPattern(depth = 5) {
      if (depth <= 0)
        return {
          path: "author",
          select: "name username picture isCommunityAccount createdCommunity"
        };
      return {
        path: "reply",
        populate: [
          { path: "author", select: "name username picture isCommunityAccount createdCommunity" },
          { path: "mentions", select: "name username picture isCommunityAccount createdCommunity" },
          createPattern(depth - 1),
        ],
        options: { sort: { createdAt: -1 } },
      };
    })();

    const comments = await Comment.find({ post: postId, parentComment: null })
      .populate(populateReplies)
      .populate("author", "name username picture isCommunityAccount createdCommunity")
      .populate("mentions", "name username picture isCommunityAccount createdCommunity")
      .sort({ isPinned: -1, createdAt: -1 })
      .lean();

    res.status(200).json({ comments });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error fetching comments", error });
  }
};

// Update a comment
exports.updateComment = async (req, res) => {
  const { commentId } = req.params;
  const { content } = req.body;

  try {
    const comment = await Comment.findById(commentId);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    if (!comment.author.equals(req.user._id)) {
      return res
        .status(403)
        .json({ message: "Unauthorized to edit this comment" });
    }

    comment.content = content;
    await comment.save();

    const io = getIo();
    io.emit("commentUpdated", comment);

    res.status(200).json({ message: "Comment updated successfully", comment });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error updating comment", error });
  }
};

// Recursive delete helper function (keep this as is)
async function deleteCommentAndReplies(commentId) {
  const comment = await Comment.findById(commentId);
  if (!comment) return;

  for (const replyId of comment.reply) {
    await deleteCommentAndReplies(replyId);
  }

  if (comment.parentComment) {
    await Comment.findByIdAndUpdate(comment.parentComment, {
      $pull: { reply: comment._id },
    });
  }

  await Post.findByIdAndUpdate(comment.post, {
    $pull: { comments: comment._id },
  });
  await Comment.findByIdAndDelete(commentId);
}

// Delete a comment
exports.deleteComment = async (req, res) => {
  const { commentId } = req.params;

  try {
    const comment = await Comment.findById(commentId);
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    // Fetch post and community with owner/moderators to check permissions
    const post = await Post.findById(comment.post).populate({
      path: "community",
      populate: { path: "owner moderators.user" },
    });
    if (!post) return res.status(404).json({ message: "Post not found" });

    // General Feed posts have no community, so only the community roles depend on one.
    const community = post.community;
    const isCommentAuthor = comment.author.equals(req.user._id);
    const isPostAuthor = post.author.equals(req.user._id);
    const isCommunityOwner = Boolean(community?.owner?.equals(req.user._id));
    const isContentAdmin = Boolean(
      community?.moderators?.some(
        (mod) =>
          mod.user &&
          mod.user._id.equals(req.user._id) &&
          mod.role === "content-admin"
      )
    );

    if (
      !isCommentAuthor &&
      !isPostAuthor &&
      !isCommunityOwner &&
      !isContentAdmin
    ) {
      return res
        .status(403)
        .json({ message: "Unauthorized to delete this comment" });
    }

    await deleteCommentAndReplies(commentId);
    // Replies go with the comment, and the client may not have loaded all of
    // them, so send the post's new count rather than letting it guess.
    const updatedPost = await Post.findById(post._id).select("comments").lean();

    const io = getIo();
    io.emit("commentDeleted", { commentId });

    res.status(200).json({
      message: "Comment deleted successfully",
      commentCount: updatedPost?.comments?.length ?? 0,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error deleting comment", error });
  }
};

// Like or Unlike a comment
exports.likeComment = async (req, res) => {
  const { commentId } = req.params;
  const userId = req.user._id;

  try {
    const comment = await Comment.findById(commentId).populate("post");
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    const alreadyLiked = comment.likes.includes(userId);
    const update = alreadyLiked
      ? { $pull: { likes: userId } }
      : { $addToSet: { likes: userId } };
    const updatedComment = await Comment.findByIdAndUpdate(commentId, update, {
      new: true,
    });

    if (!alreadyLiked && !comment.author.equals(userId)) {
      const postLink = `${process.env.SITE_URL}/post/${comment.post._id}`;
      await NotificationService.createAndSendNotification({
        title: "Comment liked",
        message: `${req.user.username} liked your comment: "${comment.content}" <a href="${postLink}" target="_blank" style="color: #007bff; text-decoration: underline;">View Post</a>`,
        senderId: userId,
        senderModel: "User",
        recipients: [comment.author],
        commentId,
        type: "system",
        priority: "normal",
      });
    }

    const io = getIo();
    io.emit("commentLiked", { commentId, liked: !alreadyLiked });

    res.status(200).json({
      message: alreadyLiked ? "Comment unliked" : "Comment liked",
      likes: updatedComment.likes.length,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error liking comment", error });
  }
};

// Report a comment
exports.reportComment = async (req, res) => {
  const { commentId } = req.params;

  try {
    const comment = await Comment.findByIdAndUpdate(
      commentId,
      { reported: true, status: "under_review" },
      { new: true }
    );
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    const io = getIo();
    io.emit("commentReported", comment);

    res.status(200).json({ message: "Comment reported for moderation" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error reporting comment", error });
  }
};

// Toggle pin/unpin comment
exports.togglePinComment = async (req, res) => {
  const { commentId } = req.params;
  const userId = req.user._id;

  try {
    const comment = await Comment.findById(commentId).populate("post");
    if (!comment) return res.status(404).json({ message: "Comment not found" });

    const post = await Post.findById(comment.post._id).populate({
      path: "community",
      populate: "owner moderators.user",
    });
    if (!post) return res.status(404).json({ message: "Post not found" });

    const isPostAuthor = post.author.equals(userId);
    const isCommunityContentAdmin =
      post.community &&
      (await userIsContentAdminOrOwner(post.community._id, userId));

    if (!isPostAuthor && !isCommunityContentAdmin) {
      return res.status(403).json({ message: "Unauthorized to pin comments" });
    }

    if (!comment.isPinned) {
      await Comment.updateMany(
        { post: post._id, isPinned: true },
        { $set: { isPinned: false } }
      );
    }

    comment.isPinned = !comment.isPinned;
    await comment.save();

    const io = getIo();
    io.emit("commentPinned", { commentId, isPinned: comment.isPinned });

    res.status(200).json({
      message: comment.isPinned
        ? "Comment pinned successfully"
        : "Comment unpinned",
      comment,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Error toggling comment pin", error });
  }
};

exports.userRoleInCommunity = async (req, res) => {
  try {
    const { postId } = req.params;
    const userId = req.user._id;

    if (!mongoose.Types.ObjectId.isValid(postId)) {
      return res.status(400).json({ message: "Invalid Post ID" });
    }

    const post = await Post.findById(postId).select("community");
    if (!post) {
      return res.status(404).json({ message: "Post not found" });
    }
    // General Feed posts have no community, so nobody has a community role on them.
    if (!post.community) {
      return res.status(200).json({ role: null });
    }

    const community = await Community.findById(post.community)
      .populate("owner moderators.user")
      .select("owner moderators");

    if (!community) {
      return res.status(404).json({ message: "Community not found" });
    }

    if (community.owner.equals(userId)) {
      return res.status(200).json({ role: "creator" });
    }

    const mod = community.moderators.find(
      (m) => m.user && m.user._id.equals(userId) && m.role === "content-admin"
    );
    if (mod) {
      return res.status(200).json({ role: "content-admin" });
    }

    // Default fallback
    return res.status(200).json({ role: null });
  } catch (err) {
    console.error("Error determining user role:", err);
    res.status(500).json({ message: "Internal server error" });
  }
};

// Search users by query for mentions in comments autocomplete
exports.searchUsersForMention = async (req, res) => {
  try {
    const query = req.query.query;
    if (!query || query.trim() === "") {
      return res.json([]);
    }

    const User = require("../models/userModel");
    const fields = "username name picture"; // minimal fields needed for mention UI
    // User input goes into a regex: escape it ("@(" used to throw a 500)
    const q = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const contains = new RegExp(q, "i");
    const prefix = new RegExp(`^${q}`, "i");

    // A plain "contains" query capped at 10 dropped the exact match whenever ten other
    // usernames merely contained the text (@Aditya missed "Aditya", #72). Rank instead:
    // the post's author, exact username, username/name prefix, then anything containing it.
    const { postId } = req.query;
    const [post, exact, starts, rest] = await Promise.all([
      postId && mongoose.Types.ObjectId.isValid(postId)
        ? Post.findById(postId).select("author").populate("author", fields)
        : null,
      User.find({ username: new RegExp(`^${q}$`, "i") }).select(fields).limit(10),
      User.find({ $or: [{ username: prefix }, { name: prefix }] }).select(fields).limit(10),
      User.find({ $or: [{ username: contains }, { name: contains }] }).select(fields).limit(10),
    ]);
    const author = post?.author;
    const authorMatches = author && (contains.test(author.username || "") || contains.test(author.name || ""));

    const seen = new Set();
    const users = [...(authorMatches ? [author] : []), ...exact, ...starts, ...rest]
      .filter((u) => !seen.has(String(u._id)) && seen.add(String(u._id)))
      .slice(0, 10);

    res.json(users);
  } catch (error) {
    console.error("Error searching users for mention:", error);
    res.status(500).json({ message: "Server error" });
  }
};
