import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import api from "../lib/axios";

/**
 * Saved state for one post plus a toggle, shared by the feed card and the post page.
 *
 * Once the user toggles, a status check still in flight is ignored: it was taken
 * before the change, and applying it flipped the icon back while the server kept
 * the bookmark (#64).
 */
export default function usePostBookmark(postId, initial = false) {
  const [bookmarked, setBookmarked] = useState(Boolean(initial));
  const [loading, setLoading] = useState(false);
  const toggled = useRef(false);

  useEffect(() => {
    if (!postId) return;
    toggled.current = false;
    let cancelled = false;
    api
      .get(`/bookmarks/check/Post/${postId}`)
      .then(({ data }) => {
        if (!cancelled && !toggled.current) setBookmarked(Boolean(data.isBookmarked));
      })
      // Signed out: stay unsaved
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [postId]);

  const toggle = useCallback(async () => {
    if (loading || !postId) return;
    const next = !bookmarked;
    // Optimistic: the icon flips on click instead of after the round trip (#65); undone on failure
    toggled.current = true;
    setBookmarked(next);
    setLoading(true);
    try {
      if (next) await api.post(`/bookmarks/Post/${postId}`);
      else await api.delete(`/bookmarks/Post/${postId}`);
      if (next) toast.success("Post bookmarked!");
      else toast.info("Bookmark removed!");
    } catch (error) {
      setBookmarked(!next);
      toast.error(error.response?.data?.message || "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [loading, postId, bookmarked]);

  return { bookmarked, loading, toggle };
}
