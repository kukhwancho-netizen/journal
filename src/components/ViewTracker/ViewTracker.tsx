'use client';

import { useEffect } from 'react';
import { incrementPostViews } from '@/lib/view-counter';

interface Props {
  postId: string | number;
}

/**
 * Closes the marketing measurement loop: increments posts.views once per post
 * per session. All guards and transport live in lib/view-counter — id/bot
 * validation, session + in-flight dedup, atomic RPC first with a CAS fallback.
 * Best-effort — never blocks article rendering. Feeds marketing-director 3-day
 * pulse (collect_post_performance in another-pipe) via the shared Supabase
 * posts table.
 */
function ViewTracker({ postId }: Props) {
  useEffect(() => {
    void incrementPostViews(postId);
  }, [postId]);
  return null;
}

export default ViewTracker;
