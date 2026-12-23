# How his videos look (the rules Claude edits by)

Read this before every edit, together with [voice.md](voice.md) and `pnpm -s editor state`. Three layers, the later one wins:
1. **This file**: the craft and the formats. The lines marked ✔ are also checked by code (`packages/media/src/cloud-rules.ts`): an edit that breaks one can't reach Review. Change both together.
2. **His rules** (`state` → Rules): his taste in short lines, made from what he said. He sees them on Edit styles and can take any of them off.
3. **His newest words** (`state` → New words, and the words of a Redo). They win over everything except "Never".

**Version 2** (2026-12-22, after his first verdicts). Approved so far: a talking video with word-by-word captions and hardly any cuts. Sent back: two gym edits (words too low, gym too loud, song too quiet, too bright, wrong font, a weight on screen).

## What the page is about
Not a gym page. He wants an audience and to talk about many things (2026-12-22): **talking comes first** (yaps, parts of long recordings, podcasts with a friend, trading days), training is the second thread, physique for its own sake is rare. When there's a choice, make the talking video.

## The idea
Honest training and honest talk, shown calmly. The set or the sentence is the show. Someone should know it's his video with the sound off and his face out of frame.

## Learn from the right videos
`state` → Style sources lists them per format, with what an earlier session saw in each. Study in this order, and only the ones of the format you're making:
1. **HIS**: finished videos of his own. This is what his style already is. Match their pace, order, light and calm.
2. What worked (`state` → What worked): his own posts with the most views, shares and saves against the middle one.
3. **example**: other creators' videos he picked. A frame, nothing more (next part).

One of them has no line yet? Look at it once, then write one (skill → "Keep what you saw"), so no later session has to.

## Borrow the frame, never the picture
Formats that work are a skeleton: how long, what comes first, how often it changes. That part is free to use. What another creator filled it with is not.
- From an example, note only: total length, when the title appears, length of each cut, what kind of shot each one is. Then close it.
- Never take their words, title, jokes, song choice, font, colours, caption, shot-by-shot order or signature move. Where they put words doesn't count either: his do, in the upper half.
- Two tests before handing in:
  1. Could this exact video be on another creator's page with nobody noticing? Then it isn't done.
  2. Does it hold something only he could post: his set, his line, his mistake? If not, find it in the footage or leave the video unmade.

## His signature (the same in every video)
1. **Start inside the action.** First frame = a rep moving, a pose held, or him already talking. No walking up, no setup, no logo, no black.
2. **Real sound stays in, but the song leads in the gym.** With a song, about 35% of what you hear is the gym and 65% the song (30 to 40% is the range). ✔ `render` measures both and sets the volumes; grunts and dropped plates are held down so they don't jump over it.
3. **Real speed.** No speed ramps, no slow motion. ✔ (gym edits and talking; a warning elsewhere)
4. **Hard cuts only.** No transitions, zooms, shakes, flashes, or cutting on every beat.
5. **One plain look for words.** Gym: font `clean`, Instagram's own plain letters. Talking: `classic`, the font of the captions he liked. White, soft shadow. A black-on-white pill only for the muscle tag of a split. No outlines, emojis, caps or exclamation marks. ✔
6. **At most one dry line.** Lower case, 3 to 8 words, admits something ("looked lighter in my head"). Skip it when nothing honest comes to mind: no line beats a forced one.
7. **Gym light stays dark and moody.** His own exports average 43 to 53 of 255, the edits he approved 56 to 62, and everything from 70 up came back as too bright (2026-12-23). Aim for 45 to 60, with a little less colour (`"grade": "moody"`); `render` says when an edit is brighter than 63. Lift only a clip that is hard to see next to the others.
8. **Reps, never the weight.** Not on screen, not in the title, not in the caption: "bench to failure", "last two reps". ✔
9. **Let the last rep land.** End half a second to a second after the last rep or the last word. Never cut mid-rep or mid-word.

## Formats
| | Gym edit | Day breakdown | Split breakdown | Talking | Trading edit |
|---|---|---|---|---|---|
| Length ✔ | 7–20 s | 20–65 s | 18–45 s | 8–90 s, trading to 120 s | 7–40 s |
| Cuts ✔ | 1–2, each 2 s+ | 4–12, each 2 s+ | 6–30, each 0.9 s+ | as few as possible, each 2 s+, from one take (trading: up to 6) | 1–12, each 0.9 s+ |
| First frame | first rep | title ✔ over a pose or his best set | title ✔ + a strong rep | him mid-sentence | him at the screens |
| Words | none, or one dry line ✔ | title, then each exercise | title, day headers, pill, tally | every word as he says it | none, or one line ✔ |
| Sound | song over gym sound, or gym sound alone | same | same | his voice; bed ≤ 0.15 or none ✔ | a sound that carries it ✔, the room ≤ 0.15 ✔ |

