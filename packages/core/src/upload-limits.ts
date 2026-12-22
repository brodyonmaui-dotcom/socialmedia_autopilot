/** Largest video file the Library takes (a long recording from the phone). The browser, the server and the texts all read this one. */
export const MAX_UPLOAD_BYTES = 12 * 1024 ** 3;
/** The same limit as people read it: "12 GB". */
export const MAX_UPLOAD_LABEL = `${MAX_UPLOAD_BYTES / 1024 ** 3} GB`;
