# How his videos look (the rules Claude edits by)

Read this before every edit, together with [voice.md](voice.md) and `pnpm -s editor state`. Three layers, the later one wins:
1. **This file**: the craft and the formats. The lines marked ✔ are also checked by code (`packages/media/src/cloud-rules.ts`): an edit that breaks one can't reach Review. Change both together.
2. **His rules** (`state` → Rules): his taste in short lines, made from what he said. He sees them on Edit styles and can take any of them off.
3. **His newest words** (`state` → New words, and the words of a Redo). They win over everything except "Never".

**Version 3** (2026-12-23, after the second round). Approved: a talking video with word-by-word captions and hardly any cuts; three uncut gym sets where you see his muscles work. Thrown out: most of the other gym edits. His words: "sloppy, not super relevant", "the text was just kind of haphazardly popping on screen", "way too dark, so it just looked cheap", "boring", "like AI slop". So: **one good video beats three passable ones**, and a gym edit has to earn its place (below).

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
2. **Real sound stays in, but the song leads in the gym.** With a song, about 30% of what you hear is the gym and 70% the song (25 to 40% is the range, down to 5% when he asks for a quiet gym under a chill song; at 35% he still called one "a bit too loud"). ✔ `render` measures both and sets the volumes; grunts and dropped plates are held down so they don't jump over it.
3. **Real speed.** No speed ramps, no slow motion. ✔ (gym edits and talking; a warning elsewhere)
4. **Hard cuts only.** No transitions, zooms, shakes, flashes, or cutting on every beat.
5. **One plain look for words.** Gym: font `clean`, Instagram's own plain letters. Talking: `classic`, the font of the captions he liked. White, soft shadow. A black-on-white pill only for the muscle tag of a split. No outlines, emojis, caps or exclamation marks. ✔
6. **Gym edits have no words on screen, unless he asks, the line makes the video better, or the opening test (below) gives it one.** Then it's one dry line, lower case, 3 to 8 words, that admits something ("looked lighter in my head"). It stands there from the first frame ✔, in the center ✔, clear of his head, and stays long enough to be the hook. Never something that pops up halfway.
7. **Gym light: dark around him, clear on him.** The background goes down, his skin and the lamp light stay up, a little less colour. Never darken the whole picture: that hides the muscles and looks cheap. `render` does this by itself for every gym video and says so when it didn't work out. Black sleeves in a dark corner can't be saved: take another set.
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

- **Gym edit:** one continuous set, whole range of motion in frame. It earns its place with all three, or don't make it:
  1. **Struggle.** Reps that slow down, a grind, a shake, the face at the end. Start where it gets hard (often the last 4 to 6 reps), not at rep one. Easy reps are boring, however clean.
  2. **Muscles you can see**, working, big in the frame, from the first second.
  3. **A song that hits.** Its main part (the hook, the drop) runs under the hardest reps. See Songs.
  The set before it, the walk to it and the rest after it stay out. 7 to 15 s is plenty; longer only when he asks.
