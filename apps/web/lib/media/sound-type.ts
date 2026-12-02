/** The audio MIME type for a sound's storage key, or null to keep the clip route's default (video/mp4). */
export function soundContentType(key: string): string | null {
  const ext = key.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
  return ({ mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac" } as Record<string, string>)[ext] ?? null;
}
