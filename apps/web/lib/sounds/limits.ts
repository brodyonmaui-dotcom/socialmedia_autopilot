/** Shared by the Sounds page (browser) and the upload route (server). */
export const SOUND_MAX_BYTES = 60 * 1024 * 1024;
export const TOO_BIG = "That file is over 60 MB. Trim it to the part you want.";
export const SOUND_ACCEPT = ".mp3,.m4a,.wav,.aac,.mp4,.mov,audio/*,video/mp4,video/quicktime";
export const SOUND_RIGHTS_NOTE = "Only use audio you own or that's royalty-free: Instagram labels it as original audio.";
/** The note for Claude on one sound (the same as SOUND_NOTE_LIMITS.his in cloud-sounds.ts). */
export const SOUND_NOTE_MAX = 500;