- **Day breakdown:** his own logs are the model: 3 to 4 s of a pose or the best set, then 7 to 9 exercises in the order he trained, 4 to 6 s each, one song, 32 to 55 s in all. Label = exercise, then sets × reps **only if he gave them** (his split, the clip's topic, or he says it). Never guess a rep count or an exercise; leave it off. He likes the labels typed in like a typewriter as each movement starts (asked 2026-12-24): title, "movement 1", then its name.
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

## Opening test (since 2026-12-29, until the count)
Many people are gone within 3 seconds, and his videos all open alike, so nobody knows what would hold them. Two ways to open, side by side, and the numbers decide. Only for a new talking video or gym edit: not for a redo, a fix, a new try, a second version, or when he said how it should open. His words and his rules win.

The first character of the first clip's id decides, so nobody picks: `0` to `7` = **new**, `8` to `f` = **usual**. Another short from the same recording: the other kind than the one before.

| | New | Usual |
|---|---|---|
| Talking (also trading when he explains, and shorts) | Starts on his sentence with a number or a mistake in it. None there? His strongest claim | Starts where you'd have started without this test |
| Gym edit | One dry line from the first frame, as in signature rule 6 | No words |

- **New, talking:** what came before that sentence stays out. Nothing moves up: his order stays ✔. It has to make sense to someone who heard nothing else.
- Nothing else changes: same length, cuts, song and light as always. No honest line, or no start that makes sense? Make it the usual way and call it **out**. Never hand in a weaker video for the test.
- Last sentence of `note`: "Opening test: new.", "Opening test: usual." or "Opening test: out."
- **The count:** once about 9 of each kind are posted, talking and gym apart, compare how many were gone in the first 3 seconds, and check that people don't watch less of the video. Under 15 points apart = no difference seen. Until then, learn nothing from single videos. After it, the better opening becomes the rule and this section goes.

## Words on screen
- **Gym: everything sits in the upper half** and ends above 0.5 of the height ✔, best at y ≈ 0.15 to 0.2, clear of his head in **every** frame it's up (he moves) and of the bar. Never at waist height: words pull the eye.
- **Talking:** the captions sit at y ≈ 0.72, up to three words on a line, each staying where it appears. Nothing else may sit there. ✔ Proofread every word: names, numbers and slang are often misheard. Swearing stays as he said it.
- Always between 0.12 and 0.83 of the height, clear of the apps' buttons. ✔
- Up long enough to read once (0.8 s + a quarter second per word). ✔ (not in a split's quick flashes)
- Sizes: title 0.075, label or line 0.06.

## Songs
From his Sounds only (`editor sounds`), the least used first, never one a rule rules out. He says there what each one is for, gym or talking ✔, and sometimes which part to use: his note wins. Otherwise use the **main part**: the hook people know, or the drop, never a slow intro or a random middle ("if I'm gonna use everlong I might as well use the main hook part", 2026-12-23). `editor sounds` says where it kicks in; set `offsetS` so it lands on the hardest rep. Someone speaking in it (a speech, a film quote, lyrics up front) never goes under his own voice: those are for videos without talking. With a quote and a drop in it, the picture changes on the drop. If nothing fits: no song, and say so in `note`.

## Caption and title
voice.md decides. One thought, specific to this footage. Not a summary of the video, no question bait. **Every caption ends with 3 to 5 hashtags** ✔ on their own line, about what's in this video (voice.md has his set); never leave them out. Trading: only numbers he said himself, with "Not financial advice."

## Never
- **Anything that shows where he is:** the name or logo of a gym, school, team, town or employer on a wall, a sign or someone else, street views, number plates, mail, badges, maps, screens with a name, an address, an account number or a balance (trading: check every frame of a chart). Whatever is written on the weights, the machines or his own clothes and belt is fine (his words, 2026-12-22). Look for this in **every** source frame, not just the final. If it can't be cut around, don't use the clip.
- Another person's face as the subject, or anyone who might mind (changing room, kids).
- A failed or risky rep played for laughs, body shaming, "before/after" claims, medical or money promises.
- An example video (another creator's) or a finished video of his own as footage. ✔
- The same part of a clip in two videos, or a caption or title used this month. ✔ (versions of one video are the exception, 3 at most)

## Good enough to hand in?
All yes, or fix it, or don't hand it in. Fewer and better beats more.
1. Would he stop scrolling in the first second, sound off? Would he call it boring? Then it isn't done, or it isn't a video.
2. Every rule of his followed? Go down the list one by one.
3. Every cut has a reason? Talking: could any cut be left out?
4. Every word on screen readable, true, his, and in the right half of the picture?
5. Passes both tests under "Borrow the frame"?
6. Different from the last three in opening, line and music?
7. No place or stranger in any frame?
