# Trial reels: post, look at the numbers, try again

Trial reels go only to people who don't follow him, and need 200 followers.

1. **Review:** Approve & schedule → "Instagram: as a trial reel". The switch in Settings is the default.
2. **Instagram page → Posts:** Scheduled, Trial reels, Posted. A reel opens its page.
3. **Numbers** come about a day after posting (hourly job, days 1, 2, 3, 7 and 28). With 5 or more older trials the page compares the first day's views with the middle one of those: 2x or more = share it with everyone in the Instagram app; 0.7x or less = worth a new try.
4. **Remake this trial:** tap or say what should be different. It goes on Claude's list; the new version waits in Review. It goes out as a trial reel or not at all.
5. **Take one down:** in the Instagram app (three dots → Delete). The numbers stay in the app.

| Part | Code |
|---|---|
| Choice, "trial or nothing" | `batch_items.trial`: `{"graduationStrategy":"MANUAL","only":true}` or `{"regular":true}` |
| Numbers | `apps/worker/src/jobs/post-numbers.ts` → `post_metrics` |
| Compare | `apps/web/lib/platforms/ig-posts.ts` |
| Remake, different-enough rule | `packages/media/src/cloud-remake.ts` |
| Duplicate guard | [duplicates.md](duplicates.md) |

"Instagram hasn't sent any numbers": look for `[numbers]` in the worker's log. Whether Instagram answers for trial reels isn't documented (docs/research.md, 2026-12-23).
