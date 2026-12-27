/** Largest video file the Library takes (a long recording from the phone). The browser, the server and the texts all read this one. */
export const MAX_UPLOAD_BYTES = 12 * 1024 ** 3;
/** The same limit as people read it: "12 GB". */
export const MAX_UPLOAD_LABEL = `${MAX_UPLOAD_BYTES / 1024 ** 3} GB`;
/** A recording longer than this is a long take (podcast, long yap), whatever it was filed as: it's sampled instead of decoded end to end, and gives many shorts. */
export const LONG_TAKE_S = 10 * 60;
export const isLongTake = (durationS: number | null | undefined): boolean => Number(durationS) > LONG_TAKE_S;
/**
 * A video made smaller on the phone carries a few untouched pictures of the original in a second video track, marked with
 * this "language" (one of the codes kept free for private use), so the server can tell which colours the copy really holds.
 */
export const SAMPLE_TRACK = "qhd";
