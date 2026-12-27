# Notes from older editing tools

Ideas to test, not rules. `editing-style.md` wins wherever they differ.

## Checks worth adding
- **Repeated takes:** if the same 3 or more words come again within 12 s after a
  pause, the first attempt is probably a false start. With no pause, only flag it.
- **Check the finished cut:** transcribe the rendered video again and compare it
  with the words that were meant to stay. Look closer if under 90% match.
- **Word times can be about 50 ms off.** Leave at least 0.04 s around a word.
- **Mid-rep cuts:** flag a shot when motion in its first or last 0.2 s is above 60%
  of that shot's 90th-percentile motion. Look at the frames before deciding.
- **Flash frames:** flag any shot under 3 frames. It can happen when a new cut lands
  beside a cut already in the source clip.

## Reading trial reels
- Look at 24 h and 72 h. Compare rates (watch time, sends per reach), not only views.
- Make a version the default only after it wins with 3 different clips.

## Sound
- In a small sample of 25 reels, short music-only ones peaked at 1.0 to 1.3 s.
- Instagram's Audio API (docs read 2026-10-03) can attach approved music through
  `audio_configuration`. It needs Facebook Login. Check the docs again before building.
