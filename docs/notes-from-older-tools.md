# Notes from older editing tools

Ideas to test, not rules. `editing-style.md` wins wherever they differ.

## Checks worth adding
- **Repeated takes: built 2026-12-27** (`editor hear`). Only with a stop of half a second or more before the repeat: in
  his talks 8 of 9 repeats without one were meant that way.
- **Check the finished cut: tried 2026-12-27, not built.** Transcribing a finished talk again gave 96% and only
  mishearings, for 24 s an edit. Words a cut goes through are found from the word times instead (`editor captions`,
  0.04 s allowed, since word times can be about that far off).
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