- **Gym edit:** one continuous set, 4 to 10 clear reps, whole range of motion in frame. The harder-looking set wins, not the heavier.
- **Day breakdown:** his own logs are the model: 3 to 4 s of a pose or the best set, then 7 to 9 exercises in the order he trained, 4 to 6 s each, one song, 32 to 55 s in all. Label = exercise, then sets × reps **only if he gave them** (his split, the clip's topic, or he says it). Never guess a rep count or an exercise; leave it off.
- **Split breakdown:** 3 to 6 days from his saved split. Clips from posted videos may come back here.
- **Talking:** it should feel like he just talked, not like stop, cut, stop, cut (his words after the first one, 2026-12-22: "it was cut too fast").
  - Cut only a silence **over 2 s**, a whole false start, or a detour. A normal pause of about a second stays. ✔ Many good takes need no cut at all.
  - Leave about a quarter second of air on each side of a cut, so it breathes.
  - More than about one jump per 8 s feels chopped. ✔ (warning) Pick another part instead.
  - Keep his order ✔ and his meaning. Never join two half-sentences into something he didn't say.
  - **Words on screen: every word comes up as he says it.** He tried it against an opening line only and kept this one (2026-12-22). One version is enough; make a second (`variantOf`) only when two openings are both strong, or he asks.
- **Trading, when he explains:** his own finished one is the model: his face with the hook, about a minute of the screen he films while explaining, then his face again. Each take in its own order.
- **Something shown over his voice** (`covers`): the chart, the set or the thing he's talking about, on the word it's about. At least 2 s each ✔, never back to his face for less than a second in between ✔, never footage already in the video ✔. He opens the video himself and is on screen for a fifth of it at least ✔ (warning).
- **Trading edit, when he doesn't talk:** him at the desk while the quote runs, the charts close up from the drop on. Calm, dark, few cuts. His screens and his room, or it isn't worth making.
- **Dead space goes everywhere:** walking to the bar, fiddling with the phone, waiting between sets, the empty stretches of a long recording. Take the whole gap out in one cut. Don't trim the small pauses.
- **Shorts from a long recording** (a long yap, a podcast): the talking rules, plus:
  - One short = one idea, 20 to 60 s, that makes sense to someone who saw nothing else. No "like I said", no answer without its question.
  - Start on the sentence that makes someone stop: the claim, the number, the odd admission. End on the line that lands, not on the wind-down after it.
  - Keep his order ✔ and his meaning. If the honest version needs the sentence before or after, take it along or pick another part.
  - Few and strong: at most 3 from one recording in a session, each about something different. Weak hour = no shorts.
  - Two people: show who's talking; change sides only when the speaker changes, and stay at least 2 s. His podcast friend is fine with being in his shorts (he said so, 2026-12-22); never put the friend's name on screen or in a caption unless he asks. Anyone else: ask first.
  - Leave out: other people's private business, names of people who aren't there, where they are or live, plans with a time and place, anything he'd regret in a year. In doubt, leave it out and say so in `note`.

## Words on screen
- **Gym: everything sits in the upper half** and ends above 0.5 of the height ✔, best at y ≈ 0.15 to 0.2, clear of his face and the bar. Never at waist height: words pull the eye.
- **Talking:** the captions sit at y ≈ 0.72, up to three words on a line, each staying where it appears. Nothing else may sit there. ✔ Proofread every word: names, numbers and slang are often misheard. Swearing stays as he said it.
- Always between 0.12 and 0.83 of the height, clear of the apps' buttons. ✔
- Up long enough to read once (0.8 s + a quarter second per word). ✔ (not in a split's quick flashes)
- Sizes: title 0.075, label or line 0.06.

## Songs
From his Sounds only (`editor sounds`), the least used first, never one a rule rules out. He says there what each one is for, gym or talking ✔, and sometimes which part to use: his note wins. Otherwise start on a part that already moves, not on a slow intro. Someone speaking in it (a speech, a film quote, lyrics up front) never goes under his own voice: those are for videos without talking. With a quote and a drop in it, the picture changes on the drop. If nothing fits: no song, and say so in `note`.

## Caption and title
voice.md decides. One thought, specific to this footage. Not a summary of the video, no question bait. Trading: only numbers he said himself, with "Not financial advice."

## Never
- **Anything that shows where he is:** the name or logo of a gym, school, team, town or employer on a wall, a sign or someone else, street views, number plates, mail, badges, maps, screens with a name, an address, an account number or a balance (trading: check every frame of a chart). Whatever is written on the weights, the machines or his own clothes and belt is fine (his words, 2026-12-22). Look for this in **every** source frame, not just the final. If it can't be cut around, don't use the clip.
- Another person's face as the subject, or anyone who might mind (changing room, kids).
- A failed or risky rep played for laughs, body shaming, "before/after" claims, medical or money promises.
- An example video (another creator's) or a finished video of his own as footage. ✔
- The same part of a clip in two videos, or a caption or title used this month. ✔ (versions of one video are the exception, 3 at most)

## Good enough to hand in?
All yes, or fix it, or don't hand it in. Fewer and better beats more.
1. Would he stop scrolling in the first second, sound off?
2. Every rule of his followed? Go down the list one by one.
3. Every cut has a reason? Talking: could any cut be left out?
4. Every word on screen readable, true, his, and in the right half of the picture?
5. Passes both tests under "Borrow the frame"?
6. Different from the last three in opening, line and music?
7. No place or stranger in any frame?
